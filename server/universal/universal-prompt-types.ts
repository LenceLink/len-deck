/**
 * Universal prompt 执行流的强类型宿主契约与共享类型。
 *
 * 供 universal-prompt-runner.ts / universal-prompt-sink.ts 使用，不反向 import universal-session.ts。
 */
import type { SlashCommandsService } from "../slash-commands.js";
import type { DiscoveredSkill } from "../skill-discovery.js";
import type { TurnDiffCaptureState } from "../domains/turn-diff.js";
import type { QueuedMessageEntry } from "../queue-utils.js";
import type { PermissionModeStateContext } from "./permission-mode-state.js";
import type { AgentEventSink, AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import type { DriverFactory } from "./universal-service.js";
import type { UniversalConversation } from "./universal-types.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversationStateStore } from "./universal-conv-state.js";
import type { DeliveryTicket, UniversalDeliveryGate } from "./universal-delivery-host.js";
import type { syncAgyBackgroundTasks } from "./agy/agy-session-adapter.js";
import type { SessionDraftCache } from "../domains/session-meta.js";
import type { SandboxManager } from "../sandbox-service.js";
import type { ClientStateStore } from "../client-state.js";
import type { InvocationStreamAnchor, ToolCausalBoundary } from "./hook-stream-anchor.js";
import type {
	PlanStep,
	PromptAttachment,
	ServerMessage,
	UiContentBlock,
	UiMessage,
	UiPendingQuestion,
	UiQuestion,
	UiThinkingBlock,
} from "../protocol.js";

/** 单条待提交的中途插话（与 universal-session 内的队列条目结构一致）。 */
export interface SteeringQueueItem {
	id: string;
	text: string;
	attachments?: PromptAttachment[];
	createdAt: number;
	committed: boolean;
	timer: NodeJS.Timeout | null;
}

/** 进行中的一轮执行状态（原 UniversalSession.turn 内联类型）。 */
export type UniversalTurn = {
	conv: UniversalConversation;
	cwd: string;
	model: string;
	/** 本轮实际使用的思考强度（起轮时快照，避免收尾时被后切会话的档位污染） */
	thinking: string;
	driver: BaseAgentDriver;
	driverSessionId: string | null;
	contextWindow: number;
	firstTokenAt: number | null;
	segStartAt: number | null;
	segLastAt: number | null;
	activeGenMs: number;
	/** 驱动层直接上报的服务端真实首字延迟与模型生成耗时（存在时优先于本地 delta 墙钟） */
	driverTtftMs?: number;
	driverGenDurationMs?: number;
	/** 本轮实时费用（USD，来自引擎流式 costSummary） */
	liveCostUSD?: number;
	streamChunkCount: number;
	inToolWait: boolean;
	streamingMessage: UiMessage | null;
	streamingThinking: string;
	streamingText: string;
	pendingToolResults: UiMessage[];
	steeringQueue: SteeringQueueItem[];
	/** 本轮前段（steer 落位之前）是否已产出并封口过实质助手内容，避免末尾落位空占位误报零输出 */
	hadPriorSegmentOutput?: boolean;
	lastUsageCheckAt?: number;
	turnDiffCapture?: TurnDiffCaptureState | null;
	userMessageId?: string;
	turnDiffAnchorUserMessageId?: string;
	userPreview?: string;
	/** 本轮是否为新建会话的首轮对话（用于在首轮拿到 sessionId 或收尾后异步同步原生自动标题） */
	isFirstTurn?: boolean;
	/** 本轮是否已发起过首轮自动标题订阅/拉取（避免 onSessionStarted 与 finalizeTurn 重复注册） */
	titleSyncStarted?: boolean;
	/** 取消本轮提前注册的摘要流订阅（首轮中止或出错时清理） */
	cancelTitleWatch?: () => void;
	/** 本轮是否调用过 update_steps（用于回合结束时清理跨轮僵尸任务看板） */
	planTouched?: boolean;
	planVersionAtStart?: number;
	/** 每轮模型调用（invocation）在 streamingMessage.content 中的首块锚点，用于滞后 Hook 原地归位 */
	invocationAnchors: InvocationStreamAnchor[];
	/** 当前是否正等待下一轮 invocation 的首块到达 */
	awaitingInvocationAnchor: boolean;
	/** 最近一次已完成或转后台的非 hook 工具因果下界，防止滞后 Hook 插回该工具之前 */
	lastCompletedToolBoundary?: ToolCausalBoundary;
	/**
	 * agy 正文块已在流中时，新插入到该正文块之前的那块思考。
	 * 同一段思考的后续 delta 续写进它，避免每个 delta 各插一块把思考切碎；正文开始吐字即失效。
	 */
	pendingThinkingBlock: UiContentBlock | null;
	/** 当前正在流式生成的思考块（用于在其结束时记录真实 durationMs） */
	activeThinkingBlock: UiThinkingBlock | null;
};

/** 工具调用元数据（供 onToolEnd 识别 agy / Claude 后台任务标题与命令）。 */
export interface UniversalToolCallMeta {
	name: string;
	summary?: string;
	command?: string;
	action?: string;
	taskId?: string;
	runInBackground?: boolean;
	description?: string;
	taskStopId?: string;
	/** 该工具调用启动时的本机时间戳（毫秒），供滞后 Hook 因果下界比对 */
	startedAt?: number;
	/** 原生 invoke_subagent 暂存参数（供 Magpie/ACP 路径在 onToolEnd 建单并挂监听） */
	subagentArgs?: { role?: string; typeName?: string; prompt?: string };
}

/** 问卷应答最小契约：桥接驱动只需实现 respondQuestion。 */
export type QuestionResponder = Pick<BaseAgentDriver, "respondQuestion">;

/** 对端会话最小契约：只暴露 promptFromPeer 供跨端委托。 */
export interface PromptPeerSession {
	promptFromPeer(
		convId: string,
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
	): Promise<"queued" | "steer" | "abort_and_prompt" | "none">;
}

export type AgyBackgroundTasksPayload = Parameters<typeof syncAgyBackgroundTasks>[2];

export interface UniversalPromptCallOpts {
	background?: boolean;
	cwd?: string;
	clientTurnId?: string;
	requeueEntry?: QueuedMessageEntry;
	deliveryTicket?: DeliveryTicket;
	ignoreCompaction?: boolean;
}

/**
 * UniversalSession 提供给 prompt 执行流的强类型宿主接口。
 * 所有成员均对应 UniversalSession 上真实存在且签名一致的字段/方法。
 */
export interface UniversalPromptRunnerHost {
	readonly clientId: string;
	readonly cwd: string;
	readonly dataDir: string;
	readonly engine: string;
	readonly driver: BaseAgentDriver;
	readonly driverFactory?: DriverFactory;
	readonly activeConvId: string;
	readonly activeConv: UniversalConversation;
	readonly disposed: boolean;
	readonly switchingProject: boolean;
	readonly abortPromise: Promise<void> | null;
	readonly projectGeneration: number;
	readonly dynamicModelsLoaded: boolean;
	readonly modelsMap: Map<
		string,
		{
			id: string;
			name: string;
			provider: string;
			vision: boolean;
			contextWindow?: number;
			credits?: string;
		}
	>;
	readonly stateStore?: ClientStateStore;
	readonly store: UniversalSessionStore;
	readonly deliveryGate: UniversalDeliveryGate;
	readonly slash: SlashCommandsService;
	readonly sandboxes: SandboxManager;
	readonly convStateStore: UniversalConversationStateStore;
	readonly pendingQuestions: Map<
		string,
		{ requestId: string; driver?: QuestionResponder; pending: UiPendingQuestion; createdAt: number; cwd: string }
	>;
	readonly sessionDrafts: SessionDraftCache;
	readonly findStreamingPeer?: (cwd: string, convId: string) => PromptPeerSession | undefined;
	readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	isStreaming: boolean;
	currentModel: string;
	thinkingLevel: string;
	turn: UniversalTurn | null;
	turnConvId: string | null;
	readonly bgTurns: Map<string, UniversalTurn>;
	streamingMessage: UiMessage | null;
	streamingThinking: string;
	streamingText: string;
	pendingToolResults: UiMessage[];
	deltaSeq: number;
	readonly unpersistedConvIds: Set<string>;
	pendingModelRestoreConvId: string | null;
	pendingResumeConvId: string | null;
	toolCallMeta: Map<string, UniversalToolCallMeta>;

	// 基础操作
	send(msg: ServerMessage): void;
	abort(): Promise<void>;
	flushSnapshot(forceFull?: boolean): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	pushProjects(): Promise<void>;
	pushSessionsForCwd(targetCwd: string, opts?: { force?: boolean }): Promise<void>;
	scheduleThrottledSnapshot(): void;
	isConvStreamingLocal(convId: string): boolean;
	collectUniversalSkills(): Promise<DiscoveredSkill[]>;
	spawnSubagent(prompt: string, type: string, cwd: string): Promise<{ convId: string }>;
	applyPlanStepsToBoard(convId: string, turn: { planTouched?: boolean; cwd: string }, steps: PlanStep[]): void;
	applyContextUsageUpdate(
		conv: UniversalConversation,
		usage: { contextTokens?: number; contextWindow?: number },
		fallbackWin?: number,
	): void;
	applyTurnModel(turn: UniversalTurn, turnDriver: BaseAgentDriver, isForeground: () => boolean): Promise<void>;
	attachBgTurnToForeground(convId: string, disposeCurrentDriver?: boolean): UniversalTurn | null;
	clearDeferredFollowUpTimer(convId: string): void;
	commitSteerItem(turn: UniversalTurn, itemId: string): Promise<void>;
	convCwdFor(convId: string): string;
	detachForegroundTurnToBg(nextCwd: string, createNextDriver?: boolean): boolean;
	emitConvEvent(cwd: string, convId: string, msg: ServerMessage, opts?: { local?: boolean }): void;
	emitDelta(assistantMessageEvent: { type: string; delta?: string }): void;
	emitPeerDeltaForTurn(
		turn: UniversalTurn,
		convId: string,
		assistantMessageEvent: { type: string; delta?: string },
	): void;
	emitQuestionQueue(): void;
	fallbackSteerToFollowUp(turn: UniversalTurn, itemId: string, noticeZh: string): void;
	finalizeTurn(
		meta?: AgentTurnMeta,
		targetTurn?: UniversalTurn,
		opts?: { errorMessage?: string; stopReason?: string; aborted?: boolean },
	): void;
	finishActiveThinking(turn: UniversalTurn): void;
	getAvailableThinkingLevels(modelId?: string): string[];
	guardSink(sink: AgentEventSink, isCurrent: () => boolean): AgentEventSink;
	handleUserMessageChunk(turn: UniversalTurn, chunkText: string): void;
	markFirstToken(turn: UniversalTurn, conv: UniversalConversation, nowTs: number, flush?: boolean): void;
	markMessagesMutated(schedule?: boolean): void;
	normalizeModelForCurrentDriver(rawModel: string): string;
	pauseStreamGenTiming(turn: UniversalTurn, conv: UniversalConversation): void;
	permModeCtx(driver?: BaseAgentDriver): PermissionModeStateContext;
	pushFollowUpQueue(convId: string, entry: QueuedMessageEntry): void;
	recordStreamDeltaTiming(turn: UniversalTurn, conv: UniversalConversation, delta: string): void;
	refreshLiveRequestUsage(turn: UniversalTurn, conv: UniversalConversation, force?: boolean): boolean;
	rememberEngineSession(convOverride?: UniversalConversation): void;
	requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts?: {
			idPrefix?: string;
			reason?: string;
			reasonEn?: string;
			conversationTitle?: string;
			suggestions?: unknown[];
			conversationId?: string;
			disableEdit?: boolean;
		},
	): void;
	requestQuestion(
		requestId: string,
		questions: UiQuestion[],
		driver: QuestionResponder,
		opts?: { idPrefix?: string; conversationId?: string; conversationTitle?: string },
	): void;
	resolveConversationModelId(conv: UniversalConversation | null | undefined): string;
	resolveCurrentModelContextWindow(): number;
	resolveDriverSlotKey(cwd: string, modelId?: string): string;
	restoreConversationModel(
		conv: UniversalConversation,
		opts?: { silent?: boolean; flushAfter?: boolean },
	): Promise<void>;
	setDriverSessionId(conv: UniversalConversation | null | undefined, sessionId: string | undefined): void;
	switchDriverSlot(targetCwd: string, targetModel?: string, targetConv?: UniversalConversation): void;
	unshiftFollowUpQueue(convId: string, entries: QueuedMessageEntry[]): void;
	// agy 适配包装：避免执行流持有 AgySessionAdapterHost 强转
	resolveAgySteerSettings(): { steerOnSend: boolean; delayMs: number };
	maybeStartAgyBgPollForTool(
		turnDriver: BaseAgentDriver,
		toolName: string,
		conv: UniversalConversation,
		turnDriverSessionId?: string | null,
	): void;
	onAgyToolUpdateBackgroundTask(
		conv: UniversalConversation,
		toolName: string,
		callId: string,
		safeText: string,
		meta: UniversalToolCallMeta | undefined,
	): boolean;
	onAgyToolEndBackgroundTask(conv: UniversalConversation, text: string, meta: UniversalToolCallMeta): void;
	onAgyUserMessageChunkBgCleanup(conv: UniversalConversation, chunkText: string): void;
	syncAgyBackgroundTasks(convId: string, tasks: AgyBackgroundTasksPayload, originCwd?: string): void;
	syncAgyWakeupForConv(conv: UniversalConversation | null | undefined, cwd: string, force?: boolean): boolean;
}
