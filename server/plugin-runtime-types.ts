import type { ParsedToken, ApplyResult, MarkerOverlay, MarkerContext } from "./markers/index.js";
import type { Request, Response } from "express";
import type { ServerLang } from "./i18n.js";
import type {
	PluginRequires,
	UiMessage,
	UiPluginUi,
	PluginModelInfo,
	PluginStats,
	UiMcpServer,
	PromptAttachment,
	PluginBusEvent,
} from "./protocol.js";
import type { TtsClient, TtsEngine } from "./tts-service.js";
import type { PluginAssetSpec, PluginAssetStatus, PluginAssetResult, PluginAssetProgress } from "./plugin-assets.js";
import type { ProjectCreateSpec, ProjectCreateResult } from "./plugin-project.js";
import type { McpCheckResult, McpInstallSpec, McpInstallResult } from "./mcp-manager.js";
import type { ToolPreHandler, ToolPostHandler } from "./plugin-tool-guard.js";
import { getAppVersion } from "./pkg-info.js";

export const ID_RE = /^[A-Za-z0-9_-]+$/;

export interface PluginToolEvent {
	phase: "start" | "end";
	toolName: string;
	conversationId?: string;
	toolCallId?: string;
	durationMs?: number;
	isError?: boolean;
}

export interface PluginConversationQuery {
	clientId?: string;
	fallback?: "latest-non-subagent";
}

export function copySnapshotForPlugins(snap: PluginConversationSnapshot): PluginConversationSnapshot {
	return {
		...snap,
		messages: snap.messages.map((m) => {
			try {
				return structuredClone(m);
			} catch {
				try {
					return JSON.parse(JSON.stringify(m)) as typeof m;
				} catch {
					return { ...m };
				}
			}
		}),
	};
}

export interface PluginConversationSnapshot {
	clientId: string;
	conversationId: string;
	isSubagent: boolean;
	sessionId?: string;
	sessionFile?: string;
	sessionDir?: string;
	title: string;
	model?: string;
	at: number;
	isStreaming: boolean;
	messages: UiMessage[];
	streamingMessage: UiMessage | null;
	stats: {
		totalMessages: number;
		tokens: { input: number; output: number; total: number };
		cost: number;
	};
}

export interface PluginRunEvent {
	sessionId?: string;
	type:
		"run_start" | "run_end" | "turn_start" | "turn_end" | "turn_first_token" | "message" | "tool_start" | "tool_end";
	conversationId?: string;
	clientId?: string;
	runId?: string;
	at: number;
	task?: string;
	message?: UiMessage;
	toolCallId?: string;
	toolName?: string;
	argsText?: string;
	resultText?: string;
	durationMs?: number;
	isError?: boolean;
	stopReason?: string;
}

export interface PluginChatRequest {
	independent?: boolean;
	attachments?: PromptAttachment[];
	text: string;
	accountId?: string;
	cwd?: string;
	conversationId?: string;
	model?: string;
	thinkingLevel?: string;
}

export interface PluginChatResult {
	sessionId?: string;
	conversationId: string;
	clientId: string;
	runId?: string;
}

/**
 * 加载作用域：
 * - `all`：全部插件（首个客户端 attach / 手动扫描时）
 * - `alwaysOn`：仅 manifest.alwaysOn === true 的常驻插件（宿主启动时，无 WebSocket 连接）
 */
export type PluginLoadScope = "all" | "alwaysOn";
export interface PluginConversationListItem {
	id: string;
	title: string;
	cwd: string;
	kind: string;
	isStreaming: boolean;
}

export interface PluginMarkerDef<State = unknown> {
	name: string;
	label?: string;
	guidance: string[];
	getGuidance?: (lang: ServerLang) => string[];
	apply: (
		token: ParsedToken,
		ctx: MarkerContext,
		state: State,
		lang?: ServerLang,
	) => Promise<ApplyResult> | ApplyResult;
	overlay?: (state: State, ctx: MarkerContext) => MarkerOverlay | undefined;
	init?: () => State;
}

export interface PluginAgentTool {
	pluginId?: string;
	name: string;
	label?: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters?: Record<string, unknown>;
	/**
	 * Group the tool belongs to（MCP 服务器就是 `mcp__<server>`）。原样透传给 SDK 的 ToolDefinition，
	 * 门控与提示词按 namespace + exposure 判定 MCP / 延迟工具，缺了它就只能当直接工具下发。
	 */
	namespace?: { name: string; description?: string; instructions?: string };
	/** 模型怎么拿到这个工具：`direct`（默认）/ `codemode` / `deferred` / `model-only` / `hidden`。 */
	exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: (partial: unknown) => void,
	): Promise<unknown>;
}

