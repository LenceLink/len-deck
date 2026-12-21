import type { ChildProcess } from "node:child_process";
import { killPidTree } from "../../process-utils.js";
import { runProcess } from "../../run-process.js";
import { spawnChild } from "../../spawn-child.js";
import "../../patch-node-pty.js";
import { spawn as ptySpawn, type IPty } from "node-pty";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import type { PromptAttachment, SlashCommandInfo } from "../../protocol.js";
import { BaseAgentDriver, type AgentCapabilities, type AgentEventSink } from "../driver-base.js";
import {
	maybeCleanupAfterAgyTurn,
	registerBillionContextDriver,
	resolveAgyProxyEnv,
	withAgyHeadlessAuthEnv,
	type AgyProxyEnvResult,
} from "../../domains/billion-context-proxy.js";
import { describeCliAttachment } from "../../domains/attachments.js";
import {
	fetchAgyMagpieModels,
	getAgyMagpieDualRoute,
	getAgyMagpieGatewayUrl,
	onAgyMagpieRouteChange,
	resolveAgyTranscriptPath,
} from "../../domains/agy-magpie-route.js";
import { createLogger } from "../../logger.js";

const agyLog = createLogger("driver-agy");

export interface AgyModelOption {
	id: string;
	name: string;
}

/**
 * 解析 `agy models` 的输出：每行 `<id>\t<name>`。
 *
 * 接上网关（magpie）后 id 是目录引用 `provider/model:level`，自带 `/` 与 `:`，
 * 不能再按「字母数字开头」的 id 规则切（旧规则会把这类行整行丢掉，模型选择器里
 * 就只剩内置的 Gemini/Claude 条目）。表头 `Fetching available models...` 走
 * stderr，不进这里。
 */
export function parseAgyModelsOutput(stdout: string): AgyModelOption[] {
	const parsed: AgyModelOption[] = [];
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine
			.replace(/\r/g, "")
			.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
			.trim();
		if (!line) continue;
		// 正常是 tab 分隔（id\tname），网关目录的 name 里还带 "· provider (Level)"
		const tab = line.indexOf("\t");
		if (tab > 0) {
			const id = line.slice(0, tab).trim();
			const name = line.slice(tab + 1).trim();
			if (id && name) parsed.push({ id, name });
			continue;
		}
		// 兜底兼容空白分隔的旧输出：id 必须带数字，否则表头 "Fetching available models..."
		// 会被当成一个叫 Fetching 的模型
		const match = /^([a-z0-9][a-z0-9._:/-]*[0-9][a-z0-9._:/-]*)\s+(.+)$/i.exec(line);
		if (match) parsed.push({ id: match[1], name: match[2].trim() });
	}
	return parsed;
}

/**
 * 合并官方 `agy models` 输出与 Magpie 网关模型列表：
 * - 始终保留 `default`；
 * - 若 `official` 为空（如 CLI 失败或超时），回退使用 `AGY_DEFAULT_MODELS` 原生模型兜底，
 *   避免开启 Magpie 双路后原生模型整体从列表中消失。
 */
export function mergeAgyModels(
	official: readonly AgyModelOption[],
	magpieModels: readonly AgyModelOption[],
): AgyModelOption[] {
	const nativeModels = official.length > 0 ? official : AGY_DEFAULT_MODELS.slice(1);
	const merged: AgyModelOption[] = [AGY_DEFAULT_MODELS[0]];
	const seen = new Set<string>([AGY_DEFAULT_MODELS[0].id]);
	for (const item of [...nativeModels, ...magpieModels]) {
		if (!item.id || seen.has(item.id)) continue;
		seen.add(item.id);
		merged.push(item);
	}
	return merged;
}

/**
 * 给带 `/` 的模型 id 加引擎命名空间（`agy-acp/gemini-web/gemini-3.1-pro:high`）。
 *
 * 上层（universal-session）把 `<provider>/<id>` 的第一段当 provider、并把整串存成
 * 规范 id 回传给 driver；不加前缀的话，`gemini-web/...` 会被当成 provider，driver
 * 再按第一个 `/` 剥前缀时就把 provider 段切掉了。
 */
export function namespacedAgyModelId(engineId: string, id: string): string {
	if (!id.includes("/")) return id;
	return id.startsWith(`${engineId}/`) ? id : `${engineId}/${id}`;
}

