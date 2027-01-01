import { statSync } from "node:fs";
import { createLogger } from "../../logger.js";
import { resolveEngineCliLaunch } from "../../engine-cli.js";
import type {
	PromptAttachment,
	QuestionAnswer,
	QuickAskMessage,
	SlashCommandInfo,
	UiQuestion,
} from "../../protocol.js";
import type {
	AgentCapabilities,
	AgentEventSink,
	AgentTurnMeta,
	DriverPermissionModeFallbackEvent,
} from "../driver-base.js";
import {
	maybeCleanupAfterAgyTurn,
	registerBillionContextDriver,
	resolveAgyProxyEnv,
} from "../../domains/billion-context-proxy.js";
import {
	isMagpieGatewayModelId,
	resolveAgyCliDataDirForModel,
	resolveAgyGeminiRoute,
} from "../../domains/agy-magpie-route.js";
import { stripAgyEnginePrefix } from "./agy.js";
import { getAgyTranscriptPath } from "../agy/agy-session-sync.js";
import {
	buildAgyPrompt,
	execAgySlashCommand,
	listAgyModels,
	probeAgy,
	type AgyCompactResult,
	type AgyDriverOptions,
	type AgySlashCommandContext,
} from "./agy.js";
import { getEngineIdleTimeoutMs } from "../../domains/engine-idle-timeout.js";
import {
	ACP_EFFORT_LEVELS,
	AcpAgentDriver,
	AcpRpcError,
	type AcpConnection,
	type AcpInitializeOptions,
	type AcpInitializeResult,
	type AcpLaunchSpec,
	type AcpPermissionRequestParams,
	type AcpRequestContext,
	type AcpServerRequest,
	type AcpUpdateContext,
	type ActiveAcpRun,
	type AcpAdapterFlavor,
} from "../acp/index.js";
import { AcpSessionRestartRequested } from "../acp/acp-session-slot.js";
import { AGY_QUICK_ASK_AGENT_NAME, ensureAgyQuickAskDir } from "../agy/agy-quick-ask-prompt.js";
import {
	AGY_DEFAULT_PERMISSION_MODE,
	AGY_PERMISSION_MODES,
	buildAgyAcpSpawnArgs,
	PI_OWNED_SLASH,
	DEFAULT_ACP_SLASH_COMMANDS,
	agyEngineModeFor,
	agyUsesSkipPermissions,
	buildAgyElicitationQuestions,
	buildAgyElicitationResponse,
	buildAgyPromptBlocks,
	buildAgySystemPromptMeta,
	extractAgyToolOutput,
	mergeAgySlashCommands,
	pickAgyAllowOnceOption,
	type AgyPendingElicitation,
	type AgySessionUpdate,
	type AgyTurnState,
} from "./agy-acp-protocol.js";
import {
	clearAgyHookRetryTimers,
	finalizeAgyTurn,
	flushPendingAgyHookEvents,
	reconcilePendingAgyTools,
} from "./agy-acp-hooks.js";
import {
	AgyConnectRpcCache,
	executeAgyAcpFork,
	executeAgyAcpRevert,
	type AgyHistoryContext,
	type AgyRevertOptions,
} from "./agy-acp-history.js";
import {
	cancelPendingAgyElicitations,
	handleAgyElicitationCreate,
	handleAgyPermissionRequest,
	respondAgyQuestion,
} from "./agy-acp-protocol.js";
import { dispatchAgySessionUpdate, drainAgySteerState, steerAgyTurn } from "./agy-acp-steer.js";
import {
	compactSessionWithHost,
	prepareIdleSessionWithHost,
	runEphemeralPromptWithHost,
	type AgyEphemeralHost,
} from "./agy-acp-ephemeral.js";

const agyAcpLog = createLogger("driver-agy-acp");

export { buildAgyAcpSpawnArgs } from "./agy-acp-protocol.js";
export { flushPendingAgyHookEvents, reconcilePendingAgyTools } from "./agy-acp-hooks.js";

export interface AgyAcpEphemeralPromptParams {
	messages: QuickAskMessage[];
	model?: string | null;
	thinkingLevel?: string;
	systemPrompt?: string;
	signal?: AbortSignal;
	onDelta?: (delta: string) => void;
}

/** 探测 Antigravity ACP 引擎（底层共用 agy 二进制）。 */
export async function probeAgyAcp(
	executablePath?: string,
): Promise<{ installed: boolean; version?: string; error?: string }> {
	return probeAgy(executablePath);
}

let sharedQuickAskAcpDriver: AgyAcpDriver | null = null;

/** 获取全服务端共享的随手问极简 AgyAcpDriver 单例（独立进程 + `--agent quick-ask`）。 */
export function getQuickAskAcpDriver(): AgyAcpDriver {
	if (!sharedQuickAskAcpDriver) {
		sharedQuickAskAcpDriver = new AgyAcpDriver(ensureAgyQuickAskDir(), {
			extraArgs: ["--agent", AGY_QUICK_ASK_AGENT_NAME],
		});
	}
	return sharedQuickAskAcpDriver;
}

