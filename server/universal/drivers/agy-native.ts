/**
 * Antigravity (agy) 原生内核驱动（ConnectRPC）：
 * - 复用本机共享 `agy server`（跨目录单实例），不再为每个 cwd 拉起短命 CLI 子进程；
 * - 通过 `StreamAgentStateUpdates` 实时消费状态流，经 `AgyCascadeProjection` 转成 `AgentEventSink` 事件；
 * - 支持原生插队（steer）、中断（abort）、步级回滚（revertToTurn）与审批/提问交互应答；
 * - 预留 `agentPath` / `customAgentSpec`，供后续 `agy-quick` 复用同一驱动；
 * - `dispose()` 仅释放本驱动持有的流订阅与本地缓存，绝不关闭或杀掉共享 `agy server`。
 */
import { pathToFileURL } from "node:url";
import type { PromptAttachment, QuestionAnswer, SlashCommandInfo } from "../../protocol.js";
import { onAgyMagpieRouteChange, resolveAgyGeminiRoute } from "../../domains/agy-magpie-route.js";
import {
	type AgyConnectClient,
	type AgyCustomAgentSpec,
	type AgyMediaPayload,
	type AgyModelOrAlias,
	type AgyStateUpdateEnvelope,
	getSharedAgyConnectClient,
	isAgyModelEnumId,
} from "../agy/agy-connect-client.js";
import { createLogger } from "../../logger.js";
import {
	type AgyProjectionDelta,
	type AgyProjectedSnapshot,
	type AgyTurnLiveUsage,
	AgyCascadeProjection,
} from "../agy/agy-state-mapper.js";
import {
	type AgyPendingInteractionMeta,
	buildAgyApprovalInteractionPayload,
	buildAgyQuestionInteractionPayload,
} from "../agy/agy-interaction.js";
import { type AgyPendingSubagentArgs, dispatchAgySideEffects } from "../agy/agy-side-effects.js";
import {
	type AgentCapabilities,
	type AgentEventSink,
	BaseAgentDriver,
	type DriverModelInfo,
	type DriverPermissionModeFallbackEvent,
	type InternalMcpEndpoint,
} from "../driver-base.js";
import {
	lookupAgyModelAlias,
	readRecord,
	resolveModelOrAliasId,
	AGY_NATIVE_THINKING_LEVELS,
} from "./agy-native-models.js";
import { stripAgyEnginePrefix } from "./agy.js";
import { AGY_DEFAULT_PERMISSION_MODE, AGY_PERMISSION_MODES } from "./agy-acp-protocol.js";
import { MAX_INLINE_IMAGE_BYTES, preparePromptAndMedia as assemblePromptAndMedia } from "./agy-native-media.js";
import {
	AgyNativeModelRegistry,
	CLI_BUILTIN_AGENT_SPEC,
	DEFAULT_MODEL_ID,
	buildCascadeConfig as buildNativeCascadeConfig,
	buildCustomAgentSpec as buildCustomAgentSpecFn,
	buildSendCustomAgentSpec as buildSendCustomAgentSpecFn,
	resolveAgentSource,
	resolveCustomAgentConfig,
	shouldUseCliBuiltinAgent,
} from "./agy-native-config.js";
import {
	AgyNativeStreamManager,
	classifyStreamBaselineFrame,
	isTerminalRunStatus,
	type ActiveTurnState,
	type AgyExternalSideEffectsListener,
	type SessionStreamEntry,
} from "./agy-native-stream.js";
import {
	type AgyNativeSlashCommandContext,
	type AgyNativeSlashCommandState,
	executeNativeCompactSession,
	executeNativeEphemeralPrompt,
	executeNativeForkSession,
	executeNativeRevertToTurn,
	execNativeSlashCommand,
	extractLastCheckpointFromMessages,
	getNativeSlashCommands,
	handlesNativeSlashCommand,
	resolveNativeRevertStepIndex,
	type NativeRevertTurnOptions,
} from "./agy-native-revert.js";
import { AgyAcpDriver } from "./agy-acp.js";

export type { AgyExternalSideEffectsListener } from "./agy-native-stream.js";

const agyNativeLog = createLogger("agy-native");

export interface AgyNativeDriverOptions {
	/** 显式指定的自定义 agent.md 路径（优先级高于 quickAskMode 自动解析） */
	agentPath?: string;
	/** 是否以极简模式（quick-ask）启动 */
	quickAskMode?: boolean;
	/** 极简模式兜底配置目录 */
	quickAskFallbackDir?: string;
	/** 预留给后续 agy-quick 接入的结构化 customAgentSpec */
	customAgentSpec?: Record<string, unknown>;
	/** 路由键（默认 "official"） */
	routeKey?: string;
	/** 测试注入自定义 AgyConnectClient */
	client?: AgyConnectClient;
	createMagpieDelegate?: (cwd: string, options: { agentDir?: string; dataDir?: string }) => AgyAcpDriver;
	/** 可选驱动接管回调（通知宿主当前会话流是否被本端驱动接管） */
	onDriverOwnershipChange?: (sessionId: string, owned: boolean) => void;
	/** 宿主 agent 目录（用于收集项目级 MCP 配置） */
	agentDir?: string;
	/** 宿主数据目录（用于收集项目级 MCP 配置） */
	dataDir?: string;
}

