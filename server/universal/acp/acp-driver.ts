import type { PromptAttachment, SlashCommandInfo } from "../../protocol.js";
import { BaseAgentDriver, type AgentEventSink, type AgentTurnUsage, type InternalMcpEndpoint } from "../driver-base.js";
import { touchPersistentEngine, unregisterPersistentEngine } from "../../domains/engine-idle-timeout.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import { AcpConnection, AcpRpcError } from "./connection.js";
import { createLogger } from "../../logger.js";

const driverLog = createLogger("acp-driver");
import {
	acpElicitationContent,
	askAcpElicitationQuestions,
	buildAcpPromptContent,
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	formatAcpPermissionResponse,
	formatAcpQuestionAnswersText,
	handleAcpElicitationRequest,
	parseAcpUsage,
	toAcpMcpServers,
} from "./protocol-helpers.js";
import type {
	AcpAvailableCommand,
	AcpCancelMode,
	AcpContentBlock,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpMcpServer,
	AcpPermissionRequestParams,
	AcpPromptResult,
	AcpServerRequest,
} from "./types.js";

export interface AcpLaunchSpec {
	file: string;
	args: string[];
	env?: Record<string, string | undefined>;
}

export interface AcpUpdateContext {
	readonly sessionId: string;
	readonly replaying: boolean;
	readonly sink: AgentEventSink;
}

export interface AcpRequestContext {
	readonly connection: AcpConnection;
	readonly sessionId: string;
	readonly sink: AgentEventSink;
}

interface PendingApprovalEntry {
	params: AcpPermissionRequestParams;
	resolve: (decision: "approve" | "edit" | "deny" | "cancel") => void;
}

interface ActiveAcpRun {
	connection: AcpConnection;
	sessionId: string;
	sink: AgentEventSink;
	done: Promise<void>;
	cancelled: boolean;
	stopped?: Promise<void>;
	pendingApprovals: Map<string, PendingApprovalEntry>;
}

export interface AcpDriverBaseOptions {
	agentDir?: string;
	dataDir?: string;
}

function mergeAcpUsage(prev: AgentTurnUsage | undefined, next: AgentTurnUsage | undefined): AgentTurnUsage | undefined {
	if (!next) return prev;
	if (!prev) return next;
	return {
		inputTokens: (prev.inputTokens ?? 0) + (next.inputTokens ?? 0),
		cacheReadTokens: (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0),
		...(prev.cacheWriteTokens || next.cacheWriteTokens
			? { cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) }
			: {}),
		outputTokens: (prev.outputTokens ?? 0) + (next.outputTokens ?? 0),
		...(next.contextTokens !== undefined
			? { contextTokens: next.contextTokens }
			: prev.contextTokens !== undefined
				? { contextTokens: prev.contextTokens }
				: {}),
		...(next.contextWindow !== undefined
			? { contextWindow: next.contextWindow }
			: prev.contextWindow !== undefined
				? { contextWindow: prev.contextWindow }
				: {}),
	};
}

/**
 * Reusable base driver for any Agent Client Protocol (ACP) compliant agent over stdio.
 * Subclasses only need to supply `id`, `name`, `capabilities`, `resolveLaunch`, and any
 * engine-specific model/thinking/extension hooks.
 */
/** 会话配置类 RPC（model / mode / config_option）默认超时时间（ms）。 */
const DEFAULT_CONFIG_OPTION_TIMEOUT_MS = 20_000;

/** 为会话配置 RPC 的超时/异常补充具体参数上下文，便于排查卡顿项。 */
function withConfigErrorContext(error: unknown, context: string): unknown {
	if (error instanceof Error && !error.message.includes(`(${context})`)) {
		return new Error(`${error.message} (${context})`, { cause: error });
	}
	return error;
}

export abstract class AcpAgentDriver extends BaseAgentDriver {
	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;

	private active?: ActiveAcpRun;
	private starting = false;
	private persistent?: {
		connection: AcpConnection;
		initResult: AcpInitializeResult;
		cwd: string;
		launchKey: string;
		mcpKey: string;
		loadedSessionId: string;
		idleTimer: ReturnType<typeof setTimeout> | null;
		onUpdate: (notification: { method: string; params: Record<string, any> }) => void;
		onRequest: (request: AcpServerRequest) => Promise<unknown>;
	};
	private nativeSlashCommands: AcpAvailableCommand[] = [];
	private slashCommandsChanged = false;
	private approvalSeq = 0;

	constructor(
		cwd: string,
		protected readonly baseOptions: AcpDriverBaseOptions = {},
	) {
		super(cwd);
	}

	/** Subclass must return the command & argv to spawn the ACP stdio server. */
	protected abstract resolveLaunch(cwd: string): AcpLaunchSpec;

