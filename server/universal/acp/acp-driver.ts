import type { PromptAttachment, SlashCommandInfo } from "../../protocol.js";
import { BaseAgentDriver, type AgentEventSink, type AgentTurnUsage, type InternalMcpEndpoint } from "../driver-base.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import { AcpConnection, AcpRpcError } from "./connection.js";
import { createLogger } from "../../logger.js";
import {
	DEFAULT_ACP_FLAVOR,
	isAcpAuthRetryError,
	negotiateAcpCapabilities,
	type AcpAdapterFlavor,
	type AcpNegotiatedCapabilities,
	type AcpRequestContext,
	type AcpUpdateContext,
} from "./acp-flavor.js";
import {
	AcpSessionSlot,
	AcpTurnRuntime,
	DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	openAcpTurnSession,
	trySetAcpConfigOption,
	trySetAcpSessionMode,
	trySetAcpSessionModel,
	type AcpTurnHost,
	type ActiveAcpRun,
	type PersistentAcpState,
} from "./acp-session-slot.js";
import { buildAcpPromptContent, toAcpMcpServers } from "./protocol-helpers.js";
import type {
	AcpAvailableCommand,
	AcpCancelMode,
	AcpInitializeOptions,
	AcpInitializeResult,
	AcpMcpServer,
	AcpServerRequest,
} from "./types.js";
export type { AcpRequestContext, AcpUpdateContext } from "./acp-flavor.js";
const driverLog = createLogger("acp-driver");
export interface AcpLaunchSpec {
	file: string;
	args: string[];
	env?: Record<string, string | undefined>;
}
export interface AcpDriverBaseOptions {
	agentDir?: string;
	dataDir?: string;
}
/**
 * Reusable base driver for any Agent Client Protocol (ACP) compliant agent over stdio.
 * Subclasses supply `id`, `name`, `capabilities`, `resolveLaunch`, and optional flavor/hook overrides.
 */
