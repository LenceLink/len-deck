/**
 * 统一轻量服务端日志模块（参考 t3code 的双路分离与按大小轮转设计）：
 * - 控制台（stdout/stderr）：人类可读单行，含 ISO 时间戳、级别、模块与关键键值（conv/sid）。
 * - 持久化文件（<dataDir>/logs/server.ndjson）：结构化 NDJSON，便于 rg / jq 精确检索。
 * - 默认按 10 MiB 轮转，保留 5 份历史文件；可通过环境变量调整。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { format } from "node:util";
import { resolveDataDir } from "./data-dir.js";
import { resolveCallerLocation } from "./log-source-map.js";

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_RANK: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
	silent: 100,
};

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const MAX_FIELD_STRING_LEN = 512;
const MAX_CONSOLE_MSG_LEN = 2048;

// 仅在 installConsoleCapture() 激活期间记录接管前的 console 引用，防止递归与双写；未接管时直走 console.* 便于测试 spy
let activeRawConsole: {
	log: typeof console.log;
	warn: typeof console.warn;
	error: typeof console.error;
} | null = null;
let consoleCaptureInstalled = false;

export interface LogFields {
	convId?: string;
	sid?: string;
	[key: string]: unknown;
}

export interface ScopedLogger {
	debug(event: string, fields?: LogFields): void;
	info(event: string, fields?: LogFields): void;
	warn(event: string, fields?: LogFields): void;
	error(event: string, fields?: LogFields): void;
	/** 绑定默认关键字段，返回子 logger，调用时无需重复传入 */
	child(defaultFields: LogFields): ScopedLogger;
}

export interface LoggerConfig {
	dataDir?: string;
	logDir?: string;
	fileName?: string;
	level?: LogLevel;
	maxBytes?: number;
	maxFiles?: number;
	/** 是否同时输出到控制台（默认开启） */
	console?: boolean;
	/** 是否写入 NDJSON 文件（默认开启） */
	file?: boolean;
}

interface ActiveLoggerState {
	logDir: string;
	filePath: string;
	level: LogLevel;
	maxBytes: number;
	maxFiles: number;
	consoleEnabled: boolean;
	fileEnabled: boolean;
	dirReady: boolean;
	approxSizeBytes: number;
	sizeInitialized: boolean;
	writeChain: Promise<void>;
}