	/** Optional async variant used by `sendPrompt`/`forkSession` when a subclass supports auto-installing missing adapters. */
	protected resolveLaunchAsync?(cwd: string): Promise<AcpLaunchSpec>;

	/** Human-readable label used in connection error messages. Defaults to `${this.name} ACP`. */
	protected get acpLabel(): string {
		return `${this.name} ACP`;
	}

	/** How `session/cancel` is sent on abort. Defaults to `"request"` for broad compatibility. */
	protected get cancelMode(): AcpCancelMode {
		return "request";
	}

	/** 适配器上报的 `usage.inputTokens` 是否已排除 `cachedReadTokens`（如 Anthropic / claude-agent-acp）。 */
	protected get inputTokensExcludeCached(): boolean {
		return false;
	}

	/** 空闲保活毫秒数（>0 时启用超时自动关闭，0 表示不按超时自动关闭）。 */
	protected get keepAliveIdleMs(): number {
		return 0;
	}

	/** 是否启用常驻子进程复用；默认仅在 keepAliveIdleMs > 0 时开启，子类可显式覆写为 true。 */
	protected get keepAlivePersistent(): boolean {
		return this.keepAliveIdleMs > 0;
	}

	/** 恢复已有会话时是否优先走 `session/resume`（不重放历史）；不支持时回退 `session/load`。 */
	protected get preferSessionResume(): boolean {
		return false;
	}

	/** 生成用于判断常驻子进程能否复用的启动签名（cwd/env/args 变更时需重建进程）。 */
	protected getLaunchReuseKey(launch: AcpLaunchSpec): string {
		return JSON.stringify({ file: launch.file, args: launch.args, env: launch.env ?? null });
	}

	/** Override to customize ACP `initialize` capabilities or client info. */
	protected getInitializeOptions(): AcpInitializeOptions {
		return {};
	}

	/** Override to customize the model id reported in `onTurnComplete`. */
	protected getCurrentModel(): string | undefined {
		return undefined;
	}

	/** Override to customize MCP server list sent to `session/new` / `session/load`. */
	protected getMcpServers(cwd: string): AcpMcpServer[] {
		const servers = withInternalMcpServer(
			collectEnabledMcpServers({
				cwd,
				agentDir: this.baseOptions.agentDir,
				dataDir: this.baseOptions.dataDir,
			}),
			this.internalMcp,
		);
		return toAcpMcpServers(servers);
	}

	/** Override to attach extra fields (e.g. `_meta`) to `session/new` / `session/load` params. */
	protected getSessionParams(cwd: string, mcpServers: AcpMcpServer[]): Record<string, unknown> {
		return { cwd, mcpServers };
	}

	/** Hook called after `initialize` and before `session/new`, `session/load`, or `session/fork`. */
	protected async beforeSessionOpen(_connection: AcpConnection, _initResult: AcpInitializeResult): Promise<void> {}

	/** Hook called after `initialize` and `session/new` or `session/load` succeed. */
	protected onSessionInitialized(_initResult: AcpInitializeResult, _sessionResult: Record<string, any>): void {}

