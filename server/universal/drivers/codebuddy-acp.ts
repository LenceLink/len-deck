import type { PromptAttachment, QuestionAnswer } from "../../protocol.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import { getEngineIdleTimeoutMs } from "../../domains/engine-idle-timeout.js";
import { spawnChildPiped } from "../../spawn-child.js";
import { createLogger } from "../../logger.js";
import type { AgentCapabilities, AgentEventSink, AgentTurnUsage, DriverModelInfo } from "../driver-base.js";
import {
	ACP_EFFORT_LEVELS,
	AcpAgentDriver,
	AcpConnection,
	AcpRpcError,
	buildAcpPromptContent,
	extractAcpToolName,
	extractAcpToolOutputText,
	pickAcpPermissionOption,
	type AcpAdapterFlavor,
	type AcpInitializeOptions,
	type AcpLaunchSpec,
	type AcpMcpServer,
	type AcpPermissionRequestParams,
	type AcpRequestContext,
	type AcpServerRequest,
	type AcpUpdateContext,
} from "../acp/index.js";
import {
	buildAskUserQuestions,
	buildCodebuddyContextUsagePayload,
	buildCodebuddyTurnPayload,
	buildElicitationContent,
	buildElicitationQuestions,
	extractCodebuddyCachedReadTokens,
	extractCodebuddyStepUsage,
	formatCodebuddySessionError,
	parseCredits,
	readCodebuddyCompletedRecovery,
	resolveCodebuddyHistoryBaseDir,
	resolveCodebuddyUsageMeta,
	resolveCodebuddyUserMessageId,
	type CodebuddyStepUsage,
} from "./codebuddy-history.js";
export { extractCodebuddyCachedReadTokens, extractCodebuddyStepUsage, parseCredits } from "./codebuddy-history.js";
export type { CodebuddyStepUsage } from "./codebuddy-history.js";
const log = createLogger("driver-codebuddy-acp");
const CHECK_MS = 1000;
const STARTUP_WARN_MS = 20_000;
const RECONCILE_IDLE_MS = 5_000;
const RECONCILE_INTERVAL_MS = 5_000;
const ACTIVITY_TIMEOUT_MS = 90_000;
const MODEL_FAIL_TTL_MS = 30_000;
const PERM_MODES: readonly string[] = "default acceptEdits plan auto dontAsk bypassPermissions fullAccess".split(" ");
const AUTOPICK_MODE = "autoPick";
const EFFORT_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];
let codebuddyPermissionMode = AUTOPICK_MODE;
const engineModeFor = (uiMode: string) => (uiMode === AUTOPICK_MODE ? "default" : uiMode);
const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));
export interface CodebuddyAcpDriverOptions {
	executablePath?: string;
	extraArgs?: ReadonlyArray<string>;
	agentDir?: string;
	dataDir?: string;
	historyBaseDir?: string;
}
type SessionConfig = Record<string, any>;
type TurnState = Record<string, any> & { sink: AgentEventSink; activityTimer?: ReturnType<typeof setInterval> };
type PendingAskUser = Record<string, any>;
type PendingElicitation = Record<string, any>;
type LaunchError = Error & { __codebuddyLaunchError?: boolean };
const extractToolName = (update: Record<string, any>): string =>
	(typeof update?._meta?.["codebuddy.ai/toolName"] === "string" && update._meta["codebuddy.ai/toolName"]) ||
	extractAcpToolName(update);
const extractToolOutput = (update: Record<string, any> | undefined): string =>
	extractAcpToolOutputText(update, { preferRawOutput: true, rawOutputMode: "lenient" });
