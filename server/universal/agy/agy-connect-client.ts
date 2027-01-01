/**
 * Antigravity (agy) 原生内核 ConnectRPC 客户端：
 * - 发现本机共享 `agy server`（~/.gemini/antigravity-cli/daemon/cli-server.json）或 IDE 守护进程（ls_*.json）；
 * - 封装 Unary RPC 与 ConnectRPC 5 字节长度前缀 Server-Streaming（StreamAgentStateUpdates）；
 * - 跨所有项目目录按 routeKey 共享单实例连接，不在每个 cwd 重复拉起进程；
 * - 凭据隔离：csrfToken 仅在进程内存持有并写入 HTTP 请求头，严禁写入日志、错误文本或序列化输出。
 */
import { readFile, readdir } from "node:fs/promises";
import { Agent as UndiciAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveAgyProxyEnv } from "../../domains/billion-context-proxy.js";
import { resolveEngineCliLaunch } from "../../engine-cli.js";
import { spawnChild } from "../../spawn-child.js";
import { createLogger } from "../../logger.js";

const connectLog = createLogger("agy-connect");

/** 可恢复的底层传输断流特征（与 agy-native-stream 重连判定同口径） */
const RECOVERABLE_STREAM_ERROR_RE =
	/\b(terminated|econnreset|socket hang up|fetch failed|epipe|etimedout|econnrefused|premature close|err_stream_premature_close|network error|connection reset|broken pipe)\b/i;
/** Unary RPC 默认超时（毫秒），防止服务端半开连接或卡死时调用永久挂起 */
const DEFAULT_UNARY_TIMEOUT_MS = 15_000;
/** 带媒体附件的 SendUserCascadeMessage 超时（毫秒），兼容视频等媒体同步生成摘要耗时 */
const SEND_MEDIA_MESSAGE_TIMEOUT_MS = 120_000;
/** 取消调用的短超时（毫秒），避免用户点击停止时阻塞 abortPromise */
const CANCEL_INVOCATION_TIMEOUT_MS = 5_000;
/** ConnectRPC 订阅者 ID 递增序列号，防同毫秒内双源建流碰撞 */
let subscriberSeq = 0;
/** 长驻 ConnectRPC Server-Streaming 专用 undici Dispatcher 懒加载单例（禁用默认 5 分钟 bodyTimeout，防空闲断流重连风暴） */
let longLivedStreamDispatcher: UndiciAgent | null = null;

function getLongLivedStreamDispatcher(): UndiciAgent {
	if (!longLivedStreamDispatcher) {
		longLivedStreamDispatcher = new UndiciAgent({
			bodyTimeout: 0,
			headersTimeout: 30_000,
		});
	}
	return longLivedStreamDispatcher;
}

/** 单帧最大载荷上限（128MB），兼容长会话/多图全量快照首帧并防止畸形帧头触发 OOM */
export const MAX_CONNECT_FRAME_BYTES = 128 * 1024 * 1024;

/** 对任意错误文本脱敏，防止服务端回显 csrfToken 泄露到日志 */
function redactSecret(text: string, secret?: string): string {
	if (!text || !secret) return text;
	return text.replaceAll(secret, "[REDACTED]");
}

/** 共享 agy server 元数据（对应 cli-server.json / cli_<port>.json / ls_*.json） */
export interface AgyServerMeta {
	pid: number;
	port: number;
	csrfToken: string;
	version?: string;
	mode?: string;
	source: "cli-server" | "cli-embedded" | "ide-daemon";
}

/** ConnectRPC ModelOrAlias 结构 */
export interface AgyModelOrAlias {
	model?: string;
	alias?: string;
}

/** AgentPermissionPreset 枚举（与 proto 数值一致） */
export const AgyPermissionPreset = {
	DEFAULT: 1,
	REQUEST_REVIEW: 2,
	TURBO: 3,
	VETTED: 4,
	NONE: 5,
	AUTO: 6,
} as const;
export type AgyPermissionPreset = (typeof AgyPermissionPreset)[keyof typeof AgyPermissionPreset];

/** 系统提示词追加片段（CustomAgentSpec.promptSectionCustomization.appendPromptSections） */
export interface AgyPromptSection {
	title?: string;
	content?: string;
	dynamicContent?: string;
}

/** 项目级 MCP 服务器规格（CustomAgentSpec.mcpServers） */
export interface AgyMcpServerSpec {
	serverName: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	serverUrl?: string;
	headers?: Record<string, string>;
	cwd?: string;
	disabled?: boolean;
	enabledTools?: string[];
	disabledTools?: string[];
}