export type PluginLogLevel = "debug" | "info" | "warn" | "error";

export interface PluginLogEntry {
	ts: number;
	level: PluginLogLevel;
	text: string;
}

export const PLUGIN_LOG_CAP = 200;
export const PLUGIN_LOG_TEXT_MAX = 500;

/**
 * 插件事件总线单条载荷的序列化上限（字符数）。超过就**拒收**而不是 slice：
 * 截断后的半截 JSON 字符串不是合法 JSON，订阅方 `JSON.parse` 必炸（I-06）。
 */
export const MAX_BUS_PAYLOAD_CHARS = 4096;

const PLUGIN_LOG_LEVELS: ReadonlySet<string> = new Set(["debug", "info", "warn", "error"]);

export function normalizePluginLogLevel(first: unknown): PluginLogLevel {
	return typeof first === "string" && PLUGIN_LOG_LEVELS.has(first) ? (first as PluginLogLevel) : "info";
}

export function formatPluginLogText(args: unknown[]): string {
	const parts = args.map((a) => {
		if (typeof a === "string") return a;
		try {
			const s = JSON.stringify(a);
			return typeof s === "string" ? s : String(a);
		} catch {
			try {
				return String(a);
			} catch {
				return "[unprintable]";
			}
		}
	});
	const text = parts.join(" ");
	return text.length > PLUGIN_LOG_TEXT_MAX ? text.slice(0, PLUGIN_LOG_TEXT_MAX) : text;
}

export const PLUGIN_LOGS_HOST_KEY = "__host";

export interface PluginLogsWireUp {
	__host: "logs";
	op: "get" | "clear";
}

export interface PluginLogsWireDown {
	__host: "logs";
	logs: PluginLogEntry[];
	cleared?: boolean;
}

export function isPluginLogsRequest(p: unknown): p is PluginLogsWireUp {
	if (!p || typeof p !== "object") return false;
	const o = p as Record<string, unknown>;
	return o[PLUGIN_LOGS_HOST_KEY] === "logs" && (o.op === "get" || o.op === "clear" || o.op === undefined);
}