export const probeCodebuddyAcp = (executablePath?: string) => probeEngineCliVersion("codebuddy-acp", executablePath);
// CodeBuddy ACP 方言驱动：复用统一底座，保留工具/用量/问卷/卡死对账方言。
export class CodebuddyAcpDriver extends AcpAgentDriver {
	readonly id = "codebuddy-acp";
	readonly name = "CodeBuddy ACP";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		supportsSubagents: false,
		steerAsQueue: false,
	};
	private readonly executablePath?: string;
	private readonly extraArgs: ReadonlyArray<string>;
	private readonly historyBaseDir: string;
	private currentModel = "default";
	private currentThinkingLevel = "off";
	private lastContextWindow = 0;
	private readonly configCache = new Map<string, SessionConfig>();
	private cachedModels: DriverModelInfo[] = [];
	private lastRefreshFailedAt = 0;
	private turnState?: TurnState;
	private sessionReadyForTurn = false;
	private readonly pendingAskUsers = new Map<string, PendingAskUser>();
	private readonly pendingElicitations = new Map<string, PendingElicitation>();
	private askUserSeq = 0;
	private elicitSeq = 0;
	constructor(cwd: string, options: CodebuddyAcpDriverOptions = {}) {
		super(cwd, { agentDir: options.agentDir, dataDir: options.dataDir });
		this.executablePath = options.executablePath;
		this.extraArgs = options.extraArgs ?? [];
		this.historyBaseDir = options.historyBaseDir ?? resolveCodebuddyHistoryBaseDir();
	}
	protected override get acpLabel(): string {
		return "CodeBuddy ACP";
	}
	protected override get cancelMode(): "notification" {
		return "notification";
	}
	protected override get keepAlivePersistent(): boolean {
		return true;
	}
	protected override get keepAliveIdleMs(): number {
		return getEngineIdleTimeoutMs();
	}
	protected override get preferSessionResume(): boolean {
		return true;
	}
	protected override getCurrentModel = (): string => this.currentModel;
	protected override getMcpServers = (_cwd: string): AcpMcpServer[] => [];
	protected override getInitializeOptions(): AcpInitializeOptions {
		return {
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
				elicitation: { form: {} },
				_meta: { "codebuddy.ai": { question: true } },
			},
			clientInfo: { name: "pi-web-ui", version: "1.0.0" },
		};
	}
	protected override resolveLaunch(cwd: string): AcpLaunchSpec {
		const launch = resolveEngineCliLaunch("codebuddy-acp", { executablePath: this.executablePath, cwd });
		return { file: launch.file, args: [...launch.args, "--acp", ...this.extraArgs] };
	}
	protected override get adapterFlavor(): AcpAdapterFlavor {
		return {
			requireCleanProcessOnSessionSwitch: true,
			disableApprovalEdit: true,
			// CodeBuddy 原生支持 session/resume，强制优先走 resume 避免 initialize 未声明时漂移到 load/new
			detectCapabilities: (_initResult, base) => ({ ...base, resumeSession: true }),
			extractToolName: (update) => extractToolName(update),
			extractToolArgs: (update, callId) => {
				const isObj = (v: unknown): v is Record<string, unknown> =>
					Boolean(v && typeof v === "object" && !Array.isArray(v));
				const nonEmpty = (v: unknown): Record<string, unknown> | undefined =>
					isObj(v) && Object.keys(v).length > 0 ? v : undefined;
				const metaInput = update?._meta?.["codebuddy.ai/input"];
				const cached = callId ? this.turnState?.pendingToolArgs?.get(callId) : undefined;
				return (
					nonEmpty(update?.rawInput) ??
					nonEmpty(update?.input) ??
					nonEmpty(update?.args) ??
					nonEmpty(metaInput) ??
					nonEmpty(cached) ??
					(isObj(update?.rawInput) ? update.rawInput : undefined) ??
					(isObj(update?.input) ? update.input : undefined) ??
					(isObj(update?.args) ? update.args : undefined) ??
					{}
				);
			},
			pickPermissionOption: (options, decision) => {
				const picked = pickAcpPermissionOption(options, decision);
				if (picked || decision !== "deny" || !Array.isArray(options)) return picked;
				const fallback = options.find((o) => /reject|deny/i.test(`${o?.kind ?? ""} ${o?.optionId ?? ""}`));
				return fallback?.optionId;
			},
			extractToolOutput: (update, driverLabel) => {
				const output = extractToolOutput(update);
				if (update?.status === "failed") return { error: output || `${driverLabel} ${extractToolName(update)} failed` };
				return output ? { output } : {};
			},
			handleToolUpdate: (update, ctx) => this.handleToolUpdate(update, ctx),
			onUsageUpdate: (update, ctx) => this.handleUsageUpdate(update, ctx),
			onTextDelta: (text) => {
				if (this.turnState) this.turnState.streamedText += text;
			},
			interceptPermissionRequest: (params, ctx) => this.interceptPermission(params, ctx),
		};
	}
	override async setModel(modelId: string): Promise<void> {
		const next = modelId || "default";
		if (this.currentModel === next) return;
		this.currentModel = next;
		this.lastContextWindow = 0;
	}
	override setThinkingLevel = (level: string): void => void (this.currentThinkingLevel = level || "off");
	override getSupportedThinkingLevels = (_modelId?: string): string[] => [...EFFORT_LEVELS];
	getContextWindow = (): number | undefined => (this.lastContextWindow > 0 ? this.lastContextWindow : undefined);
	getSessionId = (): string | null => this.sessionId || null;
	restoreSession = (sessionId: string): void => void this.resumeSession(sessionId);
	resetSession = (): void => {
		this.sessionId = "";
		this.configCache.clear();
	};
	override invalidateSession = (sessionId: string): void => {
		if (sessionId) this.configCache.delete(sessionId);
		super.invalidateSession(sessionId);
	};
	override setCwd = (cwd: string): void => {
		if (this.cwd === cwd) return;
		super.setCwd(cwd);
		if (!this.hasActiveTurn()) void this.resetPersistent();
	};
	permissionModeOptions = (): string[] => [AUTOPICK_MODE, ...PERM_MODES];
	currentPermissionMode = (): string => codebuddyPermissionMode;
	setPermissionMode(mode: string): void {
		if (mode !== AUTOPICK_MODE && !PERM_MODES.includes(mode)) return;
		codebuddyPermissionMode = mode;
		const run = this.getActiveAcpRun();
		const target =
			run?.connection.isAlive() && run.sessionId
				? { connection: run.connection, sessionId: run.sessionId }
				: this.getPersistentAcpConnection();
		if (target?.sessionId && target.connection.isAlive())
			void this.applyPermissionMode(target.connection, target.sessionId);
	}
	private async applyPermissionMode(connection: AcpConnection, sid: string): Promise<void> {
		const engineMode = engineModeFor(codebuddyPermissionMode);
		if (!engineMode) return;
		const entry = this.configCache.get(sid);
		if (entry?.mode === engineMode) return;
		if (
			(await this.tryRpc(() => this.trySetSessionMode(connection, sid, engineMode))) &&
			engineModeFor(codebuddyPermissionMode) === engineMode &&
			entry
		)
			entry.mode = engineMode;
	}
	private configEntry(sessionId: string): SessionConfig {
		let entry = this.configCache.get(sessionId);
		if (!entry) this.configCache.set(sessionId, (entry = { cwd: this.cwd, modelId: "", effort: "", mode: "" }));
		return entry;
	}
	private parseModels(created: Record<string, any> | undefined): DriverModelInfo[] {
		const raw = created?.models?.availableModels;
		if (!Array.isArray(raw)) return [];
		return raw
			.filter((m: any) => typeof m?.modelId === "string" && m.modelId)
			.map((m: any) => ({ id: m.modelId, name: m.name || m.modelId, credits: parseCredits(m._meta?.credits) }));
	}
	private cacheModels(sessionResult: Record<string, any>): void {
		const models = this.parseModels(sessionResult);
		if (models.length > 0) this.cachedModels = models;
	}
	private async tryRpc(fn: () => Promise<unknown>): Promise<boolean> {
		const ok = await fn().catch(() => false);
		return ok !== false;
	}
	protected override onSessionInitialized(_initResult: unknown, sessionResult: Record<string, any>): void {
		this.cacheModels(sessionResult);
	}
	protected override async configureSession(
		connection: AcpConnection,
		sessionId: string,
		_initResult: unknown,
		sessionResult: Record<string, any>,
	): Promise<void> {
		if (this.turnState) this.turnState.sessionId = sessionId;
		this.cacheModels(sessionResult);
		const entry = this.configEntry(sessionId);
		const bareModel = this.currentModel.includes("/")
			? this.currentModel.slice(this.currentModel.indexOf("/") + 1)
			: this.currentModel;
		if (bareModel && bareModel !== "default" && bareModel !== entry.modelId) {
			if (await this.tryRpc(() => this.trySetSessionModel(connection, sessionId, bareModel))) {
				entry.modelId = bareModel;
				entry.effort = "";
			}
		}
		const hasEffortSuffix = /-(low|medium|high|xhigh|max)$/i.test(bareModel);
		if (!hasEffortSuffix && ACP_EFFORT_LEVELS.has(this.currentThinkingLevel)) {
			const effort = this.currentThinkingLevel === "max" ? "xhigh" : this.currentThinkingLevel;
			if (
				effort !== entry.effort &&
				(await this.tryRpc(() => this.trySetConfigOption(connection, sessionId, "thought_level", effort)))
			)
				entry.effort = effort;
		}
		await this.applyPermissionMode(connection, sessionId);
		this.sessionReadyForTurn = true;
	}
	private async withTempConnection<T>(fn: (connection: AcpConnection) => Promise<T>): Promise<T> {
		const launch = this.resolveLaunch(this.cwd);
		const spawned = spawnChildPiped({
			cmd: launch.file,
			args: launch.args,
			cwd: this.cwd,
			...(launch.env ? { env: launch.env } : {}),
		});
		let connection: AcpConnection | undefined;
		try {
			connection = new AcpConnection(
				spawned.child,
				spawned,
				this.acpLabel,
				() => {},
				async (request) => {
					throw new AcpRpcError(`Unsupported ${this.acpLabel} request: ${request.method}`, -32601);
				},
			);
			await connection.initialize(this.getInitializeOptions());
			return await fn(connection);
		} finally {
			if (connection) await connection.stop().catch(() => undefined);
			else await spawned.stop().catch(() => undefined);
		}
	}
	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		const recentFail = this.lastRefreshFailedAt > 0 && Date.now() - this.lastRefreshFailedAt < MODEL_FAIL_TTL_MS;
		if (!forceRefresh && (this.cachedModels.length > 0 || recentFail)) return [...this.cachedModels];
		try {
			// 一律走独立临时连接发 session/new 探测模型，严禁污染常驻进程 AcpView 或活跃回合
			const models = await this.withTempConnection(async (connection) =>
				this.parseModels(await connection.request("session/new", { cwd: this.cwd, mcpServers: [] })),
			);
			if (models.length > 0) this.cachedModels = models;
			this.lastRefreshFailedAt = 0;
			return [...this.cachedModels];
		} catch (error) {
			this.lastRefreshFailedAt = Date.now();
			log.warn("list_models_failed", { error: errMsg(error) });
			return [...this.cachedModels];
		}
	}
	private async forkOn(connection: AcpConnection, sessionId: string): Promise<string> {
		const res = await connection.request<{ sessionId?: string }>("session/fork", { sessionId, cwd: this.cwd }, 15_000);
		const newSid = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
		if (newSid) this.configCache.set(newSid, { cwd: this.cwd, modelId: "", effort: "", mode: "" });
		return newSid;
	}
	override async forkSession(sessionId: string): Promise<string> {
		if (!sessionId || this.disposed) return "";
		const resume = (connection: AcpConnection) =>
			connection.request("session/resume", { sessionId, cwd: this.cwd, mcpServers: [] }, 15_000).catch(() => undefined);
		try {
			const run = this.getActiveAcpRun();
			// 仅当活跃回合属于同一会话时复用连接；跨会话 fork 走独立临时连接避免切走 AcpView
			if (run?.connection.isAlive() && run.sessionId === sessionId) {
				return await this.forkOn(run.connection, sessionId);
			}
			return await this.withTempConnection(async (connection) => {
				await resume(connection);
				return this.forkOn(connection, sessionId);
			});
		} catch (err) {
			console.warn("[codebuddy-acp] forkSession failed:", errMsg(err));
			return "";
		}
	}
	override async revertToTurn(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): Promise<{ ok: boolean; reason?: string }> {
		if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
		const targetMessageId = await resolveCodebuddyUserMessageId(sessionId, options.userTurnIndex, options.messageText, {
			cwd: this.cwd,
			historyBaseDir: this.historyBaseDir,
		});
		if (!targetMessageId && !(options.inclusive && options.userTurnIndex === 0)) {
			return { ok: false, reason: `无法从 CodeBuddy 历史解析目标消息（userTurnIndex=${options.userTurnIndex}）` };
		}
		const params = {
			sessionId,
			files: false,
			...(targetMessageId ? { targetMessageId } : { forkPointId: null }),
			...(options.inclusive ? { reason: "resend_edit" } : {}),
		};
		const run = this.getActiveAcpRun();
		const persistent = this.getPersistentAcpConnection(sessionId);
		const reused =
			run?.connection.isAlive() && run.sessionId === sessionId
				? run.connection
				: persistent?.connection.isAlive()
					? persistent.connection
					: undefined;
		const usedPersistent = Boolean(persistent && reused === persistent.connection);
		try {
			const res = reused
				? await reused.request<{ applied?: boolean; error?: string }>("_codebuddy.ai/session/rollback", params)
				: await this.withTempConnection(async (connection) => {
						await connection
							.request("session/resume", { sessionId, cwd: this.cwd, mcpServers: [] }, 15_000)
							.catch(() => undefined);
						return connection.request<{ applied?: boolean; error?: string }>("_codebuddy.ai/session/rollback", params);
					});
			if (res?.applied === true) {
				this.sessionId = sessionId;
				this.invalidateSession(sessionId);
				if (usedPersistent && !this.hasActiveTurn()) await this.resetPersistent();
				return { ok: true };
			}
			return { ok: false, reason: typeof res?.error === "string" && res.error ? res.error : "CodeBuddy 回滚未生效" };
		} catch (err) {
			return { ok: false, reason: errMsg(err) };
		}
	}
	override async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
		const run = this.getActiveAcpRun();
		if (!run?.connection || run.connection.isClosed || run.cancelled)
			return { ok: false, reason: "CodeBuddy ACP 进程未运行" };
		if (run.sessionId && run.sessionId !== sessionId) return { ok: false, reason: "当前活跃回合不属于目标会话" };
		const contentBlocks = buildAcpPromptContent(text, attachments, {
			driverLabel: this.name,
			hasExistingSession: true,
		});
		try {
			const res = await run.connection.request<{ steered?: boolean; reason?: string }>(
				"session/steer",
				{ sessionId, contentBlocks },
				5000,
			);
			if (res?.steered === true) {
				const state = this.turnState;
				if (state?.sink?.onUserMessageChunk) {
					state.pendingSynthesizedSteers.push(text.trim());
					state.sink.onUserMessageChunk(text);
				}
				return { ok: true };
			}
			const reasonMap: Record<string, string> = { idle: "当前会话已空闲", stale: "当前请求已结束" };
			const reason =
				(typeof res?.reason === "string" && (reasonMap[res.reason] ?? res.reason)) || "session/steer 未接受插队";
			return { ok: false, reason };
		} catch (err) {
			return { ok: false, reason: errMsg(err) };
		}
	}
	protected override onTurnStarted(ctx: { sessionId: string; prompt: string; sink: AgentEventSink }): void {
		this.sessionReadyForTurn = false;
		const now = Date.now();
		const state: TurnState = {
			sessionId: ctx.sessionId,
			sink: ctx.sink,
			model: this.currentModel,
			promptText: ctx.prompt,
			streamedText: "",
			startedAt: now,
			lastActivityAt: now,
			startupNotified: false,
			recoveryInFlight: false,
			contextTokens: 0,
			contextWindow: 0,
			stepUsages: new Map(),
			stepLabels: new Map(),
			pendingStepTools: [],
			labeledToolCallIds: new Set(),
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolArgs: new Map(),
			pendingToolOutputs: new Map(),
			pendingSynthesizedSteers: [],
		};
		this.turnState = state;
		this.startWatchdog(state);
	}
	protected override onTurnActivity(_sessionId: string): void {
		const state = this.turnState;
		if (!state) return;
		state.lastActivityAt = Date.now();
		state.startupNotified = true;
	}
	protected override onTurnFinished(ctx: { sessionId: string; cancelled: boolean; errored: boolean }): void {
		const state = this.turnState;
		if (state?.activityTimer) clearInterval(state.activityTimer);
		if (state && !ctx.cancelled) this.flushUnfinishedTools(state);
		this.cancelPendingInteractions();
		this.turnState = undefined;
	}
	private cancelPendingInteractions(): void {
		for (const entry of this.pendingAskUsers.values()) entry.resolve({ outcome: { outcome: "cancelled" } });
		this.pendingAskUsers.clear();
		for (const entry of this.pendingElicitations.values()) entry.resolve({ action: "cancel" });
		this.pendingElicitations.clear();
	}
	private flushUnfinishedTools(state: TurnState): void {
		for (const callId of state.seenToolStarts) {
			if (state.seenToolEnds.has(callId)) continue;
			state.seenToolEnds.add(callId);
			state.sink.onToolEnd(callId, { output: state.pendingToolOutputs.get(callId) || "" });
		}
	}
	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		if (ctx.replaying || update.sessionUpdate !== "user_message_chunk") return;
		const text = Array.isArray(update.content)
			? update.content.map((item: any) => item?.text ?? item?.content?.text ?? "").join("")
			: update.content?.text;
		if (typeof text !== "string" || text.length === 0) return;
		const pending = this.turnState?.pendingSynthesizedSteers;
		const dupIdx = pending?.indexOf(text.trim()) ?? -1;
		if (dupIdx >= 0) return void pending!.splice(dupIdx, 1);
		ctx.sink.onUserMessageChunk?.(text);
	}
	private handleToolUpdate(update: Record<string, any>, ctx: AcpUpdateContext): boolean {
		const state = this.turnState;
		if (!state) return false;
		if (!state.sessionId) state.sessionId = ctx.sessionId;
		const kind = update.sessionUpdate === "tool_call_update" ? "tool_call_update" : "tool_call";
		const callId = String(update.toolCallId ?? (kind === "tool_call" ? `cb_call_${Date.now()}` : ""));
		if (!callId) return true;
		const toolName = extractToolName(update);
		if (!state.labeledToolCallIds.has(callId) && toolName) {
			state.labeledToolCallIds.add(callId);
			state.pendingStepTools.push(toolName);
		}
		const args = (update.input ?? update.rawInput ?? update.args ?? {}) as Record<string, unknown>;
		const status = String(update.status ?? "");
		const argsComplete =
			update._meta?.["codebuddy.ai/toolArgumentsComplete"] === true ||
			["pending", "completed", "failed"].includes(status);
		const hasArgs = Boolean(args && typeof args === "object" && Object.keys(args).length > 0);
		if (hasArgs) state.pendingToolArgs.set(callId, args);
		const canStart =
			argsComplete || update.rawOutput !== undefined || (kind === "tool_call" && status !== "in_progress" && hasArgs);
		if (!state.seenToolStarts.has(callId) && canStart) {
			state.seenToolStarts.add(callId);
			ctx.sink.onToolStart(callId, toolName, hasArgs ? args : (state.pendingToolArgs.get(callId) ?? {}));
		}
		if (kind === "tool_call" || (!argsComplete && update.rawOutput === undefined)) return true;
		const partial = extractToolOutput(update);
		if (status !== "completed" && status !== "failed") {
			const prev = state.pendingToolOutputs.get(callId) ?? "";
			if (!partial || partial === prev) return true;
			state.pendingToolOutputs.set(callId, partial);
			const delta = prev && partial.startsWith(prev) ? partial.slice(prev.length) : partial;
			if (delta) ctx.sink.onToolUpdate?.(callId, delta);
			return true;
		}
		if (!state.seenToolEnds.has(callId)) {
			state.seenToolEnds.add(callId);
			const content = partial || state.pendingToolOutputs.get(callId) || "";
			ctx.sink.onToolEnd(callId, status === "failed" ? { error: content } : { output: content });
		}
		return true;
	}
	private handleUsageUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		const state = this.turnState;
		if (!state) return;
		if (!state.sessionId) state.sessionId = ctx.sessionId;
		let updated = false;
		const meta = update._meta && typeof update._meta === "object" ? (update._meta as Record<string, any>) : undefined;
		const estimateOnly =
			Boolean(meta?.["codebuddy.ai/usageByCategory"]) && !meta?.usage && !meta?.["codebuddy.ai/usage"];
		if (!estimateOnly && typeof update.used === "number" && update.used > 0) {
			state.contextTokens = update.used;
			updated = true;
		}
		const realUsage = resolveCodebuddyUsageMeta(update);
		const realPrompt = realUsage?.prompt_tokens;
		if (typeof realPrompt === "number" && Number.isFinite(realPrompt) && realPrompt > 0) {
			const c = realUsage?.completion_tokens;
			state.contextTokens = realPrompt + (typeof c === "number" && Number.isFinite(c) ? c : 0);
			updated = true;
		}
		if (typeof update.size === "number" && update.size > 0) {
			state.contextWindow = update.size;
			this.lastContextWindow = update.size;
			updated = true;
		}
		const stepUsage = extractCodebuddyStepUsage(update);
		if (stepUsage) {
			const reqKey =
				typeof meta?.["codebuddy.ai/requestId"] === "string"
					? meta["codebuddy.ai/requestId"]
					: `step_${state.stepUsages.size + 1}`;
			state.stepUsages.set(reqKey, stepUsage);
			const joined = state.pendingStepTools.splice(0).join(" + ");
			const prev = state.stepLabels.get(reqKey);
			if (joined) state.stepLabels.set(reqKey, prev && prev !== "回复" ? `${prev} + ${joined}` : joined);
			else if (!prev) state.stepLabels.set(reqKey, "回复");
			updated = true;
		}
		const cached = extractCodebuddyCachedReadTokens(update);
		if (cached !== undefined) state.cachedReadTokens = cached;
		if (!updated) return;
		const payload = buildCodebuddyContextUsagePayload(
			state.stepUsages,
			state.stepLabels,
			state.contextTokens,
			state.contextWindow,
			stepUsage,
		);
		ctx.sink.onContextUsageUpdate?.(payload as never);
	}
	private async interceptPermission(
		params: AcpPermissionRequestParams,
		ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		const toolCall = (params.toolCall ?? {}) as Record<string, any>;
		const metaName = toolCall._meta?.["codebuddy.ai/toolName"];
		if ((metaName || toolCall.title || extractAcpToolName(toolCall)) !== "AskUserQuestion") return { handled: false };
		const sid = params.sessionId || ctx.sessionId || this.sessionId || "";
		const toolCallId = toolCall.toolCallId || (params as any).toolCallId || "";
		const rawList = Array.isArray(toolCall.rawInput?.questions) ? toolCall.rawInput.questions : [];
		const sink = ctx.sink;
		if (!sink?.supportsQuestion || typeof sink.onQuestionRequest !== "function" || !rawList.length || !toolCallId) {
			return { handled: true, result: { outcome: { outcome: "cancelled" } } };
		}
		const questions = buildAskUserQuestions(rawList);
		const allowOptionId = pickAcpPermissionOption(params.options, "approve");
		const requestId = `cb-askuser-${++this.askUserSeq}-${String(toolCallId)}`;
		const result = new Promise<unknown>(
			(resolve) => void this.pendingAskUsers.set(requestId, { sid, toolCallId, allowOptionId, questions, resolve }),
		);
		sink.onQuestionRequest(requestId, questions, { toolCallId });
		return { handled: true, result: await result };
	}
	protected override async onCustomRequest(
		request: AcpServerRequest,
		ctx: AcpRequestContext,
	): Promise<{ handled: true; result: unknown } | { handled: false }> {
		if (request.method !== "elicitation/create") return { handled: false };
		const params = (request.params ?? {}) as Record<string, any>;
		if (params.sessionId && ctx.sessionId && params.sessionId !== ctx.sessionId)
			return { handled: true, result: { action: "cancel" } };
		const sink = ctx.sink;
		if (!sink?.supportsQuestion || typeof sink.onQuestionRequest !== "function") return { handled: false };
		const schemaProps = params.requestedSchema?.properties;
		if (!schemaProps || typeof schemaProps !== "object")
			throw new AcpRpcError("elicitation/create missing requestedSchema.properties", -32601);
		const { questions, labelToConst } = buildElicitationQuestions(schemaProps);
		if (!questions.length) throw new AcpRpcError("elicitation/create produced empty questions", -32601);
		const requestId = `cb-elicit-${++this.elicitSeq}-${String(params.toolCallId ?? "")}`;
		const result = new Promise<unknown>(
			(resolve) => void this.pendingElicitations.set(requestId, { schemaProps, labelToConst, resolve }),
		);
		sink.onQuestionRequest(requestId, questions, { toolCallId: params.toolCallId, message: params.message });
		return { handled: true, result: await result };
	}
	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		_cancelReason?: string,
	): Promise<boolean> {
		const perm = this.pendingAskUsers.get(requestId);
		if (perm) {
			this.pendingAskUsers.delete(requestId);
			if (cancelled) {
				perm.resolve({ outcome: { outcome: "cancelled" } });
				return true;
			}
			const map = new Map(answers.map((a) => [a.id, a]));
			const collected: Record<string, string> = {};
			for (const q of perm.questions) {
				const ans = map.get(q.id);
				const value = ans ? ans.custom?.trim() || (ans.selected ?? []).join(", ") : "";
				if (value) collected[q.id] = value;
			}
			if (Object.keys(collected).length !== perm.questions.length)
				return (perm.resolve({ outcome: { outcome: "cancelled" } }), true);
			const connection = this.getActiveAcpRun()?.connection;
			if (connection && !connection.isClosed) {
				const body = { sessionId: perm.sid, toolCallId: perm.toolCallId, decision: "allow", answers: collected };
				await connection.request("_codebuddy.ai/resolveInterruption", body, 30_000).catch(() => undefined);
			}
			const outcome = perm.allowOptionId
				? { outcome: { outcome: "selected", optionId: perm.allowOptionId } }
				: { outcome: { outcome: "cancelled" } };
			perm.resolve(outcome);
			return true;
		}
		const entry = this.pendingElicitations.get(requestId);
		if (!entry) return false;
		this.pendingElicitations.delete(requestId);
		if (cancelled) {
			entry.resolve({ action: "cancel" });
			return true;
		}
		const content = buildElicitationContent(entry.schemaProps, entry.labelToConst, answers);
		entry.resolve({ action: "accept", content });
		return true;
	}
	private startWatchdog(state: TurnState): void {
		let lastReconcileAt = 0;
		state.activityTimer = setInterval(() => {
			if (this.turnState !== state) return;
			const now = Date.now();
			const idleMs = now - state.lastActivityAt;
			if (!state.startupNotified && now - state.startedAt >= STARTUP_WARN_MS) {
				state.startupNotified = true;
				state.sink.onTurnStatus?.("warning", "CodeBuddy 尚未返回事件，正在核对执行状态；不会自动重发，以免重复执行。");
			}
			const shouldReconcile = idleMs >= RECONCILE_IDLE_MS && now - lastReconcileAt >= RECONCILE_INTERVAL_MS;
			if (!shouldReconcile && idleMs < ACTIVITY_TIMEOUT_MS) return;
			lastReconcileAt = now;
			void this.reconcile(state).then(() => {
				if (this.turnState !== state || state.recoveryInFlight) return;
				const waiting =
					state.seenToolStarts.size !== state.seenToolEnds.size ||
					(this.getActiveAcpRun()?.pendingApprovals.size ?? 0) > 0 ||
					this.pendingAskUsers.size > 0 ||
					this.pendingElicitations.size > 0;
				if (waiting || Date.now() - state.lastActivityAt < ACTIVITY_TIMEOUT_MS) return;
				const run = this.getActiveAcpRun();
				if (run?.connection && !run.connection.isClosed)
					run.connection.notify("session/cancel", { sessionId: state.sessionId || this.sessionId });
				const error = new Error("CodeBuddy ACP 连续 90 秒无活动且未找到完成记录，已取消本轮；请手动重试。");
				this.finishActiveTurnExternally({ error });
			});
		}, CHECK_MS);
		state.activityTimer.unref?.();
	}
	private async reconcile(state: TurnState): Promise<void> {
		if (state.recoveryInFlight) return;
		state.recoveryInFlight = true;
		try {
			const recovery = await readCodebuddyCompletedRecovery(state.sessionId || this.sessionId, state.startedAt, {
				promptText: state.promptText,
				streamedText: state.streamedText,
				historyBaseDir: this.historyBaseDir,
				cwd: this.cwd,
				timeoutMs: ACTIVITY_TIMEOUT_MS,
			});
			if (!recovery || this.turnState !== state) return;
			if (recovery.text) {
				state.streamedText += recovery.text;
				state.sink.onTextDelta(recovery.text);
			}
			this.finishActiveTurnExternally({ stopReason: "end_turn" });
		} catch (err) {
			log.debug("codebuddy.reconcile_failed", {
				sessionId: state.sessionId || this.sessionId,
				err: err instanceof Error ? err.message : String(err),
			});
		} finally {
			state.recoveryInFlight = false;
		}
	}
	protected override buildTurnCompletePayload(base: {
		usage?: AgentTurnUsage;
		model?: string;
		sessionId?: string;
		stopReason?: string;
	}): Parameters<AgentEventSink["onTurnComplete"]>[0] {
		const state = this.turnState;
		if (state) this.flushUnfinishedTools(state);
		return buildCodebuddyTurnPayload({
			steps: state ? [...state.stepUsages.values()] : [],
			cachedReadTokens: state?.cachedReadTokens,
			contextTokens: state?.contextTokens,
			contextWindow: state?.contextWindow,
			baseUsage: base.usage,
			model: state?.model ?? base.model ?? this.getCurrentModel(),
			sessionId: base.sessionId,
			stopReason: base.stopReason,
		});
	}
	protected override formatLaunchError(error: unknown): Error {
		const wrapped: LaunchError = Object.assign(
			new Error(`无法启动 CodeBuddy ACP: ${errMsg(error)}。请确保已安装 codebuddy 并完成登录。`),
			{ __codebuddyLaunchError: true },
		);
		return wrapped;
	}
	protected override formatSessionError(error: unknown): Error {
		return formatCodebuddySessionError(errMsg(error), this.sessionReadyForTurn, this.sessionId);
	}
	override async sendPrompt(
		prompt: string,
		attachments: PromptAttachment[] | undefined,
		sink: AgentEventSink,
	): Promise<void> {
		try {
			await super.sendPrompt(prompt, attachments, sink);
		} catch (error) {
			if (error instanceof Error && (error as LaunchError).__codebuddyLaunchError)
				return void sink.onError(error.message);
			throw error;
		}
	}
	override async abort(): Promise<void> {
		this.cancelPendingInteractions();
		await super.abort();
	}
	override async dispose(): Promise<void> {
		this.cancelPendingInteractions();
		await super.dispose();
	}
}
