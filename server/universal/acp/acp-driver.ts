import type { PromptAttachment, SlashCommandInfo } from "../../protocol.js";
import { BaseAgentDriver, type AgentEventSink, type AgentTurnUsage, type InternalMcpEndpoint } from "../driver-base.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import { AcpConnection, AcpRpcError } from "./connection.js";
import { createLogger } from "../../logger.js";
import {
	AcpSlashCommandState,
	DEFAULT_ACP_FLAVOR,
	forkAcpSession,
	negotiateAcpCapabilities,
	type AcpAdapterFlavor,
	type AcpNegotiatedCapabilities,
	type AcpRequestContext,
	type AcpUpdateContext,
} from "./acp-flavor.js";
import {
	AcpSessionRestartRequested,
	AcpSessionSlot,
	AcpTurnRuntime,
	DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	openAcpTurnSession,
	trySetAcpConfigOption,
	trySetAcpSessionMode,
	trySetAcpSessionModel,
	stopAcpRun,
	type AcpTurnHost,
	type ActiveAcpRun,
	type PersistentAcpState,
} from "./acp-session-slot.js";
import { buildAcpPromptContent, toAcpMcpServers } from "./protocol-helpers.js";
import { createTurnAcpConnection, ensureAcpPersistentConnection } from "./acp-turn-connection.js";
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
	/** 为 true 时 env 视为完整环境（替换继承环境），否则与 process.env 合并。 */
	inheritEnv?: boolean;
}
export interface AcpDriverBaseOptions {
	agentDir?: string;
	dataDir?: string;
}
/** 通用 ACP stdio 驱动基类：子类提供启动命令与可选的方言差异。 */
export abstract class AcpAgentDriver extends BaseAgentDriver {
	protected sessionId = "";
	protected systemPromptAppendix = "";
	protected internalMcp: InternalMcpEndpoint | null = null;
	protected disposed = false;
	private active?: ActiveAcpRun;
	private starting = false;
	private startAbortRequested = false;
	private readonly slot = new AcpSessionSlot();
	private readonly slashCommands = new AcpSlashCommandState();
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
	protected resolveLaunchAsync?(cwd: string, options?: { model?: string }): Promise<AcpLaunchSpec>;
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
	protected getLaunchReuseKey(launch: AcpLaunchSpec): string {
		return JSON.stringify({ file: launch.file, args: launch.args, env: launch.env ?? null });
	}
	protected getInitializeOptions(): AcpInitializeOptions {
		return {};
	}
	protected getCurrentModel(): string | undefined {
		return undefined;
	}
	protected getMcpServers(cwd: string): AcpMcpServer[] {
		const servers = withInternalMcpServer(
			collectEnabledMcpServers({ cwd, agentDir: this.baseOptions.agentDir, dataDir: this.baseOptions.dataDir }),
			this.internalMcp,
		);
		return toAcpMcpServers(servers);
	}
	protected getSessionParams(cwd: string, mcpServers: AcpMcpServer[]): Record<string, unknown> {
		return { cwd, mcpServers };
	}
	protected get adapterFlavor(): AcpAdapterFlavor {
		return DEFAULT_ACP_FLAVOR;
	}
	protected get negotiatedCapabilities(): AcpNegotiatedCapabilities | undefined {
		const initResult = this.active?.connection.initializeResult ?? this.slot.getPersistentInitResult();
		return initResult ? negotiateAcpCapabilities(initResult, this.adapterFlavor) : undefined;
	}
	protected enqueueConfigOp<T>(op: () => Promise<T>): Promise<T> {
		return this.slot.enqueueConfigOp(op);
	}
	/** 轮次开始钩子（在子进程启动前触发）。 */
	protected onTurnStarted(_ctx: { sessionId: string; prompt: string; sink: AgentEventSink }): void {}
	protected onTurnActivity(_sessionId: string): void {}
	protected onTurnFinished(_ctx: { sessionId: string; cancelled: boolean; errored: boolean }): void {}
	protected buildTurnCompletePayload(base: {
		usage?: AgentTurnUsage;
		model?: string;
		sessionId?: string;
		stopReason?: string;
	}): Parameters<AgentEventSink["onTurnComplete"]>[0] {
		return { ...(base.usage ? { usage: base.usage } : {}), ...(base.model !== undefined ? { model: base.model } : {}) };
	}
	protected formatLaunchError(error: unknown): Error {
		return error instanceof Error ? error : new Error(String(error));
	}
	protected formatSessionError(error: unknown): Error {
		return error instanceof Error ? error : new Error(String(error));
	}
	protected finishActiveTurnExternally(result: { error?: Error; stopReason?: string } = {}): boolean {
		const run = this.active;
		const settled = this.finishActiveTurn ? this.finishActiveTurn(result.error, result.stopReason) : false;
		if (settled && run?.connection) {
			if (this.slot.persistent?.connection === run.connection) void this.slot.stopPersistent(this);
			else {
				this.slot.detachIfConnection(run.connection, this);
				void run.connection.stop().catch(() => undefined);
			}
		}
		return settled;
	}
	protected async beforeSessionOpen(_connection: AcpConnection, _initResult: AcpInitializeResult): Promise<void> {}
	protected onSessionInitialized(_initResult: AcpInitializeResult, _sessionResult: Record<string, any>): void {}
	protected async configureSession(
		_conn: AcpConnection,
		_sid: string,
		_init: AcpInitializeResult,
		_res: Record<string, any>,
	): Promise<void> {}
	protected trySetSessionModel(
		conn: AcpConnection,
		sessionId: string,
		modelId: string,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<Record<string, any> | undefined> {
		return this.enqueueConfigOp(() => trySetAcpSessionModel(conn, sessionId, modelId, timeoutMs));
	}
	protected async trySetSessionMode(
		conn: AcpConnection,
		sessionId: string,
		modeId: string,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<void> {
		await this.enqueueConfigOp(() => trySetAcpSessionMode(conn, sessionId, modeId, timeoutMs));
	}
	protected trySetConfigOption(
		conn: AcpConnection,
		sessionId: string,
		configId: string,
		value: unknown,
		timeoutMs = DEFAULT_CONFIG_OPTION_TIMEOUT_MS,
	): Promise<Record<string, any> | undefined> {
		return this.enqueueConfigOp(() => trySetAcpConfigOption(conn, sessionId, configId, value, timeoutMs));
	}
	protected buildPromptContent(
		prompt: string,
		attachments: PromptAttachment[] | undefined,
	): ReturnType<typeof buildAcpPromptContent> {
		return buildAcpPromptContent(prompt, attachments, {
			systemPromptAppendix: this.systemPromptAppendix,
			hasExistingSession: Boolean(this.sessionId),
			driverLabel: this.name,
		});
	}
	protected ensurePersistentConnection(opts?: {
		allowBusyReuse?: boolean;
		model?: string;
		canRestart?: () => boolean;
	}): Promise<AcpConnection> {
		const cwd = this.cwd;
		const launchOpts = opts?.model ? { model: opts.model } : undefined;
		return ensureAcpPersistentConnection({
			slot: this.slot,
			host: this,
			cwd,
			acpLabel: this.acpLabel,
			launch: { file: "", args: [] },
			launchKey: "",
			mcpKey: "",
			resolveLaunch: async () => {
				const launch = this.resolveLaunchAsync
					? await this.resolveLaunchAsync(cwd, launchOpts)
					: this.resolveLaunch(cwd);
				return { launch, launchKey: this.getLaunchReuseKey(launch), mcpKey: JSON.stringify(this.getMcpServers(cwd)) };
			},
			initOptions: this.getInitializeOptions(),
			beforeSessionOpen: (conn, init) => this.beforeSessionOpen(conn, init),
			onIdleUpdate: (msg) => this.onIdleUpdate(msg),
			keepAliveIdleMs: this.keepAliveIdleMs,
			hasActiveTurn: () => this.hasActiveTurn(),
			allowBusyReuse: opts?.allowBusyReuse,
			canRestart: opts?.canRestart,
		});
	}
	protected get autoAuthenticateOnSessionError(): boolean {
		return false;
	}
	protected onCustomUpdate(_update: Record<string, any>, _ctx: AcpUpdateContext): void {}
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
	override invalidateSession(sessionId: string): void {
		this.slot.invalidateLoadedSession(sessionId);
	}
	/** 通过 `session/fork` 原生分叉会话，不支持时返回空字符串交由通用层重建分支。 */
	override async forkSession(sessionId: string): Promise<string> {
		if (!sessionId || this.disposed) return "";
		const cwd = this.cwd;
		return forkAcpSession({
			cwd,
			sessionId,
			acpLabel: this.acpLabel,
			driverName: this.name,
			initOptions: this.getInitializeOptions(),
			autoAuthenticate: this.autoAuthenticateOnSessionError,
			resolveLaunch: async () => (this.resolveLaunchAsync ? this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd)),
			beforeSessionOpen: (conn, init) => this.beforeSessionOpen(conn, init),
			getMcpServers: () => this.getMcpServers(cwd),
			getSessionParams: (mcp) => this.getSessionParams(cwd, mcp),
			negotiateCaps: (init) => negotiateAcpCapabilities(init, this.adapterFlavor),
		});
	}
	getActiveSessionId(): string {
		return this.sessionId;
	}
	/** 覆写基类可选探测：当前活跃或常驻保活连接任一生效即视为持有存活子进程。 */
	override hasLiveProcess(): boolean {
		return Boolean(this.active?.connection.isAlive() || this.slot.isAlive());
	}
	protected getPersistentAcpConnection(
		sessionId = this.sessionId,
	): { connection: AcpConnection; sessionId: string } | undefined {
		if (this.hasActiveTurn()) return undefined;
		return this.slot.getPersistentConnection(sessionId, this.cwd);
	}
	protected onIdleUpdate(_notification: { method: string; params: Record<string, any> }): void {}
	protected getPersistentConnectionRaw(): AcpConnection | undefined {
		return this.slot.persistent?.connection;
	}
	/** 记录当前常驻连接已加载的会话 ID，供方言在复用连接路径同步状态。 */
	protected setLoadedSession(sessionId: string): void {
		const state = this.slot.persistent;
		if (!state) return;
		state.loadedSessionId = sessionId;
		state.hasBoundSession = true;
	}
	protected clearIdleTimer(): void {
		this.slot.clearIdleTimer();
	}
	protected restoreIdleTimer(): void {
		this.slot.restoreIdleTimerIfAlive(this.keepAliveIdleMs, this, () => this.hasActiveTurn());
	}
	protected acquireSlotWork(): void {
		this.slot.acquireWork();
	}
	protected releaseSlotWork(): void {
		this.slot.releaseWork();
	}
	protected get slotWorkLeases(): number {
		return this.slot.activeWorkLeases;
	}
	protected withIdleRequestHandler<T>(
		h: (req: AcpServerRequest) => Promise<unknown>,
		fn: () => Promise<T>,
	): Promise<T> {
		return this.slot.withIdleRequestHandler(h, fn);
	}
	protected isStartingAcpTurn(): boolean {
		return this.starting;
	}
	protected requestStartAbort(): void {
		if (this.starting) this.startAbortRequested = true;
	}
	protected stopPersistent(): Promise<void> {
		return this.slot.stopPersistent(this);
	}
	protected onPersistentStopped(): void {}
	protected markDisposing(): void {
		this.disposed = true;
		if (this.starting) this.startAbortRequested = true;
		if (this.active) this.active.cancelled = true;
	}
	hasActiveTurn(): boolean {
		return Boolean(this.active || this.starting || this.slot.activeWorkLeases > 0);
	}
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
		return this.slashCommands.list();
	}
	handlesNativeSlashCommand(name: string): boolean {
		return this.slashCommands.handles(name);
	}
	consumeSlashCommandsChanged(): boolean {
		return this.slashCommands.consumeChanged();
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
		this.startAbortRequested = false;
		try {
			try {
				await this.runPromptTurn(prompt, attachments, sink);
			} finally {
				this.starting = false;
				this.startAbortRequested = false;
			}
		} finally {
			await this.afterRunCleanup().catch(() => undefined);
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
		const content = this.buildPromptContent(prompt, attachments);
		let launch: AcpLaunchSpec;
		try {
			launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
		} catch (error) {
			this.slot.restoreIdleTimerIfAlive(idleMs, this, isBusy);
			throw this.formatLaunchError(error);
		}
		if (this.disposed || this.startAbortRequested) {
			this.slot.restoreIdleTimerIfAlive(idleMs, this, isBusy);
			return;
		}
		let mcpServers = this.getMcpServers(cwd);
		let launchKey = this.getLaunchReuseKey(launch);
		let mcpKey = JSON.stringify(mcpServers);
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
		if (this.disposed || this.startAbortRequested) return;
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
			onCrossSessionUpdate: (msg) => this.onIdleUpdate(msg),
			setAvailableCommands: (commands) => this.slashCommands.set(commands),
		};
		const runtime = new AcpTurnRuntime(run, host, finish);
		run.runtime = runtime;
		this.finishActiveTurn = runtime.finishTurn;
		this.onTurnStarted({ sessionId: this.sessionId, prompt, sink });
		let persistentState = reusingConnection ? this.slot.persistent : undefined;
		let connection: AcpConnection;
		const createConnection = (): AcpConnection => {
			const res = createTurnAcpConnection({
				existingState: persistentState,
				keepAlive,
				cwd,
				acpLabel: this.acpLabel,
				launch,
				launchKey,
				mcpKey,
				slot: this.slot,
				onUpdate: (msg) => runtime.onUpdate(msg),
				onRequest: (req) => runtime.handleRequest(req),
			});
			persistentState = res.persistentState;
			return res.connection;
		};
		try {
			connection = createConnection();
		} catch (error) {
			// 启动失败：清理 active 并恢复原常驻连接保活定时器
			const launchError = this.formatLaunchError(error);
			driverLog.error("acp_spawn_failed", { driver: this.name, err: launchError });
			if (this.active === run) this.active = undefined;
			if (this.finishActiveTurn === runtime.finishTurn) this.finishActiveTurn = undefined;
			this.onTurnFinished({ sessionId: run.sessionId, cancelled: false, errored: true });
			finish();
			this.slot.restoreIdleTimerIfAlive(idleMs, this, isBusy);
			throw launchError;
		}
		run.connection = connection;
		let restarted = false;
		try {
			for (;;) {
				try {
					let initResult: AcpInitializeResult;
					if (reusingConnection && persistentState?.initResult) {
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
							flavor.retryResumeOnce === true,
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
					break;
				} catch (error) {
					if (!(error instanceof AcpSessionRestartRequested) || restarted || this.disposed || run.cancelled) {
						throw error;
					}
					restarted = true;
					if (persistentState && this.slot.persistent === persistentState) {
						await this.slot.stopPersistent(this);
					} else {
						this.slot.detachIfConnection(connection);
						await connection.stop().catch(() => undefined);
					}
					persistentState = undefined;
					launch = this.resolveLaunchAsync ? await this.resolveLaunchAsync(cwd) : this.resolveLaunch(cwd);
					if (this.disposed || run.cancelled) {
						runtime.finishTurn();
						return;
					}
					mcpServers = this.getMcpServers(cwd);
					launchKey = this.getLaunchReuseKey(launch);
					mcpKey = JSON.stringify(mcpServers);
					connection = createConnection();
					run.connection = connection;
				}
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
			const gracefulKeep = run.cancelled && (flavor.gracefulAbortTimeoutMs ?? 0) > 0 && !this.disposed;
			const canKeepAlive =
				keepAlive &&
				Boolean(persistentState?.loadedSessionId) &&
				this.slot.persistent === persistentState &&
				(!run.cancelled || gracefulKeep) &&
				!runtime.errored &&
				!this.disposed &&
				connection.isAlive();
			if (canKeepAlive && persistentState) {
				persistentState.onUpdate = (msg) => this.onIdleUpdate(msg);
				persistentState.onRequest = async (req) => {
					throw new AcpRpcError(`Unsupported ${this.acpLabel} idle request: ${req.method}`, -32601);
				};
				this.slot.scheduleIdleTimer(idleMs, this, isBusy);
			} else {
				await this.stopRun(run, true);
				await this.cleanupStoppedConnection(connection, true);
			}
			if (this.finishActiveTurn === runtime.finishTurn) this.finishActiveTurn = undefined;
		}
	}
	private async cleanupStoppedConnection(connection: AcpConnection, alreadyStopped = false): Promise<void> {
		if (this.slot.persistent?.connection === connection) {
			await this.slot.stopPersistent(this, { skipConnectionStop: alreadyStopped });
		} else {
			this.slot.detachIfConnection(connection, this);
		}
	}
	protected async afterRunCleanup(): Promise<void> {}
	private stopRun(run: ActiveAcpRun, forceKill = false): Promise<{ keptAlive: boolean }> {
		const f = this.adapterFlavor;
		return stopAcpRun(run, this.cancelMode, {
			gracefulAbortTimeoutMs: forceKill ? 0 : f.gracefulAbortTimeoutMs,
			keepConnectionOnGraceful: !forceKill && !this.disposed,
			onBeforeAbort: f.onBeforeAbort,
		});
	}
	async abort(forceKill = false): Promise<void> {
		if (!this.active) {
			if (this.starting) this.startAbortRequested = true;
			return;
		}
		this.slot.clearIdleTimer();
		const run = this.active;
		run.cancelled = true;
		const { keptAlive } = await this.stopRun(run, forceKill);
		if (!keptAlive) await this.cleanupStoppedConnection(run.connection, true);
	}
	protected resetPersistent = (): Promise<void> => this.slot.stopPersistent(this);
	async dispose(): Promise<void> {
		driverLog.debug("acp_dispose", { driver: this.name });
		this.markDisposing();
		await this.abort(true);
		await this.slot.stopPersistent(this);
	}
}
