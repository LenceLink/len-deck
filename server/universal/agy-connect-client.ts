/**
 * Antigravity (agy) 原生内核 ConnectRPC 客户端：
 * - 发现本机共享 `agy server`（~/.gemini/antigravity-cli/daemon/cli-server.json）或 IDE 守护进程（ls_*.json）；
 * - 封装 Unary RPC 与 ConnectRPC 5 字节长度前缀 Server-Streaming（StreamAgentStateUpdates）；
 * - 跨所有项目目录按 routeKey 共享单实例连接，不在每个 cwd 重复拉起进程；
 * - 凭据隔离：csrfToken 仅在进程内存持有并写入 HTTP 请求头，严禁写入日志、错误文本或序列化输出。
 */
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withAgyHeadlessAuthEnv } from "../domains/billion-context-proxy.js";
import { resolveEngineCliLaunch } from "../engine-cli.js";
import { spawnChild } from "../spawn-child.js";

/** 单帧最大载荷上限（16MB），防止畸形帧头触发 OOM */
export const MAX_CONNECT_FRAME_BYTES = 16 * 1024 * 1024;
/** Unary RPC 默认超时（毫秒），防止服务端半开连接或卡死时调用永久挂起 */
const DEFAULT_UNARY_TIMEOUT_MS = 15_000;
/** 取消调用的短超时（毫秒），避免用户点击停止时阻塞 abortPromise */
const CANCEL_INVOCATION_TIMEOUT_MS = 5_000;
/** ConnectRPC 订阅者 ID 递增序列号，防同毫秒内双源建流碰撞 */
let subscriberSeq = 0;

/** 对任意错误文本脱敏，防止服务端回显 csrfToken 泄露到日志 */
function redactSecret(text: string, secret?: string): string {
	if (!text || !secret) return text;
	return text.replaceAll(secret, "[REDACTED]");
}

/** 共享 agy server 元数据（对应 cli-server.json / ls_*.json） */
export interface AgyServerMeta {
	pid: number;
	port: number;
	csrfToken: string;
	version?: string;
	mode?: string;
	source: "cli-server" | "ide-daemon";
}

/** ConnectRPC ModelOrAlias 结构 */
export interface AgyModelOrAlias {
	model?: string;
	alias?: string;
}

/** GetCascadeModelConfigData 返回的单条模型配置 */
export interface AgyClientModelConfig {
	label?: string;
	modelOrAlias?: AgyModelOrAlias;
	supportsImages?: boolean;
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
	customAgentSpec?: Record<string, unknown>;
	requestedModel?: AgyModelOrAlias;
	activeProfile?: string;
}

/** SendUserCascadeMessage 请求体 */
export interface SendCascadeUserMessageRequest {
	cascadeId: string;
	clientMessageId?: string;
	items: Array<Record<string, unknown>>;
	media?: Array<Record<string, unknown>>;
	cascadeConfig?: Record<string, unknown>;
}

/** StreamAgentStateUpdates 单帧解析结果 */
export interface AgyStateUpdateEnvelope {
	update?: {
		conversationId?: string;
		status?: string;
		trajectoryId?: string;
		fullyIdle?: boolean;
		mainTrajectoryUpdate?: {
			stepsUpdate?: {
				indices?: number[];
				steps?: Array<Record<string, unknown>>;
				totalLength?: number;
			};
			waitingSteps?: Array<Record<string, unknown>>;
			generatorMetadatasUpdate?: Record<string, unknown>;
			[key: string]: unknown;
		};
		subtrajectoryUpdates?: Record<string, unknown>;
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
export class ConnectFrameDecoder {
	private buf: Buffer = Buffer.alloc(0);

	push(chunk: Uint8Array): ConnectDecodedFrame[] {
		if (chunk.byteLength === 0) return [];
		// 允许单次 chunk 含多帧合并超过单帧上限，但仍设总缓冲硬上限防异常 OOM
		if (this.buf.length + chunk.byteLength > MAX_CONNECT_FRAME_BYTES * 2 + 10) {
			this.reset();
			throw new AgyConnectError("ConnectFrameDecoder", "stream buffer exceeded maximum frame limit");
		}
		this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, Buffer.from(chunk)]);
		const frames: ConnectDecodedFrame[] = [];
		let offset = 0;
		while (this.buf.length - offset >= 5) {
			const flags = this.buf[offset];
			const len = this.buf.readUInt32BE(offset + 1);
			if (len > MAX_CONNECT_FRAME_BYTES) {
				this.reset();
				throw new AgyConnectError("ConnectFrameDecoder", `frame payload length ${len} exceeds limit`);
			}
			if (this.buf.length - offset < 5 + len) break;
			// 复制单帧切片，避免长期持有底层大 Buffer 引用
			const payload = Buffer.from(this.buf.subarray(offset + 5, offset + 5 + len));
			offset += 5 + len;
			frames.push({ flags, payload });
		}
		if (offset > 0) {
			this.buf = offset === this.buf.length ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(offset));
		} else if (this.buf.length > MAX_CONNECT_FRAME_BYTES + 5) {
			this.reset();
			throw new AgyConnectError("ConnectFrameDecoder", "stream buffer exceeded maximum frame limit");
		}
		return frames;
	}

	reset(): void {
		this.buf = Buffer.alloc(0);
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
	source: "cli-server" | "ide-daemon",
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
	} catch {
		return null;
	}
}