function parseLevel(raw: string | undefined): LogLevel {
	const v = raw?.trim().toLowerCase();
	if (v === "debug" || v === "info" || v === "warn" || v === "error" || v === "silent") {
		return v;
	}
	return "info";
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function resolveDefaultLogDir(dataDir?: string): string {
	const envLogDir = process.env.PI_WEB_LOG_DIR?.trim();
	if (envLogDir) return envLogDir;
	return join(resolveDataDir(dataDir), "logs");
}

function buildState(config?: LoggerConfig): ActiveLoggerState {
	const logDir = config?.logDir?.trim() || resolveDefaultLogDir(config?.dataDir);
	const fileName = config?.fileName?.trim() || "server.ndjson";
	const maxMb = parsePositiveInt(process.env.PI_WEB_LOG_MAX_MB, 0);
	const maxBytes = config?.maxBytes ?? (maxMb > 0 ? maxMb * 1024 * 1024 : DEFAULT_MAX_BYTES);
	const maxFiles = config?.maxFiles ?? parsePositiveInt(process.env.PI_WEB_LOG_MAX_FILES, DEFAULT_MAX_FILES);
	const level = config?.level ?? parseLevel(process.env.PI_WEB_LOG_LEVEL);
	// 单测未显式指定 dataDir/logDir/PI_WEB_LOG_DIR 时默认不写全局 ~/.len/logs/server.ndjson，避免污染线上日志
	const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
	const hasExplicitTarget = Boolean(
		config?.dataDir?.trim() || config?.logDir?.trim() || process.env.PI_WEB_LOG_DIR?.trim(),
	);
	return {
		logDir,
		filePath: join(logDir, fileName),
		level,
		maxBytes: Math.max(1024, maxBytes),
		maxFiles: Math.max(1, maxFiles),
		consoleEnabled: config?.console ?? true,
		fileEnabled: config?.file ?? (!isTestEnv || hasExplicitTarget),
		dirReady: false,
		approxSizeBytes: 0,
		sizeInitialized: false,
		writeChain: Promise.resolve(),
	};
}

let activeState: ActiveLoggerState | null = null;
const logContextStore = new AsyncLocalStorage<LogFields>();
const RESERVED_CONSOLE_KEYS = new Set(["ts", "level", "scope", "event", "msg", "src"]);

/**
 * 在当前异步调用链中绑定日志关键参数（如 convId/sid/engine/clientId）。
 * 作用域内所有 createLogger(...) 与 console.* 写入 server.ndjson 时都会自动附带这些参数；
 * 调用点显式传入的同名字段优先覆盖上下文。
 */
export function withLogContext<T>(fields: LogFields, fn: () => T): T {
	const parent = logContextStore.getStore();
	const merged: LogFields = parent ? { ...parent } : {};
	for (const [k, v] of Object.entries(fields)) {
		if (v !== undefined && v !== null && v !== "") {
			merged[k] = v;
		}
	}
	return logContextStore.run(merged, fn);
}

/** 在当前 withLogContext 作用域内补充或更新关键参数（例如创建会话后补充 sid/driverId） */
export function updateLogContext(fields: LogFields): void {
	const store = logContextStore.getStore();
	if (!store) return;
	for (const [k, v] of Object.entries(fields)) {
		if (v !== undefined && v !== null && v !== "") {
			store[k] = v;
		}
	}
}

/** 获取当前异步调用链绑定的日志关键参数快照 */
export function getLogContext(): LogFields | undefined {
	const store = logContextStore.getStore();
	return store ? { ...store } : undefined;
}

function getState(): ActiveLoggerState {
	if (!activeState) {
		activeState = buildState();
	}
	return activeState;
}

/** 初始化全局日志配置（建议在 server/index.ts 解析 dataDir 后调用） */
export function initLogger(config?: LoggerConfig): void {
	activeState = buildState(config);
}

/** 获取当前持久化日志文件路径（供诊断与测试使用） */
export function getLogFilePath(): string {
	return getState().filePath;
}

/** 等待当前已入队的日志写盘完成 */
export function flushLogger(): Promise<void> {
	return activeState ? activeState.writeChain : Promise.resolve();
}

function truncateString(s: string): string {
	return s.length > MAX_FIELD_STRING_LEN ? `${s.slice(0, MAX_FIELD_STRING_LEN)}...` : s;
}

// 敏感 query 参数键：token/secret/password/key 等（含下划线/短横线分隔与常见驼峰形态）
const SENSITIVE_QUERY_KEY_RE =
	/(?:^|[_-])(?:token|secret|password|passwd|auth|authorization|cookie|apikey|api[_-]?key|access_token|refresh_token|id_token|key|credential|private_key)(?:$|[_-])|(?:token|secret|password|passwd|apikey|authorization|cookie|credential)$/i;

function isSensitiveQueryKey(key: string): boolean {
	return SENSITIVE_QUERY_KEY_RE.test(key);
}

/**
 * 剥离 URL 中的凭据信息：
 * - 移除 userinfo（`username:password@`）；
 * - 移除敏感 query 参数（token/key/api_key/apikey/secret/password/auth/access_token 等）；
 * - 非合法 URL 原样返回，避免破坏普通日志文本。
 */
export function redactUrl(raw: string): string {
	if (typeof raw !== "string" || !raw) return raw;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return raw;
	}
	let changed = false;
	if (url.username || url.password) {
		url.username = "";
		url.password = "";
		changed = true;
	}
	for (const key of [...url.searchParams.keys()]) {
		if (isSensitiveQueryKey(key)) {
			url.searchParams.delete(key);
			changed = true;
		}
	}
	return changed ? url.toString() : raw;
}