/** 权限模式选项与默认值统一复用 agy-acp-protocol.ts 中的 AGY_PERMISSION_MODES / AGY_DEFAULT_PERMISSION_MODE */

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class AgyNativeDriver extends BaseAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	readonly maxInlineImageBytes = MAX_INLINE_IMAGE_BYTES;
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: true,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsAskUser: true,
		supportsSubagents: true,
		steerAsQueue: false,
		systemPromptChannel: "append-flag",
	};

	private readonly options: AgyNativeDriverOptions;
	private readonly client: AgyConnectClient;
	private readonly agentDir?: string;
	private readonly dataDir?: string;
	private magpieDelegate: AgyAcpDriver | null = null;
	private unsubscribeMagpieRoute: (() => void) | null = null;
	private internalMcp: InternalMcpEndpoint | null = null;
	private systemPromptAppendix = "";
	private permissionMode: string = AGY_DEFAULT_PERMISSION_MODE;
	private readonly slashState: AgyNativeSlashCommandState;

	private activeSessionId: string | null = null;
	private readonly projections = new Map<string, AgyCascadeProjection>();
	private readonly streams: AgyNativeStreamManager;
	private readonly modelRegistry: AgyNativeModelRegistry;
	private readonly brandNewSessions = new Set<string>();
	private externalStateListener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null = null;
	private externalSideEffectsListener: AgyExternalSideEffectsListener | null = null;
	private readonly waitingKeysBySession = new Map<string, Set<string>>();
	private readonly pendingSubagentArgsBySession = new Map<string, Map<string, AgyPendingSubagentArgs>>();
	private readonly lastContextUsageBySession = new Map<
		string,
		{ key: string; tokens: number; contextWindow?: number }
	>();
	private readonly pendingInteractions = new Map<string, AgyPendingInteractionMeta>();

	private activeTurn: ActiveTurnState | null = null;
	private turnSeq = 0;
	private aborted = false;
	private disposed = false;
	private connected = false;
	private interactionSeq = 0;

	private currentModelId = DEFAULT_MODEL_ID;
	private thinkingLevel = "off";

	private sessionTitleListener: ((sessionId: string, title: string) => void) | null = null;
	private readonly lastTitleBySession = new Map<string, string>();

	constructor(cwd: string, options: AgyNativeDriverOptions = {}) {
		super(cwd);
		this.options = options;
		this.agentDir = options.agentDir;
		this.dataDir = options.dataDir;
		this.client = options.client ?? getSharedAgyConnectClient(options.routeKey ?? "official");
		this.slashState = { cache: null, loaded: false, nativeNames: new Set() };
		this.modelRegistry = new AgyNativeModelRegistry({
			client: this.client,
			engineId: this.id,
			getCurrentModelId: () => this.currentModelId,
			getActiveSessionId: () => this.activeSessionId,
			setConnected: (connected) => {
				this.connected = connected;
			},
		});
		this.streams = new AgyNativeStreamManager({
			client: this.client,
			projections: this.projections,
			waitingKeysBySession: this.waitingKeysBySession,
			pendingInteractions: this.pendingInteractions,
			isDisposed: () => this.disposed,
			isAborted: () => this.aborted,
			getActiveSessionId: () => this.activeSessionId,
			getActiveTurn: () => this.activeTurn,
			setConnected: (connected) => {
				this.connected = connected;
			},
			getExternalStateListener: () => this.externalStateListener,
			getExternalSideEffectsListener: () => this.externalSideEffectsListener,
			ensureProjection: (cascadeId) => this.ensureProjection(cascadeId),
			getOrCreateWaitingKeys: (cascadeId) => this.getOrCreateWaitingKeys(cascadeId),
			clearPendingInteractionsForSession: (cascadeId, notifyResolved, options) =>
				this.clearPendingInteractionsForSession(cascadeId, notifyResolved, options),
			handleStreamEnvelope: (entry, envelope) => this.handleStreamEnvelope(entry, envelope),
			deleteProjectionIfInactive: (cascadeId) => this.deleteProjectionIfInactive(cascadeId),
			resolveDisplayModelId: (model) => this.modelRegistry.resolveDisplayModelId(model),
		});
		this.unsubscribeMagpieRoute = onAgyMagpieRouteChange(() => {
			this.slashState.cache = null;
			this.slashState.loaded = false;
		});
	}

	private isMagpieRoute(modelId?: string): boolean {
		const bare = stripAgyEnginePrefix((modelId ?? this.currentModelId ?? "").trim());
		return Boolean(resolveAgyGeminiRoute(bare).geminiDir);
	}

	private ensureMagpieDelegate(): AgyAcpDriver {
		if (!this.magpieDelegate) {
			const delegate = this.options.createMagpieDelegate
				? this.options.createMagpieDelegate(this.cwd, { agentDir: this.agentDir, dataDir: this.dataDir })
				: new AgyAcpDriver(this.cwd, {
						agentDir: this.agentDir,
						dataDir: this.dataDir,
						...(this.options.quickAskMode
							? { extraArgs: ["--agent", "quick-ask"], quickAskDir: this.options.quickAskFallbackDir }
							: {}),
					});
			delegate.setPermissionMode(this.permissionMode);
			delegate.setThinkingLevel(this.thinkingLevel);
			if (this.systemPromptAppendix) delegate.setSystemPromptAppendix(this.systemPromptAppendix);
			if (this.internalMcp && typeof delegate.setInternalMcp === "function") delegate.setInternalMcp(this.internalMcp);
			if (this.sessionTitleListener) delegate.onSessionTitleUpdate(this.sessionTitleListener);
			delegate.onPermissionModeFallback((event) => {
				if (this.permissionMode === event.requestedMode) {
					this.permissionMode = event.fallbackMode;
				}
				this.permissionModeFallbackListener?.(event);
			});
			this.magpieDelegate = delegate;
		}
		return this.magpieDelegate;
	}

	override setCwd(cwd: string): void {
		super.setCwd(cwd);
		this.slashState.cache = null;
		this.slashState.loaded = false;
		this.slashState.nativeNames = new Set();
		this.magpieDelegate?.setCwd(cwd);
	}

	override setInternalMcp(endpoint: InternalMcpEndpoint | null): void {
		this.internalMcp = endpoint;
		if (this.magpieDelegate && typeof this.magpieDelegate.setInternalMcp === "function") {
			this.magpieDelegate.setInternalMcp(endpoint);
		}
	}

	override setSystemPromptAppendix(appendix: string): void {
		this.systemPromptAppendix = (appendix || "").trim();
		this.magpieDelegate?.setSystemPromptAppendix(this.systemPromptAppendix);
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
		this.magpieDelegate?.setPermissionMode(mode);
	}

	/** 创建原生 agy 会话（Magpie 路由委托 AgyAcpDriver，否则走 StartCascade） */
	async createSession(): Promise<string> {
		if (this.isMagpieRoute()) {
			const delegate = this.ensureMagpieDelegate();
			await delegate.setModel(this.currentModelId);
			const sid = await delegate.createSession();
			this.activeSessionId = sid;
			return sid;
		}
		const workspaceUri = pathToFileURL(this.cwd).href;
		const agentSource = resolveAgentSource({
			cwd: this.cwd,
			agentPath: this.options.agentPath,
			quickAskMode: this.options.quickAskMode,
			quickAskFallbackDir: this.options.quickAskFallbackDir,
		});
		const baseCustomAgentSpec = this.buildCustomAgentSpec();
		const resolvedAgentConfig = await resolveCustomAgentConfig({
			cwd: this.cwd,
			quickAskMode: this.options.quickAskMode,
			agentSource,
			baseCustomAgentSpec,
			client: this.client,
		});
		const customAgentSpec = resolvedAgentConfig
			? { ...(baseCustomAgentSpec ?? {}), agentConfig: resolvedAgentConfig }
			: !agentSource?.agentPath &&
				  !baseCustomAgentSpec?.builtinAgent &&
				  shouldUseCliBuiltinAgent(this.options, baseCustomAgentSpec)
				? { ...(baseCustomAgentSpec ?? {}), builtinAgent: CLI_BUILTIN_AGENT_SPEC }
				: baseCustomAgentSpec;
		const cascadeId = await this.client.startCascade([workspaceUri], {
			agentPath: agentSource?.agentPath,
			customAgentSpec,
		});
		this.activeSessionId = cascadeId;
		this.streams.closeSessionStream(cascadeId);
		this.brandNewSessions.add(cascadeId);
		this.projections.set(cascadeId, new AgyCascadeProjection(cascadeId));
		this.waitingKeysBySession.delete(cascadeId);
		this.connected = true;
		return cascadeId;
	}

	async resumeSession(sessionId: string): Promise<void> {
		if (!sessionId) {
			this.activeSessionId = null;
			await this.magpieDelegate?.resumeSession("");
			return;
		}
		this.activeSessionId = sessionId;
		if (this.isMagpieRoute()) {
			await this.ensureMagpieDelegate().resumeSession(sessionId);
			return;
		}
		if (!this.projections.has(sessionId)) this.projections.set(sessionId, new AgyCascadeProjection(sessionId));
	}

	invalidateSession(sessionId: string): void {
		if (!sessionId) return;
		this.magpieDelegate?.invalidateSession(sessionId);
		this.streams.closeSessionStream(sessionId);
		this.brandNewSessions.delete(sessionId);
		this.streams.externalWatchedSessions.delete(sessionId);
		this.projections.delete(sessionId);
		this.lastContextUsageBySession.delete(sessionId);
		this.lastTitleBySession.delete(sessionId);
		this.clearPendingInteractionsForSession(sessionId, true);
	}

	setExternalStateListener(listener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null): void {
		this.externalStateListener = listener;
	}

	setExternalSideEffectsListener(listener: AgyExternalSideEffectsListener | null): void {
		this.externalSideEffectsListener = listener;
	}

	private getOrCreateWaitingKeys(cascadeId: string): Set<string> {
		let keys = this.waitingKeysBySession.get(cascadeId);
		if (!keys) {
			keys = new Set<string>();
			this.waitingKeysBySession.set(cascadeId, keys);
		}
		return keys;
	}

	private getOrCreatePendingSubagentArgs(cascadeId: string): Map<string, AgyPendingSubagentArgs> {
		let args = this.pendingSubagentArgsBySession.get(cascadeId);
		if (!args) {
			args = new Map<string, AgyPendingSubagentArgs>();
			this.pendingSubagentArgsBySession.set(cascadeId, args);
		}
		return args;
	}

	private clearPendingInteractionsForSession(
		cascadeId: string,
		notifyResolved: boolean,
		options?: { preserveWaitingKeys?: boolean },
	): void {
		if (!options?.preserveWaitingKeys) this.waitingKeysBySession.delete(cascadeId);
		const removed: Array<{ reqId: string; kind: "approval" | "question" }> = [];
		for (const [reqId, entry] of [...this.pendingInteractions.entries()]) {
			if (entry.cascadeId !== cascadeId) continue;
			this.pendingInteractions.delete(reqId);
			removed.push({ reqId, kind: entry.kind });
		}
		if (notifyResolved && !this.disposed) {
			for (const item of removed) {
				this.externalSideEffectsListener?.onInteractionResolved?.(cascadeId, item.reqId, item.kind);
			}
		}
	}

	attachExternalSession(sessionId: string, options?: { autoSubagent?: boolean }): boolean {
		if (this.isMagpieRoute()) return false;
		const cascadeId = (sessionId || "").trim();
		if (!cascadeId || this.disposed) return false;
		this.streams.externalWatchedSessions.add(cascadeId);
		if (options?.autoSubagent) {
			// 若已被用户手动打开过，则保持手动外部流优先级，不降级为自动子代理流
			if (!this.streams.sessionStreams.has(cascadeId)) {
				this.streams.autoWatchedSubagents.add(cascadeId);
			}
		} else {
			this.streams.autoWatchedSubagents.delete(cascadeId);
		}
		this.streams.streamReconnectAttempts.delete(cascadeId);
		this.ensureProjection(cascadeId);
		const existing = this.streams.sessionStreams.get(cascadeId);
		if (existing && !existing.closed) {
			existing.lastActiveAt = Date.now();
			this.streams.armIdleStreamTimer(existing);
			return true;
		}
		this.streams.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
		return true;
	}

	detachExternalSession(sessionId: string): void {
		const cascadeId = (sessionId || "").trim();
		if (!cascadeId) return;
		this.streams.externalWatchedSessions.delete(cascadeId);
		this.streams.autoWatchedSubagents.delete(cascadeId);
		if (this.activeTurn?.cascadeId !== cascadeId) {
			this.streams.closeSessionStream(cascadeId);
			this.deleteProjectionIfInactive(cascadeId);
		}
	}

	hasActiveSessionStream(sessionId: string): boolean {
		return this.streams.hasActiveSessionStream(sessionId);
	}

	getProjectionMaxStepIndex(sessionId: string): number {
		return this.projections.get(sessionId)?.getMaxStepIndex() ?? -1;
	}

	getSessionId(): string | null {
		if (this.isMagpieRoute() && this.magpieDelegate) return this.magpieDelegate.getSessionId() ?? this.activeSessionId;
		return this.activeSessionId;
	}

	getActiveSessionId(): string | null {
		if (this.isMagpieRoute() && this.magpieDelegate) {
			return this.magpieDelegate.getActiveSessionId() ?? this.activeSessionId;
		}
		return this.activeSessionId;
	}

	hasLiveProcess(): boolean {
		if (this.isMagpieRoute()) return this.magpieDelegate?.hasLiveProcess() ?? false;
		return this.streams.sessionStreams.size > 0 || this.connected;
	}

	override setThinkingLevel(level: string): void {
		const normalized = (level || "off").trim().toLowerCase();
		this.thinkingLevel = normalized || "off";
		this.magpieDelegate?.setThinkingLevel(this.thinkingLevel);
	}

	getThinkingLevel(): string {
		return this.thinkingLevel;
	}

	override getSupportedThinkingLevels(modelId?: string): string[] {
		const fixed = this.modelRegistry.resolveExplicitThinkingVariant(modelId ?? this.currentModelId ?? undefined);
		if (fixed) return [fixed];
		return [...AGY_NATIVE_THINKING_LEVELS];
	}

	private deleteProjectionIfInactive(cascadeId: string): void {
		if (cascadeId === this.activeSessionId || this.activeTurn?.cascadeId === cascadeId) return;
		this.projections.delete(cascadeId);
		this.pendingSubagentArgsBySession.delete(cascadeId);
	}

	private async preparePromptAndMedia(
		prompt: string,
		attachments?: PromptAttachment[],
	): Promise<{ text: string; media: AgyMediaPayload[] }> {
		return assemblePromptAndMedia({
			cwd: this.cwd,
			prompt,
			attachments,
			resolveCaps: () => this.modelRegistry.resolveActiveModelCapabilities(),
		});
	}

	private ensureProjection(cascadeId: string): AgyCascadeProjection {
		let projection = this.projections.get(cascadeId);
		if (!projection) {
			projection = new AgyCascadeProjection(cascadeId);
			this.projections.set(cascadeId, projection);
		}
		return projection;
	}

	private settlePendingLocalSteers(cascadeId: string, turn: ActiveTurnState): void {
		if (turn.dispatchedSteerIds.size === 0) return;
		const projection = this.projections.get(cascadeId);
		const shouldFlush = !turn.aborted && !turn.stepError && !turn.streamError;
		for (const clientMessageId of turn.dispatchedSteerIds) {
			const syntheticText = projection?.consumePendingLocalSteer(clientMessageId);
			if (shouldFlush && syntheticText) turn.sink.onUserMessageChunk?.(syntheticText);
		}
		turn.dispatchedSteerIds.clear();
	}

	private buildCustomAgentSpec(): AgyCustomAgentSpec | undefined {
		return buildCustomAgentSpecFn({
			cwd: this.cwd,
			agentDir: this.agentDir,
			dataDir: this.dataDir,
			quickAskMode: this.options.quickAskMode,
			customAgentSpec: this.options.customAgentSpec,
			internalMcp: this.internalMcp,
			systemPromptAppendix: this.systemPromptAppendix,
		});
	}

	private buildSendCustomAgentSpec(spec?: AgyCustomAgentSpec): AgyCustomAgentSpec | undefined {
		return buildSendCustomAgentSpecFn(this.options, spec);
	}

	private buildCascadeConfig(
		requestedModel: AgyModelOrAlias | null,
		customAgentSpec?: AgyCustomAgentSpec,
	): Record<string, unknown> {
		return buildNativeCascadeConfig({
			requestedModel,
			thinkingLevel: this.thinkingLevel,
			permissionMode: this.permissionMode,
			registry: this.modelRegistry,
			customAgentSpec,
		});
	}

	/** 统一处理长驻流单帧：有活跃轮次喂给 sink，无活跃轮次同步外部旁观与副作用 */
	private handleStreamEnvelope(entry: SessionStreamEntry, envelope: AgyStateUpdateEnvelope): void {
		const { cascadeId } = entry;
		const projection = this.ensureProjection(cascadeId);
		const turn = this.activeTurn?.cascadeId === cascadeId ? this.activeTurn : null;

		this.handleEnvelopeTitle(cascadeId, envelope);

		const baseline = classifyStreamBaselineFrame({
			envelope,
			needsInitialBaseline: entry.needsInitialBaseline,
			dispatched: turn?.dispatched,
			clientMessageId: turn?.clientMessageId,
			sawRunning: turn?.sawRunning,
			baselineStepWaterline: turn?.baselineStepWaterline,
		});
		entry.needsInitialBaseline = baseline.needsInitialBaseline;
		if (baseline.baselineReady) this.streams.markStreamBaselineReady(entry);
		const { suppressInitialDeltas, suppressUpToStepIndex, pureBaselineFastForward } = baseline;

		if (!turn) {
			let externalDeltas: AgyProjectionDelta[];
			if (pureBaselineFastForward) {
				projection.applyEnvelope(envelope, { suppressInitialDeltas: true });
				externalDeltas = envelope.update?.backgroundTasksUpdate
					? [{ type: "background_tasks", tasks: projection.getActiveBackgroundTasks() }]
					: [];
			} else {
				externalDeltas = projection.applyEnvelope(envelope);
			}
			const sideEffects = this.externalSideEffectsListener;
			if (sideEffects) {
				dispatchAgySideEffects({
					cascadeId,
					update: envelope.update,
					projection,
					deltas: externalDeltas,
					waitingState: {
						waitingKeys: this.getOrCreateWaitingKeys(cascadeId),
						pendingInteractions: this.pendingInteractions,
						nextRequestId: (kind) => `agy-native-${kind}-${++this.interactionSeq}`,
						pendingSubagentArgs: this.getOrCreatePendingSubagentArgs(cascadeId),
					},
					options: {
						suppressPlanSteps: pureBaselineFastForward,
						suppressTurnStatus: true,
					},
					target: {
						onBackgroundTasks: (tasks) => sideEffects.onBackgroundTasks?.(cascadeId, tasks),
						onPlanSteps: (rawSteps) => sideEffects.onPlanSteps?.(cascadeId, rawSteps),
						onSubagentSpawned: (info) => sideEffects.onSubagentSpawned?.(cascadeId, info),
						onApprovalRequest: (requestId, toolName, params) => {
							if (!sideEffects.onApprovalRequest) return false;
							return sideEffects.onApprovalRequest(cascadeId, requestId, toolName, params) !== false;
						},
						onQuestionRequest: (requestId, questions) => {
							if (!sideEffects.onQuestionRequest) return false;
							return sideEffects.onQuestionRequest(cascadeId, requestId, questions) !== false;
						},
						onInteractionResolved: (requestId, kind) => {
							sideEffects.onInteractionResolved?.(cascadeId, requestId, kind);
						},
					},
				});
			}
			if (this.externalStateListener) {
				const isIdle = !projection.isWorking() && (isTerminalRunStatus(projection.status) || projection.fullyIdle);
				this.streams.scheduleExternalSnapshot(entry, isIdle);
			}
			return;
		}

		if (!turn.dispatched || pureBaselineFastForward) {
			projection.applyEnvelope(envelope, { suppressInitialDeltas: true });
			if (envelope.update?.backgroundTasksUpdate) {
				turn.sink.onBackgroundTasksUpdate?.(projection.getActiveBackgroundTasks());
			}
			return;
		}

		const deltas = projection.applyEnvelope(envelope, {
			suppressInitialDeltas,
			...(!suppressInitialDeltas && suppressUpToStepIndex !== undefined ? { suppressUpToStepIndex } : {}),
		});

		for (const delta of deltas) {
			if (delta.type === "error") {
				turn.stepError = delta.message;
				turn.sawActivity = true;
				continue;
			}
			if (
				delta.type === "text_delta" ||
				delta.type === "thinking_delta" ||
				delta.type === "tool_start" ||
				delta.type === "tool_end"
			) {
				turn.sawActivity = true;
				turn.sawOutputDelta = true;
			} else if (delta.type === "hook_event") {
				turn.sawActivity = true;
			} else if (delta.type === "local_steer_ack") {
				turn.sawActivity = true;
				if (delta.clientMessageId) turn.dispatchedSteerIds.delete(delta.clientMessageId);
				turn.sink.onUserMessageChunk?.(delta.text);
				continue;
			}
			this.dispatchDelta(cascadeId, delta, turn.sink);
		}

		dispatchAgySideEffects({
			cascadeId,
			update: envelope.update,
			projection,
			deltas,
			waitingState: {
				waitingKeys: this.getOrCreateWaitingKeys(cascadeId),
				pendingInteractions: this.pendingInteractions,
				nextRequestId: (kind) => `agy-native-${kind}-${++this.interactionSeq}`,
				turnSeq: turn.seq,
				pendingSubagentArgs: this.getOrCreatePendingSubagentArgs(cascadeId),
			},
			options: {
				suppressPlanSteps: true,
				suppressWaitingSteps: suppressInitialDeltas,
			},
			target: {
				onBackgroundTasks: (tasks) => turn.sink.onBackgroundTasksUpdate?.(tasks),
				onTurnStatus: (level, text) => turn.sink.onTurnStatus?.(level, text),
				onSubagentSpawned: (info) => this.externalSideEffectsListener?.onSubagentSpawned?.(cascadeId, info),
				onApprovalRequest: (requestId, toolName, params) => {
					if (this.permissionMode === "autoPick") {
						// autoPick：驱动层自动单次放行，不向前端弹审批卡（与 agy-acp / claude-code 对齐）
						void this.respondApproval(requestId, "approve");
						return true;
					}
					if (turn.sink.supportsApproval !== true || typeof turn.sink.onApprovalRequest !== "function") return false;
					turn.sink.onApprovalRequest(requestId, toolName, params);
					return true;
				},
				onQuestionRequest: (requestId, questions) => {
					if (turn.sink.supportsQuestion !== true || typeof turn.sink.onQuestionRequest !== "function") return false;
					turn.sink.onQuestionRequest(requestId, questions);
					return true;
				},
				onInteractionResolved: (requestId, kind) => {
					this.externalSideEffectsListener?.onInteractionResolved?.(cascadeId, requestId, kind);
				},
			},
		});

		const usage = projection.contextUsage;
		let contextPayload: { contextTokens: number; contextWindow?: number } | null = null;
		if (usage && typeof usage.tokens === "number") {
			const prevUsage = this.lastContextUsageBySession.get(cascadeId);
			const nextKey = `${usage.tokens}|${usage.contextWindow ?? ""}`;
			if (prevUsage?.key !== nextKey) {
				this.lastContextUsageBySession.set(cascadeId, {
					key: nextKey,
					tokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				});
				contextPayload = {
					contextTokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				};
			}
		}

		if (turn.userStepIndex === undefined && turn.clientMessageId) {
			const foundUserStep = projection.findUserStepIndexByClientMessageId(turn.clientMessageId);
			if (foundUserStep >= 0) turn.userStepIndex = foundUserStep;
		}
		const afterStepIndex = turn.userStepIndex ?? turn.baselineStepWaterline;
		const stepTiming = projection.getTurnStepTimingSummary(afterStepIndex);
		const nextTimingKey = stepTiming ? `${stepTiming.ttftMs ?? ""}|${stepTiming.genDurationMs ?? ""}` : "";
		let timingPayload: { ttftMs?: number; genDurationMs?: number } | null = null;
		if (stepTiming && turn.lastTimingKey !== nextTimingKey) {
			turn.lastTimingKey = nextTimingKey;
			timingPayload = stepTiming;
		}

		const liveUsage = projection.getTurnLiveUsage(afterStepIndex);
		let liveUsagePayload: {
			lastRequestUsage: AgyTurnLiveUsage["latest"];
			turnUsage: AgyTurnLiveUsage["turnUsage"];
			stepUsages: AgyTurnLiveUsage["stepUsages"];
		} | null = null;
		if (liveUsage) {
			const nextUsageKey = JSON.stringify(liveUsage);
			if (turn.lastUsageKey !== nextUsageKey) {
				turn.lastUsageKey = nextUsageKey;
				liveUsagePayload = {
					lastRequestUsage: liveUsage.latest,
					turnUsage: liveUsage.turnUsage,
					stepUsages: liveUsage.stepUsages,
				};
				if (!contextPayload && !(usage && typeof usage.tokens === "number" && usage.tokens > 0)) {
					const latestStepTokens =
						liveUsage.latest.inputTokens + liveUsage.latest.cacheReadTokens + liveUsage.latest.cacheWriteTokens;
					if (latestStepTokens > 0) {
						const prevUsage = this.lastContextUsageBySession.get(cascadeId);
						const nextKey = `${latestStepTokens}|${prevUsage?.contextWindow ?? ""}`;
						if (prevUsage?.key !== nextKey) {
							this.lastContextUsageBySession.set(cascadeId, {
								key: nextKey,
								tokens: latestStepTokens,
								...(typeof prevUsage?.contextWindow === "number" ? { contextWindow: prevUsage.contextWindow } : {}),
							});
							contextPayload = {
								contextTokens: latestStepTokens,
								...(typeof prevUsage?.contextWindow === "number" ? { contextWindow: prevUsage.contextWindow } : {}),
							};
						}
					}
				}
			}
		}

		const turnCostUsd = projection.getTurnCostUsd();
		let costPayload: { costUSD: number } | null = null;
		if (typeof turnCostUsd === "number") {
			const nextCostKey = String(turnCostUsd);
			if (turn.lastCostKey !== nextCostKey) {
				turn.lastCostKey = nextCostKey;
				costPayload = { costUSD: turnCostUsd };
			}
		}

		if (contextPayload || timingPayload || liveUsagePayload || costPayload) {
			turn.sink.onContextUsageUpdate?.({
				...(contextPayload ?? {}),
				...(timingPayload ?? {}),
				...(liveUsagePayload ?? {}),
				...(costPayload ?? {}),
			});
		}

		if (projection.isRunning()) {
			turn.sawRunning = true;
			if (turn.bgWakeupGraceTimer) {
				clearTimeout(turn.bgWakeupGraceTimer);
				turn.bgWakeupGraceTimer = null;
			}
		}

		const isErrorOrCancelStatus = /CANCEL|FAIL|ERROR/.test(projection.status.toUpperCase());
		const hasActiveForegroundBgTasks = projection.hasActiveForegroundBackgroundTasks();
		if (hasActiveForegroundBgTasks) {
			turn.sawForegroundBgTask = true;
			if (turn.bgWakeupGraceTimer) {
				clearTimeout(turn.bgWakeupGraceTimer);
				turn.bgWakeupGraceTimer = null;
			}
		}

		if (
			(turn.sawRunning || turn.sawActivity || Boolean(turn.stepError)) &&
			!projection.isRunning() &&
			!hasActiveForegroundBgTasks &&
			(isTerminalRunStatus(projection.status) || projection.fullyIdle === true)
		) {
			if (turn.sawForegroundBgTask && !isErrorOrCancelStatus && projection.fullyIdle !== true) {
				if (!turn.bgWakeupGraceTimer) {
					turn.bgWakeupGraceTimer = setTimeout(() => {
						turn.bgWakeupGraceTimer = null;
						if (this.activeTurn?.seq !== turn.seq || turn.finished || this.disposed) return;
						if (projection.isRunning()) return;
						if (projection.getActiveBackgroundTasks().some((t) => t.isDaemon !== true)) return;
						turn.reachedTerminal = true;
						turn.finish();
					}, 2000);
					turn.bgWakeupGraceTimer.unref?.();
				}
				return;
			}
			if (turn.bgWakeupGraceTimer) {
				clearTimeout(turn.bgWakeupGraceTimer);
				turn.bgWakeupGraceTimer = null;
			}
			turn.reachedTerminal = true;
			turn.finish();
		}
	}

	/** 发送一轮用户消息并驱动状态流事件至 sink（含首帧基线等待与中止保护） */
	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) return;
		this.aborted = false;
		if (this.isMagpieRoute()) {
			const delegate = this.ensureMagpieDelegate();
			await delegate.setModel(this.currentModelId);
			if (this.activeSessionId && delegate.getActiveSessionId() !== this.activeSessionId) {
				await delegate.resumeSession(this.activeSessionId);
			}
			await delegate.sendPrompt(prompt, attachments, sink);
			const nextSid = delegate.getActiveSessionId();
			if (nextSid) this.activeSessionId = nextSid;
			return;
		}

		let cascadeId = this.activeSessionId;
		if (!cascadeId) {
			try {
				cascadeId = await this.createSession();
			} catch (err) {
				this.connected = false;
				if (!this.aborted && !this.disposed) {
					sink.onError(`创建 Antigravity 会话失败: ${messageOf(err)}`);
				}
				return;
			}
			if (this.aborted || this.disposed) return;
			sink.onSessionStarted?.(cascadeId);
		}
		const isBrandNewSession = this.brandNewSessions.delete(cascadeId);

		const projection = this.ensureProjection(cascadeId);
		projection.fullyIdle = false;
		const turnSeq = ++this.turnSeq;
		const clientMessageId = `lendeck-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		projection.registerLocalClientMessageId(clientMessageId);

		let resolveDone!: () => void;
		const donePromise = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const turnState: ActiveTurnState = {
			seq: turnSeq,
			cascadeId,
			sink,
			clientMessageId,
			baselineStepWaterline: projection.getMaxStepIndex(),
			dispatched: false,
			sawRunning: false,
			sawActivity: false,
			sawOutputDelta: false,
			sawForegroundBgTask: false,
			bgWakeupGraceTimer: null,
			dispatchedSteerIds: new Set<string>(),
			reachedTerminal: false,
			aborted: false,
			stepError: null,
			streamError: null,
			finished: false,
			finish: () => {
				if (turnState.bgWakeupGraceTimer) {
					clearTimeout(turnState.bgWakeupGraceTimer);
					turnState.bgWakeupGraceTimer = null;
				}
				if (turnState.finished) return;
				this.settlePendingLocalSteers(cascadeId, turnState);
				turnState.finished = true;
				resolveDone();
			},
		};
		this.activeTurn = turnState;
		this.connected = true;
		this.options.onDriverOwnershipChange?.(cascadeId, true);

		this.clearPendingInteractionsForSession(cascadeId, true, { preserveWaitingKeys: true });

		const streamEntry = this.streams.openSessionStream(cascadeId, {
			autoStart: true,
			expectBaseline: !isBrandNewSession,
		});

		let turnRequestedModel: AgyModelOrAlias | null = null;
		try {
			if (!isBrandNewSession && !streamEntry.baselineReady) await this.streams.waitForStreamBaseline(streamEntry, 1500);
			if (!turnState.finished && !turnState.aborted && !this.aborted && !this.disposed) {
				let requestedModel: AgyModelOrAlias | null = null;
				let effectiveText = "";
				let media: AgyMediaPayload[] = [];
				let customAgentSpec: AgyCustomAgentSpec | undefined;
				try {
					requestedModel = await this.modelRegistry.resolveRequestedModelForTurn();
					turnRequestedModel = requestedModel;
					const prepared = await this.preparePromptAndMedia(prompt, attachments);
					effectiveText = prepared.text;
					media = prepared.media;
					customAgentSpec = this.buildCustomAgentSpec();
				} catch (err) {
					if (!turnState.aborted && !this.aborted && !this.disposed) {
						turnState.streamError = `准备消息失败: ${messageOf(err)}`;
					}
					turnState.finish();
				}

				if (!turnState.finished && !turnState.aborted && !this.aborted && !this.disposed) {
					try {
						turnState.baselineStepWaterline = projection.getMaxStepIndex();
						turnState.dispatched = true;
						const sendCustomAgentSpec = this.buildSendCustomAgentSpec(customAgentSpec);
						await this.client.sendCascadeUserMessage({
							cascadeId,
							clientMessageId,
							items: [{ text: effectiveText }],
							...(media.length > 0 ? { media } : {}),
							...(sendCustomAgentSpec ? { customAgentSpec: sendCustomAgentSpec } : {}),
							cascadeConfig: this.buildCascadeConfig(requestedModel, customAgentSpec),
						});
						if (turnState.aborted || this.aborted || this.disposed) {
							void this.client.cancelInvocation(cascadeId).catch(() => {});
						}
					} catch (err) {
						if (!turnState.aborted && !this.aborted && !this.disposed) {
							this.connected = false;
							turnState.streamError = `发送消息失败: ${messageOf(err)}`;
						}
						turnState.finish();
					}
				}
			}

			await donePromise;

			if (turnState.aborted || this.aborted || this.disposed) return;
			const finalError =
				turnState.streamError ?? (!turnState.sawOutputDelta && turnState.stepError ? turnState.stepError : null);
			if (finalError) {
				sink.onError(finalError);
				return;
			}
			if (turnState.stepError) sink.onTurnStatus?.("warning", turnState.stepError);
			const finalAfterStepIndex = turnState.userStepIndex ?? turnState.baselineStepWaterline;
			const finalLiveUsage = projection.getTurnLiveUsage(finalAfterStepIndex);
			const finalCostUsd = projection.getTurnCostUsd();
			const latestStepContextTokens = finalLiveUsage
				? finalLiveUsage.latest.inputTokens +
					finalLiveUsage.latest.cacheReadTokens +
					finalLiveUsage.latest.cacheWriteTokens
				: 0;
			const finalContextTokens =
				typeof projection.contextUsage?.tokens === "number" && projection.contextUsage.tokens > 0
					? projection.contextUsage.tokens
					: latestStepContextTokens > 0
						? latestStepContextTokens
						: undefined;
			const finalUsage =
				finalLiveUsage || finalCostUsd !== undefined
					? {
							...(finalLiveUsage?.turnUsage ?? {
								inputTokens: 0,
								outputTokens: 0,
								cacheReadTokens: 0,
								cacheWriteTokens: 0,
							}),
							...(finalCostUsd !== undefined ? { costUSD: finalCostUsd } : {}),
						}
					: undefined;
			sink.onTurnComplete({
				model: this.modelRegistry.resolveDisplayModelId(turnRequestedModel),
				sessionId: cascadeId,
				...(finalUsage ? { usage: finalUsage } : {}),
				...(finalContextTokens !== undefined ? { contextTokens: finalContextTokens } : {}),
				...(finalCostUsd !== undefined ? { costUSD: finalCostUsd } : {}),
				...(turnState.stepError ? { stopReason: "error" } : {}),
			});
		} finally {
			const isCurrentTurn = this.activeTurn?.seq === turnSeq;
			const isReplacedByNewerTurn = this.activeTurn !== null && !isCurrentTurn;
			if (isCurrentTurn) {
				this.activeTurn = null;
				this.waitingKeysBySession.delete(cascadeId);
			}
			const removedPending: Array<{ reqId: string; kind: "approval" | "question" }> = [];
			for (const [reqId, entry] of [...this.pendingInteractions.entries()]) {
				if (entry.cascadeId === cascadeId && (entry.turnSeq === turnSeq || entry.turnSeq === undefined)) {
					this.pendingInteractions.delete(reqId);
					removedPending.push({ reqId, kind: entry.kind });
				}
			}
			if (!this.disposed) {
				for (const item of removedPending) {
					this.externalSideEffectsListener?.onInteractionResolved?.(cascadeId, item.reqId, item.kind);
				}
			}
			if (!isReplacedByNewerTurn) this.options.onDriverOwnershipChange?.(cascadeId, false);
		}
	}

	/** Magpie 路由的标题由 ACP session_info_update 主动推送，共享 cli-server 的 watch/fetch 不可用。 */
	override supportsSessionTitleSync(): boolean {
		return !this.isMagpieRoute();
	}

	/** 无状态单次查询共享 cli-server 的 GetAllCascadeTrajectories.trajectorySummaries[sessionId].summary。 不检查 this.disposed（共享 client 独立于 driver 生命周期），由会话层统一控制首轮触发、重试与落盘。 */
	async fetchSessionTitle(sessionId: string): Promise<string | null> {
		const cascadeId = sessionId.trim();
		if (!cascadeId || this.isMagpieRoute() || typeof this.client.unary !== "function") return null;
		try {
			const resp = await this.client.unary<{ trajectorySummaries?: Record<string, { summary?: string }> }>(
				"GetAllCascadeTrajectories",
				{},
				{ autoStart: false },
			);
			const rawSummary = resp?.trajectorySummaries?.[cascadeId]?.summary;
			const title = typeof rawSummary === "string" ? rawSummary.trim() : "";
			return title || null;
		} catch (err) {
			agyNativeLog.warn("title_fetch_failed", { sid: cascadeId, err: messageOf(err) });
			return null;
		}
	}

	/** 通过共享 client 的 JetboxSubscribeToSummaries 按需一次性订阅新开会话的自动标题推送。 不检查 this.disposed（共享 client 独立于 driver 生命周期），且严格只接收调用方登记的 cascadeId。 */
	watchSessionTitle(sessionId: string, onTitle: (title: string) => void): () => void {
		const cascadeId = sessionId.trim();
		if (!cascadeId || this.isMagpieRoute() || typeof this.client.watchSessionTitle !== "function") {
			return () => {};
		}
		return this.client.watchSessionTitle(cascadeId, onTitle);
	}

	private handleEnvelopeTitle(cascadeId: string, envelope: AgyStateUpdateEnvelope): void {
		const update = readRecord(envelope?.update);
		if (!update) return;
		const mainUpdate = readRecord(update.mainTrajectoryUpdate);
		const candidates: unknown[] = [
			update.trajectoryTitle,
			update.conversationTitle,
			update.cascadeTitle,
			update.title,
			mainUpdate?.title,
		];
		for (const candidate of candidates) {
			if (typeof candidate !== "string") continue;
			const title = candidate.trim();
			if (!title) continue;
			if (this.lastTitleBySession.get(cascadeId) === title) return;
			this.lastTitleBySession.set(cascadeId, title);
			this.sessionTitleListener?.(cascadeId, title);
			return;
		}
	}

	private dispatchDelta(_cascadeId: string, delta: AgyProjectionDelta, sink: AgentEventSink): void {
		switch (delta.type) {
			case "thinking_delta":
				sink.onThinkingDelta(delta.delta);
				return;
			case "text_delta":
				sink.onTextDelta(delta.delta);
				return;
			case "tool_start":
				sink.onToolStart(delta.toolCallId, delta.toolName, delta.args);
				return;
			case "tool_end":
				if (delta.isError) {
					sink.onToolEnd(delta.toolCallId, { error: delta.resultText || "工具执行失败" });
				} else {
					sink.onToolEnd(delta.toolCallId, { output: delta.resultText });
				}
				return;
			case "hook_event":
				sink.onHookEvent?.({
					callId: `agy-hook-${delta.stepIndex}`,
					hookEvent: delta.event,
					message: delta.message,
					phase: delta.event.startsWith("Post") ? "after" : "before",
				});
				return;
			case "background_tasks":
			case "compaction":
			case "subtrajectory_status":
			case "external_user_message":
			case "local_steer_ack":
			case "status":
				return;
			default:
				return;
		}
	}

	/** 运行中回合插队发送（失败返回 { ok: false, reason }，成功后等待 USER_INPUT 回执） */
	async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		if (this.isMagpieRoute()) {
			return this.ensureMagpieDelegate().steerTurn(sessionId || this.activeSessionId || "", text, attachments);
		}
		const target = sessionId || this.activeSessionId || "";
		if (!target) return { ok: false, reason: "缺少 sessionId，无法插队发送" };
		const turn = this.activeTurn;
		if (!turn || turn.cascadeId !== target || turn.aborted || turn.finished) {
			return { ok: false, reason: "当前会话没有运行中的轮次" };
		}
		if (!turn.dispatched) {
			return { ok: false, reason: "主消息尚未发出，请稍后排队发送" };
		}
		const clientMessageId = `lendeck-steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const projection = this.ensureProjection(target);
		try {
			const requestedModel = await this.modelRegistry.resolveRequestedModelForTurn();
			const { text: effectiveText, media } = await this.preparePromptAndMedia(text, attachments);
			const customAgentSpec = this.buildCustomAgentSpec();
			if (this.activeTurn?.seq !== turn.seq || turn.aborted || turn.finished) {
				return { ok: false, reason: "当前会话轮次已结束" };
			}
			const hasAttachments = (attachments?.length ?? 0) > 0;
			const hasImage = Boolean(
				attachments?.some((att) => Boolean(att.imageData || att.mimeType?.startsWith("image/"))),
			);
			const syntheticText = text.trim() ? text : hasImage ? "[图片]" : hasAttachments ? "[附件]" : effectiveText;
			projection.registerPendingLocalSteer(clientMessageId, syntheticText);
			const sendCustomAgentSpec = this.buildSendCustomAgentSpec(customAgentSpec);
			await this.client.sendCascadeUserMessage({
				cascadeId: target,
				clientMessageId,
				items: [{ text: effectiveText }],
				...(media.length > 0 ? { media } : {}),
				...(sendCustomAgentSpec ? { customAgentSpec: sendCustomAgentSpec } : {}),
				cascadeConfig: this.buildCascadeConfig(requestedModel, customAgentSpec),
			});
			this.connected = true;
			if (projection.hasPendingLocalSteer(clientMessageId)) {
				if (this.activeTurn?.seq === turn.seq && !turn.aborted && !turn.finished) {
					turn.dispatchedSteerIds.add(clientMessageId);
				} else {
					projection.unregisterPendingLocalSteer(clientMessageId);
				}
			}
			return { ok: true };
		} catch (err) {
			projection.unregisterPendingLocalSteer(clientMessageId);
			return { ok: false, reason: messageOf(err) };
		}
	}

	/** 中止当前回合并关闭长驻流（不关闭共享 agy server） */
	async abort(): Promise<void> {
		this.aborted = true;
		if (this.magpieDelegate && this.isMagpieRoute()) {
			await this.magpieDelegate.abort();
			return;
		}
		const turn = this.activeTurn;
		const cascadeId = turn?.cascadeId ?? this.activeSessionId;
		if (turn) {
			turn.aborted = true;
			turn.finish();
		}
		if (cascadeId) this.streams.closeSessionStream(cascadeId);
		if (!cascadeId) return;
		try {
			await this.client.cancelInvocation(cascadeId);
		} catch (err) {
			console.warn(`[agy-native] cancelInvocation 失败（cascadeId=${cascadeId}）：${messageOf(err)}`);
		}
		if (
			!this.disposed &&
			this.streams.externalWatchedSessions.has(cascadeId) &&
			!this.streams.sessionStreams.has(cascadeId)
		) {
			this.streams.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
		}
	}

	/** 定向中止远端/子代理会话，不打断当前 activeTurn，也不修改 activeSessionId。 */
	override async abortExternalSession(sessionId: string): Promise<boolean> {
		if (!sessionId || this.disposed) return false;
		if (this.magpieDelegate && (await this.magpieDelegate.abortExternalSession(sessionId))) {
			return true;
		}
		if (this.isMagpieRoute()) return false;
		try {
			await this.client.cancelInvocation(sessionId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] abortExternalSession 失败（cascadeId=${sessionId}）：${messageOf(err)}`);
			return false;
		}
	}

	override async compactSession(instructions?: string): Promise<{
		ok: boolean;
		summary?: string;
		checkpointSummary?: string;
		tokensBefore?: number;
		tokensAfter?: number;
		error?: string;
	}> {
		if (this.isMagpieRoute()) return this.ensureMagpieDelegate().compactSession(instructions);
		return executeNativeCompactSession(
			{
				getActiveSessionId: () => this.activeSessionId,
				hasActiveTurn: () => Boolean(this.activeTurn),
				isStopped: () => this.aborted || this.disposed,
				getContextTokens: (cid) => this.lastContextUsageBySession.get(cid)?.tokens,
				findLastCheckpoint: (cid) => {
					const projection = this.projections.get(cid);
					if (!projection) return null;
					return extractLastCheckpointFromMessages(projection.buildSnapshot().messages);
				},
				sendPrompt: (prompt, attachments, sink) => this.sendPrompt(prompt, attachments, sink),
			},
			instructions,
		);
	}

	override async forkSession(sessionId: string, atEntryId?: number): Promise<string> {
		const sid = typeof sessionId === "string" ? sessionId.trim() : "";
		if (!sid) return "";
		if (this.isMagpieRoute()) {
			const newId = await this.ensureMagpieDelegate().forkSession(sid, atEntryId);
			if (newId) this.activeSessionId = newId;
			return newId;
		}
		return executeNativeForkSession({
			client: this.client,
			cwd: this.cwd,
			sessionId: sid,
			atEntryId,
			onForked: (newCascadeId) => {
				this.activeSessionId = newCascadeId;
				this.streams.closeSessionStream(newCascadeId);
				this.projections.set(newCascadeId, new AgyCascadeProjection(newCascadeId));
				this.waitingKeysBySession.delete(newCascadeId);
			},
		});
	}

	/** 原生回滚到指定用户轮次对应的步骤（原地截断，不产生新 cascadeId）。 严格遵循 driver-base.ts 三态契约：成功 `{ ok: true }`；未改动底层失败 `{ ok: false, reason }`。 */
	override async revertToTurn(
		sessionId: string,
		options: NativeRevertTurnOptions,
	): Promise<{ ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string }> {
		if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
		if (this.isMagpieRoute()) return this.ensureMagpieDelegate().revertToTurn(sessionId, options);
		return executeNativeRevertToTurn({
			client: this.client,
			sessionId,
			options,
			resolveStepIndex: (sid, opts) =>
				resolveNativeRevertStepIndex({
					sessionId: sid,
					options: opts,
					projection: this.projections.get(sid),
				}),
			onConnected: () => {
				this.connected = true;
			},
			resetLocalState: () => {
				this.streams.closeSessionStream(sessionId);
				const projection = this.projections.get(sessionId);
				if (projection) projection.reset();
				this.lastContextUsageBySession.delete(sessionId);
				this.clearPendingInteractionsForSession(sessionId, true);
				if (this.streams.externalWatchedSessions.has(sessionId) && !this.disposed) {
					this.streams.openSessionStream(sessionId, { autoStart: false, expectBaseline: true });
				}
			},
		});
	}

	private async resolveInteractionTrajectoryId(entry: AgyPendingInteractionMeta): Promise<string> {
		if (entry.trajectoryId) return entry.trajectoryId;
		const cached = this.projections.get(entry.cascadeId)?.trajectoryId;
		if (cached) return cached;
		try {
			const resp = await this.client.unary<{ trajectory?: { trajectoryId?: string } }>(
				"GetCascadeTrajectory",
				{ cascadeId: entry.cascadeId },
				{ autoStart: false },
			);
			const traj = readRecord(resp?.trajectory);
			const tid = typeof traj?.trajectoryId === "string" && traj.trajectoryId ? traj.trajectoryId : "";
			if (tid) return tid;
		} catch (error) {
			agyNativeLog.warn("agy_native.interaction.trajectory_id_failed", {
				cascadeId: entry.cascadeId,
				error: messageOf(error),
			});
		}
		return entry.cascadeId;
	}

	/** 应答原生审批交互并回传 handleUserInteraction */
	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "approval") {
			if (this.magpieDelegate) return this.magpieDelegate.respondApproval(requestId, decision, editedParams, _reason);
			return false;
		}
		try {
			const trajectoryId = await this.resolveInteractionTrajectoryId(entry);
			const payload = buildAgyApprovalInteractionPayload(entry, trajectoryId, decision, editedParams);
			await this.client.handleUserInteraction(entry.cascadeId, payload);
			this.pendingInteractions.delete(requestId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] respondApproval 失败（requestId=${requestId}）：${messageOf(err)}`);
			return false;
		}
	}

	/** 应答原生提问交互并回传 handleUserInteraction */
	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "question") {
			if (this.magpieDelegate) return this.magpieDelegate.respondQuestion(requestId, answers, cancelled, cancelReason);
			return false;
		}
		try {
			const trajectoryId = await this.resolveInteractionTrajectoryId(entry);
			const payload = buildAgyQuestionInteractionPayload(entry, trajectoryId, answers, cancelled);
			await this.client.handleUserInteraction(entry.cascadeId, payload);
			this.pendingInteractions.delete(requestId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] respondQuestion 失败（requestId=${requestId}）：${messageOf(err)}`);
			return false;
		}
	}

	override async getSlashCommands(): Promise<SlashCommandInfo[]> {
		if (this.isMagpieRoute()) return this.ensureMagpieDelegate().getSlashCommands();
		return getNativeSlashCommands({
			client: this.client,
			cwd: this.cwd,
			state: this.slashState,
			resolveRequestedModel: () => this.modelRegistry.resolveRequestedModelForTurn(),
		});
	}

	override async execSlashCommand(
		name: string,
		args: string,
		context?: AgyNativeSlashCommandContext,
	): Promise<boolean> {
		if (this.isMagpieRoute()) return this.ensureMagpieDelegate().execSlashCommand(name, args, context);
		return execNativeSlashCommand({ name, args, context, client: this.client, cwd: this.cwd });
	}

	override handlesNativeSlashCommand(name: string): boolean {
		if (this.isMagpieRoute() && this.magpieDelegate) return this.magpieDelegate.handlesNativeSlashCommand(name);
		return handlesNativeSlashCommand(name, this.slashState);
	}

	override getContextWindow(): number | undefined {
		if (this.isMagpieRoute() && this.magpieDelegate) return this.magpieDelegate.getContextWindow();
		const sid = this.activeSessionId;
		const usage = sid ? this.lastContextUsageBySession.get(sid) : undefined;
		return this.modelRegistry.resolveContextWindow(usage?.contextWindow);
	}

	async runEphemeralPrompt(params: {
		messages: Array<{ role: "user" | "assistant"; content: string }>;
		model?: string;
		thinkingLevel?: string;
		systemPrompt?: string;
		signal?: AbortSignal;
	}): Promise<{ text: string; model: string }> {
		params.signal?.throwIfAborted?.();
		if (this.isMagpieRoute(params.model || this.currentModelId)) {
			return this.ensureMagpieDelegate().runEphemeralPrompt(params);
		}
		return executeNativeEphemeralPrompt({
			client: this.client,
			registry: this.modelRegistry,
			defaultThinkingLevel: this.thinkingLevel,
			onConnected: () => {
				this.connected = true;
			},
			...params,
		});
	}

	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		return this.modelRegistry.listModels(forceRefresh);
	}

	/** 切换模型：命中 Magpie 路由时委托 AgyAcpDriver，否则解析别名并更新请求模型 */
	override async setModel(modelId: string): Promise<void> {
		const raw = (modelId ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		this.currentModelId = raw || DEFAULT_MODEL_ID;

		if (this.isMagpieRoute(raw)) {
			this.modelRegistry.selectedModelOrAlias = null;
			if (this.activeSessionId) this.detachExternalSession(this.activeSessionId);
			await this.ensureMagpieDelegate().setModel(raw);
			return;
		}

		if (!bare || bare === DEFAULT_MODEL_ID) {
			this.modelRegistry.selectedModelOrAlias = this.modelRegistry.defaultModelOrAlias
				? { ...this.modelRegistry.defaultModelOrAlias }
				: null;
			return;
		}

		let mapped = lookupAgyModelAlias(this.modelRegistry.modelAliasMap, raw, bare);
		if (!mapped && this.modelRegistry.modelAliasMap.size === 0) {
			await this.listModels(false).catch(() => {});
			mapped = lookupAgyModelAlias(this.modelRegistry.modelAliasMap, raw, bare);
		}
		if (mapped) {
			this.modelRegistry.selectedModelOrAlias = { ...mapped };
			return;
		}
		if (isAgyModelEnumId(bare)) {
			this.modelRegistry.selectedModelOrAlias = { model: bare };
			return;
		}
		if (this.modelRegistry.modelAliasMap.size > 0) {
			agyNativeLog.warn("model_alias_fallback", {
				stage: "set_model",
				requested: raw,
				bare,
				fallback: resolveModelOrAliasId(this.modelRegistry.defaultModelOrAlias ?? undefined) || undefined,
			});
		}
		this.modelRegistry.selectedModelOrAlias = this.modelRegistry.defaultModelOrAlias
			? { ...this.modelRegistry.defaultModelOrAlias }
			: null;
	}

	getSelectedModelOrAlias(): AgyModelOrAlias | null {
		return this.modelRegistry.selectedModelOrAlias ? { ...this.modelRegistry.selectedModelOrAlias } : null;
	}

	private permissionModeFallbackListener: ((event: DriverPermissionModeFallbackEvent) => void) | null = null;

	onSessionTitleUpdate(listener: (sessionId: string, title: string) => void): void {
		this.sessionTitleListener = listener;
		this.magpieDelegate?.onSessionTitleUpdate(listener);
	}

	override onPermissionModeFallback(listener: (event: DriverPermissionModeFallbackEvent) => void): void {
		this.permissionModeFallbackListener = listener;
	}

	/** 仅释放本 driver 持有的流订阅与本地缓存。 严禁调用 `deleteTrajectory`，也绝不关闭或杀掉全局共享的 `agy server`。 */
	dispose(): void {
		agyNativeLog.debug("driver_dispose", {
			sid: this.activeSessionId || undefined,
			hadActiveTurn: Boolean(this.activeTurn),
			streamCount: this.streams.sessionStreams.size,
		});
		this.disposed = true;
		this.aborted = true;
		this.unsubscribeMagpieRoute?.();
		this.unsubscribeMagpieRoute = null;
		this.magpieDelegate?.dispose();
		this.magpieDelegate = null;
		const turn = this.activeTurn;
		if (turn) {
			turn.aborted = true;
			turn.finish();
		}
		this.activeTurn = null;
		this.streams.disposeStreams();
		this.brandNewSessions.clear();
		this.externalStateListener = null;
		this.externalSideEffectsListener = null;
		this.projections.clear();
		this.waitingKeysBySession.clear();
		this.pendingSubagentArgsBySession.clear();
		this.pendingInteractions.clear();
		this.lastTitleBySession.clear();
		this.lastContextUsageBySession.clear();
		this.modelRegistry.reset();
		this.slashState.cache = null;
		this.slashState.loaded = false;
		this.slashState.nativeNames = new Set();
		this.internalMcp = null;
		this.sessionTitleListener = null;
		this.connected = false;
	}
}