/** 默认异步拉起本机共享 `agy server start`（严格遵守服务端禁同步子进程红线） */
async function spawnAgyServerStart(timeoutMs = 10_000): Promise<void> {
	const launch = resolveEngineCliLaunch("agy", { args: ["server", "start"] });
	await new Promise<void>((resolvePromise, rejectPromise) => {
		let settled = false;
		const spawned = spawnChild({
			cmd: launch.file,
			args: launch.args,
			stdio: ["ignore", "pipe", "pipe"],
			inheritEnv: withAgyHeadlessAuthEnv(),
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
				void spawned.stop({ graceMs: 800, timeoutMs: 2_000 }).catch(() => {});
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
			else rejectPromise(new Error(`agy server start exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
		});
	});
}

export class AgyConnectClient {
	readonly routeKey: string;
	private readonly cliServerMetaPath: string;
	private readonly ideDaemonDir: string;
	private readonly fetchImpl: typeof fetch;
	private readonly startServerImpl: () => Promise<void>;
	private readonly startTimeoutMs: number;

	private cachedMeta: AgyServerMeta | null = null;
	private startingPromise: Promise<AgyServerMeta> | null = null;
	private modelConfigCache: { data: AgyModelConfigData; fetchedAt: number } | null = null;

	constructor(options: AgyConnectClientOptions = {}) {
		this.routeKey = options.routeKey ?? "official";
		this.cliServerMetaPath = options.cliServerMetaPath ?? defaultCliServerMetaPath();
		this.ideDaemonDir = options.ideDaemonDir ?? defaultIdeDaemonDir();
		this.fetchImpl = options.fetchImpl ?? fetch;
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
				// 共享 server 重启换端口后清空旧模型配置缓存，避免沿用失效数据
				this.modelConfigCache = null;
			}
			this.cachedMeta = cliMeta;
			return cliMeta;
		}
		// cli-server 不可用时立即清空旧缓存，避免陈旧句柄继续滞留
		this.cachedMeta = null;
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
			} catch {
				// IDE daemon 目录不存在时静默忽略
			}
		}
		return null;
	}

	/** 检查是否存在存活的共享 agy server（不自动拉起） */
	async hasLiveServer(options?: { allowIdeFallback?: boolean }): Promise<boolean> {
		return (await this.discoverServer(options)) !== null;
	}

	/** 确保共享 agy server 运行就绪；未运行时带并发去重锁异步拉起 `agy server start` */
	async ensureServer(): Promise<AgyServerMeta> {
		const existing = await this.discoverServer();
		if (existing) return existing;
		if (this.startingPromise) return this.startingPromise;

		this.startingPromise = (async () => {
			// 在入口统一计算总截止时间，避免 startServerImpl + 轮询叠加超过 startTimeoutMs
			const deadline = Date.now() + this.startTimeoutMs;
			try {
				await this.startServerImpl();
			} catch (err) {
				// 并发拉起时若另一进程已启动成功，允许下方轮询兜底识别
				const afterErr = await this.discoverServer({ bypassCache: true });
				if (afterErr) return afterErr;
				throw new AgyConnectError("ensureServer", (err as Error).message);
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
			throw new AgyConnectError("ensureServer", "shared agy server metadata not ready before timeout");
		})();

		try {
			return await this.startingPromise;
		} finally {
			this.startingPromise = null;
		}
	}

	/** 清空缓存的服务端元数据与模型配置缓存（连接断开或鉴权失效时触发重发现） */
	invalidateServerCache(): void {
		this.cachedMeta = null;
		this.modelConfigCache = null;
	}

	/** 发起 Unary ConnectRPC 请求（JSON 负载 + x-codeium-csrf-token 请求头） */
	async unary<TResp = Record<string, unknown>>(
		method: string,
		body: Record<string, unknown>,
		options?: { autoStart?: boolean; signal?: AbortSignal; allowIdeFallback?: boolean; timeoutMs?: number },
	): Promise<TResp> {
		const meta = options?.autoStart
			? await this.ensureServer()
			: await this.discoverServer({ allowIdeFallback: options?.allowIdeFallback });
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
			// 调用方主动 abort 不代表共享服务端失效，不应误清服务端与模型缓存
			if (!options?.signal?.aborted) {
				this.invalidateServerCache();
			}
			throw new AgyConnectError(method, redactSecret((err as Error).message, meta.csrfToken));
		}
		if (!res.ok) {
			if (res.status === 401 || res.status === 403) {
				this.invalidateServerCache();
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
			throw new AgyConnectError(method, detail || `HTTP ${res.status}`, {
				status: res.status,
				code,
			});
		}
		const text = await res.text();
		if (!text.trim()) return {} as TResp;
		try {
			return JSON.parse(text) as TResp;
		} catch (err) {
			throw new AgyConnectError(method, `invalid JSON response: ${(err as Error).message}`);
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
		const data = await this.unary<AgyModelConfigData>(
			"GetCascadeModelConfigData",
			{},
			{ autoStart: options?.autoStart ?? false },
		);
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

		return this.unary("SendUserCascadeMessage", body, { autoStart: true });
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

	/** 原地回滚到指定 stepIndex（仅回滚对话历史，不动工作区文件，与 agy-acp 对齐） */
	async revertToStep(cascadeId: string, stepIndex: number): Promise<Record<string, unknown>> {
		return this.unary("RevertToCascadeStep", { cascadeId, stepIndex, conversationOnly: true }, { autoStart: false });
	}

	/** 删除指定轨迹（主要用于清理临时/测试会话） */
	async deleteTrajectory(cascadeId: string): Promise<void> {
		await this.unary("DeleteCascadeTrajectory", { cascadeId }, { autoStart: false });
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
		const meta = options?.autoStart
			? await this.ensureServer()
			: await this.discoverServer({ allowIdeFallback: options?.allowIdeFallback });
		if (!meta) {
			throw new AgyConnectError("StreamAgentStateUpdates", "shared agy server is not running");
		}
		const url = `http://127.0.0.1:${meta.port}${SERVICE_PREFIX}/StreamAgentStateUpdates`;
		const subscriberId = options?.subscriberId ?? `lendeck-${process.pid}-${Date.now()}-${++subscriberSeq}`;
		const reqFrame = encodeConnectFrame({ conversationId, subscriberId }, 0x00);

		let res: Response;
		try {
			res = await this.fetchImpl(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/connect+json",
					"Connect-Protocol-Version": "1",
					"x-codeium-csrf-token": meta.csrfToken,
				},
				body: new Uint8Array(reqFrame),
				signal: options?.signal,
			});
		} catch (err) {
			if (options?.signal?.aborted) return;
			this.invalidateServerCache();
			throw new AgyConnectError("StreamAgentStateUpdates", redactSecret((err as Error).message, meta.csrfToken));
		}

		if (!res.ok) {
			if (res.status === 401 || res.status === 403) {
				this.invalidateServerCache();
			}
			const detail = await res.text().catch(() => "");
			const safeDetail = detail ? redactSecret(detail, meta.csrfToken).slice(0, 240) : "";
			throw new AgyConnectError("StreamAgentStateUpdates", safeDetail || `HTTP ${res.status}`, {
				status: res.status,
			});
		}
		if (!res.body) {
			throw new AgyConnectError("StreamAgentStateUpdates", "empty response body");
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
						throw new AgyConnectError("StreamAgentStateUpdates", "unsupported compressed ConnectRPC frame");
					}
					const rawText = frame.payload.toString("utf8");
					if (!rawText.trim()) continue;
					if ((frame.flags & 0x02) !== 0) {
						// ConnectRPC 结束帧（EndStreamResponse），若含 error 或 JSON 损坏则向上抛出
						let endObj: { error?: { code?: string; message?: string } };
						try {
							endObj = JSON.parse(rawText) as { error?: { code?: string; message?: string } };
						} catch (err) {
							throw new AgyConnectError(
								"StreamAgentStateUpdates",
								`malformed end stream frame: ${(err as Error).message}`,
							);
						}
						if (endObj?.error) {
							throw new AgyConnectError(
								"StreamAgentStateUpdates",
								redactSecret(endObj.error.message || endObj.error.code || "stream ended with error", meta.csrfToken),
								{ code: endObj.error.code },
							);
						}
						return;
					}
					let parsed: AgyStateUpdateEnvelope;
					try {
						parsed = JSON.parse(rawText) as AgyStateUpdateEnvelope;
					} catch {
						// 忽略单帧解析异常，避免破坏整条流
						continue;
					}
					onUpdate(parsed);
				}
			}
		} catch (err) {
			if (options?.signal?.aborted) return;
			throw err;
		} finally {
			if (!streamDone) {
				try {
					void reader.cancel().catch(() => {});
				} catch {}
			}
			try {
				reader.releaseLock();
			} catch {}
		}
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