// 字符串内嵌 URL 的 `user:pass@` 凭据（如错误文本回显带凭据的地址）
const INLINE_URL_CREDENTIAL_RE = /(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi;

function redactInlineUrlCredentials(text: string): string {
	return text.replace(INLINE_URL_CREDENTIAL_RE, "$1[REDACTED]@");
}

// 字段级敏感 key：分隔符形态（token / api_key / x-api-key 等）
const SENSITIVE_FIELD_KEY_RE =
	/(^|_|-)(token|secret|password|passwd|authorization|cookie|apikey|api[_-]?key|credential|private_key)($|_|-)/i;
// 字段级敏感 key：驼峰形态（accessToken / refreshToken / apiKey / authHeader 等）
const SENSITIVE_CAMEL_FIELD_KEY_RE =
	/(?:^|[a-z0-9])(?:accessToken|refreshToken|idToken|sessionToken|csrfToken|authToken|bearerToken|apiKey|authHeader|authorizationHeader|cookieHeader|secretKey|privateKey|clientSecret|password|passwd)$/i;
// 统计/布尔/路径类元字段白名单：即使名字含 token/secret/cookie 也不脱敏（单数 token 字符串仍须脱敏）
const SAFE_FIELD_KEY_RE =
	/^(?:tokens|token_?count|max_?tokens?|input_?tokens?|output_?tokens?|total_?tokens?|has[A-Z]\w*|had[A-Z]\w*|secret(?:Path|File|Dir)|.*(?:Count|Size|Bytes|Ms|At|Path|File|Dir))$/;

function isSensitiveFieldKey(key: string): boolean {
	if (SAFE_FIELD_KEY_RE.test(key)) return false;
	return SENSITIVE_FIELD_KEY_RE.test(key) || SENSITIVE_CAMEL_FIELD_KEY_RE.test(key);
}

function sanitizeValue(value: unknown): unknown {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "string") return truncateString(redactInlineUrlCredentials(value));
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (value instanceof Error) return truncateString(redactInlineUrlCredentials(value.message || value.name));
	try {
		return truncateString(redactInlineUrlCredentials(JSON.stringify(value)));
	} catch {
		return truncateString(redactInlineUrlCredentials(String(value)));
	}
}

function sanitizeFields(fields?: LogFields): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (!fields) return out;
	for (const [k, v] of Object.entries(fields)) {
		if (v === null || v === undefined) continue;
		// 数字/布尔值属于统计或开关元数据，直接保留；其余敏感 key 一律脱敏
		if (isSensitiveFieldKey(k) && typeof v !== "number" && typeof v !== "boolean") {
			out[k] = "[REDACTED]";
			continue;
		}
		const cleaned = sanitizeValue(v);
		if (cleaned !== undefined) out[k] = cleaned;
	}
	return out;
}