/** Antigravity ACP 驱动（通过常驻 `agy acp --stdio` JSON-RPC 2.0 通信，继承通用 ACP 基类）。 */
export class AgyAcpDriver extends AcpAgentDriver {
	readonly id = "agy-acp";
	readonly name = "Antigravity (ACP)";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		systemPromptChannel: "append-flag",
	};
	executablePath?: string;
	extraArgs: string[];
	quickAskDir?: string;
	currentModel = "default";
	currentThinkingLevel = "off";
	compactingPromise: Promise<AgyCompactResult> | null = null;
	activeStderr = "";
	activeProxyKey = "";
	activeSkipPermissions = true;
	activeGeminiRouteKey = "";
	unregisterProxyDriver: (() => void) | null = null;
	loadedSessions = new Map<string, { cwd: string; modelId: string; effort: string; mode?: string }>();
	turnSeq = 0;
	activeTurns = new Map<string, AgyTurnState>();
	mainTurnSessionId: string | null = null;
	agySlashCommands = new Map<string, { zh: string; en: string }>(
		DEFAULT_ACP_SLASH_COMMANDS.map(([name, zh, en]) => [name, { zh, en }]),
	);
	agySlashCommandsChanged = false;
	lastContextWindow = 0;
	lastContextTokens = 0;
	completedElicitationOutputs = new Map<string, { output: string; isError: boolean }>();
	pendingPromptPrepares = 0;
	private agentDir?: string;
	private dataDir?: string;
	private pendingElicitations = new Map<string, AgyPendingElicitation>();
	private connectRpcCache = new AgyConnectRpcCache();
	private agentVersion: string | null = null;
	private suppressReplaySessionIds = new Set<string>();
	private sessionTitleListener?: (sessionId: string, title: string) => void;
	private permissionModeFallbackListener?: (event: DriverPermissionModeFallbackEvent) => void;
	private closingProcess = false;
	private pendingLaunchMeta = { proxyKey: "", skipPermissions: true, geminiRouteKey: "" };
	private permissionMode: string = AGY_DEFAULT_PERMISSION_MODE;
	private sessionConfigRetryUsed = false;
	private sessionReadyForTurn = false;
	private promptSeq = 0;

	constructor(cwd: string, options: AgyDriverOptions = {}) {
		super(cwd, { agentDir: options.agentDir, dataDir: options.dataDir });
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
		this.quickAskDir = options.quickAskDir;
		this.agentDir = options.agentDir;
		this.dataDir = options.dataDir;
		this.unregisterProxyDriver = registerBillionContextDriver(this);
	}

	protected override get keepAliveIdleMs(): number {
		return getEngineIdleTimeoutMs();
	}
	protected override get preferSessionResume(): boolean {
		return true;
	}
	protected override get inputTokensExcludeCached(): boolean {
		return true;
	}
	protected override get cancelMode() {
		return "notification" as const;
	}
	protected override getCurrentModel(): string | undefined {
		return this.currentModel;
	}

	/** 构造 ACP session 所需的 MCP 服务列表；外部引擎不再接收 pi 侧 MCP 配置。 */
	protected override getMcpServers(_cwd: string = this.cwd) {
		return [];
	}

	protected override getSessionParams(cwd: string, mcpServers: ReturnType<AgyAcpDriver["getMcpServers"]>) {
		const sessionMeta = this.buildSystemPromptMeta();
		return { cwd, mcpServers, ...(sessionMeta ? { _meta: sessionMeta } : {}) };
	}

	protected override getInitializeOptions(): AcpInitializeOptions {
		return {
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
				elicitation: { form: {} },
			} as any,
			clientInfo: { name: "pi-web-ui", version: "1.0.0" } as any,
		};
	}

	protected resolveLaunch(cwd: string): AcpLaunchSpec {
		const args = buildAgyAcpSpawnArgsFor(this, cwd, agyUsesSkipPermissions(this.permissionMode), null);
		const launch = resolveEngineCliLaunch("agy", { executablePath: this.executablePath, cwd });
		return { file: launch.file, args: [...launch.args, ...args] };
	}

	protected override async resolveLaunchAsync(cwd: string, options?: { model?: string }): Promise<AcpLaunchSpec> {
		const proxyCfg = await resolveAgyProxyEnv();
		const skipPermissions = agyUsesSkipPermissions(this.permissionMode);
		const targetModel = options?.model ?? this.currentModel;
		const geminiRoute = resolveAgyGeminiRoute(stripAgyEnginePrefix(targetModel));
		const args = buildAgyAcpSpawnArgsFor(this, cwd, skipPermissions, geminiRoute.geminiDir);
		const launch = resolveEngineCliLaunch("agy", { executablePath: this.executablePath, cwd });
		// 仅暂存待提交元数据，待旧连接 stop 完成且新连接 initialize 成功后于 beforeSessionOpen 落位
		this.pendingLaunchMeta = {
			proxyKey: proxyCfg.proxyKey,
			skipPermissions,
			geminiRouteKey: geminiRoute.routeKey,
		};
		return { file: launch.file, args: [...launch.args, ...args], env: proxyCfg.env, inheritEnv: true };
	}

	protected override getLaunchReuseKey(launch: AcpLaunchSpec): string {
		return JSON.stringify({
			file: launch.file,
			args: launch.args,
			env: launch.env ?? null,
			proxyKey: this.pendingLaunchMeta.proxyKey,
			skipPermissions: this.pendingLaunchMeta.skipPermissions,
			geminiRouteKey: this.pendingLaunchMeta.geminiRouteKey,
		});
	}

	protected override buildPromptContent(prompt: string, attachments: PromptAttachment[] | undefined) {
		return buildAgyPromptBlocks(prompt, attachments) as any;
	}

	protected override get adapterFlavor(): AcpAdapterFlavor {
		return {
			retryResumeOnce: true,
			disableApprovalEdit: true,
			gracefulAbortTimeoutMs: 2_000,
			onBeforeAbort: () => this.cancelPendingElicitations(),
			pickPermissionOption: (options, decision) => {
				if (decision === "deny") {
					const reject =
						options?.find((o) => /^reject_once$/i.test(String(o.kind || o.optionId || ""))) ??
						options?.find((o) => /reject|deny/i.test(String(o.kind || o.optionId || "")));
					return reject?.optionId;
				}
				return pickAgyAllowOnceOption(options ?? [])?.optionId;
			},
			detectCapabilities: (_init, base) => ({
				...base,
				resumeSession: true,
				forkSession: true,
				closeSession: true,
			}),
			handleSessionUpdate: (update, ctx) => this.handleAgySessionUpdate(update as AgySessionUpdate, ctx),
			beforeFinishTurn: (ctx) => this.beforeAgyTurnFinish(ctx.sessionId),
		};
	}

	/** 供基类在常驻连接空闲时转发的 session/update（会话标题/命令列表/临时会话流式）。 */
	protected override onIdleUpdate(notification: { method: string; params: Record<string, any> }): void {
		if (notification.method !== "session/update") return;
		const params = notification.params ?? {};
		const update = (params.update ?? {}) as AgySessionUpdate;
		const sid = typeof params.sessionId === "string" ? params.sessionId : "";
		if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
			this.updateNativeSlashCommands(update.availableCommands);
			return;
		}
		if (update.sessionUpdate === "session_info_update") {
			const title = typeof update.title === "string" ? update.title.trim() : "";
			if (sid && title && !this.suppressReplaySessionIds.has(sid)) this.sessionTitleListener?.(sid, title);
			return;
		}
		if (sid && this.suppressReplaySessionIds.has(sid)) return;
		const turn = sid
			? this.activeTurns.get(sid)
			: this.activeTurns.size === 1
				? this.activeTurns.values().next().value
				: undefined;
		if (!turn || turn.aborted) return;
		dispatchAgySessionUpdate(this.updateDeps(), update, turn);
	}

	protected override onPersistentStopped(): void {
		this.activeProxyKey = "";
		this.activeSkipPermissions = true;
		this.activeGeminiRouteKey = "";
		this.loadedSessions.clear();
		for (const turn of this.activeTurns.values()) {
			clearAgyHookRetryTimers(turn);
			turn.aborted = true;
		}
		this.activeTurns.clear();
		this.mainTurnSessionId = null;
		this.connectRpcCache.reset();
		this.agentVersion = null;
		this.suppressReplaySessionIds.clear();
		this.completedElicitationOutputs.clear();
		this.cancelPendingElicitations();
	}

	hasActiveTurn(): boolean {
		return (
			super.hasActiveTurn() ||
			this.activeTurns.size > 0 ||
			this.compactingPromise !== null ||
			this.pendingPromptPrepares > 0
		);
	}
	private hasOtherActiveWork(selfPrepareCount = 0, selfTurnSid?: string, excludeCompact = false): boolean {
		if (this.getActiveAcpRun() || this.isStartingAcpTurn()) return true;
		if (!excludeCompact && this.compactingPromise !== null) return true;
		const otherTurns = selfTurnSid
			? Array.from(this.activeTurns.keys()).filter((sid) => sid !== selfTurnSid).length
			: this.activeTurns.size;
		if (otherTurns > 0) return true;
		return Math.max(this.pendingPromptPrepares, this.slotWorkLeases) > selfPrepareCount;
	}

	getActiveProxyKey(): string {
		return this.activeProxyKey;
	}

	/** 供 billion-context 代理同步与测试调用：主动停止常驻进程并按中断收口当前回合。 */
	stopPersistentProcess(): void {
		this.closingProcess = true;
		if (this.isStartingAcpTurn() && !this.getActiveAcpRun()) {
			this.requestStartAbort();
		}
		if (this.getActiveAcpRun()) {
			this.finishActiveTurnExternally({ error: new Error("Antigravity ACP 进程已停止，本轮按中断处理") });
		}
		void this.stopPersistent();
	}

	override setCwd(cwd: string): void {
		if (this.cwd !== cwd) {
			super.setCwd(cwd);
			if (!this.hasActiveTurn() && !this.isStartingAcpTurn()) this.stopPersistentProcess();
		}
	}

	override async createSession(): Promise<string> {
		this.sessionId = "";
		return "";
	}
	override async resumeSession(sessionId: string): Promise<void> {
		await super.resumeSession(sessionId);
	}
	override getActiveSessionId(): string {
		return this.sessionId || "";
	}
	getSessionId(): string | null {
		return this.sessionId || null;
	}
	restoreSession(sessionId: string): void {
		void this.resumeSession(sessionId);
	}
	resetSession(): void {
		this.sessionId = "";
		this.loadedSessions.clear();
	}
	override invalidateSession(sessionId: string): void {
		if (sessionId) this.loadedSessions.delete(sessionId);
		super.invalidateSession(sessionId);
	}
	/**
	 * 定向中止同一 ACP 进程内运行中的子代理或外部会话：
	 * 复用现有活跃连接执行 session/resume → session/cancel → session/close，
	 * 不打断当前父会话 active run，也不冷启空进程。
	 */
	override async abortExternalSession(sessionId: string): Promise<boolean> {
		if (!sessionId || this.disposed) return false;
		const activeRun = this.getActiveAcpRun();
		if (activeRun?.sessionId === sessionId) {
			await this.abort();
			return true;
		}
		const conn = activeRun?.connection ?? this.getPersistentConnectionRaw();
		if (!conn || !conn.isAlive()) return false;
		const alreadyLoaded = this.loadedSessions.has(sessionId);
		return this.enqueueConfigOp(async () => {
			if (!conn.isAlive()) return false;
			this.suppressReplaySessionIds.add(sessionId);
			let resumed = false;
			try {
				if (!alreadyLoaded) {
					await conn.request("session/resume", { sessionId, cwd: this.cwd, mcpServers: [] }, 5000);
					resumed = true;
				}
				await conn.cancel(sessionId, "notification");
				return true;
			} catch (err) {
				agyAcpLog.warn("abort_external_session_failed", {
					sessionId,
					error: err instanceof Error ? err.message : String(err),
				});
				return false;
			} finally {
				if (resumed && conn.isAlive()) {
					await conn.request("session/close", { sessionId }, 3000).catch(() => undefined);
				}
				this.suppressReplaySessionIds.delete(sessionId);
			}
		});
	}
	override async dispose(): Promise<void> {
		this.unregisterProxyDriver?.();
		this.unregisterProxyDriver = null;
		await super.dispose();
	}

	override setThinkingLevel(level: string): void {
		this.currentThinkingLevel = level || "off";
	}
	override permissionModeOptions(): string[] {
		return [...AGY_PERMISSION_MODES];
	}
	override currentPermissionMode(): string {
		return this.permissionMode;
	}
	override setPermissionMode(mode: string): void {
		if (!(AGY_PERMISSION_MODES as readonly string[]).includes(mode)) return;
		this.permissionMode = mode;
		const connection = this.getPersistentConnectionRaw();
		if (!connection || !connection.isAlive()) return;
		const targetSkip = agyUsesSkipPermissions(mode);
		if (this.activeSkipPermissions !== targetSkip) {
			if (!this.hasActiveTurn()) this.stopPersistentProcess();
			return;
		}
		const sid = this.sessionId;
		if (sid) void this.applyEnginePermissionMode(connection, sid);
	}
	override onPermissionModeFallback(listener: (event: DriverPermissionModeFallbackEvent) => void): void {
		this.permissionModeFallbackListener = listener;
	}
	private async applyEnginePermissionMode(connection: AcpConnection, sid: string, throwOnError = false): Promise<void> {
		const requestedMode = this.permissionMode;
		const engineMode = agyEngineModeFor(requestedMode);
		const entry = this.loadedSessions.get(sid);
		if (entry && entry.mode === engineMode) return;
		try {
			await connection.request("session/set_mode", { sessionId: sid, modeId: engineMode }, 20_000);
			if (agyEngineModeFor(this.permissionMode) === engineMode && entry) entry.mode = engineMode;
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			console.warn(`[agy-acp] session/set_mode(${engineMode}) failed:`, reason);
			if (engineMode === "auto" && this.permissionMode === requestedMode) {
				// agy acp 拒绝 auto 时温和降级：回退到当前会话实际停留的模式并通知宿主刷新芯片与提示，本轮继续执行
				const fallbackMode =
					entry?.mode === "accept-edits" ? "acceptEdits" : entry?.mode === "plan" ? "plan" : "default";
				this.permissionMode = fallbackMode;
				this.permissionModeFallbackListener?.({ requestedMode, fallbackMode, reason });
				return;
			}
			if (throwOnError && (engineMode === "plan" || engineMode === "default")) {
				throw new Error(`切换权限模式失败（${engineMode}）：${reason}`);
			}
		}
	}
	private maybeCleanupAfterPermissionChange(): void {
		if (
			this.activeTurns.size === 0 &&
			this.getPersistentConnectionRaw()?.isAlive() &&
			this.activeSkipPermissions !== agyUsesSkipPermissions(this.permissionMode)
		) {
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
			this.lastContextWindow = 0;
			this.lastContextTokens = 0;
		}
	}

	override setSystemPromptAppendix(appendix: string): void {
		super.setSystemPromptAppendix(appendix);
	}
	buildSystemPromptMeta(overridePrompt?: string): Record<string, unknown> | undefined {
		return buildAgySystemPromptMeta(this.cwd, this.systemPromptAppendix, {
			quickAskDir: this.quickAskDir,
			extraArgs: this.extraArgs,
			overridePrompt,
		});
	}

	override async listModels(): Promise<Array<{ id: string; name: string }>> {
		return listAgyModels({ id: this.id, executablePath: this.executablePath });
	}
	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		const list: SlashCommandInfo[] = [
			{
				name: "usage",
				description: "查看当前 Antigravity 模型配额与重置时间",
				descriptionEn: "Show current Antigravity model quota & reset times",
				source: "builtin",
			},
		];
		for (const [name, desc] of this.agySlashCommands) {
			if (PI_OWNED_SLASH.has(name)) continue;
			list.push({
				name,
				description: desc.zh || desc.en || "Antigravity ACP 原生命令",
				descriptionEn: desc.en || desc.zh || "Antigravity ACP command",
				source: "extension",
			});
		}
		return list;
	}
	override async execSlashCommand(name: string, args: string, context?: AgySlashCommandContext): Promise<boolean> {
		return execAgySlashCommand({ executablePath: this.executablePath, cwd: this.cwd }, name, args, context);
	}
	override handlesNativeSlashCommand(name: string): boolean {
		if (PI_OWNED_SLASH.has(name)) return false;
		return this.agySlashCommands.has(name);
	}
	override consumeSlashCommandsChanged(): boolean {
		const changed = this.agySlashCommandsChanged;
		this.agySlashCommandsChanged = false;
		return changed;
	}
	updateNativeSlashCommands(commands: Array<{ name?: unknown; description?: unknown }>): void {
		const { nextMap, changed } = mergeAgySlashCommands(this.agySlashCommands, commands);
		if (nextMap.size > 0) {
			this.agySlashCommands = nextMap;
			if (changed) this.agySlashCommandsChanged = true;
		}
	}
	noteSessionId(sessionId: unknown, sink: AgentEventSink | null): void {
		if (typeof sessionId !== "string" || !sessionId || sessionId === this.sessionId) return;
		this.sessionId = sessionId;
		sink?.onSessionStarted?.(sessionId);
	}
	buildPrompt(prompt: string, attachments?: PromptAttachment[]): string {
		return buildAgyPrompt(prompt, attachments);
	}
	buildPromptBlocks(prompt: string, attachments?: PromptAttachment[]) {
		return buildAgyPromptBlocks(prompt, attachments);
	}
	getContextWindow(): number | undefined {
		return this.lastContextWindow > 0 ? this.lastContextWindow : undefined;
	}
	onSessionTitleUpdate(listener: (sessionId: string, title: string) => void): void {
		this.sessionTitleListener = listener;
	}

	protected override formatLaunchError(error: unknown): Error {
		const msg = error instanceof Error ? error.message : String(error);
		return new Error(`无法启动 Antigravity ACP: ${msg}。请确保已安装 agy 并完成登录。`);
	}
	protected override formatSessionError(error: unknown): Error {
		const msg = error instanceof Error ? error.message : String(error);
		if (!this.sessionReadyForTurn) {
			return new Error(msg.startsWith("切换模型失败") ? msg : `Antigravity ACP 会话初始化失败: ${msg}`);
		}
		return new Error(`Antigravity ACP 执行失败: ${msg}`);
	}
	override async sendPrompt(
		prompt: string,
		attachments: PromptAttachment[] | undefined,
		sink: AgentEventSink,
	): Promise<void> {
		if (this.compactingPromise) {
			await this.compactingPromise.catch(() => {});
		}
		try {
			await super.sendPrompt(prompt, attachments, sink);
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("无法启动 Antigravity ACP")) {
				sink.onError(error.message);
				return;
			}
			throw error;
		}
	}
	protected override buildTurnCompletePayload(base: {
		usage?: AgentTurnMeta["usage"];
		model?: string;
		sessionId?: string;
		stopReason?: string;
	}): AgentTurnMeta {
		const turn = base.sessionId ? this.activeTurns.get(base.sessionId) : undefined;
		const contextTokens = (turn?.contextTokens ?? 0) > 0 ? turn?.contextTokens : base.usage?.contextTokens;
		const contextWindow = (turn?.contextWindow ?? 0) > 0 ? turn?.contextWindow : base.usage?.contextWindow;
		return {
			...(base.usage ? { usage: base.usage } : {}),
			...(contextTokens !== undefined ? { contextTokens } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			model: base.model,
			sessionId: base.sessionId,
			...(base.stopReason ? { stopReason: base.stopReason } : {}),
		};
	}

	protected override onTurnStarted(_ctx: { sessionId: string; prompt: string; sink: AgentEventSink }): void {
		this.sessionConfigRetryUsed = false;
		this.sessionReadyForTurn = false;
	}
	protected override async beforeSessionOpen(
		_connection: AcpConnection,
		initResult: AcpInitializeResult,
	): Promise<void> {
		this.activeProxyKey = this.pendingLaunchMeta.proxyKey;
		this.activeSkipPermissions = this.pendingLaunchMeta.skipPermissions;
		this.activeGeminiRouteKey = this.pendingLaunchMeta.geminiRouteKey;
		this.closingProcess = false;
		const version = (initResult as any)?.agentInfo?.version;
		this.agentVersion = typeof version === "string" && version.trim() ? version.trim() : null;
	}
	protected override onSessionInitialized(_initResult: AcpInitializeResult, sessionResult: Record<string, any>): void {
		const sid = this.sessionId || (typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : "");
		if (sid) this.ensureLoadedEntry(sid);
	}
	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: AcpInitializeResult,
		_sessionResult: Record<string, any>,
	): Promise<void> {
		const entry = this.ensureLoadedEntry(sessionId);
		const bareModel = stripAgyEnginePrefix(this.currentModel);
		if ((!bareModel || bareModel === "default") && entry.modelId) {
			if (!this.sessionConfigRetryUsed) {
				this.sessionConfigRetryUsed = true;
				throw new AcpSessionRestartRequested("default model reset");
			}
		} else if (bareModel && bareModel !== "default" && bareModel !== entry.modelId) {
			try {
				await connection.request("session/set_model", { sessionId, modelId: bareModel }, 20_000);
				entry.modelId = bareModel;
				entry.effort = "";
			} catch (err) {
				if (!this.sessionConfigRetryUsed && isMagpieGatewayModelId(bareModel)) {
					agyAcpLog.warn("agy_acp.model.set_failed_refreshing", {
						sid: sessionId,
						model: bareModel,
						error: err instanceof Error ? err.message : String(err),
					});
					this.sessionConfigRetryUsed = true;
					throw new AcpSessionRestartRequested("magpie model refresh");
				}
				const reason = err instanceof Error ? err.message : String(err);
				agyAcpLog.warn("agy_acp.model.set_failed", { sid: sessionId, model: bareModel, error: reason });
				throw new Error(`切换模型失败（${bareModel}）：${reason}`);
			}
		}
		const modelHasEffortSuffix = /[-:](low|medium|high|xhigh|max)$/i.test(bareModel);
		if (!modelHasEffortSuffix && ACP_EFFORT_LEVELS.has(this.currentThinkingLevel)) {
			const effort = this.currentThinkingLevel === "max" ? "xhigh" : this.currentThinkingLevel;
			if (effort !== entry.effort) {
				try {
					await connection.request(
						"session/set_config_option",
						{ sessionId, configId: "thought_level", value: effort },
						20_000,
					);
					entry.effort = effort;
				} catch (err) {
					agyAcpLog.warn("agy_acp.effort.set_failed", {
						sid: sessionId,
						effort,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
		}
		await this.applyEnginePermissionMode(connection, sessionId, true);
		const sink = this.getActiveAcpRun()?.sink ?? null;
		if (sink) this.ensureAgyTurn(sessionId, sink);
		this.setLoadedSession(sessionId);
		this.sessionReadyForTurn = true;
	}
	protected override onTurnFinished(ctx: { sessionId: string; cancelled: boolean; errored: boolean }): void {
		const turn = this.activeTurns.get(ctx.sessionId);
		if (turn) {
			clearAgyHookRetryTimers(turn);
			this.activeTurns.delete(ctx.sessionId);
		}
		if (this.mainTurnSessionId === ctx.sessionId) this.mainTurnSessionId = null;
		this.cancelPendingElicitations();
	}
	protected override async afterRunCleanup(): Promise<void> {
		maybeCleanupAfterAgyTurn(this);
		this.maybeCleanupAfterPermissionChange();
	}
	private beforeAgyTurnFinish(sessionId: string): void {
		const turn = this.activeTurns.get(sessionId);
		if (!turn) return;
		if (this.closingProcess) {
			turn.aborted = true;
			throw new Error("Antigravity ACP 进程已停止，本轮按中断处理");
		}
		drainAgySteerState(turn);
		finalizeAgyTurn(turn);
		turn.completed = true;
		this.cancelPendingElicitations();
	}

	private ensureLoadedEntry(sessionId: string) {
		let entry = this.loadedSessions.get(sessionId);
		if (!entry) {
			entry = { cwd: this.cwd, modelId: "", effort: "" };
			this.loadedSessions.set(sessionId, entry);
		}
		return entry;
	}
	private ensureAgyTurn(sessionId: string, sink: AgentEventSink | null): AgyTurnState {
		let turn = this.activeTurns.get(sessionId);
		if (turn && (!sink || !turn.sink || turn.sink === sink)) {
			if (sink && !turn.sink) turn.sink = sink;
			return turn;
		}
		const preferredCliDataDir = resolveAgyCliDataDirForModel(stripAgyEnginePrefix(this.currentModel));
		const transcriptPath = sessionId ? getAgyTranscriptPath(sessionId, preferredCliDataDir) : undefined;
		let transcriptOffset = 0;
		if (transcriptPath) {
			try {
				transcriptOffset = statSync(transcriptPath).size;
			} catch {
				transcriptOffset = 0;
			}
		}
		const seq = ++this.turnSeq;
		turn = {
			seq,
			sessionId,
			model: this.currentModel,
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			inTextBlock: false,
			contextTokens: 0,
			contextWindow: this.lastContextWindow || 0,
			promptRpcId: ++this.promptSeq,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
			toolCallMeta: new Map(),
			transcriptPath,
			transcriptOffset,
			pendingHookCheck: Boolean(transcriptPath),
			seenHookSteps: new Set(),
		};
		this.activeTurns.set(sessionId, turn);
		this.mainTurnSessionId = sessionId;
		return turn;
	}
	private updateDeps() {
		return {
			completedElicitationOutputs: this.completedElicitationOutputs,
			onUsageUpdate: (used?: number, size?: number) => {
				if (typeof used === "number") this.lastContextTokens = used;
				if (typeof size === "number") this.lastContextWindow = size;
			},
		};
	}
	private handleAgySessionUpdate(update: AgySessionUpdate, ctx: AcpUpdateContext): boolean {
		if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
			this.updateNativeSlashCommands(update.availableCommands);
			return true;
		}
		if (update.sessionUpdate === "session_info_update") {
			const sid = ctx.sessionId;
			const title = typeof update.title === "string" ? update.title.trim() : "";
			if (sid && title && !this.suppressReplaySessionIds.has(sid)) this.sessionTitleListener?.(sid, title);
			return true;
		}
		if (this.suppressReplaySessionIds.has(ctx.sessionId)) return true;
		if (ctx.replaying) return true;
		let turn = this.activeTurns.get(ctx.sessionId);
		if (!turn && !ctx.sessionId && this.activeTurns.size === 1) turn = this.activeTurns.values().next().value;
		if (turn && !turn.aborted) {
			dispatchAgySessionUpdate(this.updateDeps(), update, turn);
		} else if (update.sessionUpdate === "usage_update") {
			// 会话打开与 configureSession 窗口期内尚未登记 activeTurn 时，先落位最新上下文用量避免丢失
			let updated = false;
			if (typeof update.used === "number" && update.used > 0) {
				this.lastContextTokens = update.used;
				updated = true;
			}
			if (typeof update.size === "number" && update.size > 0) {
				this.lastContextWindow = update.size;
				updated = true;
			}
			if (updated) {
				ctx.sink.onContextUsageUpdate?.({
					contextTokens: this.lastContextTokens > 0 ? this.lastContextTokens : undefined,
					contextWindow: this.lastContextWindow > 0 ? this.lastContextWindow : undefined,
				});
			}
		}
		return true;
	}

	protected override async onCustomRequest(
		request: AcpServerRequest,
		ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		if (request.method === "session/request_permission") {
			return { handled: true, result: await handleAgyPermissionRequest(this.interactionHost(), request, ctx) };
		}
		if (request.method === "elicitation/create") {
			return { handled: true, result: await handleAgyElicitationCreate(this.interactionHost(), request, ctx) };
		}
		return { handled: false };
	}
	private interactionHost() {
		return {
			permissionMode: this.permissionMode,
			activeTurns: this.activeTurns,
			pendingElicitations: this.pendingElicitations,
			completedElicitationOutputs: this.completedElicitationOutputs,
			getActiveAcpRun: () => this.getActiveAcpRun(),
		};
	}
	/** 兼容旧调用方传入的 edit/reason 参数，实际审批决策由基类 pendingApprovals 处理。 */
	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		_editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		return super.respondApproval(requestId, decision);
	}
	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<boolean> {
		return respondAgyQuestion(this.interactionHost(), requestId, answers, cancelled, cancelReason);
	}
	private cancelPendingElicitations(): void {
		cancelPendingAgyElicitations(this.interactionHost());
	}
	override async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
		const connection = this.getPersistentConnectionRaw();
		if (!connection || !connection.isAlive()) {
			return { ok: false, reason: "Antigravity ACP 进程未运行" };
		}
		const turn = this.activeTurns.get(sessionId);
		if (!turn || turn.aborted || turn.completed) {
			return { ok: false, reason: "当前会话没有运行中的轮次" };
		}
		const runtime = this.getActiveAcpRun()?.runtime;
		if (!runtime) return { ok: false, reason: "当前会话没有运行中的轮次" };
		return steerAgyTurn({
			connection,
			runtime,
			turn,
			sessionId,
			text,
			attachments,
			nextPromptId: () => ++this.promptSeq,
		});
	}

	private historyContext(): AgyHistoryContext {
		return {
			cwd: this.cwd,
			loadedSessions: this.loadedSessions,
			suppressReplaySessionIds: this.suppressReplaySessionIds,
			connectRpc: this.connectRpcCache,
			getActiveSessionId: () => this.getActiveSessionId(),
			setActiveSessionId: (sid) => {
				this.sessionId = sid;
			},
			getAgentVersion: () => this.agentVersion,
			ensureConnection: () => this.ensurePersistentConnection({ allowBusyReuse: true }),
			getMcpServers: () => this.getMcpServers(this.cwd),
			buildSystemPromptMeta: () => this.buildSystemPromptMeta(),
			markSessionLoaded: (sid) => this.setLoadedSession(sid),
		};
	}

	override async forkSession(sessionId: string, _atEntryId?: number): Promise<string> {
		return executeAgyAcpFork(this.historyContext(), sessionId);
	}
	override async revertToTurn(
		sessionId: string,
		options: AgyRevertOptions,
	): Promise<{ ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string }> {
		return executeAgyAcpRevert(this.historyContext(), sessionId, options);
	}

	/** 准备空闲态会话（供 compact 与随手问复用）。 */
	async prepareIdleSession(
		connection: AcpConnection,
		sink: AgentEventSink,
	): Promise<{ sid: string; connection: AcpConnection }> {
		return prepareIdleSessionWithHost(this.ephemeralHost(), connection, sink);
	}

	async compactSession(instructions?: string): Promise<AgyCompactResult> {
		return compactSessionWithHost(this.ephemeralHost(), instructions);
	}

	async runEphemeralPrompt(params: AgyAcpEphemeralPromptParams): Promise<{ text: string; model: string }> {
		return runEphemeralPromptWithHost(this.ephemeralHost(), params);
	}

	private ephemeralHost(): AgyEphemeralHost {
		return {
			cwd: this.cwd,
			currentModel: this.currentModel,
			lastContextWindow: this.lastContextWindow,
			lastContextTokens: this.lastContextTokens,
			activeTurns: this.activeTurns,
			loadedSessions: this.loadedSessions,
			compactingPromise: this.compactingPromise,
			getSessionId: () => this.sessionId,
			hasActiveTurn: () => this.hasActiveTurn(),
			getMcpServers: () => this.getMcpServers(),
			buildSystemPromptMeta: (override) => this.buildSystemPromptMeta(override),
			ensurePersistentConnection: (opts) => this.ensurePersistentConnection(opts),
			stopPersistentProcess: () => this.stopPersistentProcess(),
			stopPersistentAsync: () => this.stopPersistent(),
			hasOtherActiveWork: (selfPrepares, selfTurnSid, excludeCompact) =>
				this.hasOtherActiveWork(selfPrepares, selfTurnSid, excludeCompact),
			resetSessionConfigRetry: () => {
				this.sessionConfigRetryUsed = false;
			},
			beginPrepare: () => {
				this.pendingPromptPrepares++;
				this.acquireSlotWork();
			},
			endPrepare: () => {
				this.pendingPromptPrepares = Math.max(0, this.pendingPromptPrepares - 1);
				this.releaseSlotWork();
				if (!this.hasActiveTurn()) this.restoreIdleTimer();
			},
			withCompactRequestHandler: (connection, sid, sink, fn) =>
				this.withIdleRequestHandler(async (req) => {
					const custom = await this.onCustomRequest(req, { connection, sessionId: sid, sink });
					if (custom.handled) return custom.result;
					throw new AcpRpcError(`Unsupported ${this.acpLabel} compact request: ${req.method}`, -32601);
				}, fn),
			cancelPendingElicitations: () => this.cancelPendingElicitations(),
			prepareIdleSession: (conn, sink) => this.prepareIdleSession(conn, sink),
			ensureLoadedEntry: (sid) => this.ensureLoadedEntry(sid),
			configureIdleSession: async (conn, sid) => {
				await this.configureSession(conn, sid, {} as AcpInitializeResult, {});
			},
			noteSessionId: (sid, sink) => this.noteSessionId(sid, sink),
			setContextTokens: (tokens) => {
				this.lastContextTokens = tokens;
			},
			setCompactingPromise: (p) => {
				this.compactingPromise = p;
			},
			maybeCleanupAfterPermissionChange: () => this.maybeCleanupAfterPermissionChange(),
			afterAgyTurnCleanup: () => {
				maybeCleanupAfterAgyTurn(this);
			},
		};
	}
}

function buildAgyAcpSpawnArgsFor(
	driver: AgyAcpDriver,
	cwd: string,
	skipPermissions: boolean,
	geminiDir: string | null,
): string[] {
	return buildAgyAcpSpawnArgs(cwd, {
		skipPermissions,
		extraArgs: driver.extraArgs,
		quickAskDir: driver.quickAskDir,
		geminiDir,
	});
}