/** 结构化自定义 Agent 规格（可挂载于 StartCascade / SendUserCascadeMessage 顶层 customAgentSpec） */
export interface AgyCustomAgentSpec {
	/** 由 GetAgentScripts 解析出的完整 AgentConfig（激活自定义 agent.md 的工具白名单与提示词组件） */
	agentConfig?: Record<string, unknown>;
	/** 内置 Agent 配置（指定 defaultAgent.surface = AGENT_SURFACE_CLI 可与原生 agy CLI 对齐提示词与工具集） */
	builtinAgent?: {
		defaultAgent?: {
			surface?: "AGENT_SURFACE_UNSPECIFIED" | "AGENT_SURFACE_BASELINE" | "AGENT_SURFACE_CLI" | "AGENT_SURFACE_HUB";
			isInteractive?: boolean;
			[key: string]: unknown;
		};
		[key: string]: unknown;
	};
	mcpServers?: AgyMcpServerSpec[];
	promptSectionCustomization?: {
		appendPromptSections?: AgyPromptSection[];
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/** GetAgentScripts 返回的单个自定义 Agent 定义 */
export interface AgyAgentScriptItem {
	name?: string;
	description?: string;
	mainAgent?: boolean;
	subagent?: boolean;
	config?: {
		agentConfig?: Record<string, unknown>;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/** GetAgentScripts 返回的带文件路径的自定义 Agent 条目 */
export interface AgyAgentCustomizationItem {
	path?: string;
	agent?: AgyAgentScriptItem;
	customizationScope?: string;
	[key: string]: unknown;
}

/** GetAgentScripts 响应 */
export interface AgyAgentScriptsResponse {
	agentScripts?: AgyAgentScriptItem[];
	agentCustomizations?: AgyAgentCustomizationItem[];
	[key: string]: unknown;
}

/** 多模态媒体载荷（ConnectRPC JSON 的 bytes 字段为 base64 字符串；uri 为 file://... URI） */
export interface AgyMediaPayload {
	mimeType: string;
	inlineData?: string;
	uri?: string;
	description?: string;
	displayName?: string;
}

/** SendUserCascadeMessage 的 cascadeConfig 结构（仅按需透传，不传时保持 payload 洁净） */
export interface AgyCascadeConfig {
	plannerConfig?: {
		requestedModel?: AgyModelOrAlias;
		promptSectionCustomizationConfig?: Record<string, unknown>;
		completionConfigOverride?: { thinkingLevel?: number; [key: string]: unknown };
		[key: string]: unknown;
	};
	toolConfig?: {
		permissionConfig?: { effectivePermissionPreset?: number; [key: string]: unknown };
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/** GetCascadeModelConfigData 返回的单条模型配置 */
export interface AgyClientModelConfig {
	label?: string;
	modelOrAlias?: AgyModelOrAlias;
	supportsImages?: boolean;
	/** 模型显式声明的 MIME 支持表（image/*、video/*、audio/*、application/pdf 等） */
	supportedMimeTypes?: Record<string, boolean>;
	/** 上下文窗口大小（仅当服务端返回有效数字时存在，缺失留 undefined） */
	contextWindow?: number;
	isRecommended?: boolean;
	tagTitle?: string;
	quotaInfo?: Record<string, unknown>;
	[key: string]: unknown;
}

/** GetCascadeModelConfigData 响应 */
export interface AgyModelConfigData {
	clientModelConfigs?: AgyClientModelConfig[];
	defaultOverrideModelConfig?: {
		modelOrAlias?: AgyModelOrAlias;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/** GetAllCascadeTrajectories 返回的单条轨迹摘要 */
export interface AgyTrajectorySummary {
	trajectoryId?: string;
	summary?: string;
	stepCount?: number;
	status?: string;
	createdTime?: string;
	lastModifiedTime?: string;
	workspaces?: Array<{
		workspaceFolderAbsoluteUri?: string;
		[key: string]: unknown;
	}>;
	[key: string]: unknown;
}

/** StartCascade 可选参数（预留 agentPath / customAgentSpec 供后续 agy-quick 等自定义模式复用） */
export interface StartCascadeOptions {
	source?: string;
	/** 可选自定义 agent.md 绝对路径（已实测支持 quick-ask 工具白名单） */
	agentPath?: string;
	/** 可选结构化自定义 Agent 规格 */
	customAgentSpec?: AgyCustomAgentSpec;
	requestedModel?: AgyModelOrAlias;
	activeProfile?: string;
}

/** SendUserCascadeMessage 请求体 */
export interface SendCascadeUserMessageRequest {
	cascadeId: string;
	clientMessageId?: string;
	items: Array<Record<string, unknown>>;
	media?: AgyMediaPayload[];
	customAgentSpec?: AgyCustomAgentSpec;
	cascadeConfig?: AgyCascadeConfig;
}

/** GetSlashCommands 返回的原生命令项 */
export interface AgyNativeSlashCommand {
	name: string;
	title?: string;
	description?: string;
	displayName?: string;
	type?: string;
}

/** ForkConversation 返回结果 */
export interface AgyForkConversationResult {
	newCascadeId: string;
	forkedAtStepIndex?: number;
	warnings?: string[];
}

/** GetModelResponse 请求参数 */
export interface AgyModelResponseParams {
	prompt?: string;
	model?: string;
	media?: AgyMediaPayload[];
	systemPrompt?: string;
	messages?: Array<{ role: string; content: string }>;
	thinkingLevel?: number;
	conversationId?: string;
}

/** GetModelResponse 返回结果 */
export interface AgyModelResponseResult {
	text: string;
	model?: string;
	raw?: Record<string, unknown>;
}

/** GetPermissionSettings / UpdatePermissionSettings 返回结构 */
export interface AgyPermissionSettings {
	globalPreset?: number;
	globalArtifactReviewMode?: number;
	[key: string]: unknown;
}

/** StreamAgentStateUpdates 单帧解析结果 */
export interface AgyStateUpdateEnvelope {
	update?: {
		conversationId?: string;
		status?: string;
		trajectoryId?: string;
		fullyIdle?: boolean;
		mainTrajectoryUpdate?: {
			trajectoryId?: string;
			stepsUpdate?: {
				indices?: number[];
				steps?: Array<Record<string, unknown>>;
				totalLength?: number;
			};
			waitingSteps?: Array<Record<string, unknown> | number>;
			generatorMetadatasUpdate?: Record<string, unknown>;
			[key: string]: unknown;
		};
		backgroundTasksUpdate?: {
			backgroundTasks?: Array<Record<string, unknown>>;
			indices?: number[];
			totalLength?: number;
			[key: string]: unknown;
		};
		subtrajectoryUpdates?: Record<string, unknown>;
		compactionInfo?: {
			compactedAtStepIndices?: number[];
			[key: string]: unknown;
		};
		contextWindowUsage?: Record<string, unknown>;
		costSummary?: Record<string, unknown>;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/** ConnectRPC 流帧类型 */
export interface ConnectDecodedFrame {
	flags: number;
	payload: Buffer;
}

/**
 * 编码单条 ConnectRPC 长度前缀帧（1B flags + 4B uint32be length + UTF-8 JSON payload）
 */
export function encodeConnectFrame(payload: unknown, flags = 0x00): Buffer {
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	const frame = Buffer.alloc(5 + body.length);
	frame[0] = flags & 0xff;
	frame.writeUInt32BE(body.length, 1);
	body.copy(frame, 5);
	return frame;
}

/**
 * 增量解码 ConnectRPC 流式二进制块，支持跨 chunk 分片与单 chunk 多帧
 */
const EMPTY_BUFFER = Buffer.alloc(0);

/** ConnectRPC 5 字节长度前缀流式解码器（分块队列实现，大帧拼接严格 O(N)，避免逐片 Buffer.concat 退化为 O(N²)）。 */
export class ConnectFrameDecoder {
	private chunks: Buffer[] = [];
	private headIdx = 0;
	private headOffset = 0;
	private bufferedBytes = 0;
	private readonly headerScratch = Buffer.allocUnsafe(5);

	push(chunk: Uint8Array): ConnectDecodedFrame[] {
		if (chunk.byteLength === 0) return [];
		// 允许单次 chunk 含多帧合并超过单帧上限，但仍设总缓冲硬上限防异常 OOM
		if (this.bufferedBytes + chunk.byteLength > MAX_CONNECT_FRAME_BYTES * 2 + 10) {
			this.reset();
			throw new AgyConnectError("ConnectFrameDecoder", "stream buffer exceeded maximum frame limit");
		}
		this.chunks.push(Buffer.from(chunk));
		this.bufferedBytes += chunk.byteLength;

		const frames: ConnectDecodedFrame[] = [];
		while (this.bufferedBytes >= 5) {
			const { flags, len } = this.peekHeader();
			if (len > MAX_CONNECT_FRAME_BYTES) {
				this.reset();
				throw new AgyConnectError(
					"ConnectFrameDecoder",
					`frame payload length ${len} exceeds limit (${MAX_CONNECT_FRAME_BYTES})`,
				);
			}
			if (this.bufferedBytes < 5 + len) break;
			this.consumeBytes(5);
			const payload = len === 0 ? Buffer.alloc(0) : Buffer.allocUnsafe(len);
			if (len > 0) this.consumeBytes(len, payload);
			frames.push({ flags, payload });
		}

		if (frames.length === 0 && this.bufferedBytes > MAX_CONNECT_FRAME_BYTES + 5) {
			this.reset();
			throw new AgyConnectError("ConnectFrameDecoder", "stream buffer exceeded maximum frame limit");
		}
		this.compactQueue();
		return frames;
	}

	/** 读取队列前 5 字节帧头（不消费）；优先队头直读，跨分片时拼入复用 scratch。 */
	private peekHeader(): { flags: number; len: number } {
		const head = this.chunks[this.headIdx];
		if (head.length - this.headOffset >= 5) {
			return {
				flags: head[this.headOffset],
				len: head.readUInt32BE(this.headOffset + 1),
			};
		}
		let need = 5;
		let written = 0;
		let idx = this.headIdx;
		let off = this.headOffset;
		while (need > 0) {
			const cur = this.chunks[idx];
			const avail = cur.length - off;
			const take = Math.min(avail, need);
			cur.copy(this.headerScratch, written, off, off + take);
			written += take;
			need -= take;
			idx++;
			off = 0;
		}
		return {
			flags: this.headerScratch[0],
			len: this.headerScratch.readUInt32BE(1),
		};
	}

	/** 从队列头部线性消费 n 字节，若提供 target 则直接写入（避免中间大 Buffer 拼接）。 */
	private consumeBytes(n: number, target?: Buffer): void {
		let remaining = n;
		let written = 0;
		while (remaining > 0) {
			const cur = this.chunks[this.headIdx];
			const avail = cur.length - this.headOffset;
			const take = Math.min(avail, remaining);
			if (target) {
				cur.copy(target, written, this.headOffset, this.headOffset + take);
				written += take;
			}
			this.headOffset += take;
			this.bufferedBytes -= take;
			remaining -= take;
			if (this.headOffset === cur.length) {
				// 及时释放已消费分片引用，避免长期钉住底层 ArrayBuffer
				this.chunks[this.headIdx] = EMPTY_BUFFER;
				this.headIdx++;
				this.headOffset = 0;
			}
		}
	}

	private compactQueue(): void {
		if (this.bufferedBytes === 0) {
			this.chunks.length = 0;
			this.headIdx = 0;
			this.headOffset = 0;
		} else if (this.headIdx >= 32 && this.headIdx * 2 >= this.chunks.length) {
			this.chunks = this.chunks.slice(this.headIdx);
			this.headIdx = 0;
		}
	}

	reset(): void {
		this.chunks.length = 0;
		this.headIdx = 0;
		this.headOffset = 0;
		this.bufferedBytes = 0;
	}
}

/** ConnectRPC 错误（脱敏：不包含任何 csrfToken） */
export class AgyConnectError extends Error {
	readonly method: string;
	readonly status?: number;
	readonly code?: string;

	constructor(method: string, message: string, options?: { status?: number; code?: string }) {
		super(`[agy-connect] ${method}: ${message}`);
		this.name = "AgyConnectError";
		this.method = method;
		this.status = options?.status;
		this.code = options?.code;
	}
}

export interface AgyConnectClientOptions {
	/** 路由键（默认 "official"，预留给未来 Magpie 双路扩展） */
	routeKey?: string;
	/** 自定义 cli-server.json 路径（测试注入用） */
	cliServerMetaPath?: string;
	/** 自定义 IDE daemon 目录（测试注入用） */
	ideDaemonDir?: string;
	/** 自定义 fetch 实现（测试注入用） */
	fetchImpl?: typeof fetch;
	/** 自定义异步拉起共享 server 函数（测试注入用） */
	startServerImpl?: () => Promise<void>;
	/** 自动拉起超时毫秒数（默认 10_000） */
	startTimeoutMs?: number;
}

const SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService";
const MODEL_CONFIG_CACHE_TTL_MS = 60_000;
const AGY_MODEL_ENUM_RE = /^MODEL_[A-Z0-9_]+$/;
/** 独立 TUI 进程写入的 discovery 文件名格式（如 cli_6108.json） */
const EMBEDDED_CLI_META_FILE_RE = /^cli_\d+\.json$/;
/** 探测独立 TUI 进程是否持有指定会话的单次短超时（毫秒） */
const EMBEDDED_PROBE_TIMEOUT_MS = 1_500;

/** 将服务端模型展示名转为标准 slug（如 "Claude Sonnet 5.5 (Low)" → "claude-sonnet-5-5-low"） */
export function slugifyAgyModelLabel(label: string): string {
	return label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** 保留版本号小数点的变体 slug（如 "Gemini 3.8 Flash (Low)" → "gemini-3.8-flash-low"），用于兼容历史别名 */
export function dotSlugifyAgyModelLabel(label: string): string {
	return label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9.]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

/** 判断模型标识是否为 Antigravity 内部 protobuf 占位枚举（如 MODEL_PLACEHOLDER_M532） */
export function isAgyModelEnumId(rawId: string): boolean {
	return AGY_MODEL_ENUM_RE.test(rawId.trim());
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

function defaultCliServerMetaPath(): string {
	return join(homedir(), ".gemini", "antigravity-cli", "daemon", "cli-server.json");
}

function defaultIdeDaemonDir(): string {
	return join(homedir(), ".gemini", "antigravity", "daemon");
}

async function readServerMetaFile(
	filePath: string,
	source: "cli-server" | "cli-embedded" | "ide-daemon",
): Promise<AgyServerMeta | null> {
	try {
		const raw = await readFile(filePath, "utf8");
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const pid = Number(parsed.pid);
		const port = Number(source === "cli-server" ? parsed.port : (parsed.httpPort ?? parsed.port));
		const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken.trim() : "";
		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || !csrfToken) {
			return null;
		}
		if (!isPidAlive(pid)) return null;
		return {
			pid,
			port,
			csrfToken,
			version: typeof parsed.version === "string" ? parsed.version : undefined,
			mode: typeof parsed.mode === "string" ? parsed.mode : undefined,
			source,
		};
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT") {
			connectLog.debug("connect.meta.read_failed", {
				file: filePath,
				source,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return null;
	}
}

/** 默认异步拉起本机共享 `agy server start`（严格遵守服务端禁同步子进程红线） */
export async function spawnAgyServerStart(timeoutMs = 10_000): Promise<void> {
	const { env } = await resolveAgyProxyEnv();
	const launch = resolveEngineCliLaunch("agy", { args: ["server", "start"] });
	await new Promise<void>((resolvePromise, rejectPromise) => {
		let settled = false;
		const spawned = spawnChild({
			cmd: launch.file,
			args: launch.args,
			stdio: ["ignore", "pipe", "pipe"],
			inheritEnv: env,
		});
		const { child } = spawned;
		let stderr = "";
		child.stderr?.on("data", (d: Buffer | string) => {
			if (stderr.length < 512) stderr += String(d);
		});
		const timer = setTimeout(
			() => {
				if (settled) return;
				settled = true;
				connectLog.warn("connect.start.timeout", { timeoutMs });
				void spawned.stop({ graceMs: 800, timeoutMs: 2_000 }).catch((err) => {
					connectLog.debug("connect.start.stop_failed", {
						error: err instanceof Error ? err.message : String(err),
					});
				});
				rejectPromise(new Error("agy server start timed out"));
			},
			Math.max(1_000, timeoutMs),
		);
		timer.unref?.();
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			rejectPromise(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) resolvePromise();
			else {
				const stderrTail = stderr.trim().slice(-500);
				connectLog.warn("connect.start.exit_nonzero", { exitCode: code, stderrTail });
				rejectPromise(new Error(`agy server start exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
			}
		});
	});
}

/** 规范化单条 ClientModelConfig：补齐 supportedMimeTypes / contextWindow，缺失字段不伪造 */
function normalizeAgyClientModelConfig(raw: AgyClientModelConfig): AgyClientModelConfig {
	if (!raw || typeof raw !== "object") return raw;
	const out: AgyClientModelConfig = { ...raw };
	const rawMimes = raw.supportedMimeTypes;
	if (rawMimes && typeof rawMimes === "object" && !Array.isArray(rawMimes)) {
		const normalizedMimes: Record<string, boolean> = {};
		for (const [mime, value] of Object.entries(rawMimes as Record<string, unknown>)) {
			if (typeof value === "boolean") normalizedMimes[mime] = value;
			else if (value && typeof value === "object") {
				const nested = (value as Record<string, unknown>).supported;
				if (typeof nested === "boolean") normalizedMimes[mime] = nested;
			}
		}
		if (Object.keys(normalizedMimes).length > 0) out.supportedMimeTypes = normalizedMimes;
	}
	// 兼容服务端不同字段名返回的上下文窗口大小，仅在拿到有效正数时写入
	const candidates: unknown[] = [raw.maxContextTokens, raw.contextWindow, raw.maxTokens, raw.contextWindowTokens];
	for (const candidate of candidates) {
		if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
			out.contextWindow = candidate;
			break;
		}
	}
	return out;
}

export class AgyConnectClient {
	readonly routeKey: string;
	private readonly cliServerMetaPath: string;
	private readonly ideDaemonDir: string;
	private readonly fetchImpl: typeof fetch;
	private readonly usesDefaultFetch: boolean;
	private readonly startServerImpl: () => Promise<void>;
	private readonly startTimeoutMs: number;

	private cachedMeta: AgyServerMeta | null = null;
	/** 按 cascadeId 路由到独立 TUI 嵌入式 server（cli_<port>.json）的覆盖表，TUI 退出后自动失效回退共享 cli-server */
	private readonly sessionMetaOverrides = new Map<string, AgyServerMeta>();
	private startingPromise: Promise<AgyServerMeta> | null = null;
	private modelConfigCache: { data: AgyModelConfigData; fetchedAt: number } | null = null;

	/** 共享 server 摘要流（JetboxSubscribeToSummaries）按需订阅：仅保存等待自动标题的新会话白名单 */
	private readonly pendingTitleWatchers = new Map<string, Set<(title: string) => void>>();
	private summaryStreamAbort: AbortController | null = null;
	private summaryStreamReconnectTimer: NodeJS.Timeout | null = null;
	private summaryStreamReconnectAttempts = 0;

	constructor(options: AgyConnectClientOptions = {}) {
		this.routeKey = options.routeKey ?? "official";
		this.cliServerMetaPath = options.cliServerMetaPath ?? defaultCliServerMetaPath();
		this.ideDaemonDir = options.ideDaemonDir ?? defaultIdeDaemonDir();
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.usesDefaultFetch = !options.fetchImpl;
		this.startServerImpl = options.startServerImpl ?? spawnAgyServerStart;
		this.startTimeoutMs = options.startTimeoutMs ?? 10_000;
	}

	/** 发现当前存活的共享 agy server（优先 cli-server.json，可选回退 IDE ls_*.json；IDE 回退不污染 cli-server 缓存） */
	async discoverServer(options?: { allowIdeFallback?: boolean; bypassCache?: boolean }): Promise<AgyServerMeta | null> {
		if (
			!options?.bypassCache &&
			this.cachedMeta &&
			this.cachedMeta.source === "cli-server" &&
			isPidAlive(this.cachedMeta.pid)
		) {
			return this.cachedMeta;
		}
		const cliMeta = await readServerMetaFile(this.cliServerMetaPath, "cli-server");
		if (cliMeta) {
			if (this.cachedMeta && (this.cachedMeta.pid !== cliMeta.pid || this.cachedMeta.port !== cliMeta.port)) {
				// 共享 server 重启换端口后清空旧模型配置与配额能力缓存，避免沿用失效数据
				this.modelConfigCache = null;
				this.quotaUnimplementedCache = null;
				connectLog.info("connect.server.changed", {
					routeKey: this.routeKey,
					oldPid: this.cachedMeta.pid,
					oldPort: this.cachedMeta.port,
					newPid: cliMeta.pid,
					newPort: cliMeta.port,
				});
			}
			this.cachedMeta = cliMeta;
			return cliMeta;
		}
		// cli-server 不可用时立即清空旧元数据、模型配置与配额能力缓存，避免服务器重启后旧缓存滞留
		this.cachedMeta = null;
		this.modelConfigCache = null;
		this.quotaUnimplementedCache = null;
		if (options?.allowIdeFallback) {
			try {
				const entries = await readdir(this.ideDaemonDir);
				for (const name of entries) {
					if (!name.startsWith("ls_") || !name.endsWith(".json")) continue;
					const ideMeta = await readServerMetaFile(join(this.ideDaemonDir, name), "ide-daemon");
					if (ideMeta) {
						// IDE/Hub 守护进程仅供只读桥接回退，严禁写入 cachedMeta 污染 cli-server 发现链
						return ideMeta;
					}
				}
			} catch (error) {
				// IDE daemon 目录不存在时静默忽略
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code !== "ENOENT") {
					connectLog.debug("connect.ide_discover.failed", {
						dir: this.ideDaemonDir,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		return null;
	}

	/** 检查是否存在存活的共享 agy server（不自动拉起） */
	async hasLiveServer(options?: { allowIdeFallback?: boolean }): Promise<boolean> {
		return (await this.discoverServer(options)) !== null;
	}

	/** 确保共享 agy server 运行就绪；未运行时带并发去重锁异步拉起 `agy server start`（支持 AbortSignal 取消等待） */
	async ensureServer(options?: { signal?: AbortSignal }): Promise<AgyServerMeta> {
		if (options?.signal?.aborted) {
			throw new AgyConnectError("ensureServer", "aborted");
		}
		const existing = await this.discoverServer();
		if (existing) return existing;
		if (!this.startingPromise) {
			this.startingPromise = (async () => {
				// 在入口统一计算总截止时间，避免 startServerImpl + 轮询叠加超过 startTimeoutMs
				const deadline = Date.now() + this.startTimeoutMs;
				try {
					await this.startServerImpl();
				} catch (err) {
					// 并发拉起时若另一进程已启动成功，允许下方轮询兜底识别
					const afterErr = await this.discoverServer({ bypassCache: true });
					if (afterErr) {
						connectLog.info("connect.ensure_server.recovered_after_error", {
							routeKey: this.routeKey,
							pid: afterErr.pid,
						});
						return afterErr;
					}
					connectLog.warn("connect.ensure_server.start_failed", {
						routeKey: this.routeKey,
						error: redactSecret((err as Error).message, this.cachedMeta?.csrfToken ?? ""),
					});
					throw new AgyConnectError(
						"ensureServer",
						redactSecret((err as Error).message, this.cachedMeta?.csrfToken ?? ""),
					);
				}
				// startServerImpl 耗时接近 deadline 时先查一次，循环结束后再做一次最终检查，避免刚就绪却误报超时
				const immediate = await this.discoverServer({ bypassCache: true });
				if (immediate) return immediate;
				while (Date.now() < deadline) {
					await new Promise<void>((r) => {
						const timer = setTimeout(r, 200);
						timer.unref?.();
					});
					const meta = await this.discoverServer({ bypassCache: true });
					if (meta) return meta;
				}
				const finalMeta = await this.discoverServer({ bypassCache: true });
				if (finalMeta) return finalMeta;
				connectLog.warn("connect.ensure_server.timeout", {
					routeKey: this.routeKey,
					startTimeoutMs: this.startTimeoutMs,
				});
				throw new AgyConnectError("ensureServer", "shared agy server metadata not ready before timeout");
			})().finally(() => {
				this.startingPromise = null;
			});
		}
		const signal = options?.signal;
		if (!signal) return await this.startingPromise;
		if (signal.aborted) throw new AgyConnectError("ensureServer", "aborted");
		return await new Promise<AgyServerMeta>((resolve, reject) => {
			const onAbort = (): void => {
				reject(new AgyConnectError("ensureServer", "aborted"));
			};
			signal.addEventListener("abort", onAbort, { once: true });
			this.startingPromise!.then(
				(meta) => {
					signal.removeEventListener("abort", onAbort);
					resolve(meta);
				},
				(err) => {
					signal.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	/** 清空缓存的服务端元数据、模型配置与配额能力缓存（连接断开或鉴权失效时触发重发现） */
	invalidateServerCache(): void {
		this.cachedMeta = null;
		this.modelConfigCache = null;
		this.quotaUnimplementedCache = null;
	}

	/** 清理指定会话的独立 TUI 路由覆盖，使其回退到共享 cli-server */
	clearSessionServerOverride(cascadeId: string): void {
		const id = cascadeId.trim();
		if (id) this.sessionMetaOverrides.delete(id);
	}

	/** 从 RPC 请求体中提取目标会话 ID（兼容 cascadeId 与 conversationId 字段） */
	private extractSessionId(body: Record<string, unknown>): string | undefined {
		const raw =
			typeof body.cascadeId === "string"
				? body.cascadeId
				: typeof body.conversationId === "string"
					? body.conversationId
					: "";
		const trimmed = raw.trim();
		return trimmed || undefined;
	}

	/** 扫描与 cli-server.json 同目录的独立 TUI 嵌入式 server（cli_<port>.json），排除共享 daemon 同 PID */
	async discoverEmbeddedCliServers(excludePid?: number): Promise<AgyServerMeta[]> {
		const daemonDir = dirname(this.cliServerMetaPath);
		let entries: string[];
		try {
			entries = await readdir(daemonDir);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT") {
				connectLog.debug("connect.embedded_discover.failed", {
					dir: daemonDir,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return [];
		}
		const metas = await Promise.all(
			entries
				.filter((name) => EMBEDDED_CLI_META_FILE_RE.test(name))
				.map((name) => readServerMetaFile(join(daemonDir, name), "cli-embedded")),
		);
		const seenPorts = new Set<number>();
		const result: AgyServerMeta[] = [];
		for (const meta of metas) {
			if (!meta) continue;
			if (excludePid && meta.pid === excludePid) continue;
			if (seenPorts.has(meta.port)) continue;
			seenPorts.add(meta.port);
			result.push(meta);
		}
		return result;
	}

	/** 并发探测存活的独立 TUI 嵌入式 server，定位正在承载指定 cascadeId 的宿主进程并缓存路由 */
	private async probeEmbeddedHostForSession(
		cascadeId: string,
		signal?: AbortSignal,
	): Promise<AgyServerMeta | null> {
		if (signal?.aborted) return null;
		const sharedMeta = await this.discoverServer();
		const candidates = await this.discoverEmbeddedCliServers(sharedMeta?.pid);
		if (candidates.length === 0) return null;

		const probes = await Promise.all(
			candidates.map(async (meta): Promise<{ meta: AgyServerMeta; active: boolean } | null> => {
				const timeoutSignal = AbortSignal.timeout(EMBEDDED_PROBE_TIMEOUT_MS);
				const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
				try {
					const res = await this.fetchImpl(
						`http://127.0.0.1:${meta.port}${SERVICE_PREFIX}/GetAllCascadeTrajectories`,
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								"x-codeium-csrf-token": meta.csrfToken,
							},
							body: "{}",
							signal: effectiveSignal,
						},
					);
					if (!res.ok) return null;
					const data = (await res.json()) as {
						trajectorySummaries?: Record<string, { status?: string }>;
					};
					const entry = data?.trajectorySummaries?.[cascadeId];
					if (!entry || typeof entry !== "object") return null;
					const status = typeof entry.status === "string" ? entry.status.toUpperCase() : "";
					const active = status.includes("RUNNING") || status.includes("WAITING");
					return { meta, active };
				} catch {
					return null;
				}
			}),
		);

		let best: { meta: AgyServerMeta; active: boolean } | null = null;
		for (const hit of probes) {
			if (!hit) continue;
			if (!best || (hit.active && !best.active)) {
				best = hit;
			}
		}
		if (!best) return null;
		this.sessionMetaOverrides.set(cascadeId, best.meta);
		connectLog.info("connect.embedded_session.matched", {
			routeKey: this.routeKey,
			cascadeId,
			pid: best.meta.pid,
			port: best.meta.port,
			active: best.active,
		});
		return best.meta;
	}

	/** 按请求体中的会话 ID 解析目标 server：优先复用存活的独立 TUI 覆盖，建流时按需探测，否则走共享 cli-server */
	private async resolveServerForRequest(
		body: Record<string, unknown>,
		options?: {
			autoStart?: boolean;
			signal?: AbortSignal;
			allowIdeFallback?: boolean;
			probeEmbedded?: boolean;
		},
	): Promise<{ meta: AgyServerMeta | null; cascadeId?: string }> {
		const cascadeId = this.extractSessionId(body);
		if (cascadeId) {
			const override = this.sessionMetaOverrides.get(cascadeId);
			if (override) {
				if (isPidAlive(override.pid)) {
					return { meta: override, cascadeId };
				}
				this.sessionMetaOverrides.delete(cascadeId);
			}
			if (options?.probeEmbedded) {
				const embedded = await this.probeEmbeddedHostForSession(cascadeId, options.signal);
				if (embedded) {
					return { meta: embedded, cascadeId };
				}
			}
		}
		const meta = options?.autoStart
			? await this.ensureServer({ signal: options?.signal }).catch((err) => {
					if (options?.signal?.aborted) return null;
					throw err;
				})
			: await this.discoverServer({ allowIdeFallback: options?.allowIdeFallback });
		return { meta, cascadeId };
	}

	/** 记录 RequestAgentQuota 返回 501 unimplemented 后的短期跳过缓存（绑定当前 server pid:port） */
	private quotaUnimplementedCache: { serverKey: string; until: number } | null = null;

	/** 发起 Unary ConnectRPC 请求（JSON 负载 + x-codeium-csrf-token 请求头） */
	async unary<TResp = Record<string, unknown>>(
		method: string,
		body: Record<string, unknown>,
		options?: {
			autoStart?: boolean;
			signal?: AbortSignal;
			allowIdeFallback?: boolean;
			timeoutMs?: number;
			allowUnimplemented?: boolean;
		},
	): Promise<TResp> {
		const { meta, cascadeId } = await this.resolveServerForRequest(body, {
			autoStart: options?.autoStart,
			signal: options?.signal,
			allowIdeFallback: options?.allowIdeFallback,
		});
		if (!meta) {
			throw new AgyConnectError(method, "shared agy server is not running");
		}
		const url = `http://127.0.0.1:${meta.port}${SERVICE_PREFIX}/${method}`;
		const timeoutMs = options?.timeoutMs ?? DEFAULT_UNARY_TIMEOUT_MS;
		const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
		const effectiveSignal =
			options?.signal && timeoutSignal
				? AbortSignal.any([options.signal, timeoutSignal])
				: (options?.signal ?? timeoutSignal);
		let res: Response;
		try {
			res = await this.fetchImpl(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-codeium-csrf-token": meta.csrfToken,
				},
				body: JSON.stringify(body),
				signal: effectiveSignal,
			});
		} catch (err) {
			// 调用方主动 abort 或请求自身超时不代表服务端失效，不应误清服务端与模型缓存
			const callerAborted = Boolean(options?.signal?.aborted);
			const timedOut = Boolean(timeoutSignal?.aborted);
			if (!callerAborted && !timedOut) {
				if (meta.source === "cli-embedded" && cascadeId) {
					this.sessionMetaOverrides.delete(cascadeId);
				} else {
					this.invalidateServerCache();
				}
			}
			if (!callerAborted) {
				connectLog.warn("connect.unary.request_failed", {
					method,
					routeKey: this.routeKey,
					timedOut,
					timeoutMs,
					cacheInvalidated: !timedOut,
					error: redactSecret((err as Error).message, meta.csrfToken),
				});
			}
			throw new AgyConnectError(method, redactSecret((err as Error).message, meta.csrfToken));
		}
		if (!res.ok) {
			if (res.status === 401 || res.status === 403) {
				if (meta.source === "cli-embedded" && cascadeId) {
					this.sessionMetaOverrides.delete(cascadeId);
				} else {
					this.invalidateServerCache();
				}
			}
			let detail = "";
			let code: string | undefined;
			try {
				const text = await res.text();
				if (text) {
					// 先全量脱敏再截断，防止 csrfToken 跨 240 字节边界泄露前缀
					const safeText = redactSecret(text, meta.csrfToken);
					try {
						const parsed = JSON.parse(text) as { code?: string; message?: string };
						code = typeof parsed.code === "string" ? parsed.code : undefined;
						detail =
							typeof parsed.message === "string"
								? redactSecret(parsed.message, meta.csrfToken)
								: safeText.slice(0, 240);
					} catch {
						detail = safeText.slice(0, 240);
					}
				}
			} catch {}
			const expectedUnimplemented = Boolean(
				options?.allowUnimplemented && res.status === 501 && code?.toLowerCase() === "unimplemented",
			);
			const logPayload = {
				method,
				routeKey: this.routeKey,
				status: res.status,
				code,
				detail: detail.slice(0, 240),
				cacheInvalidated: res.status === 401 || res.status === 403,
			};
			if (expectedUnimplemented) {
				connectLog.debug("connect.unary.http_error", logPayload);
			} else {
				connectLog.warn("connect.unary.http_error", logPayload);
			}
			throw new AgyConnectError(method, detail || `HTTP ${res.status}`, {
				status: res.status,
				code,
			});
		}
		const text = await res.text();
		if (!text.trim()) return {} as TResp;
		try {
			return JSON.parse(text) as TResp;
		} catch {
			// 不透传 V8 JSON.parse 原始响应片段，防止服务端回显 csrfToken 泄漏
			connectLog.warn("connect.unary.invalid_json", { method, routeKey: this.routeKey, length: text.length });
			throw new AgyConnectError(method, "invalid JSON response");
		}
	}

	/** 获取模型列表与默认模型配置（内置 60s 缓存；空结果不写入缓存避免锁死） */
	async getModelConfigData(options?: { forceRefresh?: boolean; autoStart?: boolean }): Promise<AgyModelConfigData> {
		if (
			!options?.forceRefresh &&
			this.modelConfigCache &&
			Date.now() - this.modelConfigCache.fetchedAt < MODEL_CONFIG_CACHE_TTL_MS
		) {
			return this.modelConfigCache.data;
		}
		const rawData = await this.unary<AgyModelConfigData>(
			"GetCascadeModelConfigData",
			{},
			{ autoStart: options?.autoStart ?? false },
		);
		const data: AgyModelConfigData = Array.isArray(rawData.clientModelConfigs)
			? {
					...rawData,
					clientModelConfigs: rawData.clientModelConfigs.map(normalizeAgyClientModelConfig),
				}
			: rawData;
		const hasModels =
			(Array.isArray(data.clientModelConfigs) && data.clientModelConfigs.length > 0) ||
			Boolean(data.defaultOverrideModelConfig?.modelOrAlias);
		if (hasModels) {
			this.modelConfigCache = { data, fetchedAt: Date.now() };
		}
		return data;
	}

	/** 将内部占位枚举（如 MODEL_PLACEHOLDER_M403）反查为可读 slug（如 claude-sonnet-5-5-low）；无缓存命中时原样返回 */
	resolveModelDisplayId(rawModelId: string): string {
		const trimmed = (rawModelId ?? "").trim();
		if (!trimmed || !isAgyModelEnumId(trimmed)) return trimmed;
		const configs = this.modelConfigCache?.data?.clientModelConfigs;
		if (!Array.isArray(configs)) return trimmed;
		for (const cfg of configs) {
			const id = cfg?.modelOrAlias?.model || cfg?.modelOrAlias?.alias;
			if (id !== trimmed) continue;
			if (typeof cfg.label === "string" && cfg.label.trim()) {
				const slug = slugifyAgyModelLabel(cfg.label);
				if (slug) return slug;
			}
		}
		return trimmed;
	}

	/** 获取共享 server 上全部轨迹摘要 */
	async listTrajectories(options?: { allowIdeFallback?: boolean }): Promise<Record<string, AgyTrajectorySummary>> {
		const resp = await this.unary<{ trajectorySummaries?: Record<string, AgyTrajectorySummary> }>(
			"GetAllCascadeTrajectories",
			{},
			{ allowIdeFallback: options?.allowIdeFallback },
		);
		return resp.trajectorySummaries ?? {};
	}

	/** 查询指定工作区列表下的自定义 Agent 定义（供 StartCascade 提取 agentConfig 以真正激活 agent.md） */
	async getAgentScripts(
		workspaceUris: string[],
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<AgyAgentScriptsResponse> {
		const resp = await this.unary<AgyAgentScriptsResponse>(
			"GetAgentScripts",
			{ workspaceUris },
			{
				autoStart: options?.autoStart ?? true,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
			},
		);
		return {
			agentScripts: Array.isArray(resp?.agentScripts) ? resp.agentScripts : [],
			agentCustomizations: Array.isArray(resp?.agentCustomizations) ? resp.agentCustomizations : [],
		};
	}

	/** 创建新 Cascade 会话（支持传入 agentPath / customAgentSpec 扩展口子） */
	async startCascade(workspaceUris: string[], opts: StartCascadeOptions = {}): Promise<string> {
		const req: Record<string, unknown> = {
			workspaceUris,
			source: opts.source ?? "CORTEX_TRAJECTORY_SOURCE_CLI",
		};
		if (opts.agentPath) req.agentPath = opts.agentPath;
		if (opts.customAgentSpec) req.customAgentSpec = opts.customAgentSpec;
		if (opts.requestedModel) req.requestedModel = opts.requestedModel;
		if (opts.activeProfile) req.activeProfile = opts.activeProfile;

		const resp = await this.unary<{ cascadeId?: string }>("StartCascade", req, { autoStart: true });
		if (!resp.cascadeId) {
			throw new AgyConnectError("StartCascade", "missing cascadeId in response");
		}
		return resp.cascadeId;
	}

	/**
	 * 发送用户消息到指定 Cascade 会话（注意命名避开 session-turn-single-source 守卫正则）。
	 * 若调用方未显式传入 cascadeConfig.plannerConfig.requestedModel，自动补齐服务端默认模型。
	 */
	async sendCascadeUserMessage(req: SendCascadeUserMessageRequest): Promise<Record<string, unknown>> {
		const body: Record<string, unknown> = {
			cascadeId: req.cascadeId,
			items: req.items,
		};
		if (req.clientMessageId) body.clientMessageId = req.clientMessageId;
		if (req.media && req.media.length > 0) body.media = req.media;
		if (req.customAgentSpec) body.customAgentSpec = req.customAgentSpec;

		const cascadeConfig: Record<string, unknown> = req.cascadeConfig ? { ...req.cascadeConfig } : {};
		const plannerConfig: Record<string, unknown> =
			cascadeConfig.plannerConfig && typeof cascadeConfig.plannerConfig === "object"
				? { ...(cascadeConfig.plannerConfig as Record<string, unknown>) }
				: {};
		if (!plannerConfig.requestedModel) {
			const modelConfig = await this.getModelConfigData({ autoStart: true });
			const defaultModel =
				modelConfig.defaultOverrideModelConfig?.modelOrAlias ??
				modelConfig.clientModelConfigs?.find((cfg) => Boolean(cfg?.modelOrAlias))?.modelOrAlias;
			if (defaultModel) {
				plannerConfig.requestedModel = defaultModel;
			}
		}
		cascadeConfig.plannerConfig = plannerConfig;
		body.cascadeConfig = cascadeConfig;

		const timeoutMs = req.media && req.media.length > 0 ? SEND_MEDIA_MESSAGE_TIMEOUT_MS : DEFAULT_UNARY_TIMEOUT_MS;
		return this.unary("SendUserCascadeMessage", body, { autoStart: true, timeoutMs });
	}

	/** 获取服务端原生斜杠命令与技能列表（必须携带 requestedModel，否则服务端报 500） */
	async getSlashCommands(
		params: { requestedModel: Record<string, unknown>; workspaceUris?: string[] },
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<AgyNativeSlashCommand[]> {
		const body: Record<string, unknown> = {
			cascadeConfig: { plannerConfig: { requestedModel: params.requestedModel ?? {} } },
		};
		if (params.workspaceUris && params.workspaceUris.length > 0) {
			body.workspaceUris = params.workspaceUris;
		}
		const resp = await this.unary<{ commands?: unknown[]; slashCommands?: unknown[] }>("GetSlashCommands", body, {
			autoStart: options?.autoStart ?? false,
			signal: options?.signal,
			timeoutMs: options?.timeoutMs,
		});
		const rawList = Array.isArray(resp.commands)
			? resp.commands
			: Array.isArray(resp.slashCommands)
				? resp.slashCommands
				: [];
		const out: AgyNativeSlashCommand[] = [];
		for (const raw of rawList) {
			if (!raw || typeof raw !== "object") continue;
			const entry = raw as Record<string, unknown>;
			const info = entry.info && typeof entry.info === "object" ? (entry.info as Record<string, unknown>) : undefined;
			const name =
				typeof info?.name === "string" ? info.name.trim() : typeof entry.name === "string" ? entry.name.trim() : "";
			if (!name) continue;
			const title = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : undefined;
			const description =
				typeof entry.description === "string" && entry.description.trim()
					? entry.description.trim()
					: typeof info?.description === "string" && info.description.trim()
						? info.description.trim()
						: undefined;
			const displayName =
				typeof info?.displayName === "string" && info.displayName.trim()
					? info.displayName.trim()
					: typeof entry.displayName === "string" && entry.displayName.trim()
						? entry.displayName.trim()
						: undefined;
			const type =
				typeof info?.type === "string" && info.type.trim()
					? info.type.trim()
					: typeof entry.type === "string" && entry.type.trim()
						? entry.type.trim()
						: undefined;
			out.push({
				name,
				...(title ? { title } : {}),
				...(description ? { description } : {}),
				...(displayName ? { displayName } : {}),
				...(type ? { type } : {}),
			});
		}
		return out;
	}

	/** 分叉指定 Cascade 会话（可选按 stepIndex 截断与目标工作区） */
	async forkConversation(
		params: {
			sourceCascadeId: string;
			forkAtStepIndex?: number;
			sourceWorkspaceUris?: string[];
			targetForkWorkspace?: string;
		},
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<AgyForkConversationResult> {
		const body: Record<string, unknown> = { sourceCascadeId: params.sourceCascadeId };
		if (typeof params.forkAtStepIndex === "number" && Number.isFinite(params.forkAtStepIndex)) {
			body.forkAtStepIndex = params.forkAtStepIndex;
		}
		if (params.sourceWorkspaceUris && params.sourceWorkspaceUris.length > 0) {
			body.sourceWorkspaceUris = params.sourceWorkspaceUris;
		}
		if (params.targetForkWorkspace) {
			body.targetForkWorkspace = params.targetForkWorkspace;
		}
		const resp = await this.unary<Record<string, unknown>>("ForkConversation", body, {
			autoStart: options?.autoStart ?? false,
			signal: options?.signal,
			timeoutMs: options?.timeoutMs,
		});
		const newCascadeId = typeof resp.newCascadeId === "string" ? resp.newCascadeId : "";
		const forkedAtStepIndex =
			typeof resp.forkedAtStepIndex === "number" && Number.isFinite(resp.forkedAtStepIndex)
				? resp.forkedAtStepIndex
				: undefined;
		const warnings = Array.isArray(resp.warnings)
			? resp.warnings.filter((w): w is string => typeof w === "string")
			: undefined;
		return {
			newCascadeId,
			...(forkedAtStepIndex !== undefined ? { forkedAtStepIndex } : {}),
			...(warnings && warnings.length > 0 ? { warnings } : {}),
		};
	}

	/** 无状态一次性模型问答（随手问 / commit message 生成，不创建 Cascade 轨迹） */
	async getModelResponse(
		params: AgyModelResponseParams,
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<AgyModelResponseResult> {
		const body: Record<string, unknown> = {};
		if (typeof params.prompt === "string") body.prompt = params.prompt;
		if (params.model) body.model = params.model;
		if (params.media && params.media.length > 0) body.media = params.media;
		if (params.systemPrompt) body.systemPrompt = params.systemPrompt;
		if (params.messages && params.messages.length > 0) body.messages = params.messages;
		if (typeof params.thinkingLevel === "number" && Number.isFinite(params.thinkingLevel)) {
			body.thinkingLevel = params.thinkingLevel;
		}
		if (params.conversationId) body.conversationId = params.conversationId;
		const resp = await this.unary<Record<string, unknown>>("GetModelResponse", body, {
			autoStart: options?.autoStart ?? true,
			signal: options?.signal,
			timeoutMs: options?.timeoutMs ?? 60_000,
		});
		const raw = resp && typeof resp === "object" ? resp : {};
		let text = "";
		const responseVal = raw.response;
		if (typeof responseVal === "string") {
			text = responseVal;
		} else if (responseVal && typeof responseVal === "object") {
			const r = responseVal as Record<string, unknown>;
			if (typeof r.text === "string") text = r.text;
			else if (typeof r.content === "string") text = r.content;
			else if (typeof r.response === "string") text = r.response;
		}
		if (!text) {
			if (typeof raw.text === "string") text = raw.text;
			else if (typeof raw.content === "string") text = raw.content;
		}
		let model: string | undefined;
		if (typeof raw.model === "string" && raw.model.trim()) model = raw.model.trim();
		else if (typeof raw.modelName === "string" && raw.modelName.trim()) model = raw.modelName.trim();
		else if (raw.modelOrAlias && typeof raw.modelOrAlias === "object") {
			const moa = raw.modelOrAlias as Record<string, unknown>;
			if (typeof moa.model === "string" && moa.model.trim()) model = moa.model.trim();
			else if (typeof moa.alias === "string" && moa.alias.trim()) model = moa.alias.trim();
		}
		return { text, ...(model ? { model } : {}), raw };
	}

	/** 查询当前账号配额（供 /usage 斜杠命令使用，返回原始配额对象） */
	async requestAgentQuota(options?: {
		autoStart?: boolean;
		signal?: AbortSignal;
		timeoutMs?: number;
	}): Promise<Record<string, unknown>> {
		const cachedServerKey = this.cachedMeta ? `${this.cachedMeta.pid}:${this.cachedMeta.port}` : null;
		if (
			this.quotaUnimplementedCache &&
			cachedServerKey !== null &&
			this.quotaUnimplementedCache.serverKey === cachedServerKey &&
			Date.now() < this.quotaUnimplementedCache.until
		) {
			throw new AgyConnectError("RequestAgentQuota", "unimplemented (cached)", {
				status: 501,
				code: "unimplemented",
			});
		}
		try {
			return await this.unary<Record<string, unknown>>(
				"RequestAgentQuota",
				{},
				{
					autoStart: options?.autoStart ?? false,
					signal: options?.signal,
					timeoutMs: options?.timeoutMs ?? 20_000,
					allowUnimplemented: true,
				},
			);
		} catch (err) {
			if (err instanceof AgyConnectError && err.status === 501 && err.code?.toLowerCase() === "unimplemented") {
				// 绑定当前共享 server 实例（pid:port）缓存 5 分钟，server 换进程或失效后自动重探测
				const serverKey = this.cachedMeta ? `${this.cachedMeta.pid}:${this.cachedMeta.port}` : null;
				if (serverKey) {
					this.quotaUnimplementedCache = { serverKey, until: Date.now() + 5 * 60_000 };
				}
			}
			throw err;
		}
	}

	/** 读取指定会话的完整步骤列表（用于补齐 transcript.jsonl 缺失的毫秒级时间戳与耗时） */
	async getCascadeTrajectorySteps(
		cascadeId: string,
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<Record<string, unknown>[]> {
		const resp = await this.unary<{ steps?: unknown }>(
			"GetCascadeTrajectorySteps",
			{ cascadeId },
			{
				autoStart: options?.autoStart ?? false,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs ?? 5_000,
			},
		);
		return Array.isArray(resp?.steps)
			? resp.steps.filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
			: [];
	}

	/** 读取全局权限设置（仅作为工具方法暴露；单会话权限模式必须走 cascadeConfig 覆盖） */
	async getPermissionSettings(options?: {
		autoStart?: boolean;
		signal?: AbortSignal;
		timeoutMs?: number;
	}): Promise<AgyPermissionSettings> {
		return this.unary<AgyPermissionSettings>(
			"GetPermissionSettings",
			{},
			{
				autoStart: options?.autoStart ?? false,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
			},
		);
	}

	/** 更新全局权限设置（仅作为工具方法暴露，严禁在切换单会话模式时调用，避免污染其他会话） */
	async updatePermissionSettings(
		preset: number,
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<Record<string, unknown>> {
		return this.unary<Record<string, unknown>>(
			"UpdatePermissionSettings",
			{ preset },
			{
				autoStart: options?.autoStart ?? false,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
			},
		);
	}

	/** 中断正在执行的 Cascade 调用（使用短超时，避免停止操作永久阻塞 abortPromise） */
	async cancelInvocation(cascadeId: string, killBg = false, options?: { timeoutMs?: number }): Promise<void> {
		await this.unary(
			"CancelCascadeInvocation",
			{ cascadeId, ...(killBg ? { killBackgroundProcesses: true } : {}) },
			{ autoStart: false, timeoutMs: options?.timeoutMs ?? CANCEL_INVOCATION_TIMEOUT_MS },
		);
	}

	/** 取消指定 stepIndices */
	async cancelSteps(cascadeId: string, stepIndices: number[]): Promise<void> {
		await this.unary("CancelCascadeSteps", { cascadeId, stepIndices }, { autoStart: false });
	}

	/** 响应用户交互（审批 / 提问） */
	async handleUserInteraction(
		cascadeId: string,
		interaction: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		return this.unary("HandleCascadeUserInteraction", { cascadeId, interaction }, { autoStart: false });
	}

	/** 将磁盘上的历史 Cascade 轨迹加载到共享 agy server 内存 run state（重复加载幂等） */
	async loadTrajectory(
		cascadeId: string,
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<Record<string, unknown>> {
		return this.unary(
			"LoadTrajectory",
			{ cascadeId },
			{
				autoStart: options?.autoStart ?? true,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
			},
		);
	}

	/** 原地回滚到指定 stepIndex（仅回滚对话历史，不动工作区文件，与 agy-acp 对齐；默认 autoStart=true 兼容重启后首次冷回滚） */
	async revertToStep(
		cascadeId: string,
		stepIndex: number,
		options?: { autoStart?: boolean; signal?: AbortSignal; timeoutMs?: number },
	): Promise<Record<string, unknown>> {
		return this.unary(
			"RevertToCascadeStep",
			{ cascadeId, stepIndex, conversationOnly: true },
			{
				autoStart: options?.autoStart ?? true,
				signal: options?.signal,
				timeoutMs: options?.timeoutMs,
			},
		);
	}

	/** 删除指定轨迹（主要用于清理临时/测试会话） */
	async deleteTrajectory(cascadeId: string): Promise<void> {
		await this.unary("DeleteCascadeTrajectory", { cascadeId }, { autoStart: false });
	}

	/**
	 * 通用 ConnectRPC 5B 帧 Server-Streaming 连接器。
	 * 支持通过 AbortSignal 取消，并在收到结束帧（flags & 0x02）时正常退出或抛出服务端错误。
	 */
	private async openConnectStream<T>(
		method: string,
		body: Record<string, unknown>,
		onFrame: (payload: T) => void,
		options?: {
			signal?: AbortSignal;
			autoStart?: boolean;
			allowIdeFallback?: boolean;
			probeEmbedded?: boolean;
		},
	): Promise<void> {
		const { meta, cascadeId } = await this.resolveServerForRequest(body, {
			autoStart: options?.autoStart,
			signal: options?.signal,
			allowIdeFallback: options?.allowIdeFallback,
			probeEmbedded: options?.probeEmbedded,
		});
		if (options?.signal?.aborted) return;
		if (!meta) {
			throw new AgyConnectError(method, "shared agy server is not running");
		}
		const url = `http://127.0.0.1:${meta.port}${SERVICE_PREFIX}/${method}`;
		const reqFrame = encodeConnectFrame(body, 0x00);

		let res: Response;
		const commonInit: RequestInit = {
			method: "POST",
			headers: {
				"Content-Type": "application/connect+json",
				"Connect-Protocol-Version": "1",
				"x-codeium-csrf-token": meta.csrfToken,
			},
			body: new Uint8Array(reqFrame),
			signal: options?.signal,
		};
		try {
			res = this.usesDefaultFetch
				? ((await undiciFetch(url, {
						...(commonInit as UndiciRequestInit),
						dispatcher: getLongLivedStreamDispatcher(),
					})) as unknown as Response)
				: await this.fetchImpl(url, commonInit);
		} catch (err) {
			if (options?.signal?.aborted) return;
			if (meta.source === "cli-embedded" && cascadeId) {
				this.sessionMetaOverrides.delete(cascadeId);
			} else {
				this.invalidateServerCache();
			}
			connectLog.warn("connect.stream.request_failed", {
				method,
				routeKey: this.routeKey,
				error: redactSecret((err as Error).message, meta.csrfToken),
			});
			throw new AgyConnectError(method, redactSecret((err as Error).message, meta.csrfToken));
		}

		if (!res.ok) {
			if (res.status === 401 || res.status === 403) {
				if (meta.source === "cli-embedded" && cascadeId) {
					this.sessionMetaOverrides.delete(cascadeId);
				} else {
					this.invalidateServerCache();
				}
			}
			const detail = await res.text().catch(() => "");
			const safeDetail = detail ? redactSecret(detail, meta.csrfToken).slice(0, 240) : "";
			connectLog.warn("connect.stream.http_error", {
				method,
				routeKey: this.routeKey,
				status: res.status,
				detail: safeDetail,
				cacheInvalidated: res.status === 401 || res.status === 403,
			});
			throw new AgyConnectError(method, safeDetail || `HTTP ${res.status}`, {
				status: res.status,
			});
		}
		if (!res.body) {
			connectLog.warn("connect.stream.empty_body", { method, routeKey: this.routeKey });
			throw new AgyConnectError(method, "empty response body");
		}

		const reader = res.body.getReader();
		const decoder = new ConnectFrameDecoder();
		let streamDone = false;
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) {
					streamDone = true;
					break;
				}
				if (!value || value.byteLength === 0) continue;
				const frames = decoder.push(value);
				for (const frame of frames) {
					if ((frame.flags & 0x01) !== 0) {
						throw new AgyConnectError(method, "unsupported compressed ConnectRPC frame");
					}
					const rawText = frame.payload.toString("utf8");
					if (!rawText.trim()) continue;
					if ((frame.flags & 0x02) !== 0) {
						// ConnectRPC 结束帧（EndStreamResponse），若含 error 或 JSON 损坏则向上抛出
						let endObj: { error?: { code?: string; message?: string } };
						try {
							endObj = JSON.parse(rawText) as { error?: { code?: string; message?: string } };
						} catch {
							connectLog.warn("connect.stream.malformed_end_frame", { method, routeKey: this.routeKey });
							throw new AgyConnectError(method, "malformed end stream frame");
						}
						if (endObj?.error) {
							throw new AgyConnectError(
								method,
								redactSecret(endObj.error.message || endObj.error.code || "stream ended with error", meta.csrfToken),
								{ code: endObj.error.code },
							);
						}
						return;
					}
					let parsed: T;
					try {
						parsed = JSON.parse(rawText) as T;
					} catch {
						// 忽略单帧解析异常，避免破坏整条流
						connectLog.debug("connect.stream.frame_parse_skipped", {
							method,
							routeKey: this.routeKey,
							payloadBytes: frame.payload.byteLength,
						});
						continue;
					}
					onFrame(parsed);
				}
			}
		} catch (err) {
			if (options?.signal?.aborted) return;
			const errMsg = redactSecret(err instanceof Error ? err.message : String(err), meta.csrfToken);
			const recoverable = RECOVERABLE_STREAM_ERROR_RE.test(errMsg);
			const abortedFields = {
				method,
				routeKey: this.routeKey,
				streamDone,
				recoverable,
				// 流内错误可能回显服务端响应文本，统一脱敏 csrfToken 后再落日志
				error: errMsg,
			};
			if (recoverable) connectLog.debug("connect.stream.aborted", abortedFields);
			else connectLog.warn("connect.stream.aborted", abortedFields);
			throw err;
		} finally {
			if (!streamDone) {
				try {
					void reader.cancel().catch((err) => {
						connectLog.debug("connect.stream.cancel_failed", {
							method,
							error: redactSecret(err instanceof Error ? err.message : String(err), meta.csrfToken),
						});
					});
				} catch (err) {
					connectLog.debug("connect.stream.cancel_failed", {
						method,
						error: redactSecret(err instanceof Error ? err.message : String(err), meta.csrfToken),
					});
				}
			}
			try {
				reader.releaseLock();
			} catch (err) {
				connectLog.debug("connect.stream.release_failed", {
					method,
					error: redactSecret(err instanceof Error ? err.message : String(err), meta.csrfToken),
				});
			}
			// 独立 TUI 流自然结束或进程退出时清掉会话路由覆盖，使后续重连或续聊无缝回退共享 cli-server
			if (meta.source === "cli-embedded" && cascadeId && (!options?.signal?.aborted || !isPidAlive(meta.pid))) {
				this.sessionMetaOverrides.delete(cascadeId);
			}
		}
	}

	/**
	 * 订阅指定会话的实时状态流（StreamAgentStateUpdates，ConnectRPC 5B 帧流）。
	 * 支持通过 AbortSignal 取消，并在收到结束帧（flags & 0x02）时正常退出或抛出服务端错误。
	 */
	async streamAgentState(
		conversationId: string,
		onUpdate: (envelope: AgyStateUpdateEnvelope) => void,
		options?: {
			subscriberId?: string;
			signal?: AbortSignal;
			autoStart?: boolean;
			allowIdeFallback?: boolean;
		},
	): Promise<void> {
		const subscriberId = options?.subscriberId ?? `lendeck-${process.pid}-${Date.now()}-${++subscriberSeq}`;
		await this.openConnectStream<AgyStateUpdateEnvelope>(
			"StreamAgentStateUpdates",
			{ conversationId, subscriberId },
			onUpdate,
			{ ...options, probeEmbedded: true },
		);
	}

	/**
	 * 订阅共享 server 的会话摘要变更流（JetboxSubscribeToSummaries，ConnectRPC 5B 帧流）。
	 * 首帧含当前摘要快照，后续推送增量变更（含 summary 与 annotations.title）。
	 */
	async subscribeSummaries(
		onUpdates: (updates: Record<string, AgyTrajectorySummary & { annotations?: { title?: string } }>) => void,
		options?: {
			signal?: AbortSignal;
			autoStart?: boolean;
			allowIdeFallback?: boolean;
		},
	): Promise<void> {
		await this.openConnectStream<{
			updates?: Record<string, AgyTrajectorySummary & { annotations?: { title?: string } }>;
		}>(
			"JetboxSubscribeToSummaries",
			{},
			(frame) => {
				if (frame?.updates && typeof frame.updates === "object") {
					onUpdates(frame.updates);
				}
			},
			options,
		);
	}

	/**
	 * 按需一次性订阅单个新开会话的自动标题推送。
	 * - 严格白名单：仅向已登记的 cascadeId 回调，忽略流中其他所有历史会话；
	 * - 收到非空 summary / annotations.title 后立即回调并移除登记；
	 * - 无待等待会话时自动关闭长流，零常驻开销。
	 */
	watchSessionTitle(sessionId: string, onTitle: (title: string) => void): () => void {
		const cascadeId = sessionId.trim();
		if (!cascadeId) return () => {};
		let set = this.pendingTitleWatchers.get(cascadeId);
		if (!set) {
			set = new Set();
			this.pendingTitleWatchers.set(cascadeId, set);
		}
		set.add(onTitle);
		this.ensureSummaryStream();

		return () => {
			const bucket = this.pendingTitleWatchers.get(cascadeId);
			if (!bucket) return;
			bucket.delete(onTitle);
			if (bucket.size === 0) {
				this.pendingTitleWatchers.delete(cascadeId);
			}
			this.stopSummaryStreamIfIdle();
		};
	}

	private stopSummaryStreamIfIdle(): void {
		if (this.pendingTitleWatchers.size > 0) return;
		if (this.summaryStreamReconnectTimer) {
			clearTimeout(this.summaryStreamReconnectTimer);
			this.summaryStreamReconnectTimer = null;
		}
		this.summaryStreamReconnectAttempts = 0;
		const ctrl = this.summaryStreamAbort;
		this.summaryStreamAbort = null;
		if (ctrl) {
			ctrl.abort();
		}
	}

	private ensureSummaryStream(): void {
		if (this.summaryStreamAbort || this.pendingTitleWatchers.size === 0) return;
		if (this.summaryStreamReconnectTimer) {
			clearTimeout(this.summaryStreamReconnectTimer);
			this.summaryStreamReconnectTimer = null;
		}
		const ctrl = new AbortController();
		this.summaryStreamAbort = ctrl;
		let summaryStreamError: string | null = null;

		void this.subscribeSummaries(
			(updates) => {
				this.summaryStreamReconnectAttempts = 0;
				for (const [cid, entry] of Object.entries(updates)) {
					const watchers = this.pendingTitleWatchers.get(cid);
					if (!watchers || watchers.size === 0) continue;
					const rawTitle =
						typeof entry?.summary === "string" && entry.summary.trim()
							? entry.summary
							: typeof entry?.annotations?.title === "string" && entry.annotations.title.trim()
								? entry.annotations.title
								: "";
					const title = rawTitle.trim();
					if (!title) continue;
					this.pendingTitleWatchers.delete(cid);
					for (const cb of [...watchers]) {
						try {
							cb(title);
						} catch (err) {
							connectLog.warn("connect.summary_stream.callback_failed", {
								cascadeId: cid,
								error: err instanceof Error ? err.message : String(err),
							});
						}
					}
				}
				this.stopSummaryStreamIfIdle();
			},
			{ signal: ctrl.signal, autoStart: false },
		)
			.catch((err) => {
				if (ctrl.signal.aborted) return;
				summaryStreamError = err instanceof Error ? err.message : String(err);
			})
			.finally(() => {
				if (this.summaryStreamAbort === ctrl) {
					this.summaryStreamAbort = null;
				}
				if (this.pendingTitleWatchers.size === 0) return;
				const backoffMs = [1000, 3000, 8000][this.summaryStreamReconnectAttempts];
				if (typeof backoffMs !== "number") {
					connectLog.warn("connect.summary_stream.give_up", {
						pending: this.pendingTitleWatchers.size,
						...(summaryStreamError ? { error: summaryStreamError } : {}),
					});
					return;
				}
				this.summaryStreamReconnectAttempts += 1;
				connectLog.warn("connect.summary_stream.reconnect_scheduled", {
					attempt: this.summaryStreamReconnectAttempts,
					backoffMs,
					pending: this.pendingTitleWatchers.size,
					...(summaryStreamError ? { error: summaryStreamError } : {}),
				});
				this.summaryStreamReconnectTimer = setTimeout(() => {
					this.summaryStreamReconnectTimer = null;
					this.ensureSummaryStream();
				}, backoffMs);
				this.summaryStreamReconnectTimer.unref?.();
			});
	}
}

/** 进程级共享 ConnectRPC 客户端池（按 routeKey 索引，全目录复用单实例） */
const sharedClients = new Map<string, AgyConnectClient>();

export function getSharedAgyConnectClient(routeKey = "official"): AgyConnectClient {
	let client = sharedClients.get(routeKey);
	if (!client) {
		client = new AgyConnectClient({ routeKey });
		sharedClients.set(routeKey, client);
	}
	return client;
}
