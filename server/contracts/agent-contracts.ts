/**
 * 后端跨模块共享契约与错误定义（首阶段迁出，保持零运行时服务依赖）。
 *
 * 注意：当前 `Conversation` 仍通过 `import type` 引用 Pi SDK 与部分运行时类类型，
 * 仅用于切断外围模块对 `server/agent-service.ts` 的反向依赖；
 * 彻底去 Pi SDK 化将在核心状态机收口阶段完成。
 */

import type { AgentSession, AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SubagentTemplate } from "../subagent-templates.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import type { SubagentEvidence } from "../subagent-evidence.js";
import type { SubagentWorktreeContext } from "../worktree-service.js";
import type { SubagentNotifyMode, SubagentTaskState } from "../subagent-task.js";
import type { QueuedMessageEntry } from "../queue-utils.js";
import type { ApprovalPolicy, PendingApprovalEntry } from "../tool-approval.js";
import type { SubagentSecurityMode } from "../subagent-security-gate.js";
import type { CompactionGate, ConversationDelivery } from "../conversation-delivery.js";
import type { NativeCliBinding } from "../native-cli-state.js";
import type { ModelRetryRecord } from "../model-error.js";
import type { MobileNotificationTurn } from "../mobile-notification-events.js";
import type { TerminalManager } from "../terminals.js";
import type { GoalStatus, NativeCliConversation, UiMessage, UiServiceInfo, UiState } from "../protocol.js";

/** 当服务器处于 quiesce 排空态时拒绝新写入/新会话启动的错误 */
export class QuiesceRejectedError extends Error {
	readonly code = "QUIESCED";
	constructor(detail: string) {
		super(`服务器正在排空存量工作（quiesce）——${detail}`);
		this.name = "QuiesceRejectedError";
	}
}

export interface SessionOwnerInfo {
	clientId: string;
	convId: string;
	title: string;
	cwd: string;
	isStreaming: boolean;
	connected: boolean;
}

export interface ProjectRunnerInfo {
	clientId: string;
	title: string;
	sessionFile?: string;
}

export interface ControlServiceStatus {
	pid: number;
	version: string;
	cwd: string;
	quiesced: boolean;
	quiescedSince?: number;
	connectedClients: number;
	activeConversations: number;
	pendingMessages: number;
	service: UiServiceInfo | null;
}

/** control-socket 所需的最小服务控制契约，避免反向依赖 AgentService */
export interface ControlService {
	serviceStatus(): ControlServiceStatus;
	quiesce(): void;
	unquiesce(): void;
}