function formatConsoleLine(
	ts: string,
	level: Exclude<LogLevel, "silent">,
	scope: string,
	event: string,
	fields: Record<string, unknown>,
): string {
	const parts: string[] = [`${ts} [${level.toUpperCase()}] [${scope}] ${event}`];
	if (typeof fields.convId === "string" && fields.convId) {
		parts.push(`conv=${fields.convId}`);
	}
	if (typeof fields.sid === "string" && fields.sid) {
		parts.push(`sid=${fields.sid}`);
	}
	for (const [k, v] of Object.entries(fields)) {
		if (k === "convId" || k === "sid") continue;
		if (typeof v === "string") {
			const needsQuote = /[\s"=]/.test(v);
			parts.push(`${k}=${needsQuote ? JSON.stringify(v) : v}`);
		} else {
			parts.push(`${k}=${String(v)}`);
		}
	}
	return parts.join(" ");
}

async function rotateIfNeeded(state: ActiveLoggerState, incomingBytes: number): Promise<void> {
	if (!state.sizeInitialized) {
		try {
			const st = await stat(state.filePath);
			state.approxSizeBytes = st.size;
		} catch {
			state.approxSizeBytes = 0;
		}
		state.sizeInitialized = true;
	}
	if (state.approxSizeBytes + incomingBytes <= state.maxBytes) return;

	// 删除最老一份并依次顺延 .1 -> .2 -> ...
	for (let i = state.maxFiles; i >= 1; i--) {
		const target = `${state.filePath}.${i}`;
		if (i === state.maxFiles) {
			try {
				await unlink(target);
			} catch {
				// 文件不存在属正常情况
			}
			continue;
		}
		try {
			await rename(target, `${state.filePath}.${i + 1}`);
		} catch {
			// 旧分片缺失则跳过
		}
	}
	try {
		await rename(state.filePath, `${state.filePath}.1`);
	} catch {
		// 主文件不存在则跳过
	}
	state.approxSizeBytes = 0;
}

function enqueueWrite(state: ActiveLoggerState, line: string): void {
	const bytes = Buffer.byteLength(line, "utf8");
	state.writeChain = state.writeChain
		.then(async () => {
			if (!state.dirReady) {
				await mkdir(state.logDir, { recursive: true });
				state.dirReady = true;
			}
			await rotateIfNeeded(state, bytes);
			await appendFile(state.filePath, line, "utf8");
			state.approxSizeBytes += bytes;
		})
		.catch(() => {
			// 日志写入失败绝不反噬主业务流程
		});
}

const RESERVED_LOG_KEYS = new Set(["ts", "level", "scope", "event"]);

/**
 * 格式化带本机时区偏移的 ISO-8601 时间戳（如 2026-12-21T14:22:30.054+08:00），
 * 兼顾人工直读本地时间与标准 ISO 解析。
 */
function formatLocalIsoTimestamp(date = new Date()): string {
	const pad2 = (n: number): string => String(n).padStart(2, "0");
	const pad3 = (n: number): string => String(n).padStart(3, "0");
	const year = date.getFullYear();
	const month = pad2(date.getMonth() + 1);
	const day = pad2(date.getDate());
	const hours = pad2(date.getHours());
	const minutes = pad2(date.getMinutes());
	const seconds = pad2(date.getSeconds());
	const ms = pad3(date.getMilliseconds());
	const offsetMin = -date.getTimezoneOffset();
	if (offsetMin === 0) {
		return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${ms}Z`;
	}
	const sign = offsetMin > 0 ? "+" : "-";
	const absMin = Math.abs(offsetMin);
	const offH = pad2(Math.floor(absMin / 60));
	const offM = pad2(absMin % 60);
	return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${ms}${sign}${offH}:${offM}`;
}

function emit(
	scope: string,
	level: Exclude<LogLevel, "silent">,
	event: string,
	fields?: LogFields,
	baseFields?: LogFields,
): void {
	const state = getState();
	if (LEVEL_RANK[level] < LEVEL_RANK[state.level]) return;

	const ts = formatLocalIsoTimestamp();
	const ctxFields = logContextStore.getStore();
	const callerSrc = fields && typeof fields.src === "string" && fields.src ? undefined : resolveCallerLocation();
	const mergedFields: LogFields | undefined =
		ctxFields || baseFields || fields || callerSrc
			? {
					...ctxFields,
					...baseFields,
					...fields,
					...(callerSrc ? { src: callerSrc } : {}),
				}
			: undefined;
	const cleanFields = sanitizeFields(mergedFields);

	if (state.consoleEnabled) {
		const line = formatConsoleLine(ts, level, scope, event, cleanFields);
		if (level === "error") {
			(activeRawConsole?.error ?? console.error)(line);
		} else if (level === "warn") {
			(activeRawConsole?.warn ?? console.warn)(line);
		} else {
			(activeRawConsole?.log ?? console.log)(line);
		}
	}

	if (state.fileEnabled) {
		const record: Record<string, unknown> = {
			ts,
			level,
			scope,
			event,
		};
		for (const [k, v] of Object.entries(cleanFields)) {
			// 防止业务字段与顶层元数据同名导致覆盖 ts/level/scope/event
			record[RESERVED_LOG_KEYS.has(k) ? `field_${k}` : k] = v;
		}
		enqueueWrite(state, `${JSON.stringify(record)}\n`);
	}
}

/** 创建带模块前缀的结构化日志器（可选预绑定默认字段，也可通过 .child() 派生） */
export function createLogger(scope: string, baseFields?: LogFields): ScopedLogger {
	const cleanBase = baseFields ? { ...baseFields } : undefined;
	return {
		debug: (event, fields) => emit(scope, "debug", event, fields, cleanBase),
		info: (event, fields) => emit(scope, "info", event, fields, cleanBase),
		warn: (event, fields) => emit(scope, "warn", event, fields, cleanBase),
		error: (event, fields) => emit(scope, "error", event, fields, cleanBase),
		child: (extraFields) => createLogger(scope, { ...cleanBase, ...extraFields }),
	};
}

const MAX_PREVIEW_DEPTH = 3;
const MAX_PREVIEW_ITEMS = 20;
const MAX_PREVIEW_STRING = 256;

interface PreviewResult {
	text: string;
	truncated: boolean;
}

function previewValue(value: unknown, depth: number, seen: WeakSet<object>): PreviewResult {
	if (value === null) return { text: "null", truncated: false };
	if (value === undefined) return { text: "undefined", truncated: false };
	if (typeof value === "string") {
		if (value.length > MAX_PREVIEW_STRING) {
			return { text: `${JSON.stringify(value.slice(0, MAX_PREVIEW_STRING))}…`, truncated: true };
		}
		return { text: JSON.stringify(value), truncated: false };
	}
	if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
		return { text: String(value), truncated: false };
	}
	if (typeof value === "function") return { text: "[Function]", truncated: false };
	if (typeof value === "symbol") return { text: String(value), truncated: false };
	if (value instanceof Error) return { text: `Error: ${value.message}`, truncated: false };
	if (value instanceof Date) return { text: value.toISOString(), truncated: false };
	if (depth >= MAX_PREVIEW_DEPTH) {
		return { text: Array.isArray(value) ? `[Array(${value.length})]` : "[Object]", truncated: true };
	}
	if (seen.has(value)) return { text: "[Circular]", truncated: true };
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const parts: string[] = [];
			let truncated = false;
			const limit = Math.min(value.length, MAX_PREVIEW_ITEMS);
			for (let i = 0; i < limit; i++) {
				const item = previewValue(value[i], depth + 1, seen);
				if (item.truncated) truncated = true;
				parts.push(item.text);
			}
			if (value.length > MAX_PREVIEW_ITEMS) {
				truncated = true;
				parts.push(`…(${value.length - MAX_PREVIEW_ITEMS} more)`);
			}
			return { text: `[${parts.join(", ")}]`, truncated };
		}
		const obj = value as Record<string, unknown>;
		const keys = Object.keys(obj);
		const parts: string[] = [];
		let truncated = false;
		const limit = Math.min(keys.length, MAX_PREVIEW_ITEMS);
		for (let i = 0; i < limit; i++) {
			const key = keys[i]!;
			const item = previewValue(obj[key], depth + 1, seen);
			if (item.truncated) truncated = true;
			parts.push(`${key}: ${item.text}`);
		}
		if (keys.length > MAX_PREVIEW_ITEMS) {
			truncated = true;
			parts.push(`…(${keys.length - MAX_PREVIEW_ITEMS} more)`);
		}
		return { text: `{${parts.join(", ")}}`, truncated };
	} finally {
		seen.delete(value);
	}
}