export const AGY_DEFAULT_MODELS: AgyModelOption[] = [
	{ id: "default", name: "Default (Antigravity CLI config)" },
	{ id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
	{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
	{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
	{ id: "gemini-helium-low", name: "Gemini Helium (Low)" },
	{ id: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
	{ id: "gemini-helium-high", name: "Gemini Helium (High)" },
	{ id: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
	{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
	{ id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
	{ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
	{ id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
	{ id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)" },
	{ id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
	{ id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" },
	{ id: "gemini-pro-orchestrator-g1-pro", name: "Orchestrator (Argon)" },
	{ id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
	{ id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
	{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
	{ id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
	{ id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
	{ id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
	{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
	{ id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
	{ id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
	{ id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
];

import {
	getEngineIdleTimeoutMs,
	touchPersistentEngine,
	unregisterPersistentEngine,
} from "../../domains/engine-idle-timeout.js";

const AGY_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export interface AgyUsageBucket {
	id?: string;
	name?: string;
	remaining_fraction?: number;
	reset_time?: string;
}

export interface AgyUsageGroup {
	name?: string;
	description?: string;
	buckets?: AgyUsageBucket[];
}

export interface AgyUsageData {
	groups?: AgyUsageGroup[];
	[key: string]: unknown;
}

export interface AgyUsageResult {
	ok: boolean;
	data?: AgyUsageData;
	text?: string;
	error?: string;
	fetchedAt?: number;
}

export interface AgyCompactResult {
	ok: boolean;
	summary?: string;
	checkpointSummary?: string;
	tokensBefore?: number;
	tokensAfter?: number;
	error?: string;
}

export interface AgyDriverOptions {
	executablePath?: string;
	extraArgs?: string[];
	/** 自定义 quick-ask 兜底配置目录（仅在当前工作目录不含 `.agents/agents/quick-ask/agent.md` 时通过 `--add-dir` 挂载） */
	quickAskDir?: string;
	agentDir?: string;
	dataDir?: string;
}

export interface AgySlashCommandContext {
	emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	sink?: AgentEventSink;
	emitUsageCard?: (card: { text: string; usageData: AgyUsageData; fetchedAt?: number }) => void;
}

interface AgyStreamStepUpdate {
	conversation_id?: string;
	step_type?: string;
	state?: string;
	step_index?: number;
	thinking_delta?: string;
	text_delta?: string;
	tool_name?: string;
	tool_info?: {
		name?: string;
		parameters?: Record<string, unknown>;
		output?: unknown;
		error?: unknown;
	};
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_read_tokens?: number;
		thinking_tokens?: number;
	};
}

interface AgyStreamResultPayload {
	conversation_id?: string;
	status?: string;
	error?: unknown;
	response?: unknown;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_read_tokens?: number;
	};
}

interface AgyStreamEvent {
	event?: string;
	conversation_id?: string;
	init?: { conversation_id?: string };
	step_update?: AgyStreamStepUpdate;
	result?: AgyStreamResultPayload;
}

interface AgyTranscriptEntry {
	step_index?: number;
	type?: string;
	thinking?: unknown;
	content?: unknown;
}

/**
 * 去掉 agy / agy-acp 的引擎命名空间前缀。模型 id 本身可以含 `/`（网关目录的
 * `provider/model:level`），所以不能按第一个 `/` 硬切。
 */
export function stripAgyEnginePrefix(model: string | null | undefined): string {
	const raw = typeof model === "string" ? model : "";
	for (const prefix of ["agy-acp/", "agy/"]) {
		if (raw.startsWith(prefix) && raw.length > prefix.length) return raw.slice(prefix.length);
	}
	return raw;
}

/**
 * 解析当前选中的模型名（只去掉本引擎的命名空间前缀）及需要传给 agy CLI 的思考档位。
 *
 * 网关模式（magpie）下模型 id 是目录引用 `provider/model`，magpie 还为一个模型的
 * 每个思考档位各列一条 `provider/model:level`：按第一个 `/` 硬切会把 provider 段一起
 * 切掉，所以先只剥 `<engineId>/`，不是本引擎前缀时才退回旧行为。档位已经写在模型名
 * 里时不再叠 `--effort`，否则 agy 会拿到两个档位。
 */
export function resolveAgyModelAndEffort(
	currentModel: string | undefined,
	currentThinkingLevel: string,
	engineId = "agy",
): { bareModel: string; effort: string } {
	const rawModel = typeof currentModel === "string" ? currentModel : "";
	const bareModel = rawModel.startsWith(`${engineId}/`)
		? rawModel.slice(engineId.length + 1)
		: rawModel.includes("/")
			? rawModel.slice(rawModel.indexOf("/") + 1)
			: rawModel;
	const modelHasEffortSuffix = /[-:](low|medium|high|xhigh|max)$/i.test(bareModel);
	const effort = !modelHasEffortSuffix && AGY_EFFORT_LEVELS.has(currentThinkingLevel) ? currentThinkingLevel : "";
	return { bareModel, effort };
}

export function cleanAgyToolOutput(text: string): string {
	if (typeof text !== "string") return text;
	return text.replace(/^(?:Created At: [^\n]+\r?\nCompleted At: [^\n]+\r?\n)+/, "");
}

const AGY_SHARED_CACHE_TTL_MS = 60_000;
const agyProbeCache = new Map<
	string,
	{ value: { installed: boolean; version?: string; error?: string }; at: number }
>();
const inFlightAgyProbes = new Map<string, Promise<{ installed: boolean; version?: string; error?: string }>>();
const agyModelsCache = new Map<string, { value: AgyModelOption[]; at: number }>();
const inFlightAgyModels = new Map<string, Promise<AgyModelOption[]>>();

onAgyMagpieRouteChange(() => {
	agyModelsCache.clear();
});

export async function probeAgy(
	executablePath?: string,
): Promise<{ installed: boolean; version?: string; error?: string }> {
	const key = executablePath ?? "";
	const cached = agyProbeCache.get(key);
	if (cached && Date.now() - cached.at < AGY_SHARED_CACHE_TTL_MS) {
		return { ...cached.value };
	}
	const existing = inFlightAgyProbes.get(key);
	if (existing) return existing;
	const task = (async () => {
		const { available, ...result } = await probeEngineCliVersion("agy", executablePath);
		const value = { installed: available, ...result };
		agyProbeCache.set(key, { value, at: Date.now() });
		return { ...value };
	})();
	inFlightAgyProbes.set(key, task);
	try {
		return await task;
	} finally {
		if (inFlightAgyProbes.get(key) === task) {
			inFlightAgyProbes.delete(key);
		}
	}
}

/**
 * 将 agy /usage 返回的 JSON 配额结构格式化为可读文本（用于卡片兜底展示与复制）
 */
export function formatAgyUsageText(data: AgyUsageData | null | undefined): string {
	const groups = Array.isArray(data?.groups) ? data.groups : [];
	const lines: string[] = [];
	for (const g of groups) {
		const gName = g?.name || "Unknown";
		lines.push(`### ${gName}`);
		if (g?.description) {
			lines.push(g.description);
		}
		const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
		for (const b of buckets) {
			const pct =
				typeof b?.remaining_fraction === "number"
					? `${(Math.max(0, Math.min(1, b.remaining_fraction)) * 100).toFixed(2)}%`
					: "—";
			const reset = b?.reset_time ? `（重置：${b.reset_time}）` : "";
			lines.push(`- **${b?.name || b?.id || "Quota"}**: ${pct} ${reset}`.trim());
		}
		lines.push("");
	}
	return lines.join("\n").trim();
}

let inFlightUsagePromise: Promise<AgyUsageResult> | null = null;

/**
 * 通过 `agy -p /usage --output-format json` 只读查询当前账号模型配额（0 turn，不消耗对话 token，并发单飞去重）
 */
export async function fetchAgyUsage(executablePath?: string, cwd?: string): Promise<AgyUsageResult> {
	if (inFlightUsagePromise) {
		return inFlightUsagePromise;
	}
	const launch = resolveEngineCliLaunch("agy", {
		executablePath,
		cwd,
	});
	inFlightUsagePromise = (async (): Promise<AgyUsageResult> => {
		const res = await runProcess({
			cmd: launch.file,
			args: [...launch.args, "-p", "/usage", "--output-format", "json"],
			cwd: cwd || process.cwd(),
			inheritEnv: withAgyHeadlessAuthEnv(),
			timeoutMs: 15000,
			maxBytes: 512 * 1024,
		});
		const rawOut = String(res.stdout || "").trim();
		const rawErr = String(res.stderr || "").trim();
		if (rawOut) {
			try {
				const parsed = JSON.parse(rawOut) as {
					status?: string;
					response?: unknown;
					error?: { message?: string } | string;
					command?: { name?: string; data?: AgyUsageData };
				};
				if (parsed?.command?.name === "usage" && parsed?.command?.data) {
					return {
						ok: true,
						data: parsed.command.data,
						text: formatAgyUsageText(parsed.command.data) || String(parsed.response || "").trim(),
						fetchedAt: Date.now(),
					};
				}
				const jsonErr =
					(typeof parsed?.error === "object" && parsed.error !== null ? parsed.error.message : parsed?.error) ||
					parsed?.response;
				if (typeof jsonErr === "string" && jsonErr.trim()) {
					return {
						ok: parsed.status === "SUCCESS",
						error: parsed.status === "SUCCESS" ? undefined : jsonErr.trim(),
						text: jsonErr.trim(),
						fetchedAt: Date.now(),
					};
				}
			} catch {}
		}
		const msg = rawErr || rawOut || res.spawnError || "查询 Antigravity 配额失败";
		return { ok: false, error: msg };
	})().finally(() => {
		inFlightUsagePromise = null;
	});
	return inFlightUsagePromise;
}

function toPtyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (typeof v === "string") out[k] = v;
	}
	return out;
}

export class AgyDriver extends BaseAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: false,
	};
	executablePath?: string;
	extraArgs: string[];
	currentModel = "default";
	currentThinkingLevel = "off";
	activeSessionId: string | null = null;
	activeProcess: ChildProcess | null = null;
	activeProcKey = "";
	activeSink: AgentEventSink | null = null;
	activeTurnResolve: (() => void) | null = null;
	activeStderr = "";
	idleTimer: ReturnType<typeof setTimeout> | null = null;
	compactingPromise: Promise<AgyCompactResult> | null = null;
	aborted = false;
	turnSeq = 0;
	lastErrorHint = "";
	turnHadText = false;
	turnCompleteEmitted = false;
	resultFailed = false;
	seenToolStarts = new Set<string>();
	seenToolEnds = new Set<string>();
	seenThinkingSteps = new Set<number>();
	lastStepContextTokens = 0;
	activeProxyKey = "";
	unregisterProxyDriver: (() => void) | null = null;

	constructor(cwd: string, options: AgyDriverOptions = {}) {
		super(cwd);
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
		this.unregisterProxyDriver = registerBillionContextDriver(this);
	}

	hasActiveTurn(): boolean {
		return Boolean(this.activeTurnResolve);
	}

	getActiveProxyKey(): string {
		return this.activeProxyKey;
	}

	override setCwd(cwd: string): void {
		if (this.cwd !== cwd) {
			super.setCwd(cwd);
			this.stopPersistentProcess();
		}
	}

	async createSession(): Promise<string> {
		this.activeSessionId = null;
		this.stopPersistentProcess();
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		const nextId = sessionId || null;
		if (nextId !== this.activeSessionId) {
			this.activeSessionId = nextId;
			this.stopPersistentProcess();
		}
	}

	getActiveSessionId(): string | null {
		return this.activeSessionId;
	}

	getSessionId(): string | null {
		return this.activeSessionId;
	}

	restoreSession(sessionId: string): void {
		void this.resumeSession(sessionId);
	}

	resetSession(): void {
		this.activeSessionId = null;
		this.stopPersistentProcess();
	}

	dispose(): void {
		this.clearIdleTimer();
		this.unregisterProxyDriver?.();
		this.unregisterProxyDriver = null;
		void this.abort();
	}

	override setThinkingLevel(level: string): void {
		const next = level || "off";
		if (this.currentThinkingLevel !== next) {
			this.currentThinkingLevel = next;
			this.stopPersistentProcess();
		}
	}

	override getSupportedThinkingLevels(_modelId?: string): string[] {
		return ["off", "low", "medium", "high", "xhigh", "max"];
	}

	override async setModel(modelId: string): Promise<void> {
		const next = modelId || "default";
		if (this.currentModel !== next) {
			this.currentModel = next;
			this.stopPersistentProcess();
		}
	}

	override async listModels(): Promise<Array<{ id: string; name: string }>> {
		const routeTag = getAgyMagpieDualRoute() ? `magpie:${getAgyMagpieGatewayUrl()}` : "off";
		const key = `${this.executablePath ?? ""}|${routeTag}`;
		// 缓存里存 agy 原样的 id；引擎命名空间只在返回时加，两个驱动（agy / agy-acp）
		// 共用同一个可执行文件缓存
		const namespaced = (list: AgyModelOption[]) => list.map((m) => ({ ...m, id: namespacedAgyModelId(this.id, m.id) }));
		const cached = agyModelsCache.get(key);
		if (cached && Date.now() - cached.at < AGY_SHARED_CACHE_TTL_MS) {
			return namespaced(cached.value);
		}
		const existing = inFlightAgyModels.get(key);
		if (existing) {
			return namespaced(await existing);
		}
		const task = (async (): Promise<AgyModelOption[]> => {
			const magpiePromise = fetchAgyMagpieModels();
			let official: AgyModelOption[] = [];
			try {
				const launch = resolveEngineCliLaunch("agy", {
					executablePath: this.executablePath,
					args: ["models"],
				});
				const res = await runProcess({
					cmd: launch.file,
					args: launch.args,
					inheritEnv: withAgyHeadlessAuthEnv(),
					timeoutMs: 8000,
					maxBytes: 64 * 1024,
				});
				if (res.spawnError || res.timedOut || res.code !== 0) {
					throw new Error(res.spawnError || res.stderr || `agy models exited with ${res.code}`);
				}
				official = parseAgyModelsOutput(res.stdout);
			} catch {}

			const magpieModels = await magpiePromise;
			const merged = mergeAgyModels(official, magpieModels);
			// 仅当真正拉取到官方模型时写入缓存，避免 CLI 偶发失败把兜底列表锁死 60 秒
			if (official.length > 0) {
				agyModelsCache.set(key, { value: merged, at: Date.now() });
			}
			return merged;
		})();
		inFlightAgyModels.set(key, task);
		try {
			return namespaced(await task);
		} finally {
			if (inFlightAgyModels.get(key) === task) {
				inFlightAgyModels.delete(key);
			}
		}
	}

	noteSessionId(sessionId: unknown, sink: AgentEventSink | null): void {
		if (typeof sessionId !== "string" || !sessionId || sessionId === this.activeSessionId) return;
		this.activeSessionId = sessionId;
		sink?.onSessionStarted?.(sessionId);
	}

	buildPrompt(prompt: string, attachments?: PromptAttachment[]): string {
		if (!Array.isArray(attachments) || attachments.length === 0) return prompt;
		const notes = attachments
			.map((att) => describeCliAttachment(att))
			.filter((line): line is string => typeof line === "string" && line.length > 0);
		if (notes.length === 0) return prompt;
		return `${prompt}\n\n[Attachments]\n${notes.join("\n")}`;
	}

	clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	scheduleIdleTimer(): void {
		this.clearIdleTimer();
		touchPersistentEngine(this, {
			isBusy: () => Boolean(this.activeTurnResolve),
			stop: () => this.stopPersistentProcess(),
		});
		const timeoutMs = getEngineIdleTimeoutMs();
		if (timeoutMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (!this.activeTurnResolve) {
				this.stopPersistentProcess();
			}
		}, timeoutMs);
		this.idleTimer.unref?.();
	}

	stopPersistentProcess(): void {
		this.clearIdleTimer();
		unregisterPersistentEngine(this);
		const proc = this.activeProcess;
		this.activeProcess = null;
		this.activeProcKey = "";
		this.activeProxyKey = "";
		this.activeSink = null;
		if (this.activeTurnResolve) {
			const done = this.activeTurnResolve;
			this.activeTurnResolve = null;
			done();
		}
		if (!proc) return;
		try {
			if (proc.stdin && !proc.stdin.destroyed) {
				proc.stdin.end();
			}
		} catch {}
		const killTimer = setTimeout(() => {
			try {
				// 不能用 !proc.killed：若前面回退调过 proc.kill("SIGINT")，Node 会立即置 killed=true，
				// 即使子进程忽略 SIGINT 仍存活；应以 exitCode/signalCode 判定进程是否真正退出。
				if (proc.exitCode === null && proc.signalCode === null) {
					if (process.platform === "win32") {
						if (proc.pid !== undefined) {
							killPidTree(proc.pid);
						}
					} else if (proc.pid !== undefined) {
						try {
							process.kill(-proc.pid, "SIGTERM");
						} catch {
							proc.kill("SIGTERM");
						}
					} else {
						proc.kill("SIGTERM");
					}
					if (process.platform !== "win32") {
						const forceKillTimer = setTimeout(() => {
							try {
								if (proc.exitCode === null && proc.signalCode === null) {
									if (proc.pid !== undefined) {
										try {
											process.kill(-proc.pid, "SIGKILL");
										} catch {
											proc.kill("SIGKILL");
										}
									} else {
										proc.kill("SIGKILL");
									}
								}
							} catch {}
						}, 1500);
						forceKillTimer.unref?.();
					}
				}
			} catch {}
		}, 1500);
		killTimer.unref?.();
	}

	computeProcConfig(proxyKey = ""): { bareModel: string; effort: string; key: string } {
		const { bareModel, effort } = resolveAgyModelAndEffort(this.currentModel, this.currentThinkingLevel, this.id);
		const key = JSON.stringify({ cwd: this.cwd, bareModel, effort, extraArgs: this.extraArgs, proxyKey });
		return { bareModel, effort, key };
	}

	ensurePersistentProcess(
		proxyCfg: Pick<AgyProxyEnvResult, "proxyKey" | "env"> = {
			proxyKey: "",
			env: { ...process.env, NO_COLOR: "1" },
		},
	): ChildProcess {
		const { bareModel, effort, key } = this.computeProcConfig(proxyCfg.proxyKey);
		const existing = this.activeProcess;
		if (
			existing &&
			existing.exitCode === null &&
			!existing.killed &&
			existing.stdin?.writable &&
			this.activeProcKey === key
		) {
			return existing;
		}
		if (existing) {
			this.stopPersistentProcess();
		}

		const args = [
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--dangerously-skip-permissions",
			...this.extraArgs,
		];
		if (bareModel && bareModel !== "default") {
			args.push("--model", bareModel);
		}
		if (effort) {
			args.push("--effort", effort);
		}
		if (this.activeSessionId) {
			args.push("--conversation", this.activeSessionId);
		}
		args.push("-p=");

		const launch = resolveEngineCliLaunch("agy", {
			executablePath: this.executablePath,
			cwd: this.cwd,
		});
		const proc = spawnChild({
			cmd: launch.file,
			args: [...launch.args, ...args],
			cwd: this.cwd,
			inheritEnv: proxyCfg.env,
			keepColor: true,
		}).child;

		this.activeProcess = proc;
		this.activeProcKey = key;
		this.activeProxyKey = proxyCfg.proxyKey;
		this.activeStderr = "";

		if (proc.stdin) {
			proc.stdin.on("error", () => {});
		}

		if (proc.stdout) {
			const rl = createInterface({ input: proc.stdout, terminal: false });
			rl.on("line", (line) => {
				if (this.activeProcess !== proc) return;
				const trimmed = line.trim();
				if (!trimmed || !trimmed.startsWith("{")) return;
				let eventType = "unknown";
				try {
					const event = JSON.parse(trimmed) as AgyStreamEvent;
					eventType = String((event as { type?: unknown })?.type ?? "unknown");
					this.handleAgyEvent(event, this.activeSink);
				} catch (err: unknown) {
					// 不能空 catch 静默吞掉（E-02）：事件丢一条就可能让整轮卡在等工具结果上，必须留可追的痕
					const msg = err instanceof Error ? err.message : String(err);
					console.warn(`[agy] 流事件处理失败（type=${eventType}）：${msg}`);
				}
			});
		}

		if (proc.stderr) {
			proc.stderr.on("data", (chunk: Buffer | string) => {
				if (this.activeProcess !== proc) return;
				const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
				this.activeStderr = (this.activeStderr + text).slice(-8000);
			});
		}

		proc.on("error", (err) => {
			if (this.activeProcess !== proc) return;
			agyLog.warn("driver_process_error", { err });
			this.clearIdleTimer();
			this.activeProcess = null;
			this.activeProcKey = "";
			const sink = this.activeSink;
			const resolve = this.activeTurnResolve;
			this.activeSink = null;
			this.activeTurnResolve = null;
			if (!this.aborted && sink) {
				sink.onError(`Antigravity 进程启动失败: ${err.message}`);
			}
			resolve?.();
		});

		proc.on("close", (code) => {
			if (this.activeProcess !== proc) return;
			if (code !== 0 && code !== null) agyLog.warn("driver_process_exit", { code, aborted: this.aborted });
			else agyLog.info("driver_process_exit", { code, aborted: this.aborted });
			this.clearIdleTimer();
			this.activeProcess = null;
			this.activeProcKey = "";
			const sink = this.activeSink;
			const resolve = this.activeTurnResolve;
			this.activeSink = null;
			this.activeTurnResolve = null;
			if (!this.aborted && resolve && sink) {
				if ((code !== 0 && code !== null) || this.resultFailed) {
					const errHint = this.lastErrorHint || this.activeStderr.trim() || `Exit code ${code}`;
					sink.onError(`Antigravity 执行退出 (code ${code}): ${errHint}`);
				} else if (!this.turnCompleteEmitted) {
					sink.onTurnComplete({ model: this.currentModel });
				}
			}
			resolve?.();
		});

		return proc;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.compactingPromise) {
			await this.compactingPromise.catch(() => {});
		}
		const mySeq = ++this.turnSeq;
		this.clearIdleTimer();
		this.aborted = false;
		this.lastErrorHint = "";
		this.turnHadText = false;
		this.turnCompleteEmitted = false;
		this.resultFailed = false;
		this.seenToolStarts.clear();
		this.seenToolEnds.clear();
		this.seenThinkingSteps.clear();
		this.lastStepContextTokens = 0;

		const effectivePrompt = this.buildPrompt(prompt, attachments);
		let proc: ChildProcess;
		try {
			const proxyCfg = await resolveAgyProxyEnv();
			proc = this.ensurePersistentProcess(proxyCfg);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			sink.onError(`无法启动 Antigravity CLI: ${msg}。请确保已安装 agy 并完成登录。`);
			return;
		}

		this.activeSink = sink;
		this.activeStderr = "";

		return new Promise<void>((resolve) => {
			this.activeTurnResolve = () => {
				if (mySeq === this.turnSeq) {
					this.activeSink = null;
					this.activeTurnResolve = null;
					if (this.activeProcess && this.activeProcess.exitCode === null) {
						this.scheduleIdleTimer();
					}
					maybeCleanupAfterAgyTurn(this);
				}
				resolve();
			};

			try {
				if (!proc.stdin) {
					throw new Error("Antigravity stdin 不可用");
				}
				const payload = JSON.stringify({
					event: "user",
					message: { role: "user", content: effectivePrompt },
				});
				proc.stdin.write(`${payload}\n`);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				sink.onError(`向 Antigravity 发送消息失败: ${msg}`);
				this.stopPersistentProcess();
			}
		});
	}

	handleAgyEvent(event: AgyStreamEvent, sink: AgentEventSink | null): void {
		const eventType = String(event?.event ?? "");
		if (eventType === "init") {
			this.noteSessionId(event.conversation_id ?? event.init?.conversation_id, sink);
			return;
		}

		if (!sink) return;

		if (eventType === "step_update" && event.step_update && typeof event.step_update === "object") {
			const step = event.step_update;
			this.noteSessionId(step.conversation_id, sink);
			const stepType = String(step.step_type ?? "");
			const state = String(step.state ?? "");

			if (stepType === "agent_response") {
				const stepIdx = typeof step.step_index === "number" ? step.step_index : -1;
				if (typeof step.thinking_delta === "string" && step.thinking_delta.length > 0) {
					if (stepIdx >= 0) this.seenThinkingSteps.add(stepIdx);
					sink.onThinkingDelta(step.thinking_delta);
				} else if (
					stepIdx >= 0 &&
					!this.seenThinkingSteps.has(stepIdx) &&
					step.conversation_id &&
					(state === "ACTIVE" || (state === "DONE" && (step.usage?.thinking_tokens ?? 0) > 0))
				) {
					const entry = this.readTranscriptStep(step.conversation_id, stepIdx);
					if (typeof entry?.thinking === "string" && entry.thinking.trim()) {
						this.seenThinkingSteps.add(stepIdx);
						sink.onThinkingDelta(entry.thinking.trim());
					}
				}
				if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
					sink.onTextDelta(step.text_delta);
					this.turnHadText = true;
				}
				if (state === "DONE" && step.usage && typeof step.usage === "object") {
					const stepCtx =
						(step.usage.input_tokens ?? 0) + (step.usage.cache_read_tokens ?? 0) + (step.usage.output_tokens ?? 0);
					if (stepCtx > 0) this.lastStepContextTokens = stepCtx;
				}
			} else if (stepType === "tool") {
				const callId = `agy_step_${step.step_index ?? Date.now()}`;
				const toolName = String(step.tool_name ?? step.tool_info?.name ?? "tool");
				const params = step.tool_info?.parameters ?? {};

				if (state === "ACTIVE") {
					if (!this.seenToolStarts.has(callId)) {
						this.seenToolStarts.add(callId);
						sink.onToolStart(callId, toolName, params);
					}
				} else if (state === "DONE") {
					if (!this.seenToolStarts.has(callId)) {
						this.seenToolStarts.add(callId);
						sink.onToolStart(callId, toolName, params);
					}
					if (!this.seenToolEnds.has(callId)) {
						this.seenToolEnds.add(callId);
						let output = step.tool_info?.output;
						if (output === undefined && step.conversation_id && typeof step.step_index === "number") {
							output = this.readTranscriptStep(step.conversation_id, step.step_index)?.content;
						}
						const rawContent = output === undefined ? "" : typeof output === "string" ? output : JSON.stringify(output);
						const content = cleanAgyToolOutput(rawContent);
						sink.onToolEnd(callId, step.tool_info?.error ? { error: content } : { output: content });
					}
				}
			}
			return;
		}

		if (eventType === "result" && event.result && typeof event.result === "object") {
			const res = event.result;
			this.noteSessionId(res.conversation_id, sink);
			if (res.status && res.status !== "SUCCESS") {
				this.resultFailed = true;
				this.lastErrorHint = String(res.error ?? res.response ?? res.status);
				const errHint = this.lastErrorHint || this.activeStderr.trim() || "Unknown error";
				sink.onError(`Antigravity 执行失败: ${errHint}`);
				this.activeTurnResolve?.();
				return;
			}
			if (!this.turnHadText && typeof res.response === "string" && res.response.trim()) {
				sink.onTextDelta(res.response.trim());
				this.turnHadText = true;
			}
			const usage = res.usage;
			const inputTokens = usage?.input_tokens ?? 0;
			const outputTokens = usage?.output_tokens ?? 0;
			const cacheReadTokens = usage?.cache_read_tokens ?? 0;
			const fallbackCtx = inputTokens + cacheReadTokens + outputTokens;
			const contextTokens =
				this.lastStepContextTokens > 0 ? this.lastStepContextTokens : fallbackCtx > 0 ? fallbackCtx : undefined;
			this.turnCompleteEmitted = true;
			sink.onTurnComplete({
				usage: usage ? { inputTokens, outputTokens, cacheReadTokens } : undefined,
				contextTokens,
				model: this.currentModel,
			});
			this.activeTurnResolve?.();
		}
	}

	readTranscriptStep(conversationId: string, stepIndex: number): AgyTranscriptEntry | undefined {
		try {
			const logPath = resolveAgyTranscriptPath(conversationId);
			if (!logPath || !existsSync(logPath)) return undefined;
			const lines = readFileSync(logPath, "utf-8").split(/\r?\n/);
			for (let i = lines.length - 1; i >= 0; i--) {
				const line = lines[i].trim();
				if (!line.startsWith("{")) continue;
				try {
					const obj = JSON.parse(line) as AgyTranscriptEntry;
					if (obj.step_index === stepIndex) {
						return obj;
					}
				} catch {}
			}
		} catch {}
		return undefined;
	}

	async compactSession(instructions?: string): Promise<AgyCompactResult> {
		if (this.compactingPromise) {
			return this.compactingPromise;
		}
		const run = async (): Promise<AgyCompactResult> => {
			if (!this.activeSessionId) {
				return { ok: false, error: "当前是空白新对话，无需压缩" };
			}
			const sessionId = this.activeSessionId;
			this.stopPersistentProcess();
			const proxyCfg = await resolveAgyProxyEnv();
			const launch = resolveEngineCliLaunch("agy", {
				executablePath: this.executablePath,
				cwd: this.cwd,
			});
			const cmdText = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
			const { bareModel, effort } = resolveAgyModelAndEffort(this.currentModel, this.currentThinkingLevel, this.id);
			const agyArgs = [...launch.args, "--conversation", sessionId, "--dangerously-skip-permissions"];
			// 同步当前选中的模型与思考档位，避免 /compact 回退到 agy CLI 本地默认模型
			if (bareModel && bareModel !== "default") {
				agyArgs.push("--model", bareModel);
			}
			if (effort) {
				agyArgs.push("--effort", effort);
			}
			return new Promise<AgyCompactResult>((resolve) => {
				let ptyProc: IPty;
				try {
					// 使用 node-pty（Linux PTY / Windows ConPTY），避免依赖 python3 pty.fork
					ptyProc = ptySpawn(launch.file, agyArgs, {
						name: "xterm-256color",
						cols: 120,
						rows: 40,
						cwd: this.cwd,
						env: toPtyEnv(proxyCfg.env),
					});
				} catch (err) {
					resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
					return;
				}
				const stripAnsi = (s: string) =>
					s
						// ConPTY 常以光标右移/定位替代空格，先还原为空格/换行再剥离其余控制序列
						.replace(/\x1b\[\d*C/g, " ")
						.replace(/\x1b\[\d*(?:;\d+)?[Hf]/g, "\n")
						.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "");
				const logPath = resolveAgyTranscriptPath(sessionId);
				const readLatestCheckpoint = (): { stepIndex: number; content: string } => {
					if (!logPath || !existsSync(logPath)) return { stepIndex: -1, content: "" };
					try {
						const lines = readFileSync(logPath, "utf-8").split(/\r?\n/);
						for (let i = lines.length - 1; i >= 0; i--) {
							const l = lines[i].trim();
							if (!l.startsWith("{")) continue;
							try {
								const obj = JSON.parse(l) as AgyTranscriptEntry;
								if (obj.type === "CHECKPOINT" && typeof obj.content === "string" && obj.content.trim()) {
									return {
										stepIndex: typeof obj.step_index === "number" ? obj.step_index : i,
										content: obj.content.trim(),
									};
								}
							} catch {}
						}
					} catch {}
					return { stepIndex: -1, content: "" };
				};
				const preCheckpoint = readLatestCheckpoint();
				let buf = "";
				const t0 = Date.now();
				let sentCount = 0;
				let lastSend = 0;
				let readyAt: number | null = null;
				let doneAt: number | null = null;
				let trustConfirmed = false;
				let finished = false;
				const isCompactCompleted = (text: string, postCheckpoint: { stepIndex: number; content: string }) => {
					const hasNewCp = postCheckpoint.stepIndex > preCheckpoint.stepIndex && Boolean(postCheckpoint.content);
					if (hasNewCp) return true;
					const compactingIdx = text.lastIndexOf("Compacting conversation");
					const compactedIdx = text.lastIndexOf("Conversation compacted");
					return compactedIdx !== -1 && compactingIdx !== -1 && compactedIdx > compactingIdx;
				};
				const finish = (err: Error | null, checkpointOverride?: { stepIndex: number; content: string }) => {
					if (finished) return;
					finished = true;
					clearInterval(timer);
					try {
						ptyProc.kill();
					} catch {}
					const text = stripAnsi(buf);
					const postCheckpoint = checkpointOverride ?? readLatestCheckpoint();
					if (isCompactCompleted(text, postCheckpoint)) {
						const compactedIdx = text.lastIndexOf("Conversation compacted");
						const tailAfterCompact = compactedIdx !== -1 ? text.slice(compactedIdx) : text;
						const m = /Conversation compacted[^\n]*\r?\n([^\r\n]+)/.exec(tailAfterCompact);
						const lineSummary = m ? m[1].trim() : "";
						const checkpointSummary = postCheckpoint.content;
						const tokMatch = /context\s+([\d.]+)([km]?)\s*[→>-]+\s*~?([\d.]+)([km]?)/i.exec(lineSummary);
						let tokensBefore: number | undefined;
						let tokensAfter: number | undefined;
						const parseTok = (val: string, u: string): number | undefined => {
							const n = Number(val);
							if (!Number.isFinite(n) || n <= 0) return undefined;
							const unit = String(u || "").toLowerCase();
							return Math.round(n * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1));
						};
						if (tokMatch) {
							tokensBefore = parseTok(tokMatch[1], tokMatch[2]);
							tokensAfter = parseTok(tokMatch[3], tokMatch[4]);
						}
						resolve({ ok: true, summary: lineSummary, checkpointSummary, tokensBefore, tokensAfter });
						return;
					}
					if (!err) {
						console.warn(
							`[agy compactSession miss] doneAt=${doneAt} sent=${sentCount} pre=${preCheckpoint.stepIndex} post=${postCheckpoint.stepIndex} tail=${JSON.stringify(text.slice(-300))}`,
						);
					}
					resolve({
						ok: false,
						error: err ? err.message : "未检测到压缩完成信号（请确认当前会话已有足够历史记录）",
					});
				};
				ptyProc.onData((chunk) => {
					buf += chunk;
					if (buf.length > 262144) buf = buf.slice(-262144);
				});
				ptyProc.onExit((e) => {
					if (!finished && !stripAnsi(buf).includes("Conversation compacted")) {
						console.warn(
							`[agy compactSession exit] code=${e?.exitCode} sig=${e?.signal} sent=${sentCount} tail=${JSON.stringify(stripAnsi(buf).slice(-300))}`,
						);
					}
					finish(null);
				});
				const timer = setInterval(() => {
					const clean = stripAnsi(buf);
					const now = Date.now();
					if (
						!trustConfirmed &&
						(clean.includes("Do you trust the contents") || clean.includes("Yes, I trust this folder"))
					) {
						trustConfirmed = true;
						buf = "";
						readyAt = null;
						ptyProc.write("\r");
						return;
					}
					if (clean.includes("Select login method") && !clean.includes("Signing in...")) {
						finish(new Error("Antigravity CLI 未登录，请先在终端运行 agy 完成登录后重试"));
						return;
					}
					if (readyAt === null && (clean.includes("for shortcuts") || clean.includes("ctrl+c"))) {
						readyAt = now;
					}
					const sendCompactCmd = () => {
						buf = "";
						ptyProc.write(cmdText);
						setTimeout(() => {
							if (!finished) {
								try {
									ptyProc.write("\r");
								} catch {}
							}
						}, 300);
					};
					if (readyAt !== null && sentCount === 0 && now - readyAt >= 3500) {
						sendCompactCmd();
						sentCount = 1;
						lastSend = now;
					} else if (
						sentCount >= 1 &&
						sentCount < 4 &&
						now - lastSend >= 2500 &&
						(clean.includes("Unknown command: /compact") || clean.includes("No matches"))
					) {
						sendCompactCmd();
						sentCount += 1;
						lastSend = now;
					} else if (
						sentCount === 1 &&
						now - lastSend >= 8000 &&
						!clean.includes("Compacting conversation") &&
						!clean.includes("Conversation compacted") &&
						!clean.includes("Nothing to compact")
					) {
						// 首轮提交若恰逢历史会话全屏重绘，补发一次确保进入压缩
						sendCompactCmd();
						sentCount = 2;
						lastSend = now;
					}
					if (sentCount > 0 && clean.includes("Nothing to compact yet")) {
						try {
							ptyProc.write("\x03\x03");
						} catch {}
						finish(new Error("当前会话暂无可压缩的历史内容"));
						return;
					}
					if (sentCount > 0 && doneAt === null) {
						const cp = readLatestCheckpoint();
						if (isCompactCompleted(clean, cp)) {
							doneAt = now;
						}
					}
					if (doneAt !== null && now - doneAt > 800) {
						try {
							ptyProc.write("\x03\x03");
						} catch {}
						finish(null);
						return;
					}
					if (now - t0 >= 90000) {
						console.warn(
							`[agy compactSession timeout] session=${sessionId} ready=${readyAt !== null} sent=${sentCount} trust=${trustConfirmed} tail=${JSON.stringify(clean.slice(-400))}`,
						);
						finish(new Error("compact 执行超时（90s）"));
					}
				}, 200);
			});
		};
		this.compactingPromise = run().finally(() => {
			this.compactingPromise = null;
		});
		return this.compactingPromise;
	}

	async abort(): Promise<void> {
		this.turnSeq++;
		this.aborted = true;
		this.clearIdleTimer();
		const resolve = this.activeTurnResolve;
		this.activeSink = null;
		this.activeTurnResolve = null;
		const proc = this.activeProcess;
		if (proc) {
			// 先发 SIGINT 让 agy 尝试取消当前轮；随后统一走 stopPersistentProcess 的
			// SIGTERM 兜底，避免 CLI 在 stream-json 模式下忽略 SIGINT 后留下继续跑的进程。
			try {
				if (process.platform === "win32") {
					if (proc.pid !== undefined) {
						killPidTree(proc.pid);
					}
				} else if (proc.pid !== undefined) {
					try {
						process.kill(-proc.pid, "SIGINT");
					} catch {
						proc.kill("SIGINT");
					}
				} else {
					proc.kill("SIGINT");
				}
			} catch {}
			this.stopPersistentProcess();
		}
		resolve?.();
	}

	/**
	 * 向 Antigravity 引擎暴露内置 /usage 配额查询命令
	 */
	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		return [
			{
				name: "usage",
				description: "查看当前 Antigravity 模型配额与重置时间",
				descriptionEn: "Show current Antigravity model quota & reset times",
				source: "builtin",
			},
		];
	}

	/**
	 * 执行 Antigravity 驱动专属斜杠命令（/usage）
	 */
	override async execSlashCommand(name: string, _args: string, context?: AgySlashCommandContext): Promise<boolean> {
		if (name !== "usage") {
			return false;
		}
		context?.emitNotice?.("info", "正在查询模型配额，请稍候…", "Fetching model quota...");
		const res = await fetchAgyUsage(this.executablePath, this.cwd);
		if (!res.ok) {
			const errMsg = res.error || "当前账号暂不支持查询配额或查询失败";
			context?.emitNotice?.("warning", errMsg, errMsg);
			return true;
		}
		const text = res.text || "暂无可用配额数据";
		if (typeof context?.emitUsageCard === "function" && res.data) {
			context.emitUsageCard({
				text,
				usageData: res.data,
				fetchedAt: res.fetchedAt,
			});
		} else {
			context?.emitNotice?.("info", text, text);
		}
		return true;
	}
}