export interface Conversation {
	id: string;
	/**
	 * `bindSession` 的续体代次（issue #975）：订阅句柄是单槽位，两个 bind 续体交错时
	 * 后完成者会覆盖前者的句柄，于是两个 onEvent 同时写 deltaSeq/工具状态。
	 * 每次进入 bind 自增，跨 await 后只有代次仍相等者才允许提交。
	 */
	bindSeq?: number;
	/**
	 * 轮次代次（issue #983）：跨 await 的 prompt 续体靠它证明「这一轮还是我的」。
	 * 过户 / force reset / 新一轮提交都会自增；收尾只在代次仍相等时才能改 promptInFlight / 计时 / 认领。
	 */
	runGeneration?: number;
	nativeCli?: NativeCliConversation;
	nativeCliBinding?: NativeCliBinding;
	nativeCliClosed?: boolean;
	independent?: boolean;
	title: string;
	isSubagent: boolean;
	parentId?: string;
	subagentType?: string;
	subagentPrompt?: string;
	subagentBarsPluginTools?: boolean;
	subagentTemplate?: SubagentTemplate;
	subagentError?: string;
	subagentErrorNotified?: string;
	peerHandoffTo?: string[];
	peerHandoffFrom?: string[];
	notifyOnDone?: SubagentNotifyMode;
	subagentTask?: SubagentTaskState;
	/** 子代理完成时自报并以转录核对过的证据（父代理与 UI 只读）。 */
	subagentEvidence?: SubagentEvidence;
	subagentTaskPending?: () => boolean;
	subagentTaskStopped?: boolean;
	subagentDoneNotified?: boolean;
	subagentRunGeneration?: number;
	subagentConsumedByParent?: boolean;
	queuedSteeringRequestIds?: Set<string>;
	subagentThinking?: string;
	autonomousTurnsWithoutUser?: number;
	subagentWorktree?: SubagentWorktreeContext;
	subagentWorktreePromise?: Promise<SubagentWorktreeContext | undefined>;
	subagentSecurityMode?: SubagentSecurityMode;
	subagentAllowedTools?: Set<string>;
	/** 外部调用方通过 new_chat/switch_session 声明的会话级工具白名单（仅内存态，不写全局配置）。 */
	sessionAllowedTools?: Set<string>;
	/** 打开或本端上次写入时记录的转录文件指纹（mtimeMs:size），用于复用前发现外部追加并重载。 */
	transcriptSig?: string;
	suspendedSubagents?: Set<Conversation>;
	consecutiveIdleWakeTurns?: number;
	wakeReason?: "subagent_completion" | "user" | "other";
	wakeTurnHadAction?: boolean;
	recentWakeSubagentIds?: string[];
	/** 最近一轮发起请求的真实 Web 客户端 ID（纯内存态；伪客户端/外部触发留空）。 */
	lastTurnClientId?: string;
	transferring?: boolean;
	/** 非流式 prompt() 前置异步准备阶段的并发门禁，防止两条 prompt 同时越过检查覆盖 runGeneration */
	promptStartGate?: Promise<void>;
	bashKills?: Set<AbortController>;
	runtime: AgentSessionRuntime;
	/**
	 * `runtime.session` 的只读投影（#958）：唯一事实源是 `runtime`，禁止单独赋值。
	 * 对象字面量里是 getter（实时读 `this.runtime.session`），reset/bindSession 后自动跟随。
	 */
	readonly session: AgentSession;
	cwd: string;
	createdAt: number;
	touchSidecarCount?: number;
	listed: boolean;
	pinned?: boolean;
	promptedSinceActive: boolean;
	viewOnly?: boolean;
	lastActiveAt: number;
	lastSdkEventAt: number;
	agentPreset?: string;
	presetLocked?: boolean;
	/** 私聊会话绑定的 Bot 身份（会话级，见 device-center/bot-chat.ts）。 */
	bot?: BotExecutionCapability;
	botId?: string;
	botName?: string;
	permissionPreset?: string;
	planMode?: boolean;
	delegateMode?: boolean;
	delegateConvId?: string | null;
	isEphemeral?: boolean;
	approvalPolicy?: ApprovalPolicy;
	pendingApprovals?: Map<string, PendingApprovalEntry>;
	forkFrom?: {
		conversationId: string;
		messageId?: string;
		title?: string;
	};
	/** 会话文件头里的 `parentSession`：重启/重开后 `forkFrom` 没了，用它出「分支」角标。 */
	forkedFromSessionPath?: string;
	stallNoticed: boolean;
	goal: GoalStatus;
	goalGeneration: number;
	wizardRunning: boolean;
	unsubscribe?: () => void;
	deltaSeq: number;
	terminals: TerminalManager;
	msgIds: Map<string, number>;
	nextMsgId: number;
	userSeqByTs: Map<number, number>;
	uiMessageCache: Map<string, UiMessage>;
	lastMessagesSig: string;
	lastMessagesArray: UiMessage[];
	queueSteering: string[];
	queueFollowUp: string[];
	queuedSteeringEntries: QueuedMessageEntry[];
	queuedFollowUpEntries: QueuedMessageEntry[];
	toolStartTimes: Map<string, number>;
	toolPendingArgs: Map<string, unknown>;
	activeToolCalls: Map<string, string>;
	retryState?: { attempt: number; maxAttempts: number; delayMs: number; errorMessage: string } | null;
	/**
	 * 本轮重试收尾（issue #978）：`auto_retry_end` 失败时记下最后一次 attempt/maxAttempts，
	 * 最终错误气泡显示「已重试 N 次后失败」；本轮正常结束就丢掉。不新增计数器。
	 */
	lastRetrySummary?: ModelRetryRecord | null;
	/** 投递门：压缩的「已请求 / 进行中」两相唯一真相（见 conversation-delivery.ts）。 */
	compaction?: CompactionGate | null;
	/** 门关时攒下的投递意图（子代理完成通知、steer、协作唤醒…）。 */
	delivery?: ConversationDelivery;
	/** 对话已移出 / 已释放：排队中的意图不再有落点。 */
	deliveryClosed?: boolean;
	lastCompactionTokens?: number | null;
	pendingTask?: string;
	pluginRunId?: string;
	notificationTurn?: MobileNotificationTurn;
	pendingPluginRunId?: string;
	kickoff?: Promise<unknown>;
	toolWatchdogs: Map<string, ReturnType<typeof setTimeout>>;
	transcriptBlocked?: boolean;
	workspaceSnapshots: Array<{ entryId?: string; timestamp: number; snapshotRef: string }>;
	pendingWorkspaceSnapshot?: Promise<string | null>;
	cancelledInFlightQueue?: Array<{ kind: "steer" | "followUp"; text: string }>;
	activePromptAc?: AbortController;
	turnTiming?: UiState["turnTiming"];
	promptInFlight?: boolean;
	turnFirstTokenSeen?: boolean;
	turnStartAt?: number;
	/** 本次 agent run 内已结束的用户消息数（含插队/跟进），用于把 PI 回合切成与工作聚类一致的分段。 */
	turnUserMessageCount?: number;
	/** 本次 agent run 内最后一条 assistant 消息的时间戳，插队时用于把上一段指标封口到它。 */
	lastAssistantMessageTs?: number;
	lastTurnBaseTokens?: number;
	/** 当前即将通过 runTurn 落账的客户端回合追踪 ID（仅内存态，message_start(user) 时绑定到 user 消息，不持久化）。 */
	activeClientTurnId?: string;
	/** 内存态 AgentMessage -> clientTurnId 映射，供 serializeMessage 投影给前端精确对账与稳定 React key。 */
	messageClientTurnIds?: WeakMap<object, string>;
}