/** 控制台捕获前预截断：避免超长字符串或大对象在 util.format 中全量序列化刷屏 */
function preShrinkConsoleArg(arg: unknown): unknown {
	if (typeof arg === "string") {
		return arg.length > MAX_CONSOLE_MSG_LEN ? `${arg.slice(0, MAX_CONSOLE_MSG_LEN)}...` : arg;
	}
	if (arg === null || typeof arg !== "object" || arg instanceof Error) return arg;
	try {
		const preview = previewValue(arg, 0, new WeakSet<object>());
		if (!preview.truncated) return arg;
		return preview.text.length > MAX_CONSOLE_MSG_LEN
			? `${preview.text.slice(0, MAX_CONSOLE_MSG_LEN)}...`
			: preview.text;
	} catch {
		return "[unserializable object]";
	}
}

function captureConsoleArgs(level: "info" | "warn" | "error", args: unknown[]): void {
	const state = getState();
	if (!state.fileEnabled || LEVEL_RANK[level] < LEVEL_RANK[state.level]) return;
	if (args.length === 0) return;

	const safeArgs = args.map(preShrinkConsoleArg);
	let text: string;
	try {
		text = format(...safeArgs);
	} catch {
		text = safeArgs.map((a) => String(a)).join(" ");
	}
	const trimmed = text.trim();
	if (!trimmed) return;

	const prefixMatch = trimmed.match(/^\[([a-zA-Z0-9._:/-]+)\]\s*/);
	const scope = prefixMatch?.[1] ?? "console";
	let body = prefixMatch ? trimmed.slice(prefixMatch[0].length) : trimmed;
	// 去除重复的同前缀方括号（如 "[mcp] [mcp:ast-grep] ready" → scope="mcp", msg="[mcp:ast-grep] ready"）
	if (prefixMatch && body.startsWith(`[${scope}] `)) {
		body = body.slice(scope.length + 3);
	}
	const msg = body.length > MAX_CONSOLE_MSG_LEN ? `${body.slice(0, MAX_CONSOLE_MSG_LEN)}...` : body;

	const ctxFields = sanitizeFields(logContextStore.getStore());
	const safeCtx: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(ctxFields)) {
		if (!RESERVED_CONSOLE_KEYS.has(k)) safeCtx[k] = v;
	}
	const src = resolveCallerLocation();

	const record = {
		ts: formatLocalIsoTimestamp(),
		level,
		scope,
		event: "console",
		...safeCtx,
		...(src ? { src } : {}),
		msg,
	};
	enqueueWrite(state, `${JSON.stringify(record)}\n`);
}

/**
 * 接管全局 console.log / warn / error，原样打印到控制台的同时自动写入 server.ndjson。
 * 返回卸载函数（供测试还原）；重复调用幂等。
 */
export function installConsoleCapture(): () => void {
	if (consoleCaptureInstalled) {
		return () => {};
	}
	consoleCaptureInstalled = true;
	const prevLog = console.log;
	const prevWarn = console.warn;
	const prevError = console.error;
	activeRawConsole = {
		log: prevLog.bind(console),
		warn: prevWarn.bind(console),
		error: prevError.bind(console),
	};

	console.log = (...args: unknown[]) => {
		prevLog.apply(console, args);
		captureConsoleArgs("info", args);
	};
	console.warn = (...args: unknown[]) => {
		prevWarn.apply(console, args);
		captureConsoleArgs("warn", args);
	};
	console.error = (...args: unknown[]) => {
		prevError.apply(console, args);
		captureConsoleArgs("error", args);
	};

	return () => {
		console.log = prevLog;
		console.warn = prevWarn;
		console.error = prevError;
		activeRawConsole = null;
		consoleCaptureInstalled = false;
	};
}