export abstract class AcpAgentDriver extends BaseAgentDriver {
	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;
	private active?: ActiveAcpRun;
	private starting = false;
	private readonly slot = new AcpSessionSlot();
	private nativeSlashCommands: AcpAvailableCommand[] = [];
	private slashCommandsChanged = false;
	private approvalSeq = 0;
	private finishActiveTurn?: (error?: Error, stopReason?: string) => boolean;
	/** 只读视图：兼容既有子类/单测对常驻连接状态的读取，写入统一由 slot 负责。 */
	private get persistent(): PersistentAcpState | undefined {
		return this.slot.persistent;
	}
	constructor(
		cwd: string,
		protected readonly baseOptions: AcpDriverBaseOptions = {},
	) {
		super(cwd);
	}
	/** Subclass must return the command & argv to spawn the ACP stdio server. */
	protected abstract resolveLaunch(cwd: string): AcpLaunchSpec;
	protected resolveLaunchAsync?(cwd: string): Promise<AcpLaunchSpec>;
	protected get acpLabel(): string {
		return `${this.name} ACP`;
	}
	protected get cancelMode(): AcpCancelMode {
		return "request";
	}
	protected get inputTokensExcludeCached(): boolean {
		return false;
	}
	protected get keepAliveIdleMs(): number {
		return 0;
	}
	protected get keepAlivePersistent(): boolean {
		return this.keepAliveIdleMs > 0;
	}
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
			collectEnabledMcpServers({ cwd, agentDir: this.baseOptions.agentDir, dataDir: this.baseOptions.dataDir }),
			this.internalMcp,
		);
		return toAcpMcpServers(servers);
	}
	/** Override to attach extra fields (e.g. `_meta`) to `session/new` / `session/load` params. */
	protected getSessionParams(cwd: string, mcpServers: AcpMcpServer[]): Record<string, unknown> {
		return { cwd, mcpServers };
	}
	/** 方言声明：子类按需覆写差异点，默认无任何定制。 */
	protected get adapterFlavor(): AcpAdapterFlavor {
		return DEFAULT_ACP_FLAVOR;
	}
	/** 当前活跃或常驻连接经协商得到的能力快照。 */
	protected get negotiatedCapabilities(): AcpNegotiatedCapabilities | undefined {
		const initResult = this.active?.connection.initializeResult ?? this.slot.getPersistentInitResult();
		return initResult ? negotiateAcpCapabilities(initResult, this.adapterFlavor) : undefined;
	}
	/** 配置 RPC 串行入口：子类在空闲态即时下发配置时也应经此排队。 */
	protected enqueueConfigOp<T>(op: () => Promise<T>): Promise<T> {
		return this.slot.enqueueConfigOp(op);
	}
	/** 轮次开始钩子（在子进程启动前触发）。 */
	protected onTurnStarted(_ctx: { sessionId: string; prompt: string; sink: AgentEventSink }): void {}
	/** 轮次活动钩子：收到当前会话有效 `session/update` 或服务端请求时触发，供子类 watchdog 刷新活跃时间。 */
	protected onTurnActivity(_sessionId: string): void {}
	/** 轮次结束钩子（幂等收口后触发）。 */
	protected onTurnFinished(_ctx: { sessionId: string; cancelled: boolean; errored: boolean }): void {}
	/** 构造 `onTurnComplete` 载荷；默认保持既有 `{ usage?, model? }` 形状不变。 */
	protected buildTurnCompletePayload(base: {
		usage?: AgentTurnUsage;
		model?: string;
		sessionId?: string;
		stopReason?: string;
	}): Parameters<AgentEventSink["onTurnComplete"]>[0] {
		return {
			...(base.usage ? { usage: base.usage } : {}),
			...(base.model !== undefined ? { model: base.model } : {}),
		};
	}
	/** 启动阶段失败错误转换（供子类定制文案）。 */
	protected formatLaunchError(error: unknown): Error {
		return error instanceof Error ? error : new Error(String(error));
	}
	/** 会话初始化/轮次失败错误转换（供子类定制文案）。 */
	protected formatSessionError(error: unknown): Error {
		return error instanceof Error ? error : new Error(String(error));
	}
	/** 供子类 watchdog / 本地完成对账安全收口当前活跃回合（内部复用幂等 finishTurn，并断开卡死连接解除 prompt 阻塞）。 */
	protected finishActiveTurnExternally(result: { error?: Error; stopReason?: string } = {}): boolean {
		const run = this.active;
		const settled = this.finishActiveTurn ? this.finishActiveTurn(result.error, result.stopReason) : false;
		if (settled && run?.connection) {
			this.slot.detachIfConnection(run.connection);
			void run.connection.stop().catch(() => undefined);
		}
		return settled;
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
	/** 最佳努力 `session/set_model`（自动经配置串行队列）。 */
	protected async trySetSessionModel(
		connection: AcpConnection,
		sessionId: string,
		modelId: string,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<Record<string, any> | undefined> {
		return this.enqueueConfigOp(() => trySetAcpSessionModel(connection, sessionId, modelId, timeoutMs));
	}
	/** 最佳努力 `session/set_mode`（自动经配置串行队列）。 */
	protected async trySetSessionMode(
		connection: AcpConnection,
		sessionId: string,
		modeId: string,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<void> {
		await this.enqueueConfigOp(() => trySetAcpSessionMode(connection, sessionId, modeId, timeoutMs));
	}
	/** 最佳努力 `session/set_config_option`（自动经配置串行队列）。 */
	protected async trySetConfigOption(
		connection: AcpConnection,
		sessionId: string,
		configId: string,
		value: unknown,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<Record<string, any> | undefined> {
		return this.enqueueConfigOp(() => trySetAcpConfigOption(connection, sessionId, configId, value, timeoutMs));
	}
	/** 是否在 `session/new` / `session/load` 返回 -32000 鉴权错误时自动调用 `authenticate` 重试一次。 */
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
			const caps = negotiateAcpCapabilities(initResult, this.adapterFlavor);
			if (!caps.forkSession) return "";
			const params = { ...this.getSessionParams(cwd, this.getMcpServers(cwd)), sessionId };
			const forkRequest = async () => {
				try {
					return await conn.request<Record<string, any>>("session/fork", params, 15_000);
				} catch (error) {
					const methodId = caps.authMethodId ?? "";
					if (!this.autoAuthenticateOnSessionError || !isAcpAuthRetryError(error, methodId)) throw error;
					await conn.request("authenticate", { methodId }, 15_000);
					return await conn.request<Record<string, any>>("session/fork", params, 15_000);
				}
			};
			const forked = await forkRequest();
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
		return Boolean(this.active?.connection.isAlive() || this.slot.isAlive());
	}
	/** 返回空闲常驻保活连接与已加载会话 ID（供子类在空闲态即时下发配置）。 */
	protected getPersistentAcpConnection(): { connection: AcpConnection; sessionId: string } | undefined {
		return this.slot.getPersistentConnection(this.sessionId, this.cwd);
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
	protected getActiveAcpRun(): ActiveAcpRun | undefined {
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
		const flavor = this.adapterFlavor;
		const isBusy = () => this.hasActiveTurn();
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
			this.slot.restoreIdleTimerIfAlive(idleMs, this, isBusy);
			throw this.formatLaunchError(error);
		}
		const mcpServers = this.getMcpServers(cwd);
		const launchKey = this.getLaunchReuseKey(launch);
		const mcpKey = JSON.stringify(mcpServers);
		this.slot.clearIdleTimer();
		const reusingConnection = this.slot.canReuse({
			keepAlive,
			cwd,
			launchKey,
			mcpKey,
			targetSessionId: this.sessionId,
			requireCleanProcessOnSessionSwitch: flavor.requireCleanProcessOnSessionSwitch,
		});
		if (!reusingConnection && this.slot.persistent) {
			try {
				await this.slot.stopPersistent(this);
			} catch (error) {
				this.slot.restoreIdleTimerIfAlive(idleMs, this, isBusy);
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
			done: new Promise<void>((resolve) => (finish = resolve)),
		};
		this.active = run;
		const host: AcpTurnHost = {
			flavor,
			cwd,
			acpLabel: this.acpLabel,
			driverName: this.name,
			inputTokensExcludeCached: this.inputTokensExcludeCached,
			setSessionId: (sessionId) => (this.sessionId = sessionId),
			getCurrentModel: () => this.getCurrentModel(),
			currentPermissionMode: () => this.currentPermissionMode?.() ?? "",
			nextApprovalId: () => ++this.approvalSeq,
			buildTurnCompletePayload: (base) => this.buildTurnCompletePayload(base),
			onCustomUpdate: (update, ctx) => this.onCustomUpdate(update, ctx),
			onCustomRequest: (request, ctx) => this.onCustomRequest(request, ctx),
			onTurnActivity: (sessionId) => this.onTurnActivity(sessionId),
			onTurnFinished: (ctx) => {
				if (this.active === run) this.active = undefined;
				this.onTurnFinished(ctx);
			},
			setAvailableCommands: (commands) => {
				this.nativeSlashCommands = commands;
				this.slashCommandsChanged = true;
			},
		};
		const runtime = new AcpTurnRuntime(run, host, finish);
		this.finishActiveTurn = runtime.finishTurn;
		this.onTurnStarted({ sessionId: this.sessionId, prompt, sink });
		let persistentState = reusingConnection ? this.slot.persistent : undefined;
		let connection: AcpConnection;
		let spawned: ReturnType<typeof spawnChildPiped> | undefined;
		const spawn = () =>
			spawnChildPiped({ cmd: launch.file, args: launch.args, cwd, ...(launch.env ? { env: launch.env } : {}) });
		try {
			if (persistentState) {
				persistentState.onUpdate = (msg) => runtime.onUpdate(msg);
				persistentState.onRequest = (req) => runtime.handleRequest(req);
				connection = persistentState.connection;
			} else if (keepAlive) {
				spawned = spawn();
				const state: PersistentAcpState = {
					connection: undefined as unknown as AcpConnection,
					initResult: undefined as unknown as AcpInitializeResult,
					cwd,
					launchKey,
					mcpKey,
					loadedSessionId: "",
					hasBoundSession: false,
					idleTimer: null,
					onUpdate: (msg) => runtime.onUpdate(msg),
					onRequest: (req) => runtime.handleRequest(req),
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
				this.slot.attachPersistent(state);
			} else {
				spawned = spawn();
				connection = new AcpConnection(
					spawned.child,
					spawned,
					this.acpLabel,
					(msg) => runtime.onUpdate(msg),
					(req) => runtime.handleRequest(req),
				);
			}
		} catch (error) {
			// 启动失败：停止已拉起的子进程、清理 active 并恢复原常驻连接保活定时器
			const launchError = this.formatLaunchError(error);
			driverLog.error("acp_spawn_failed", { driver: this.name, err: launchError });
			if (spawned) await spawned.stop().catch(() => undefined);
			if (persistentState && this.slot.persistent === persistentState && !persistentState.connection) {
				this.slot.detachIfConnection(persistentState.connection);
			}
			if (this.active === run) this.active = undefined;
			if (this.finishActiveTurn === runtime.finishTurn) this.finishActiveTurn = undefined;
			this.onTurnFinished({ sessionId: run.sessionId, cancelled: false, errored: true });
			finish();
			this.slot.restoreIdleTimerIfAlive(idleMs, this, isBusy);
			throw launchError;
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
			const caps = negotiateAcpCapabilities(initResult, flavor);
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
				const opened = await openAcpTurnSession(
					connection,
					caps,
					this.sessionId,
					sessionParams,
					this.preferSessionResume,
					this.acpLabel,
					this.autoAuthenticateOnSessionError,
					(replaying) => (runtime.replaying = replaying),
				);
				run.sessionId = opened.sessionId;
				if (opened.sessionId && opened.sessionId !== this.sessionId) runtime.noteSession(opened.sessionId);
				if (persistentState) {
					persistentState.loadedSessionId = opened.sessionId;
					persistentState.hasBoundSession = true;
				}
				this.onSessionInitialized(initResult, opened.sessionResult);
				await this.configureSession(connection, run.sessionId, initResult, opened.sessionResult);
			}
			await runtime.runPromptLoop(connection, content);
			if (runtime.lastStopReason === "cancelled" && !run.cancelled) {
				runtime.finishTurn(new Error(`${this.name} turn cancelled`), runtime.lastStopReason);
			} else {
				runtime.finishTurn(undefined, runtime.lastStopReason);
			}
		} catch (error) {
			runtime.finishTurn(this.formatSessionError(error));
		} finally {
			const canKeepAlive =
				keepAlive &&
				Boolean(persistentState?.loadedSessionId) &&
				this.slot.persistent === persistentState &&
				!run.cancelled &&
				!runtime.errored &&
				!this.disposed &&
				connection.isAlive();
			if (canKeepAlive && persistentState) {
				persistentState.onUpdate = () => {};
				persistentState.onRequest = async (req) => {
					throw new AcpRpcError(`Unsupported ${this.acpLabel} idle request: ${req.method}`, -32601);
				};
				this.slot.scheduleIdleTimer(idleMs, this, isBusy);
			} else {
				this.slot.detachIfConnection(connection);
				await this.stopRun(run);
			}
			if (this.finishActiveTurn === runtime.finishTurn) this.finishActiveTurn = undefined;
			await this.afterRunCleanup().catch(() => undefined);
		}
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
		this.slot.clearIdleTimer();
		this.active.cancelled = true;
		this.slot.detachIfConnection(this.active.connection);
		await this.stopRun(this.active);
	}
	/** 供子类在修改底层磁盘会话状态后重置常驻子进程，确保下次请求重新 load 会话。 */
	protected async resetPersistent(): Promise<void> {
		await this.slot.stopPersistent(this);
	}
	async dispose(): Promise<void> {
		driverLog.debug("acp_dispose", { driver: this.name });
		this.markDisposing();
		await this.abort();
		await this.slot.stopPersistent(this);
	}
}