export interface PluginHost {
	broadcast(payload: unknown): void;
	notify(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	onMessage(handler: (payload: unknown, from?: string) => void): () => void;
	onClientMessage(handler: (msg: unknown, reply: (payload: unknown) => void) => void | Promise<void>): () => void;
	sendTo(clientId: string, payload: unknown): void;
	onAttach(handler: (clientId: string) => void): () => void;
	onToolEvent(handler: (ev: PluginToolEvent) => void): () => void;
	onToolPre(handler: ToolPreHandler): () => void;
	onToolPost(handler: ToolPostHandler): () => void;
	onRunEvent(handler: (ev: PluginRunEvent) => void): () => void;
	getActiveConversation(options?: PluginConversationQuery): PluginConversationSnapshot | null;
	onClientModelChanged(handler: (snap: PluginConversationSnapshot) => void): () => void;
	chat(req: PluginChatRequest): Promise<PluginChatResult>;
	workItems: import("../plugin-sdk/index.js").PluginWorkItems;
	/** 本地投递账本（至少一次 + 幂等键），跨重启去重；不依赖设备中心。 */
	inbox: import("../plugin-sdk/index.js").PluginInboxApi;
	/** 出站投递：与 inbox 共用同一个账本（direction=out），退避/死信/统计归宿主。 */
	delivery: import("../plugin-sdk/index.js").PluginDeliveryApi;
	chatWait(
		req: PluginChatRequest,
		opts?: { timeoutMs?: number },
	): Promise<{ ok: boolean; conversationId?: string; error?: string }>;
	llm: {
		readonly supportsImages: true;
		complete(req: import("./plugin-llm.js").PluginLlmRequest): Promise<{
			ok: boolean;
			text?: string;
			model?: string;
			usage?: { input: number; output: number };
			error?: string;
		}>;
	};
	requestPermission(req: {
		family: "net" | "llm";
		hosts?: string[];
		models?: string[];
		reason?: string;
	}): Promise<boolean>;
	conversations: {
		list(): Array<PluginConversationListItem> | Promise<Array<PluginConversationListItem>>;
		get(id: string): PluginConversationSnapshot | null;
		search(
			query: string,
			limit?: number,
		): Array<{ id: string; title: string }> | Promise<Array<{ id: string; title: string }>>;
	};
	prompt(
		conversationId: string,
		req: { text: string; attachments?: Array<{ path: string; mode?: string }> },
	): Promise<{ ok: boolean; error?: string }>;
	steer(conversationId: string, text: string): Promise<{ ok: boolean; error?: string }>;
	abortRun(conversationId: string): Promise<{ ok: boolean; error?: string }>;
	onConversationChanged(handler: () => void): () => void;
	registerAgentTool(tool: PluginAgentTool): () => void;
	registerTool(tool: {
		name: string;
		description: string;
		label?: string;
		promptSnippet?: string;
		promptGuidelines?: string[];
		parameters?: Record<string, unknown>;
		execute(args: Record<string, unknown>): Promise<unknown>;
	}): () => void;
	registerMarker<State = unknown>(marker: PluginMarkerDef<State>): () => void;
	dir: string;
	dataDir: string;
	get cwd(): string;
	onCwdChange(handler: (cwd: string) => void): () => void;
	registerCommand(cmd: PluginCommandDef): () => void;
	execCommand?(
		name: string,
		args: string,
		context?: { clientId?: string },
	): Promise<{ ok: boolean; result?: string; error?: string }>;
	getPluginCommands?(): PluginCommandDef[];
	ui: {
		register(items: unknown[] | unknown): () => void;
		update(id: string, patch: Record<string, unknown>): void;
		remove(id: string): void;
		arrange(ops: unknown[] | unknown): void;
		list(): UiPluginUi;
		patch?(arg1: unknown, arg2?: unknown, arg3?: unknown): void;
	};
	storage: {
		get<T>(key: string, fallback?: T): T | undefined;
		set(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<void>;
		has(key: string): boolean;
		keys(): string[];
		clear(preserveSettings?: boolean): Promise<void>;
		all(): Record<string, unknown>;
	};
	services: {
		provide<T>(name: string, service: T): () => void;
		get<T>(name: string): T | undefined;
		has(name: string): boolean;
		list(): Array<{ name: string; pluginId: string }>;
		on<T>(name: string, handler: (service: T | undefined) => void): () => void;
	};
	provide<T>(name: string, service: T): () => void;
	get<T>(name: string): T | undefined;
	onService<T>(name: string, handler: (service: T | undefined) => void): () => void;
	secrets: {
		set(name: string, value: string): Promise<void>;
		get(name: string): string | undefined;
		has(name: string): boolean;
		delete(name: string): Promise<void>;
		list(): string[];
		getAll(): Record<string, string>;
	};
	tts: TtsClient & { registerEngine(engine: TtsEngine): () => void };
	ensureDeps(specs: string[], opts?: { onProgress?: (msg: string) => void }): Promise<boolean>;
	route(
		method: "GET" | "POST" | "PUT" | "DELETE" | "OPTIONS",
		path: string,
		handler: (req: Request, res: Response) => void,
	): () => void;
	registerProxy(prefix: string, target: number | { port: number; host?: string }): () => void;
	fs: {
		list(relDir?: string): Promise<{ name: string; type: "file" | "dir" }[]>;
		read(relPath: string): Promise<Buffer>;
		readText(relPath: string, maxBytes?: number): Promise<string>;
		write(relPath: string, data: string | Uint8Array): Promise<void>;
		remove(relPath: string): Promise<void>;
		stat(relPath: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
		mkdir(relDir: string): Promise<void>;
		append(relPath: string, data: string | Uint8Array): Promise<void>;
		glob(pattern: string, relDir?: string): Promise<string[]>;
		requestAccess(dir: string, reason?: string): Promise<boolean>;
		authorizedDirs(): string[];
		listPath(absDir: string): Promise<{ name: string; type: "file" | "dir" }[]>;
		readPath(absPath: string): Promise<Buffer>;
		readTextPath(absPath: string, maxBytes?: number): Promise<string>;
		writePath(absPath: string, data: string | Uint8Array): Promise<void>;
		removePath(absPath: string): Promise<void>;
		statPath(absPath: string): Promise<{ name: string; type: "file" | "dir"; size: number; mtime: number }>;
		mkdirPath(absDir: string): Promise<void>;
		appendPath(absPath: string, data: string | Uint8Array): Promise<void>;
		globPath(absDir: string, pattern: string): Promise<string[]>;
		watch(relPath: string, handler: (ev: { type: string; path: string }) => void): () => void;
	};
	project: {
		create(spec: ProjectCreateSpec): Promise<ProjectCreateResult>;
	};
	registerBackgroundTask(task: {
		id: string;
		label: string;
		stop?: () => void;
		status?: string;
		check?: () =>
			boolean | { alive: boolean; status?: string } | Promise<boolean | { alive: boolean; status?: string }>;
		intervalMs?: number;
		maxFailures?: number;
		onDead?: (reason?: string) => void;
	}): {
		update(next: Partial<{ label: string; status: string; stop: () => void }>): void;
		unregister(): void;
	};
	leftPanel: {
		setRunning(items: unknown[], opts?: { ttlMs?: number }): void;
		clear(): void;
	};
	getSettings(): Record<string, unknown>;
	onSettingsChanged(handler: (values: Record<string, unknown>) => void): () => void;
	scm: {
		status(): Promise<unknown>;
		log(path?: string, limit?: number): Promise<unknown>;
	};
	bash(
		cmd: string,
		opts?: { cwd?: string; timeoutMs?: number },
	): Promise<{
		ok: boolean;
		output: string;
		exitCode?: number;
		error?: string;
	}>;
	schedule(
		cronOrMs: string | number,
		fn: () => void,
		opts?: { id?: string; persistent?: boolean; catchUp?: "skip" | "once"; label?: string },
	): () => void;
	models: {
		list(): PluginModelInfo[] | Promise<PluginModelInfo[]>;
	};
	mcp: {
		list(): Promise<UiMcpServer[]>;
		check(query: string): Promise<McpCheckResult>;
		install(spec: McpInstallSpec): Promise<McpInstallResult>;
		promptInstall(
			target: string | McpInstallSpec,
			opts?: { conversationId?: string; scope?: "global" | "project" },
		): Promise<{ ok: boolean; conversationId?: string; error?: string }>;
	};
	onStats(handler: (s: PluginStats) => void): () => void;
	onStreaming(handler: (ev: { conversationId?: string; delta: string }) => void): () => void;
	net: {
		fetch(
			url: string,
			init?: { method?: string; body?: string; headers?: Record<string, string> },
		): Promise<{ ok: boolean; status?: number; text?: string; error?: string }>;
	};
	events: {
		emit(topic: string, payload?: unknown): void;
		on(topic: string, handler: (ev: PluginBusEvent) => void): () => void;
	};
	log(level?: string, ...args: unknown[]): void;
	effect(label: string, dispose: () => void): () => void;
	resolveInWorkspace(relOrAbsPath: string): string;
	fetch(
		input: string | URL | globalThis.Request,
		init?: RequestInit & { timeoutMs?: number },
	): Promise<globalThis.Response>;
	assets: {
		ensure(
			spec: PluginAssetSpec,
			opts?: { onProgress?: (progress: PluginAssetProgress) => void; timeoutMs?: number },
		): Promise<PluginAssetResult>;
		status(spec: PluginAssetSpec): PluginAssetStatus;
	};
}

export class PluginEffectStack {
	private readonly items: PluginEffect[] = [];
	private released = false;

	constructor(
		readonly pluginId: string,
		private readonly diag?: (msg: string) => void,
	) {}

	add(label: string, dispose: () => void): () => void {
		const item: PluginEffect = { label, dispose };
		if (this.released) {
			try {
				dispose();
			} catch (err) {
				this.report(label, err);
			}
			return () => {};
		}
		this.items.push(item);
		return () => this.remove(item);
	}

	get isReleased(): boolean {
		return this.released;
	}

	get size(): number {
		return this.items.length;
	}

	labels(): string[] {
		return this.items.map((i) => i.label);
	}

	private remove(item: PluginEffect): void {
		const i = this.items.indexOf(item);
		if (i < 0) return;
		this.items.splice(i, 1);
		try {
			item.dispose();
		} catch (err) {
			this.report(item.label, err);
		}
	}

	release(): string[] {
		if (this.released) return [];
		this.released = true;
		const failed: string[] = [];
		while (this.items.length > 0) {
			const item = this.items.pop()!;
			try {
				item.dispose();
			} catch (err) {
				failed.push(item.label);
				this.report(item.label, err);
			}
		}
		return failed;
	}

	private report(label: string, err: unknown): void {
		console.warn(`[plugin:${this.pluginId}] effect "${label}" cleanup failed:`, err);
		this.diag?.(`effect "${label}" cleanup failed: ${(err as Error)?.message ?? String(err)}`);
	}
}

export interface PluginEffect {
	label: string;
	dispose: () => void;
}

export const PLUGIN_API_VERSION = 2;

export interface PluginCommandDef {
	name: string;
	description?: string;
	descriptionEn?: string;
	argumentHint?: string;
	argumentHintEn?: string;
	run(args: string, ctx: { clientId?: string }): unknown | Promise<unknown>;
}

export interface PluginBgTask {
	id: string;
	label: string;
	stop?: () => void;
	status?: string;
	since: number;
	/** 持久 schedule：停机收摊不能调 stop（stop=off 会删 schedules.json 声明）。 */
	persistent?: boolean;
}

function parseVer(v: string): [number, number, number] | null {
	const m = String(v ?? "")
		.trim()
		.match(/^(\d+)\.(\d+)\.(\d+)$/);
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function cmpVerTuple(a: [number, number, number], b: [number, number, number]): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i]! - b[i]!;
	}
	return 0;
}

export function satisfiesEnginesConstraint(constraint: string, current: string): boolean | null {
	const c = String(constraint ?? "").trim();
	let kind: ">=" | "^" | "=", req: string;
	if (c.startsWith(">=")) {
		kind = ">=";
		req = c.slice(2).trim();
	} else if (c.startsWith("^")) {
		kind = "^";
		req = c.slice(1).trim();
	} else if (c.startsWith("=")) {
		kind = "=";
		req = c.slice(1).trim();
	} else {
		kind = "=";
		req = c;
	}
	const r = parseVer(req);
	const cur = parseVer(current);
	if (!r || !cur) return null;
	if (kind === ">=") return cmpVerTuple(cur, r) >= 0;
	if (kind === "=") return cmpVerTuple(cur, r) === 0;
	return cur[0] === r[0] && cmpVerTuple(cur, r) >= 0;
}

export function readHostVersion(): string | null {
	const ver = getAppVersion();
	return ver ? ver : null;
}

export function parseRequires(raw: unknown): PluginRequires | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const o = raw as Record<string, unknown>;
	const out: PluginRequires = {};
	if (typeof o.hostApi === "number" && Number.isInteger(o.hostApi) && o.hostApi >= 1) out.hostApi = o.hostApi;
	if (Array.isArray(o.families)) {
		const fams = o.families
			.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			.map((x) => x.trim())
			.slice(0, 8);
		if (fams.length) out.families = fams;
	}
	if (Array.isArray(o.plugins)) {
		const deps = o.plugins
			.filter((x): x is string => typeof x === "string" && ID_RE.test(x.trim()))
			.map((x) => x.trim())
			.slice(0, 16);
		if (deps.length) out.plugins = deps;
	}
	return out.hostApi !== undefined || out.families !== undefined || out.plugins !== undefined ? out : undefined;
}

export function sortByRequires(ids: string[], depsOf: (id: string) => string[]): { order: string[]; cyclic: string[] } {
	const indeg = new Map<string, number>();
	const edges = new Map<string, string[]>();
	const idSet = new Set(ids);
	for (const id of ids) {
		indeg.set(id, 0);
		edges.set(id, []);
	}
	for (const id of ids) {
		const seen = new Set<string>();
		for (const dep of depsOf(id)) {
			if (!idSet.has(dep) || dep === id || seen.has(dep)) continue;
			seen.add(dep);
			edges.get(dep)!.push(id);
			indeg.set(id, (indeg.get(id) ?? 0) + 1);
		}
	}
	const queue = ids.filter((id) => (indeg.get(id) ?? 0) === 0);
	const order: string[] = [];
	while (queue.length) {
		const cur = queue.shift()!;
		order.push(cur);
		for (const next of edges.get(cur) ?? []) {
			const d = (indeg.get(next) ?? 1) - 1;
			indeg.set(next, d);
			if (d === 0) queue.push(next);
		}
	}
	const ordered = new Set(order);
	return { order, cyclic: ids.filter((id) => !ordered.has(id)) };
}