	/**
	 * Async hook called after `session/new` or `session/load` and before `session/prompt`.
	 * Subclasses can apply session-level model/mode/config options via `trySetSessionModel`,
	 * `trySetSessionMode`, or `trySetConfigOption`.
	 */
	protected async configureSession(
		_connection: AcpConnection,
		_sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {}

	/** Best-effort `session/set_model`; ignores unsupported method (-32601) or unknown model (-32602). */
	protected async trySetSessionModel(
		connection: AcpConnection,
		sessionId: string,
		modelId: string,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<Record<string, any> | undefined> {
		if (!sessionId || !modelId || modelId === "default") return undefined;
		try {
			return await connection.request<Record<string, any>>("session/set_model", { sessionId, modelId }, timeoutMs);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return undefined;
			throw withConfigErrorContext(error, `modelId=${modelId}, timeoutMs=${timeoutMs}`);
		}
	}

	/** Best-effort `session/set_mode`; ignores unsupported method (-32601) or unknown mode (-32602). */
	protected async trySetSessionMode(
		connection: AcpConnection,
		sessionId: string,
		modeId: string,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<void> {
		if (!sessionId || !modeId) return;
		try {
			await connection.request("session/set_mode", { sessionId, modeId }, timeoutMs);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return;
			throw withConfigErrorContext(error, `modeId=${modeId}, timeoutMs=${timeoutMs}`);
		}
	}

	/** Best-effort `session/set_config_option`; ignores unsupported method (-32601) or unknown option (-32602). */
	protected async trySetConfigOption(
		connection: AcpConnection,
		sessionId: string,
		configId: string,
		value: unknown,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<Record<string, any> | undefined> {
		if (!sessionId || !configId || value === undefined) return undefined;
		try {
			return await connection.request<Record<string, any>>(
				"session/set_config_option",
				{ sessionId, configId, value },
				timeoutMs,
			);
		} catch (error) {
			if (error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602)) return undefined;
			throw withConfigErrorContext(error, `configId=${configId}, timeoutMs=${timeoutMs}`);
		}
	}

	/**
	 * 是否在 `session/new` / `session/load` 返回 -32000 鉴权错误时自动调用 `authenticate` 重试一次。
	 * 默认关闭，避免误触发其他引擎（如自定义网关的 Codex）的交互式认证方法；需要该行为的子类（如 Qoder）显式开启。
	 */
	protected get autoAuthenticateOnSessionError(): boolean {
		return false;
	}

	/** Optional hook for engine-specific `session/update` variants. */
	protected onCustomUpdate(_update: Record<string, any>, _ctx: AcpUpdateContext): void {}

	/**
	 * Optional hook for non-standard server->client JSON-RPC requests (e.g. `fs/*`, `terminal/*`).
	 * Return `{ handled: true, result }` if handled, or `{ handled: false }` to reject as unsupported.
	 */
	protected async onCustomRequest(
		_request: AcpServerRequest,
		_ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		return { handled: false };
	}

	/**
	 * 在 `session/new` / `session/load` / `session/resume` / `session/fork` 上封装鉴权重试：
	 * 引擎返回 -32000 且错误消息匹配精确认证错误、且 initialize 声明了 authMethods[0].id 时，
	 * 先 `authenticate` 一次再重试原请求；仍失败或未声明认证方式时原样抛出。
	 */
	private async requestSessionWithAuthRetry(
		connection: AcpConnection,
		initResult: AcpInitializeResult,
		method: "session/new" | "session/load" | "session/resume" | "session/fork",
		params: Record<string, unknown>,
		timeoutMs?: number,
	): Promise<Record<string, any> | undefined> {
		try {
			return await connection.request<Record<string, any>>(method, params, timeoutMs);
		} catch (error) {
			const firstMethod = initResult.authMethods?.[0] as { id?: unknown } | undefined;
			const methodId = typeof firstMethod?.id === "string" ? firstMethod.id : "";
			if (
				this.autoAuthenticateOnSessionError &&
				error instanceof AcpRpcError &&
				error.code === -32000 &&
				/(authentication|unauthenticated|login required|not logged in|auth required)/i.test(error.message) &&
				methodId
			) {
				await connection.request("authenticate", { methodId }, 15_000);
				return await connection.request<Record<string, any>>(method, params, timeoutMs);
			}
			throw error;
		}
	}

	async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}

	async resumeSession(sessionId: string): Promise<void> {
		this.sessionId = sessionId;
	}

	/**
	 * Forks an existing ACP session via `session/fork` when the agent advertises
	 * `agentCapabilities.sessionCapabilities.fork`. Returns `""` when unsupported so the
	 * universal session layer can fall back to context-rebuilt branching.
	 */
	override async forkSession(sessionId: string): Promise<string> {
		if (!sessionId || this.disposed) return "";
		const cwd = this.cwd;
		let launch: AcpLaunchSpec;
		try {
			launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		} catch (err) {
			driverLog.warn("acp_fork_failed", { driver: this.name, err });
			return "";
		}
		let spawned: ReturnType<typeof spawnChildPiped> | undefined;
		let connection: AcpConnection | undefined;
		try {
			spawned = spawnChildPiped({
				cmd: launch.file,
				args: launch.args,
				cwd,
				...(launch.env ? { env: launch.env } : {}),
			});
			const conn = new AcpConnection(
				spawned.child,
				spawned,
				this.acpLabel,
				() => {},
				async (request) => {
					throw new AcpRpcError(`Unsupported ${this.acpLabel} request during fork: ${request.method}`, -32601);
				},
			);
			connection = conn;
			const initResult = await conn.initialize(this.getInitializeOptions());
			await this.beforeSessionOpen(conn, initResult);
			const caps = initResult.agentCapabilities;
			const sessionCaps = caps?.sessionCapabilities ?? caps?.session_capabilities;
			if (!sessionCaps?.fork) return "";
			const mcpServers = this.getMcpServers(cwd);
			const sessionParams = this.getSessionParams(cwd, mcpServers);
			const forked = await this.requestSessionWithAuthRetry(
				conn,
				initResult,
				"session/fork",
				{ ...sessionParams, sessionId },
				15_000,
			);
			return typeof forked?.sessionId === "string" ? forked.sessionId : "";
		} catch (err) {
			driverLog.warn("acp_fork_failed", { driver: this.name, err });
			return "";
		} finally {
			if (connection) await connection.stop().catch(() => undefined);
			else if (spawned) await spawned.stop().catch(() => undefined);
		}
	}

	getActiveSessionId(): string {
		return this.sessionId;
	}

	/** 覆写基类可选探测：当前活跃或常驻保活连接任一生效即视为持有存活子进程。 */
	override hasLiveProcess(): boolean {
		return Boolean(this.active?.connection.isAlive() || this.persistent?.connection.isAlive());
	}

	/** 返回空闲常驻保活连接与已加载会话 ID（供子类在空闲态即时下发配置）。 */
	protected getPersistentAcpConnection(): { connection: AcpConnection; sessionId: string } | undefined {
		if (
			!this.persistent ||
			!this.persistent.connection.isAlive() ||
			!this.persistent.loadedSessionId ||
			this.persistent.loadedSessionId !== this.sessionId ||
			this.persistent.cwd !== this.cwd
		) {
			return undefined;
		}
		return { connection: this.persistent.connection, sessionId: this.persistent.loadedSessionId };
	}

	/** 标记驱动进入销毁阶段：置 disposed 并取消活跃轮次，供子类在 dispose() 发收尾请求前提前调用。 */
	protected markDisposing(): void {
		this.disposed = true;
		if (this.active) this.active.cancelled = true;
	}

	/** 当前是否存在未结束的轮次（含正在启动尚未登记的阶段），供常驻引擎池判定忙碌状态。 */
	hasActiveTurn(): boolean {
		return Boolean(this.active || this.starting);
	}

	/** 返回当前正在运行的 ACP 连接与事件回调（供子类实现原生中途插队等扩展能力）。 */
	protected getActiveAcpRun():
		{ connection: AcpConnection; sessionId: string; sink: AgentEventSink; cancelled: boolean } | undefined {
		return this.active;
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = appendix.trim();
	}

	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
	}

	async getSlashCommands(): Promise<SlashCommandInfo[]> {
		return this.nativeSlashCommands.map((cmd) => ({
			name: cmd.name,
			description: cmd.description || cmd.name,
			source: "builtin",
		}));
	}

	handlesNativeSlashCommand(name: string): boolean {
		const bare = name.replace(/^\//, "");
		return this.nativeSlashCommands.some((cmd) => cmd.name.replace(/^\//, "") === bare);
	}

	consumeSlashCommandsChanged(): boolean {
		const changed = this.slashCommandsChanged;
		this.slashCommandsChanged = false;
		return changed;
	}

	override async respondApproval(requestId: string, decision: "approve" | "edit" | "deny"): Promise<boolean> {
		const run = this.active;
		if (!run) return false;
		const entry = run.pendingApprovals.get(requestId);
		if (!entry) return false;
		run.pendingApprovals.delete(requestId);
		entry.resolve(decision);
		return true;
	}

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) throw new Error(`${this.name} driver disposed`);
		if (this.active || this.starting) throw new Error(`${this.name} is already running`);
		this.starting = true;
		try {
			await this.runPromptTurn(prompt, attachments, sink);
		} finally {
			this.starting = false;
		}
	}

	private async runPromptTurn(
		prompt: string,
		attachments: PromptAttachment[] | undefined,
		sink: AgentEventSink,
	): Promise<void> {
		const idleMs = this.keepAliveIdleMs;
		const keepAlive = this.keepAlivePersistent;
		const cwd = this.cwd;
		const content = buildAcpPromptContent(prompt, attachments, {
			systemPromptAppendix: this.systemPromptAppendix,
			hasExistingSession: Boolean(this.sessionId),
			driverLabel: this.name,
		});

		let launch: AcpLaunchSpec;
		try {
			launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		} catch (error) {
			// 启动探测失败时若原常驻连接仍存活，恢复空闲保活定时器
			this.restorePersistentIdleTimerIfAlive();
			throw error;
		}
		const mcpServers = this.getMcpServers(cwd);
		const launchKey = this.getLaunchReuseKey(launch);
		const mcpKey = JSON.stringify(mcpServers);
		// 前置计算完成后再暂停空闲保活定时器，避免计算阶段抛错丢失定时器
		this.clearPersistentIdleTimer();

		let reusingConnection = false;
		if (
			keepAlive &&
			this.persistent &&
			this.persistent.connection.isAlive() &&
			this.persistent.cwd === cwd &&
			this.persistent.launchKey === launchKey &&
			this.persistent.mcpKey === mcpKey
		) {
			reusingConnection = true;
		} else if (this.persistent) {
			try {
				await this.stopPersistent();
			} catch (error) {
				this.restorePersistentIdleTimerIfAlive();
				throw error;
			}
		}

		let finish!: () => void;
		const run: ActiveAcpRun = {
			connection: undefined as unknown as AcpConnection,
			sessionId: this.sessionId,
			sink,
			cancelled: false,
			pendingApprovals: new Map(),
			done: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.active = run;

		let settled = false;
		let turnErrored = false;
		let replaying = false;
		let promptInFlight = false;
		let usage: AgentTurnUsage | undefined;
		let contextWindow: number | undefined;
		const startedTools = new Set<string>();
		const endedTools = new Set<string>();
		const pendingAsyncElicitations = new Set<Promise<{ replyText: string | null }>>();

		const noteSession = (sessionId: unknown) => {
			if (typeof sessionId !== "string" || !sessionId || this.sessionId === sessionId) return;
			this.sessionId = sessionId;
			run.sessionId = sessionId;
			sink.onSessionStarted?.(sessionId);
		};

		const finishTurn = (error?: Error) => {
			if (settled) return;
			settled = true;
			if (error) turnErrored = true;
			if (this.active === run) this.active = undefined;
			// 正常/异常结束都取消挂起审批，避免审批回调永久悬挂
			for (const entry of Array.from(run.pendingApprovals.values())) entry.resolve("cancel");
			run.pendingApprovals.clear();
			const model = this.getCurrentModel();
			if (run.cancelled) finish();
			else if (error) sink.onError(error);
			else sink.onTurnComplete({ ...(usage ? { usage } : {}), ...(model !== undefined ? { model } : {}) });
			finish();
		};

		const handlePermissionRequest = async (params: AcpPermissionRequestParams): Promise<unknown> => {
			// 跨会话权限请求直接拒绝，绝不自动批准旧会话权限
			if (
				typeof params?.sessionId === "string" &&
				params.sessionId &&
				run.sessionId &&
				params.sessionId !== run.sessionId
			) {
				return { outcome: { outcome: "cancelled" } };
			}
			if (this.currentPermissionMode?.() === "autoPick") {
				return formatAcpPermissionResponse(params, "approve");
			}
			if (!sink.supportsApproval || typeof sink.onApprovalRequest !== "function") {
				return formatAcpPermissionResponse(params, "cancel");
			}
			const controller = run.connection.createQuestionController();
			if (controller.signal.aborted) {
				run.connection.finishQuestionController(controller);
				return formatAcpPermissionResponse(params, "cancel");
			}
			const requestId = `acp-perm-${++this.approvalSeq}`;
			const toolCall = params.toolCall ?? {};
			const toolName = extractAcpToolName(toolCall);
			const toolArgs = extractAcpToolArgs(toolCall);
			const decision = await new Promise<"approve" | "edit" | "deny" | "cancel">((resolve) => {
				const done = (value: "approve" | "edit" | "deny" | "cancel") => {
					controller.signal.removeEventListener("abort", onAbort);
					run.pendingApprovals.delete(requestId);
					resolve(value);
				};
				const onAbort = () => done("cancel");
				controller.signal.addEventListener("abort", onAbort, { once: true });
				run.pendingApprovals.set(requestId, { params, resolve: done });
				sink.onApprovalRequest!(requestId, toolName, toolArgs, {
					...(Array.isArray(params.options) ? { suggestions: params.options } : {}),
				});
			});
			run.connection.finishQuestionController(controller);
			return formatAcpPermissionResponse(params, decision);
		};

		const handleRequest = async (request: AcpServerRequest): Promise<unknown> => {
			if (request.method === "elicitation/create") {
				// 跨会话问卷请求直接取消
				if (
					typeof request.params?.sessionId === "string" &&
					request.params.sessionId &&
					run.sessionId &&
					request.params.sessionId !== run.sessionId
				) {
					return { action: "cancel" };
				}
				const isAsync = request.params?._meta?.codex?.delivery === "async";
				const controller = run.connection.createQuestionController();
				if (!isAsync) {
					try {
						return await handleAcpElicitationRequest(request.params, sink, controller);
					} finally {
						run.connection.finishQuestionController(controller);
					}
				}
				let resolveOutcome!: (outcome: { replyText: string | null }) => void;
				const pending = new Promise<{ replyText: string | null }>((resolve) => {
					resolveOutcome = resolve;
				});
				pendingAsyncElicitations.add(pending);
				try {
					const { questions, schema, result } = await askAcpElicitationQuestions(request.params, sink, controller);
					if (result === null || (typeof result === "object" && !Array.isArray(result))) {
						resolveOutcome({ replyText: null });
						return { action: "cancel" };
					}
					if (promptInFlight) {
						resolveOutcome({ replyText: null });
						return { action: "accept", content: acpElicitationContent(questions, schema, result) };
					}
					const replyText = formatAcpQuestionAnswersText(questions, result).trim();
					resolveOutcome({ replyText: replyText || null });
					// The original `session/prompt` already returned; cancel the async elicitation so the
					// adapter does not launch an untracked background steering turn, and let our prompt loop
					// send the follow-up `session/prompt` on this connection instead.
					return { action: "cancel" };
				} finally {
					pendingAsyncElicitations.delete(pending);
					run.connection.finishQuestionController(controller);
				}
			}
			if (request.method === "session/request_permission") {
				return handlePermissionRequest(request.params as AcpPermissionRequestParams);
			}
			const custom = await this.onCustomRequest(request, {
				connection: run.connection,
				sessionId: run.sessionId,
				sink,
			});
			if (custom.handled) return custom.result;
			throw new AcpRpcError(`Unsupported ${this.acpLabel} request: ${request.method}`, -32601);
		};

		const onUpdate = ({ method, params }: { method: string; params: Record<string, any> }) => {
			if (run.cancelled || settled || method !== "session/update") return;
			// 忽略旧会话/其他会话的流式通知，避免污染当前会话
			if (
				typeof params?.sessionId === "string" &&
				params.sessionId &&
				run.sessionId &&
				params.sessionId !== run.sessionId
			) {
				return;
			}
			const update = params.update ?? {};
			const kind = update.sessionUpdate;
			if (replaying && kind !== "available_commands_update") {
				this.onCustomUpdate(update, { sessionId: run.sessionId, replaying, sink });
				return;
			}
			if (kind === "agent_message_chunk" && typeof update.content?.text === "string") {
				sink.onTextDelta(update.content.text);
			} else if (kind === "agent_thought_chunk" && typeof update.content?.text === "string") {
				sink.onThinkingDelta(update.content.text);
			} else if (kind === "tool_call") {
				const id = String(update.toolCallId ?? "");
				if (id && !startedTools.has(id)) {
					startedTools.add(id);
					sink.onToolStart(id, extractAcpToolName(update), extractAcpToolArgs(update));
				}
			} else if (kind === "tool_call_update") {
				const id = String(update.toolCallId ?? "");
				const nextArgs = extractAcpToolArgs(update);
				const nextName = extractAcpToolName(update);
				if (id && !startedTools.has(id)) {
					startedTools.add(id);
					sink.onToolStart(id, nextName, nextArgs);
				} else if (id && Object.keys(nextArgs).length > 0 && typeof sink.onToolArgsUpdate === "function") {
					sink.onToolArgsUpdate(id, nextArgs, nextName);
				}
				if (id && (update.status === "completed" || update.status === "failed") && !endedTools.has(id)) {
					endedTools.add(id);
					sink.onToolEnd(id, extractAcpToolOutput(update, this.name));
				} else if (id && !endedTools.has(id) && typeof sink.onToolUpdate === "function") {
					const partial = extractAcpToolOutput(update, this.name);
					if (partial.output) sink.onToolUpdate(id, partial.output);
				}
			} else if (kind === "usage_update" && typeof update.size === "number") {
				contextWindow = update.size;
			} else if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
				this.nativeSlashCommands = update.availableCommands
					.filter((command: any) => typeof command?.name === "string" && command.name.trim())
					.map((command: any) => ({
						name: String(command.name),
						...(typeof command.description === "string" ? { description: command.description } : {}),
						...(command.input && typeof command.input === "object" ? { input: command.input } : {}),
					}));
				this.slashCommandsChanged = true;
			} else if (kind === "plan" && Array.isArray(update.entries)) {
				sink.onPlanUpdate?.(
					update.entries
						.filter((item: any) => item && typeof item === "object" && typeof item.content === "string")
						.map((item: any) => ({
							content: String(item.content),
							status: String(item.status ?? "pending"),
							...(typeof item.priority === "string" ? { priority: item.priority } : {}),
						})),
				);
			} else {
				this.onCustomUpdate(update, { sessionId: run.sessionId, replaying, sink });
			}
		};

		let persistentState = reusingConnection ? this.persistent : undefined;
		let connection: AcpConnection;
		let spawned: ReturnType<typeof spawnChildPiped> | undefined;
		try {
			if (persistentState) {
				persistentState.onUpdate = onUpdate;
				persistentState.onRequest = handleRequest;
				connection = persistentState.connection;
			} else if (keepAlive) {
				spawned = spawnChildPiped({
					cmd: launch.file,
					args: launch.args,
					cwd,
					...(launch.env ? { env: launch.env } : {}),
				});
				const state = {
					connection: undefined as unknown as AcpConnection,
					initResult: undefined as unknown as AcpInitializeResult,
					cwd,
					launchKey,
					mcpKey,
					loadedSessionId: "",
					idleTimer: null as ReturnType<typeof setTimeout> | null,
					onUpdate,
					onRequest: handleRequest,
				};
				connection = new AcpConnection(
					spawned.child,
					spawned,
					this.acpLabel,
					(msg) => state.onUpdate(msg),
					(req) => state.onRequest(req),
				);
				state.connection = connection;
				persistentState = state;
				this.persistent = state;
			} else {
				spawned = spawnChildPiped({
					cmd: launch.file,
					args: launch.args,
					cwd,
					...(launch.env ? { env: launch.env } : {}),
				});
				connection = new AcpConnection(spawned.child, spawned, this.acpLabel, onUpdate, handleRequest);
			}
		} catch (error) {
			// 启动失败：停止已拉起的子进程、清理 active 并恢复原常驻连接保活定时器
			driverLog.error("acp_spawn_failed", { driver: this.name, err: error });
			if (spawned) await spawned.stop().catch(() => undefined);
			if (persistentState && this.persistent === persistentState && !persistentState.connection) {
				this.persistent = undefined;
			}
			if (this.active === run) this.active = undefined;
			finish();
			this.restorePersistentIdleTimerIfAlive();
			throw error;
		}
		run.connection = connection;

		try {
			let initResult: AcpInitializeResult;
			if (reusingConnection && persistentState) {
				initResult = persistentState.initResult;
			} else {
				initResult = await connection.initialize(this.getInitializeOptions());
				await this.beforeSessionOpen(connection, initResult);
				if (persistentState) persistentState.initResult = initResult;
			}

			const canLoadSession = initResult.agentCapabilities?.loadSession !== false;
			if (
				reusingConnection &&
				persistentState &&
				this.sessionId &&
				persistentState.loadedSessionId === this.sessionId
			) {
				run.sessionId = this.sessionId;
				await this.configureSession(connection, run.sessionId, initResult, {});
			} else {
				const sessionParams = this.getSessionParams(cwd, mcpServers);
				let sessionResult: Record<string, any>;
				const resumeSupported = Boolean(
					initResult.agentCapabilities?.sessionCapabilities?.resume ??
					initResult.agentCapabilities?.session_capabilities?.resume,
				);
				if (this.sessionId && this.preferSessionResume && resumeSupported) {
					// session/resume 不重放历史（replaying 保持 false），仅在方法不被支持时回退 session/load
					try {
						sessionResult = (await this.requestSessionWithAuthRetry(connection, initResult, "session/resume", {
							...sessionParams,
							sessionId: this.sessionId,
						})) ?? { sessionId: this.sessionId };
					} catch (error) {
						if (error instanceof AcpRpcError && error.code === -32601 && canLoadSession) {
							replaying = true;
							try {
								sessionResult = (await this.requestSessionWithAuthRetry(connection, initResult, "session/load", {
									...sessionParams,
									sessionId: this.sessionId,
								})) ?? { sessionId: this.sessionId };
							} finally {
								replaying = false;
							}
						} else {
							throw error;
						}
					}
				} else if (this.sessionId && canLoadSession) {
					replaying = true;
					try {
						sessionResult = (await this.requestSessionWithAuthRetry(connection, initResult, "session/load", {
							...sessionParams,
							sessionId: this.sessionId,
						})) ?? { sessionId: this.sessionId };
					} finally {
						replaying = false;
					}
				} else {
					sessionResult =
						(await this.requestSessionWithAuthRetry(connection, initResult, "session/new", sessionParams)) ?? {};
					if (typeof sessionResult.sessionId !== "string" || sessionResult.sessionId.trim().length === 0) {
						throw new Error(`${this.acpLabel} session/new returned no sessionId`);
					}
				}
				run.sessionId = String(sessionResult.sessionId ?? run.sessionId);
				noteSession(run.sessionId);
				if (persistentState) persistentState.loadedSessionId = run.sessionId;
				this.onSessionInitialized(initResult, sessionResult);
				await this.configureSession(connection, run.sessionId, initResult, sessionResult);
			}

			let nextPromptContent: AcpContentBlock[] | null = content;
			let lastStopReason: string | undefined;
			while (nextPromptContent && !run.cancelled && !settled) {
				promptInFlight = true;
				let promptResult: AcpPromptResult;
				try {
					promptResult =
						(await connection.request<AcpPromptResult>(
							"session/prompt",
							{ sessionId: run.sessionId, prompt: nextPromptContent },
							0,
						)) ?? {};
				} finally {
					promptInFlight = false;
				}
				lastStopReason = promptResult.stopReason;
				usage = mergeAcpUsage(
					usage,
					parseAcpUsage(promptResult.usage, contextWindow, {
						inputExcludesCached: this.inputTokensExcludeCached,
					}),
				);
				nextPromptContent = null;
				if (run.cancelled || promptResult.stopReason === "cancelled") break;
				if (pendingAsyncElicitations.size > 0) {
					const outcomes = await Promise.all(Array.from(pendingAsyncElicitations));
					const replies = outcomes.map((entry) => entry.replyText).filter((text): text is string => Boolean(text));
					if (replies.length > 0 && !run.cancelled) {
						nextPromptContent = [{ type: "text", text: replies.join("\n\n") }];
					}
				}
			}
			if (lastStopReason === "cancelled" && !run.cancelled) {
				finishTurn(new Error(`${this.name} turn cancelled`));
			} else {
				finishTurn();
			}
		} catch (error) {
			finishTurn(error instanceof Error ? error : new Error(String(error)));
		} finally {
			const canKeepAlive =
				keepAlive &&
				persistentState &&
				Boolean(persistentState.loadedSessionId) &&
				this.persistent === persistentState &&
				!run.cancelled &&
				!turnErrored &&
				!this.disposed &&
				connection.isAlive();
			if (canKeepAlive && persistentState) {
				persistentState.onUpdate = () => {};
				persistentState.onRequest = async (req) => {
					throw new AcpRpcError(`Unsupported ${this.acpLabel} idle request: ${req.method}`, -32601);
				};
				this.schedulePersistentIdleTimer(idleMs);
			} else {
				if (this.persistent?.connection === connection) {
					this.persistent = undefined;
				}
				await this.stopRun(run);
			}
			await this.afterRunCleanup().catch(() => undefined);
		}
	}

	private clearPersistentIdleTimer(): void {
		if (this.persistent?.idleTimer) {
			clearTimeout(this.persistent.idleTimer);
			this.persistent.idleTimer = null;
		}
	}

	private schedulePersistentIdleTimer(idleMs: number): void {
		if (!this.persistent) return;
		this.clearPersistentIdleTimer();
		touchPersistentEngine(this, {
			isBusy: () => this.hasActiveTurn(),
			stop: () => this.stopPersistent(),
		});
		// touchPersistentEngine 可能触发同步 LRU 淘汰并清空 this.persistent，需重新读取
		const target = this.persistent;
		if (!target) return;
		if (idleMs <= 0) return;
		target.idleTimer = setTimeout(() => {
			target.idleTimer = null;
			if (!this.hasActiveTurn() && this.persistent === target) {
				void this.stopPersistent();
			}
		}, idleMs);
		target.idleTimer.unref?.();
	}

	/** 原常驻连接仍存活时恢复空闲保活定时器（用于启动失败回滚）。 */
	private restorePersistentIdleTimerIfAlive(): void {
		const target = this.persistent;
		if (!target || !target.connection.isAlive()) return;
		this.schedulePersistentIdleTimer(this.keepAliveIdleMs);
	}

	private async stopPersistent(): Promise<void> {
		const state = this.persistent;
		unregisterPersistentEngine(this);
		if (!state) return;
		this.clearPersistentIdleTimer();
		this.persistent = undefined;
		await state.connection.stop().catch(() => undefined);
	}

	/** Optional cleanup hook invoked after each `sendPrompt` run settles. */
	protected async afterRunCleanup(): Promise<void> {}

	private stopRun(run: ActiveAcpRun): Promise<void> {
		if (run.stopped) return run.stopped;
		run.stopped = (async () => {
			if (run.cancelled) {
				for (const entry of Array.from(run.pendingApprovals.values())) entry.resolve("cancel");
				run.pendingApprovals.clear();
				await run.connection?.settleRequests();
				if (run.sessionId) await run.connection?.cancel(run.sessionId, this.cancelMode);
			}
			if (run.connection) await run.connection.stop();
			await run.done;
		})();
		return run.stopped;
	}

	async abort(): Promise<void> {
		if (!this.active) return;
		this.clearPersistentIdleTimer();
		this.active.cancelled = true;
		if (this.persistent?.connection === this.active.connection) {
			this.persistent = undefined;
		}
		await this.stopRun(this.active);
	}

	/** 供子类在修改底层磁盘会话状态后重置常驻子进程，确保下次请求重新 load 会话。 */
	protected async resetPersistent(): Promise<void> {
		await this.stopPersistent();
	}

	async dispose(): Promise<void> {
		driverLog.debug("acp_dispose", { driver: this.name });
		this.markDisposing();
		await this.abort();
		await this.stopPersistent();
	}
}
