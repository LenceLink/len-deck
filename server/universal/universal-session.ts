import { isUniversalMessagesLastTurnCompleted } from "../domains/restart-resume.js";
import {
	SettingsPresetHost,
	SnapshotEmitter,
	SnapshotSchedulerHost,
	WorkspaceFilesHost,
	createStandardFilesPort,
	createStandardModelProviderPort,
} from "../domains/session-core/index.js";
import { buildIdleDriverPoolKey, checkoutIdleDriver, parkIdleDriver } from "./driver-pool.js";
import { getEngineKeepCount } from "../domains/engine-idle-timeout.js";
import { resolveQuickAskConversation } from "../domains/quick-ask.js";
import { executeSessionMcpMutation } from "../domains/engine-mcp-config.js";
import { buildEngineChromeSnapshot } from "../domains/engine-chrome.js";
import { restoreConversationPermissionMode } from "./permission-mode-state.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveDataDir } from "../data-dir.js";
import { createLogger } from "../logger.js";

const sessionLog = createLogger("universal-session");
import type {
	DispatchSession,
	InteractionPort,
	ModelProviderPort,
	SettingsPluginPort,
	TerminalPort,
	WorkspaceFilesPort,
} from "../engine-service.js";
import type {
	BgServer,
	ClientMessage,
	ConversationSummary,
	McpEngineId,
	McpScope,
	UiMcpServer,
	PlanState,
	PlanStep,
	PromptAttachment,
	QuestionAnswer,
	ServerMessage,
	UiMessage,
	UiPendingQuestion,
	UiToolApproval,
	UiQuestion,
	UiState,
	UiThinkingBlock,
	WorktreeInfo,
	SlashCommandInfo,
} from "../protocol.js";
import { uploadLimitBytes } from "../payload-limits.js";
import { TerminalManager, makePersistentTerminalTools } from "../terminals.js";
import { handleListCommands } from "../domains/host-capabilities.js";
import {
	createClientTerminalManager,
	createStandardTerminalPort,
	pushTerminalHostSnapshot,
} from "../domains/terminal-host.js";
import { TERMINAL_TOOL_NAMES } from "../tool-manager.js";
import { ApprovalCoordinator } from "../domains/approval-coordinator.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BgTaskCoordinator } from "../domains/bg-tasks.js";
import { ModelAdminService, clampThinkingLevelToAvailable } from "../model-admin.js";
import { WebUIContext } from "../webui-context.js";
import { ScopedAgentEventSink, type BaseAgentDriver, type AgentEventSink, type AgentTurnMeta } from "./driver-base.js";
import { ClaudeCodeDriver, normalizeClaudeModelId, probeClaudeCode } from "./drivers/claude-code.js";
import { CodexDriver, probeCodex } from "./drivers/codex.js";
import { findAgyTurnLiveUsage } from "./agy/agy-session-sync.js";
import {
	ensureAgyThinkingTimestamps,
	hasActiveAgyNativeSessionStream,
	maybeStartAgyBgPollForTool,
	onAgyExternalInteractionResolved,
	onAgyExternalModelChanged,
	onAgyToolEndBackgroundTask,
	onAgyToolUpdateBackgroundTask,
	onAgyUserMessageChunkBgCleanup,
	retireSupersededAgyDriverSession,
	type AgySessionAdapterHost,
	refreshLiveRequestUsage,
	syncAgyBackgroundTasks,
	syncAgyPlanSteps,
} from "./agy/agy-session-adapter.js";
import { appendSubagentThinkingDelta as appendSubagentThinkingDeltaImpl } from "./agy/agy-session-helpers.js";
import { createDriverSessionHooks, type DriverHookHost, type DriverSessionHooks } from "./driver-session-hooks.js";
import { clearTurnSteeringTimers, finalizeUniversalTurn } from "./universal-turn-finalizer.js";
import {
	agyBgTaskState,
	collectAgyBgTasks,
	collectLocalAgyBgTasks,
	ensureAgyBgPoll,
	pushLocalBgTasksChanged,
	stopAgyBgPoll,
} from "./agy/agy-bg-tasks.js";
import type { AgyProjectedSnapshot } from "./agy/agy-state-mapper.js";
import {
	agyWakeupState,
	applyAgyNativeExternalSnapshot,
	extractLastAssistantText,
	extractLastStreamingAssistantStepUsage,
	hasAgyMessagesChanged,
	markAgyExternalAborted,
	reconcileAgyStatsFromMessages,
	setDriverSessionId,
	stopAgyWatcher,
	stopAllAgyWatchers,
	syncAgyWakeupForConv,
	watchAgyTranscript,
	type AgyWatcherEntry,
} from "./agy/agy-wakeup-sync.js";
import {
	pushSessionsForCwd,
	refreshSessions,
	resetSessionListDedupe,
	resolveSessionDisplayName,
	sendSessionList,
	sessionConversationsAsync,
	sessionListState,
	setSessionListLimit,
	syncExternalConversation,
	type UniversalSessionListHost,
} from "./universal-session-list.js";
import { computeConversationCostBreakdown, subscribeModelPricingChanges } from "../domains/model-pricing.js";
import { formatMessageModelForEngine, type UniversalModelInfo } from "./universal-model-stats.js";
import { syncBillionContextProxyState } from "../domains/billion-context-proxy.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";
import * as universalDelivery from "./universal-delivery-host.js";
import { runUniversalPrompt } from "./universal-prompt-runner.js";
import type {
	QuestionResponder,
	SteeringQueueItem,
	UniversalPromptRunnerHost,
	UniversalToolCallMeta,
	UniversalTurn,
} from "./universal-prompt-types.js";
import { type ClientStateStore, normalizePathKey, type ClientSettings } from "../client-state.js";

import { externalizeUiMessageImages } from "./media-externalize.js";
import { getModelThinkingLevelFromSettings } from "../model-resolver.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { unsupportedToolInfo } from "../tool-info.js";
import { SandboxManager } from "../sandbox-service.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import {
	createWorkspaceSandboxPort,
	refreshHostWorktreeInfo,
	type WorkspaceSandboxHost,
} from "../domains/workspace-sandbox.js";
import type { GoalPlanPort, SandboxPort } from "../contracts/session-slices.js";
import { pickFallbackCwdAfterProjectRemoval } from "../domains/project-registry.js";
import { MarkerService } from "../marker-service.js";
import { UniversalConversationStateStore, type UniversalConversationStateSlice } from "./universal-conv-state.js";
import { SlashCommandsService } from "../slash-commands.js";
import { discoverDiskSkills, type DiscoveredSkill } from "../skill-discovery.js";
import { createAttachmentUiMessages, materializeUploads } from "../domains/attachments.js";
import { SessionDraftCache } from "../domains/session-meta.js";
import type { PluginCommandDef } from "../plugins.js";
import {
	createQueuedEntry,
	matchesQueuedEntryText,
	removeQueuedEntry,
	toQueuedPromptItems,
	type QueuedMessageEntry,
} from "../queue-utils.js";
import { formatQueuedPromptDisplay } from "../text-quote.js";
import { SubagentTemplatesStore } from "../subagent-templates.js";
import {
	type SubagentToolHost,
	type SubagentSnapshot,
	makeSubagentTools,
	CONVERSATION_TOOL_NAME,
} from "../subagents.js";
import type { SubagentHandoffRecord } from "../subagent-handoff.js";
import type { DriverFactory } from "./universal-service.js";
import type { ServerLang } from "../i18n.js";
import { capEntries, MAX_MARKER_ORIGINS, resolveSnapshotIntervalMs } from "../domains/session-common.js";
import {
	applyContextUsageUpdate as applyContextUsageUpdateImpl,
	applyCurrentModel as applyCurrentModelImpl,
	applyCurrentThinking as applyCurrentThinkingImpl,
	applyNewChatThinkingLevel as applyNewChatThinkingLevelImpl,
	clearDefaultModel as clearDefaultModelImpl,
	getAvailableThinkingLevels as getAvailableThinkingLevelsImpl,
	listModels as listModelsImpl,
	normalizeModelForCurrentDriver as normalizeModelForCurrentDriverImpl,
	resolveConversationModelId as resolveConversationModelIdImpl,
	resolveCurrentModelContextWindow as resolveCurrentModelContextWindowImpl,
	resolveCurrentModelInfo as resolveCurrentModelInfoImpl,
	resolveModelInfoById as resolveModelInfoByIdImpl,
	resolveNewChatModel as resolveNewChatModelImpl,
	resolveProjectDefaultModel as resolveProjectDefaultModelImpl,
	restoreConversationModel as restoreConversationModelImpl,
	seedDefaultClaudeModels,
	seedDefaultDshModels,
	setDefaultModel as setDefaultModelImpl,
	setModel as setModelImpl,
	setThinking as setThinkingImpl,
} from "./universal-model-controller.js";
import {
	cancelPendingQuestions as cancelPendingQuestionsImpl,
	denyPendingApprovals as denyPendingApprovalsImpl,
	emitQuestionQueue as emitQuestionQueueImpl,
	enginePlanMode as enginePlanModeImpl,
	getPendingApprovalForConv as getPendingApprovalForConvImpl,
	getPendingApprovalsForConv as getPendingApprovalsForConvImpl,
	getPendingQuestionForConv as getPendingQuestionForConvImpl,
	permModeCtx as permModeCtxImpl,
	pushClaudePermission as pushClaudePermissionImpl,
	requestApproval as requestApprovalImpl,
	requestQuestion as requestQuestionImpl,
	resolveQuestion as resolveQuestionImpl,
	resolveQuestionLocal as resolveQuestionLocalImpl,
	resolveToolApproval as resolveToolApprovalImpl,
	resolveToolApprovalLocal as resolveToolApprovalLocalImpl,
	setClaudePermissionMode as setClaudePermissionModeImpl,
	setEnginePlanMode as setEnginePlanModeImpl,
} from "./universal-interaction.js";
import {
	deleteSession as deleteSessionImpl,
	dismissConversation as dismissConversationImpl,
	dismissFinishedSubagents as dismissFinishedSubagentsImpl,
	pinSession as pinSessionImpl,
	pushProjects as pushProjectsImpl,
	renameConversation as renameConversationImpl,
	renameSession as renameSessionImpl,
	saveDraft as saveDraftImpl,
	searchSessions as searchSessionsImpl,
	setConversationPinned as setConversationPinnedImpl,
	type UniversalConvOpsHost,
} from "./universal-conv-ops.js";
import {
	editMessage as editMessageImpl,
	forkSession as forkSessionImpl,
	persistConversation as persistConversationImpl,
	revertTurnFiles as revertTurnFilesImpl,
	rollbackSession as rollbackSessionImpl,
	type UniversalHistoryOpsHost,
} from "./universal-history-ops.js";
import {
	deleteEngineRuleForHost as deleteEngineRuleForHostImpl,
	deleteSubagentTemplate as deleteSubagentTemplateImpl,
	exportPreset as exportPresetImpl,
	fetchMcpMarket as fetchMcpMarketImpl,
	fetchSkillContent as fetchSkillContentImpl,
	fetchSkillMarket as fetchSkillMarketImpl,
	importPreset as importPresetImpl,
	importPresetFromUrl as importPresetFromUrlImpl,
	installSkill as installSkillImpl,
	listEngineRulesForHost as listEngineRulesForHostImpl,
	pushPresetCatalog as pushPresetCatalogImpl,
	pushSettings as pushSettingsImpl,
	readEngineRuleForHost as readEngineRuleForHostImpl,
	saveEngineRuleForHost as saveEngineRuleForHostImpl,
	saveSubagentTemplate as saveSubagentTemplateImpl,
	sharePreset as sharePresetImpl,
	uninstallSkill as uninstallSkillImpl,
} from "./universal-settings-ops.js";
import { scmGenCommitMessage as scmGenCommitMessageImpl, type UniversalScmCommitHost } from "./universal-scm-commit.js";
import { subagentToSnapshot, waitForSubagentChangeImpl } from "./universal-subagent-helpers.js";
import {
	getSubagentResult as getSubagentResultImpl,
	handoffSubagent as handoffSubagentOpsImpl,
	listSubagents as listSubagentsOpsImpl,
	spawnSubagent as spawnSubagentImpl,
	steerSubagent as steerSubagentOpsImpl,
	stopSubagent as stopSubagentImpl,
	waitSubagents as waitSubagentsOpsImpl,
} from "./universal-subagents.js";

export { readTranscriptTailCached } from "./agy/agy-bg-tasks.js";

/**
 * universal 内部快照节流间隔：降低流式期间高频回调触发全量快照的压力。
 * 仅影响整包/增量快照调度，不改变 message_delta / tool_delta 的独立实时通道；
 * 其他引擎共用的 SNAPSHOT_INTERVAL_MS 单源保持不变。
 */
const UNIVERSAL_SNAPSHOT_INTERVAL_MS = 350;

const universalTerminalPortCache = new WeakMap<UniversalSession, TerminalPort>();
const universalFilesPortCache = new WeakMap<UniversalSession, WorkspaceFilesPort>();
const universalModelsPortCache = new WeakMap<UniversalSession, ModelProviderPort>();
const universalSettingsPortCache = new WeakMap<UniversalSession, SettingsPluginPort>();
const universalInteractionPortCache = new WeakMap<UniversalSession, InteractionPort>();

/**
 * 单个 UniversalSession 内存常驻完整会话上限（LRU）。
 * 列表展示由 session-store 的轻量 summaryCache 承担，这里仅保留最近访问的少量完整会话与受保护会话，
 * 避免多工作区/长跑场景下数百个含完整 messages/turnDiffs 的会话对象常驻撑爆 V8 堆。
 */
export const MAX_RESIDENT_CONVERSATIONS = 8;

export class UniversalSession implements DispatchSession, UniversalPromptRunnerHost {
	public cwd: string;
	readonly clientId: string;
	private readonly sinks = new Set<(msg: ServerMessage) => void>();
	readonly store: UniversalSessionStore;
	readonly stateStore?: ClientStateStore;
	driver: BaseAgentDriver;
	readonly deliveryGate = universalDelivery.createDeliveryGate(this);
	readonly sandboxes: SandboxManager;
	readonly markerSvc: MarkerService;
	private worktreeInfo: WorktreeInfo | null = null;
	readonly dataDir: string;

	private readonly filesHost: WorkspaceFilesHost;
	private readonly terminalMgr: TerminalManager;
	readonly bg: BgTaskCoordinator;
	private readonly modelAdmin: ModelAdminService;
	readonly agentDir: string;

	readonly slash: SlashCommandsService;
	private readonly pluginCommandsProvider?: () => PluginCommandDef[];
	private readonly onQuit?: () => boolean;
	readonly subagentTemplates: SubagentTemplatesStore;
	skillsCache: DiscoveredSkill[] = [];
	skillsCacheLoaded = false;

	disposed = false;
	private rev = 1;
	private version = 1;
	activeConvId!: string;
	readonly conversations = new Map<string, UniversalConversation>();

	public isStreaming = false;
	turnConvId: string | null = null;
	turn: UniversalTurn | null = null;
	/** 跨项目切换时暂存的后台运行中轮次（key = normalizePathKey(cwd)），切回原项目时可无缝续上实时流 */
	// 后台运行中的会话轮次表（按 conv.id 索引），支持同项目多会话及跨项目切换时保活不中断
	readonly bgTurns = new Map<string, UniversalTurn>();
	/** 尚未开始对话（未落盘且无消息）的空白新建草稿会话 ID，首次发言后再正式落盘并加入会话目录 */
	readonly unpersistedConvIds = new Set<string>();
	pendingResumeConvId: string | null = null;
	pendingModelRestoreConvId: string | null = null;
	/** 最近一次已对用户确认/提示的模型 ID（用于跨项目切会话时避免漏报或误报） */
	lastAnnouncedModel: string | null = null;
	projectGeneration = 0;
	switchingProject = false;
	abortPromise: Promise<void> | null = null;
	readonly markerOrigins = new Map<string, { conv: UniversalConversation; cwd: string }>();
	streamingMessage: UiMessage | null = null;
	streamingThinking = "";
	streamingText = "";
	deltaSeq = 0;
	/** 最近一次下发/转发 message_delta / tool_delta 的时间戳（对齐 Pi 的流式快照降频判定） */
	private lastDeltaAt = 0;
	private snapshotSchedulerCache: SnapshotSchedulerHost | null = null;
	/**
	 * 快照节流调度器（ARCH-02 域 Host）：替代原先手写的 snapshotTimer 管理。
	 * universal 原本就在 flush 入口判 disposed，因此保持 `checkDisposedOnFlush: true`。
	 * 用 getter 惰性创建：测试假体（`Object.create(原型)`）不跑构造器，字段初始化不会执行。
	 */
	private get snapshotScheduler(): SnapshotSchedulerHost {
		return (this.snapshotSchedulerCache ??= new SnapshotSchedulerHost({
			emitNow: (forceFull) => this.emitSnapshotNow(forceFull),
			isDisposed: () => this.disposed,
			// delta 活跃期文本已由独立 delta 通道实时下发，快照放慢到流式间隔，避免慢链路堆积；其余时段保持 350ms
			getIntervalMs: () => resolveSnapshotIntervalMs(this.lastDeltaAt, Date.now(), UNIVERSAL_SNAPSHOT_INTERVAL_MS),
			checkDisposedOnFlush: true,
		}));
	}
	/** agy 后台任务状态存于 agy-bg-tasks 切片模块，此处暴露只读视图保持内部调用与单测兼容 */
	get agyBgTasks(): Map<string, BgServer> {
		return agyBgTaskState(this).tasks;
	}
	get agyOneShotTimers(): Set<string> {
		return agyBgTaskState(this).oneShotTimers;
	}
	private snapshotEmitterCache: SnapshotEmitter | null = null;
	/** 快照增量状态机（session-core 域单源）；getter 惰性创建以兼容 `Object.create(原型)` 测试假体 */
	private get snapshotEmitter(): SnapshotEmitter {
		return (this.snapshotEmitterCache ??= new SnapshotEmitter());
	}
	private convMutationSeq = 0;
	/** switchConversation 并发序号保护：跨 await 后若已有更新的切换请求则放弃旧落地 */
	private switchSeq = 0;

	/** 标记已发消息存在原地修改（非末尾追加），下次 flushSnapshot 需强制全量 */
	markMessagesMutated(schedule = false): void {
		this.convMutationSeq++;
		if (schedule) this.scheduleThrottledSnapshot();
	}
	pendingToolResults: UiMessage[] = [];
	/** Engine permission requests awaiting a human answer, managed by ApprovalCoordinator. */
	readonly approvalCoordinator = new ApprovalCoordinator<BaseAgentDriver | undefined>({
		getClientId: () => this.clientId,
		hasAttachedClients: () => this.sinks.size > 0,
		send: (msg) => {
			// 审批状态变更（pending / resolved，含超时与批量拒绝）经统一出口扇出并通知同会话其他在线端
			if (msg.type === "tool_approval_pending") {
				const convId = (msg as { conversationId?: string }).conversationId ?? this.turnConvId ?? this.activeConvId;
				if (convId) {
					const cwd = this.convCwdFor(convId);
					this.emitConvEvent(cwd, convId, msg, { local: true });
					this.notifyPeerViewers?.(cwd, convId);
					return;
				}
			} else if (msg.type === "tool_approval_resolved") {
				const convId = this.approvalConvIds.get(msg.id) ?? this.turnConvId ?? this.activeConvId;
				this.approvalConvIds.delete(msg.id);
				if (convId) {
					const cwd = this.convCwdFor(convId);
					this.emitConvEvent(cwd, convId, msg, { local: true });
					this.notifyPeerViewers?.(cwd, convId);
					return;
				}
			}
			this.send(msg);
		},
		flushSnapshot: () => this.flushSnapshot(),
		emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
	});
	/** 引擎交互式提问挂起表（例如 ACP elicitation/create）：question id -> 请求上下文 */
	readonly pendingQuestions = new Map<
		string,
		{ requestId: string; driver?: QuestionResponder; pending: UiPendingQuestion; createdAt: number; cwd: string }
	>();
	readonly sessionDrafts = new SessionDraftCache();
	private followUpQueues = new Map<string, QueuedMessageEntry[]>();
	/** 未满缓冲窗的 steer 在本轮提前结束转入 followUp 后，保留剩余撤回窗口的延迟发送定时器 */
	readonly deferredFollowUpTimers = new Map<string, ReturnType<typeof setTimeout>>();

	clearDeferredFollowUpTimer(convId: string): void {
		const timer = this.deferredFollowUpTimers.get(convId);
		if (timer) {
			clearTimeout(timer);
			this.deferredFollowUpTimers.delete(convId);
		}
	}

	private getFollowUpQueue(convId: string): QueuedMessageEntry[] {
		return this.followUpQueues.get(convId) ?? [];
	}

	pushFollowUpQueue(convId: string, entry: QueuedMessageEntry): void {
		const list = this.followUpQueues.get(convId);
		if (list) list.push(entry);
		else this.followUpQueues.set(convId, [entry]);
	}

	unshiftFollowUpQueue(convId: string, entries: QueuedMessageEntry[]): void {
		if (entries.length === 0) return;
		const list = this.followUpQueues.get(convId);
		if (list) list.unshift(...entries);
		else this.followUpQueues.set(convId, [...entries]);
	}

	shiftFollowUpQueue(convId: string): QueuedMessageEntry | undefined {
		const list = this.followUpQueues.get(convId);
		if (!list || list.length === 0) return undefined;
		const next = list.shift();
		if (list.length === 0) this.followUpQueues.delete(convId);
		return next;
	}

	clearFollowUpQueue(convId: string): void {
		this.followUpQueues.delete(convId);
	}

	readonly engine: string;
	private driverHooksCache?: DriverSessionHooks;
	/** 按会话引擎惰性创建的驱动会话钩子（兼容单测原型假体未跑构造器的场景） */
	get driverHooks(): DriverSessionHooks {
		return (this.driverHooksCache ??= createDriverSessionHooks(this.engine ?? this.driver?.id ?? ""));
	}
	/** 显式暴露给收尾与钩子适配层的通用宿主视图（不含引擎专属字段名） */
	get hookHost(): DriverHookHost {
		return this;
	}
	currentModel = "default";
	thinkingLevel = "medium";
	private lang = "zh";
	readonly modelsMap = new Map<
		string,
		{
			id: string;
			name: string;
			provider: string;
			vision: boolean;
			contextWindow?: number;
			credits?: string;
		}
	>();
	/** 标记是否已通过 driver.listModels() 拉取过真实模型列表（区分静态种子列表与完整列表） */
	dynamicModelsLoaded = false;
	/** 防止冷启动补拉 listModels() 并发重入 */
	refreshingModels = false;
	private unsubModelPricing?: () => void;
	/** agy transcript 监听器表存于 agy-wakeup-sync 切片模块，此处暴露只读视图保持兼容 */
	get agyWatchers(): Map<string, AgyWatcherEntry> {
		return agyWakeupState(this).watchers;
	}
	/**
	 * 回滚后的一次性 transcript 同步抑制集合（仅内存态）。
	 * 回滚刚结束时 transcript.jsonl 的旧尾部仍在磁盘上，此时任何后台同步都会把刚回退的消息重新拉回来；
	 * 抑制持续到该会话下一轮收尾（新回合已用新尾部覆盖 transcript）为止。
	 */
	readonly agyRollbackSyncSuppressed = new Set<string>();

	get isDisposed(): boolean {
		return this.disposed;
	}

	get currentCwd(): string {
		return this.cwd;
	}

	/** 会话归属的 clientId（供全局 Room 中枢读取，内部字段保持 private）。 */
	get ownerClientId(): string {
		return this.clientId;
	}

	/** 列出当前内存活跃会话（含后台运行中轮次与子代理会话），供 Room 中枢登记。 */
	listRoomConversations(): UniversalConversation[] {
		const out: UniversalConversation[] = [];
		const seen = new Set<string>();
		for (const conv of this.conversations.values()) {
			if (!conv?.id || seen.has(conv.id)) continue;
			seen.add(conv.id);
			out.push(conv);
		}
		for (const bg of this.bgTurns.values()) {
			const conv = bg?.conv;
			if (!conv?.id || seen.has(conv.id)) continue;
			seen.add(conv.id);
			out.push(conv);
		}
		return out;
	}

	/** 按 id 读取内存中的会话（含后台轮次）。 */
	findRoomConversation(id: string): UniversalConversation | undefined {
		if (!id) return undefined;
		return this.conversations.get(id) ?? this.bgTurns.get(id)?.conv;
	}

	/**
	 * 跨客户端附着目标会话时，把持有方内存里的会话（含未落盘子代理）装入本端内存，
	 * 使本端后续快照与增量继续走既有 peer 镜像链路。
	 */
	adoptRoomConversation(conv: UniversalConversation | undefined): void {
		if (this.disposed || !conv?.id) return;
		if (this.conversations.has(conv.id) || this.isConvStreamingLocal(conv.id)) return;
		try {
			const cloned = structuredClone(universalDelivery.stripRuntimeConversationFields(conv));
			this.conversations.set(conv.id, cloned);
			if (cloned.driverSessionId) this.driver.invalidateSession?.(cloned.driverSessionId);
			this.evictColdConversations();
		} catch {}
	}

	/** 将指定会话刷新至 LRU 队列尾部（最近访问）。 */
	private touchResidentConversation(id: string): void {
		const conv = this.conversations.get(id);
		if (!conv) return;
		this.conversations.delete(id);
		this.conversations.set(id, conv);
	}

	/** 判断会话是否受保护、禁止从内存淘汰（激活、流式、后台轮次、未落盘草稿、子代理或待交互会话）。 */
	private isConversationProtectedFromEviction(id: string, conv: UniversalConversation): boolean {
		if (id === this.activeConvId) return true;
		if (this.bgTurns.has(id) || this.turn?.conv.id === id) return true;
		if (this.isConvStreamingLocal(id) || Boolean(conv.subagentStreaming)) return true;
		if (this.unpersistedConvIds.has(id) || Boolean(conv.isEphemeral)) return true;
		if (this.subagentDrivers.has(id)) return true;
		if (this.pendingQuestions.has(id)) return true;
		if ((this.followUpQueues.get(id)?.length ?? 0) > 0) return true;
		if (conv.isSubagent && conv.subagentParentId && conv.subagentParentId === this.activeConvId) return true;
		return false;
	}

	/** 按 LRU 淘汰超出常驻上限的冷会话，释放其完整 messages/turnDiffs 与关联 watcher。 */
	private evictColdConversations(): void {
		if (this.conversations.size <= MAX_RESIDENT_CONVERSATIONS) return;
		for (const [id, conv] of this.conversations) {
			if (this.conversations.size <= MAX_RESIDENT_CONVERSATIONS) break;
			if (this.isConversationProtectedFromEviction(id, conv)) continue;
			this.conversations.delete(id);
			this.stopAgyWatcher(id);
			this.markerOrigins.delete(id);
		}
	}

	/** 通知外部（Room 中枢）当前激活会话已切换。 */
	private notifyConversationSwitched(): void {
		if (!this.onConversationSwitched) return;
		try {
			this.onConversationSwitched(this.activeConvId);
		} catch {}
	}

	/** 统一收口激活会话切换：更新 activeConvId、刷新 LRU 并通知外部（Room 中枢据新会话退订旧 Room）。 */
	private setActiveConvId(id: string): void {
		this.activeConvId = id;
		this.touchResidentConversation(id);
		this.evictColdConversations();
		this.notifyConversationSwitched();
	}

	/** 以真实实例作为 AGY 适配宿主，避免传窄对象导致运行时缺字段 */
	get agyHost(): AgySessionAdapterHost {
		return this;
	}

	private convOpsHostCache: UniversalConvOpsHost | null = null;
	/** 会话操作协作者宿主视图：可变字段全部走实时 getter，避免构造期快照 */
	private get convOpsHost(): UniversalConvOpsHost {
		const self = this;
		return (this.convOpsHostCache ??= {
			get conversations() {
				return self.conversations;
			},
			get activeConv() {
				return self.activeConv;
			},
			get activeConvId() {
				return self.activeConvId;
			},
			get cwd() {
				return self.cwd;
			},
			get clientId() {
				return self.clientId;
			},
			store: this.store,
			stateStore: this.stateStore,
			convStateStore: this.convStateStore,
			planModePrevByConv: this.planModePrevByConv,
			deliveryGate: this.deliveryGate,
			sessionDrafts: this.sessionDrafts,
			markerOrigins: this.markerOrigins,
			driverHooks: this.driverHooks,
			setActiveConvId: (id) => this.setActiveConvId(id),
			stopAgyWatcher: (id) => this.stopAgyWatcher(id),
			stopSubagent: (id) => this.stopSubagent(id),
			newChat: (preset, ephemeral, onReady) => this.newChat(preset, ephemeral, onReady),
			flushSnapshot: (force) => this.flushSnapshot(force),
			refreshSessions: (opts) => this.refreshSessions(opts),
			sendSessionListForCwd: async (targetCwd) => {
				this.sendSessionList(
					targetCwd,
					(await sessionConversationsAsync(this as unknown as UniversalSessionListHost, targetCwd)).list,
				);
			},
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			send: (msg) => this.send(msg),
			resolveSessionDisplayName: (conv, firstMsg) => this.resolveSessionDisplayName(conv, firstMsg),
			releaseRollbackSyncSuppression: (id) => {
				this.agyRollbackSyncSuppressed.delete(id);
			},
		});
	}

	private historyOpsHostCache: UniversalHistoryOpsHost | null = null;
	/** 历史/回滚协作者宿主视图：流式、模型与驱动等可变状态走实时 getter */
	private get historyOpsHost(): UniversalHistoryOpsHost {
		const self = this;
		return (this.historyOpsHostCache ??= {
			get conversations() {
				return self.conversations;
			},
			get activeConv() {
				return self.activeConv;
			},
			get activeConvId() {
				return self.activeConvId;
			},
			get cwd() {
				return self.cwd;
			},
			get currentModel() {
				return self.currentModel;
			},
			get isStreaming() {
				return self.isStreaming;
			},
			get driver() {
				return self.driver;
			},
			get agyHost() {
				return self.agyHost;
			},
			get notifyPeerViewers() {
				return self.notifyPeerViewers;
			},
			get findStreamingPeer() {
				return self.findStreamingPeer;
			},
			agentDir: this.agentDir,
			store: this.store,
			markMessagesMutated: (schedule) => this.markMessagesMutated(schedule),
			setActiveConvId: (id) => this.setActiveConvId(id),
			setDriverSessionId: (conv, sid) => this.setDriverSessionId(conv, sid),
			clearFollowUpQueue: (id) => this.clearFollowUpQueue(id),
			stopAgyWatcher: (id) => this.stopAgyWatcher(id),
			createEmptyConversation: (title, ephemeral) => this.createEmptyConversation(title, ephemeral),
			isConvStreamingLocal: (id) => this.isConvStreamingLocal(id),
			abort: () => this.abort(),
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
			flushSnapshot: (force) => this.flushSnapshot(force),
			refreshSessions: (opts) => this.refreshSessions(opts),
			send: (msg) => this.send(msg),
			prompt: (text, attachments, queue, target, rebuilt, opts) =>
				this.prompt(text, attachments, queue, target, rebuilt, opts),
		});
	}

	readonly driverFactory?: DriverFactory;
	/** 按 `${cwdKey}::${routeKey}` 缓存同标签页内多目录/多路线（官方↔Magpie）的常驻空闲 driver 槽 */
	private driverSlots = new Map<string, BaseAgentDriver>();
	/** 当前前台 `this.driver` 所属的槽位键 */
	private activeDriverSlotKey = "";
	readonly findStreamingPeer?: (cwd: string, convId: string) => UniversalSession | undefined;
	/** 本地未命中审批时向同引擎其他会话转发（由 UniversalAgentService 注入，强制按 convId 校验归属） */
	readonly resolvePeerToolApproval?: (
		convId: string,
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	) => boolean;
	/** 本地未命中问卷时向同引擎其他会话转发（由 UniversalAgentService 注入，强制按 convId 校验归属） */
	readonly resolvePeerQuestion?: (
		convId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	) => boolean;
	/** 对端正在流式运行当前会话时，确保本端登记为该 Room 的只读观战订阅者（供 set_room_mode 切换）。 */
	private readonly ensurePeerRoomViewer?: (convId: string, peerOwnerClientId?: string) => void;
	private readonly listPeerStreamingTurns?: () => Array<{ cwd: string; conv: UniversalConversation }>;
	readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	private readonly broadcastPeerDelta?: (cwd: string, convId: string, msg: ServerMessage) => void;
	readonly listPeerBgTasks?: () => BgServer[];
	readonly listSiblingEngineBgTasks?: () => BgServer[];
	readonly onBgTasksChanged?: () => void;
	private readonly onLocalConversations?: (conversations: ConversationSummary[]) => void;
	private readonly onDisposed?: () => void;
	private readonly onConversationSwitched?: (convId: string) => void;
	private notifyingPeers = false;
	readonly subagentDrivers = new Map<string, BaseAgentDriver>();
	subagentHandoffs: SubagentHandoffRecord[] = [];
	/** 引擎级会话单源内存态仓库（共享或本地 fallback） */
	readonly convStateStore: UniversalConversationStateStore;
	/** 是否使用本地私有 fallback 仓库：仅此时 dispose() 才清理内存态与定时器 */
	private readonly ownsConvStateStore: boolean;
	/** 按会话隔离保存 update_steps 同步过来的 PlanState，供现有 PlanBoard 展示 */
	private get convPlans() {
		return this.convStateStore.convPlans;
	}
	/** 引擎官方 plan 模式：按当前会话/驱动实例记住进入前的权限模式，不跨 driver 共享以免覆盖 */
	readonly planModePrevByConv = new Map<string, string>();

	/** 审批 id → 所属会话 id，供跨端广播与清理定位 */
	readonly approvalConvIds = new Map<string, string>();
	/** 临时记录进行中 toolCall 的元数据，供 onToolEnd 识别 agy / Claude 后台任务 */
	toolCallMeta: Map<string, UniversalToolCallMeta> = new Map();
	readonly subagentWaitListeners = new Set<() => void>();
	public readonly subagentHost: SubagentToolHost;
	public readonly webUi: WebUIContext;

	constructor(opts: {
		clientId: string;
		cwd: string;
		dataDir?: string;
		agentDir?: string;
		send: (msg: ServerMessage) => void;
		store: UniversalSessionStore;
		stateStore?: ClientStateStore;
		driver: BaseAgentDriver;
		driverFactory?: DriverFactory;
		lang?: string;
		engine?: string;
		initialConvId?: string;
		convStateStore?: UniversalConversationStateStore;
		pluginCommandsProvider?: () => PluginCommandDef[];
		onQuit?: () => boolean;
		findStreamingPeer?: (cwd: string, convId: string) => UniversalSession | undefined;
		resolvePeerToolApproval?: (
			convId: string,
			id: string,
			decision: "approve" | "edit" | "deny",
			editedParams?: Record<string, unknown>,
			reason?: string,
		) => boolean;
		resolvePeerQuestion?: (
			convId: string,
			id: string,
			answers: QuestionAnswer[],
			cancelled?: boolean,
			cancelReason?: string,
		) => boolean;
		ensurePeerRoomViewer?: (convId: string, peerOwnerClientId?: string) => void;
		listPeerStreamingTurns?: () => Array<{ cwd: string; conv: UniversalConversation }>;
		notifyPeerViewers?: (
			cwd: string,
			convId: string,
			opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
		) => void;
		broadcastPeerDelta?: (cwd: string, convId: string, msg: ServerMessage) => void;
		listPeerBgTasks?: () => BgServer[];
		listSiblingEngineBgTasks?: () => BgServer[];
		onBgTasksChanged?: () => void;
		onLocalConversations?: (conversations: ConversationSummary[]) => void;
		onDisposed?: () => void;
		onConversationSwitched?: (convId: string) => void;
	}) {
		this.clientId = opts.clientId;
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir ?? (opts.stateStore as any)?.dataDir ?? "";
		this.agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? "";
		this.engine = opts.engine ?? (opts.driver.id === "claude-code" ? "claude" : opts.driver.id);
		this.sinks.add(opts.send);
		this.store = opts.store;
		this.stateStore = opts.stateStore;
		this.driver = universalDelivery.guardDriver(opts.driver);
		this.bindDriverListeners(this.driver);
		restoreConversationPermissionMode(this.permModeCtx());
		this.driverFactory = opts.driverFactory;
		this.findStreamingPeer = opts.findStreamingPeer;
		this.resolvePeerToolApproval = opts.resolvePeerToolApproval;
		this.resolvePeerQuestion = opts.resolvePeerQuestion;
		// 缺省自建本地仓库，保证存量单测直接 new UniversalSession 时行为 100% 兼容
		this.ownsConvStateStore = !opts.convStateStore;
		this.convStateStore = opts.convStateStore ?? new UniversalConversationStateStore();
		if (this.ownsConvStateStore) {
			this.convStateStore.setPlanAutoClearedHandler((convId, cwd) => {
				if (this.disposed) return;
				this.emitPlanUpdated(convId, null, cwd);
			});
		}
		this.ensurePeerRoomViewer = opts.ensurePeerRoomViewer;
		this.listPeerStreamingTurns = opts.listPeerStreamingTurns;
		this.notifyPeerViewers = opts.notifyPeerViewers;
		this.broadcastPeerDelta = opts.broadcastPeerDelta;
		this.listPeerBgTasks = opts.listPeerBgTasks;
		this.listSiblingEngineBgTasks = opts.listSiblingEngineBgTasks;
		this.onBgTasksChanged = opts.onBgTasksChanged;
		this.onLocalConversations = opts.onLocalConversations;
		this.onDisposed = opts.onDisposed;
		this.onConversationSwitched = opts.onConversationSwitched;
		this.pluginCommandsProvider = opts.pluginCommandsProvider;
		this.onQuit = opts.onQuit;
		this.sandboxes = new SandboxManager(this.dataDir);
		assertEngineWorkspaceSupported(this.sandboxes, this.cwd, this.engine);
		void this.refreshWorktreeInfoInternal();
		this.lang = opts.lang ?? "zh";
		this.webUi = new WebUIContext((msg) => this.send(msg));

		const templatesPath = join(resolveDataDir(this.dataDir), "subagent-templates.json");
		this.subagentTemplates = new SubagentTemplatesStore(templatesPath);

		this.subagentHost = {
			spawnSubagent: async (
				prompt,
				type,
				cwd,
				templateName,
				model,
				parentId,
				persist,
				thinking,
				notifyOnDone,
				_isolation,
				_extra,
			) => {
				const { convId } = await this.spawnSubagent(
					prompt,
					type,
					cwd,
					templateName,
					model,
					parentId,
					persist,
					undefined,
					thinking,
					notifyOnDone,
				);
				return convId;
			},
			finalizeSubagentWorktree: async (_convId: string) => {},
			getSubagent: (convId: string) => {
				const conv = this.conversations.get(convId);
				if (!conv || !conv.isSubagent) return undefined;
				return subagentToSnapshot(conv);
			},
			listSubagents: (scope?: "all" | "subagent" | "persistent") => this.listSubagents(scope),
			steerSubagent: async (convId: string, message: string) => {
				await this.steerSubagent(convId, message);
				return { state: "queued" as const };
			},
			waitForSubagentSettle: (ids, opts) => waitForSubagentChangeImpl(this.subagentWaitListeners, ids, opts),
			stopSubagent: (convId: string) => this.stopSubagent(convId),
			markSubagentsConsumed: (_runIds: string[]) => {},
			listTemplates: () =>
				this.subagentTemplates
					.list()
					.filter((t) => t.enabled !== false)
					.map((t) => ({
						name: t.name,
						description: t.description,
						descriptionEn: t.descriptionEn,
						model: t.model,
						thinkingLevel: t.thinkingLevel,
					})),
			isTemplateUsable: (name: string) => {
				const t = this.subagentTemplates.get(name);
				return !!t && t.enabled !== false;
			},
			getActiveConversationId: () => this.activeConvId,
			dismissSubagent: async (convId: string, opts?: { force?: boolean }) => {
				const conv = this.conversations.get(convId);
				if (!conv) return { ok: false, reason: "not_found" };
				if (convId === this.activeConvId) return { ok: false, reason: "active" };
				if (!conv.isSubagent && !conv.subagentParentId) return { ok: false, reason: "not_subagent" };
				await this.dismissConversation(convId, true, opts?.force);
				const stillThere = this.conversations.has(convId);
				return stillThere ? { ok: false, reason: "retained" } : { ok: true };
			},
			getWatchdogTimeoutMs: () => 20 * 60_000,
			handoffSubagent: (fromRunId: string, toRunId: string, payload: string) =>
				this.handoffSubagent(fromRunId, toRunId, payload),
			lang: () => this.lang as ServerLang,
		};

		this.slash = new SlashCommandsService({
			emit: (msg) => this.send(msg),
			cwd: () => this.cwd,
			newChat: () => this.newChat(),
			prompt: (text) => this.prompt(text),
			setModel: (id) => this.setModel(id),
			setCwd: (path) => this.setCwd(path),
			setThinking: (level) => this.setThinking(level),
			getPlanMode: () => this.enginePlanMode(),
			setPlanMode: (enabled) => this.setEnginePlanMode(enabled),
			renameSession: async (name) => {
				await this.renameConversation(this.activeConvId, name);
				this.emitNotice("info", `已重命名当前会话为「${name}」`, `Renamed current session to "${name}"`);
			},
			getSessionName: () => this.activeConv.title,
			refreshSessions: () => this.refreshSessions(),
			onQuit: () => this.onQuit?.() ?? false,
			getModel: () => this.resolveCurrentModelInfo(),
			getAvailableModels: async () => this.listAvailableModelsForSlash(),
			getSkills: async () => this.collectUniversalSkills(),
			getExtraCommands: async () => {
				const driverCmds = this.driver.getSlashCommands ? await this.driver.getSlashCommands() : [];
				const subagentCmd: SlashCommandInfo = {
					name: "subagent",
					description:
						this.lang === "zh"
							? "派发后台异步轻量子代理执行任务（用法: /subagent <提示词>）"
							: "Spawn a background subagent to execute a task (/subagent <prompt>)",
					argumentHint: "<提示词>",
					argumentHintEn: "<prompt>",
					source: "builtin",
				};
				return [subagentCmd, ...driverCmds];
			},
			execExtraCommand: async (name, args) => {
				if (!this.driver.execSlashCommand) return false;
				// 在异步命令执行前锁定发起时的会话与目录，避免查询期间切换会话写错目标
				const targetConvId = this.activeConvId;
				const targetCwd = this.cwd;
				return await this.driver.execSlashCommand(name, args, {
					emitNotice: (lvl, txt, txtEn) => this.emitNotice(lvl, txt, txtEn),
					emitUsageCard: ({ text, usageData, fetchedAt }) => {
						const ts = fetchedAt || Date.now();
						const usageMsg: UiMessage = {
							id: `agy-usage-${ts}`,
							role: "custom",
							customType: "agy-usage",
							content: [{ type: "text", text }],
							details: { usage: usageData, fetchedAt: ts },
							timestamp: ts,
						};
						// 若目标会话正由其他连接宿主端流式执行，必须委托宿主端写入内存，防止被 peerLive 快照屏蔽并在宿主落盘时覆写丢失
						const peerOwner = !this.isConvStreamingLocal(targetConvId)
							? this.findStreamingPeer?.(targetCwd, targetConvId)
							: undefined;
						if (peerOwner && peerOwner.appendCustomMessageFromPeer(targetConvId, usageMsg)) {
							if (this.activeConvId === targetConvId) {
								this.flushSnapshot(true);
							}
							return;
						}
						const conv =
							this.activeConvId === targetConvId
								? this.activeConv
								: (this.bgTurns.get(targetConvId)?.conv ??
									this.conversations.get(targetConvId) ??
									this.store.loadConversation(targetCwd, targetConvId));
						if (!conv) return;
						this.appendCustomMessageToConv(conv, targetCwd, usageMsg);
					},
				});
			},
			compact: async (args) => {
				await this.compactActiveConversation(args);
			},
			reload: async () => {
				await this.reloadSessionResources();
			},
			pluginCommands: () => this.pluginCommandsProvider?.() ?? [],
			execPluginCommand: async (name, args) => {
				const def = this.pluginCommandsProvider?.().find((c) => c.name === name);
				if (!def) return false;
				try {
					const result = await def.run(args, {
						clientId: this.clientId,
						uiContext: this.webUi,
						webUi: this.webUi,
					} as any);
					if (typeof result === "string" && result.trim()) {
						this.emitNotice("info", result, result);
					}
				} catch (err) {
					const msg = (err as Error).message;
					this.emitNotice("error", `插件命令 /${name} 执行失败：${msg}`, `Plugin command /${name} failed: ${msg}`);
				}
				return true;
			},
		});

		const markerStateStore =
			this.stateStore ??
			({
				getMarkerSettings: () => ({ disabledMarkers: [] }),
				saveMarkerSettings: () => {},
			} as unknown as ClientStateStore);

		this.markerSvc = new MarkerService({
			clientId: this.clientId,
			stateStore: markerStateStore,
			emit: (msg) => this.send(msg),
			isDisposed: () => this.disposed,
			getActiveConversationId: () => this.activeConvId,
			getSessionManager: () => undefined,
			renameConversation: (convId, title) => {
				const origin = this.markerOrigins.get(convId);
				if (!origin || this.disposed) return;
				origin.conv.title = title;
				origin.conv.updatedAt = Date.now();
				if (!origin.conv.isEphemeral) this.store.queueWrite(origin.cwd, origin.conv);
				if (this.cwd === origin.cwd) this.flushSnapshot();
			},
			refreshMarkers: () => this.flushSnapshot(),
			onActionsChange: (convId) => {
				if (convId === this.activeConvId) this.flushSnapshot();
				// 共享标记状态变更（含非流式期 B 端清空）时通知同会话其他在线端刷新快照
				this.notifyPeerViewers?.(this.convCwdFor(convId), convId);
			},
			lang: () => this.getLang() as any,
			sharedStates: this.convStateStore.markerStates,
			sharedChains: this.convStateStore.markerChains,
			sharedEpochs: this.convStateStore.markerEpochs,
		});
		if (opts.driver.id === "claude-code") {
			this.currentModel = "default";
			seedDefaultClaudeModels(this);
		} else if (opts.driver.id === "codex") {
			this.currentModel = "default";
			this.thinkingLevel = "medium";
		} else if (this.driverHooks.supportsCodingTranscriptSyncFor(opts.driver.id)) {
			this.currentModel = "default";
			this.thinkingLevel = "off";
			this.driverHooks.seedDefaultModels(this.driver.id, this.modelsMap);
		} else if (opts.driver.id === "dsh") {
			this.currentModel = "deepseek/deepseek-v4-flash";
			this.thinkingLevel = "high";
			seedDefaultDshModels(this);
		} else {
			this.currentModel = (opts.driver as any).currentModel ?? "default";
		}
		const savedModel =
			opts.stateStore?.getNewChatModel(this.engine) ??
			opts.stateStore?.getProjectModel(opts.clientId, opts.cwd, this.engine) ??
			opts.stateStore?.getDefaultModel(this.engine);
		if (savedModel) {
			// Retired Claude 3.x ids saved by older builds make every turn fail; fall back to the CLI default.
			this.currentModel = opts.driver.id === "claude-code" ? normalizeClaudeModelId(savedModel) : savedModel;
		}
		this.unsubModelPricing = subscribeModelPricingChanges(() => {
			if (!this.disposed) this.flushSnapshot();
		});
		// The driver must run the model the UI shows, not its own construction-time default.
		void Promise.resolve(this.driver.setModel?.(this.currentModel)).catch(() => {});

		const rememberedThinking = getModelThinkingLevelFromSettings(this.currentModel, this.agentDir);
		if (rememberedThinking) {
			this.thinkingLevel = rememberedThinking;
		}

		const supported = this.getAvailableThinkingLevels(this.currentModel);
		if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
			this.thinkingLevel = clampThinkingLevelToAvailable(this.thinkingLevel, supported);
		}

		if (typeof this.driver.setThinkingLevel === "function") {
			this.driver.setThinkingLevel(this.thinkingLevel);
		}

		this.modelAdmin = new ModelAdminService({
			agentDir: this.agentDir,
			emit: (msg) => this.send(msg),
			flushSnapshot: () => this.flushSnapshot(),
			isDisposed: () => this.disposed,
			pushModels: async () => this.listModels(),
		});

		this.filesHost = new WorkspaceFilesHost({
			emit: (msg) => this.send(msg),
			isDisposed: () => this.disposed,
			getCwd: () => this.cwd,
			getActiveCwd: () => this.cwd,
			getUploadMaxBytes: () => uploadLimitBytes(this.stateStore?.getSettings(this.clientId) ?? {}, "workspace"),
		});

		this.terminalMgr = createClientTerminalManager({
			emit: (msg) => this.send(msg),
			onPushTerminals: () =>
				this.send({
					type: "terminal_list",
					conversationId: this.activeConvId,
					terminals: this.terminalMgr.list(),
				}),
			getCwd: () => this.cwd,
			getLang: () => this.getLang(),
		});

		this.bg = new BgTaskCoordinator({
			emit: (msg) => this.send(msg),
			flushSnapshot: () => this.flushSnapshot(),
			isDisposed: () => this.disposed,
			pluginTasks: () => this.collectAgyBgTasks(),
			cleanupMinutes: () => 0,
			workspaceCwd: () => this.cwd,
		});

		// 冷启动只按需加载当前激活的单个会话：避免把整个工作区数百个历史 JSON 全量解析进常驻堆
		let targetConv: UniversalConversation | null = opts.initialConvId
			? this.store.loadConversation(this.cwd, opts.initialConvId)
			: null;
		if (!targetConv) {
			const summaries =
				typeof this.store.listConversationSummaries === "function"
					? this.store.listConversationSummaries(this.cwd)
					: this.store.listConversations(this.cwd);
			for (const summary of summaries) {
				const loaded = this.store.loadConversation(this.cwd, summary.id);
				if (loaded) {
					targetConv = loaded;
					break;
				}
			}
		}
		if (targetConv) {
			this.conversations.set(targetConv.id, targetConv);
			this.setActiveConvId(targetConv.id);
			this.ensureAgyThinkingTimestamps(targetConv);
			// 服务重启或新连接加载已有会话时，优先恢复该会话上次使用的模型（currentModel 在首个 await 前同步赋值，无需额外异步补发快照）
			void this.restoreConversationModel(targetConv, { silent: true }).catch(() => {});
		} else {
			const initialConv = this.createEmptyConversation("新对话");
			this.setActiveConvId(initialConv.id);
			this.conversations.set(initialConv.id, initialConv);
			// 空白初始对话延迟到首次发言再落盘，避免未对话就在会话目录中留下空条目
			this.unpersistedConvIds.add(initialConv.id);
		}
		this.rememberEngineSession();

		// 项目登记由服务层负责：只有真的从历史恢复到别的目录、或用户主动切目录（setCwd）时才 remember，
		// 这里不再无条件登记启动 cwd，避免「从没打开过的默认目录」出现在左栏项目列表。
		if (this.activeConv?.driverSessionId && !this.activeConv.isEphemeral) {
			this.driverHooks.syncConversationTranscript(this, this.activeConv, this.cwd, { codingOnly: true });
		}

		if (this.driver instanceof CodexDriver) {
			void probeCodex()
				.then((probe) => {
					if (!probe.available && !this.disposed)
						this.emitNotice(
							"warning",
							"Codex CLI 未安装，请运行 npm i -g @openai/codex 并完成 codex login。",
							"Codex CLI not found; run npm i -g @openai/codex and codex login.",
						);
				})
				.catch(() => {});
		}

		if (this.driver instanceof ClaudeCodeDriver) {
			void probeClaudeCode().then((probe) => {
				if (!probe.installed && !this.disposed) {
					this.emitNotice(
						"warning",
						"未检测到全局安装的 Claude Code CLI。请在终端执行 npm i -g @anthropic-ai/claude-code 安装并运行 claude 登录。",
						"Claude Code CLI not found; run: npm i -g @anthropic-ai/claude-code and log in with claude.",
					);
				}
			});
		}

		this.driverHooks.notifyAvailability(this);
	}

	/** 将内存 currentModel 与底层 driver.setModel 收口到唯一同步出口，避免前后端模型状态分裂 */
	private applyCurrentModel(modelId: string, driver: BaseAgentDriver = this.driver): Promise<void> {
		return applyCurrentModelImpl(this, modelId, driver);
	}

	/** 将内存 thinkingLevel 与底层 driver.setThinkingLevel 收口到唯一同步出口，避免前后端思考强度分裂 */
	private applyCurrentThinking(level: string, driver: BaseAgentDriver = this.driver): void {
		applyCurrentThinkingImpl(this, level, driver);
	}

	/** 提取指定会话最后一次使用的模型 ID（优先 conv.lastModel，缺省时回溯最后一条 assistant 消息） */
	resolveConversationModelId(conv: UniversalConversation | null | undefined): string {
		return resolveConversationModelIdImpl(conv);
	}

	/** 将模型 ID 归一化为当前 driver 的规范标识（实现见 universal-model-stats） */
	normalizeModelForCurrentDriver(rawModel: string): string {
		return normalizeModelForCurrentDriverImpl(this, rawModel);
	}

	/** 获取当前项目/引擎的默认模型（用于空白新对话回退，避免沿用上一个浏览过的旧会话模型） */
	private resolveProjectDefaultModel(): string {
		return resolveProjectDefaultModelImpl(this);
	}

	/** 获取全局按引擎记忆的「上次新建会话模型」，未记录时回退到项目/全局默认模型 */
	private resolveNewChatModel(): string {
		return resolveNewChatModelImpl(this);
	}

	private resolveModelInfoById(modelId: string): UniversalModelInfo {
		return resolveModelInfoByIdImpl(this, modelId);
	}

	private resolveCurrentModelInfo(): UniversalModelInfo {
		return resolveCurrentModelInfoImpl(this);
	}

	/**
	 * 流式期间收到上下文占用更新时立即写入会话 stats
	 */
	applyContextUsageUpdate(
		conv: UniversalConversation,
		usage: { contextTokens?: number; contextWindow?: number },
		fallbackWin?: number,
	): void {
		applyContextUsageUpdateImpl(this, conv, usage, fallbackWin);
	}

	resolveCurrentModelContextWindow(): number {
		return resolveCurrentModelContextWindowImpl(this);
	}

	get activeConv(): UniversalConversation {
		let conv = this.conversations.get(this.activeConvId);
		if (!conv) {
			conv = this.createEmptyConversation("新对话");
			this.setActiveConvId(conv.id);
			this.conversations.set(conv.id, conv);
			this.unpersistedConvIds.add(conv.id);
		}
		return conv;
	}

	/** 清理非当前激活且尚未发送过消息的空白草稿会话，避免在内存中残留 */
	private pruneUnstartedDrafts(keepConvId?: string): void {
		universalDelivery.pruneUnstartedUniversalDrafts(this, keepConvId);
	}

	createEmptyConversation(title: string, ephemeral = false): UniversalConversation {
		return universalDelivery.createEmptyUniversalConversation(
			title,
			ephemeral,
			this.engine,
			this.resolveCurrentModelContextWindow(),
		);
	}

	attachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.add(send);
		// 新 sink（含重连）接入时重置列表去重/节流状态，确保首帧完整下发
		resetSessionListDedupe(this);
		this.pushClaudePermissionState();
		this.pushSettings();
		void this.pushSlashCommands();
		void handleListCommands(this.cwd, (m) => this.send(m));
		const defModel = this.stateStore?.getDefaultModel(this.engine);
		if (defModel) {
			send({ type: "default_model", modelId: defModel });
		}
		pushTerminalHostSnapshot({
			emit: (msg) => this.send(msg),
			conversationId: this.activeConvId,
			userTerminals: this.terminalMgr,
		});
		this.bg.push();
		void this.refreshSessions();
		void this.pushProjects();
		this.flushSnapshot(true);
	}

	detachSink(send: (msg: ServerMessage) => void): void {
		this.rememberEngineSession();
		this.sinks.delete(send);
	}

	rememberEngineSession(convOverride?: UniversalConversation): void {
		if (this.disposed || typeof this.stateStore?.saveEngineSession !== "function") return;
		if (!this.clientId || !this.engine) return;
		const conv = convOverride ?? this.conversations.get(this.activeConvId);
		const canPersistConv = Boolean(
			conv &&
			!conv.isEphemeral &&
			!conv.isSubagent &&
			(!this.unpersistedConvIds.has(conv.id) || conv.messages.length > 0),
		);
		this.stateStore.saveEngineSession(this.clientId, this.engine, {
			cwd: this.cwd,
			...(canPersistConv && conv ? { sessionRef: conv.id } : {}),
		});
	}

	sinkCount(): number {
		return this.sinks.size;
	}

	/** 向本客户端所有 sink 发送消息（供 Room 注册表单播/自动附着使用）。 */
	public emitToClient(msg: ServerMessage): void {
		this.send(msg);
	}

	send(msg: ServerMessage): void {
		for (const sink of this.sinks) {
			try {
				sink(msg);
			} catch {}
		}
	}

	/** 供其他正在查看同一会话的客户端直接推送镜像流式增量（保持本端独立递增的 deltaSeq） */
	public forwardPeerDelta(msg: ServerMessage): void {
		if (this.disposed || this.sinks.size === 0) return;
		if (msg.type === "message_delta") {
			this.lastDeltaAt = Date.now();
			this.send({ ...msg, seq: ++this.deltaSeq });
			return;
		}
		if (msg.type === "tool_delta") {
			this.lastDeltaAt = Date.now();
			this.send({ ...msg, seq: ++this.deltaSeq });
			return;
		}
		// 仅独立 fallback 仓库模式下才同步落本端 convPlans；共享仓库模式下发起端已通过 setPlan/deletePlan 写入
		if (this.ownsConvStateStore && msg.type === "plan_updated" && msg.conversationId) {
			if (msg.plan) {
				this.convStateStore.setPlan(msg.conversationId, msg.plan);
			} else {
				this.convStateStore.deletePlan(msg.conversationId);
			}
		}
		this.send(msg);
	}

	/** 统一会话级实时事件出口：本端需要时发本地 sink，同时统一扇出给查看同一会话的同引擎其他客户端 */
	emitConvEvent(cwd: string, convId: string, msg: ServerMessage, opts?: { local?: boolean }): void {
		const shouldSendLocal = opts?.local ?? convId === this.activeConvId;
		if (shouldSendLocal) {
			if (msg.type === "message_delta" || msg.type === "tool_delta") this.lastDeltaAt = Date.now();
			this.send(msg);
		}
		this.broadcastPeerDelta?.(cwd || this.cwd, convId, msg);
	}

	/** 解析会话所属工作目录（后台轮次/内存会话优先，缺省回退当前 cwd） */
	convCwdFor(convId: string): string {
		return this.bgTurns.get(convId)?.cwd ?? this.conversations.get(convId)?.cwd ?? this.cwd;
	}

	/**
	 * 会话级单源状态切片：本地快照与对端 viewer 投影的唯一构造入口。
	 * 涵盖 messages / streamingMessage / isStreaming / turnTiming / turnDiffs / pending* /
	 * queue / actionSuggestions / plan / modelId / lastTurnClientId / stats / contextUsage。
	 */
	private buildConversationStateSlice(
		conv: UniversalConversation,
		localStreaming: boolean,
		convTurn: NonNullable<UniversalSession["turn"]> | null,
		modelIdOverride?: string,
	): UniversalConversationStateSlice {
		const convId = conv.id;
		const convModelId = this.resolveConversationModelId(conv);
		const viewingOtherDuringBgTurn = Boolean(this.isStreaming && this.turnConvId && this.turnConvId !== convId);
		const viewedModelId =
			modelIdOverride ??
			(viewingOtherDuringBgTurn
				? convModelId || (conv.messages.length === 0 ? this.resolveNewChatModel() : this.resolveProjectDefaultModel())
				: this.currentModel);
		const curModel =
			viewedModelId && viewedModelId !== this.currentModel
				? this.resolveModelInfoById(viewedModelId)
				: this.resolveCurrentModelInfo();
		const win = curModel.contextWindow ?? this.resolveCurrentModelContextWindow();
		const convStats = conv.stats ?? {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: win, percent: null },
		};
		const contextUsage = {
			...convStats.contextUsage,
			contextWindow: win,
			percent:
				convStats.contextUsage.tokens !== null && win > 0
					? Math.min(100, Math.round((convStats.contextUsage.tokens / win) * 100))
					: null,
		};
		const pendingToolResults = convTurn?.pendingToolResults ?? [];
		const messages = externalizeUiMessageImages(
			pendingToolResults.length > 0 ? [...conv.messages, ...pendingToolResults] : [...conv.messages],
		);
		const followUp = this.getFollowUpQueue(convId);
		const steering = convTurn?.steeringQueue ?? [];
		const queue: UiState["queue"] = {
			steering: steering.map((q) => formatQueuedPromptDisplay(q.text, q.attachments)),
			followUp: followUp.map((q) => formatQueuedPromptDisplay(q.text, q.attachments)),
			entries: {
				steering: steering.map((q) => ({
					id: q.id,
					text: q.text,
					attachments: q.attachments,
					createdAt: q.createdAt,
					committed: q.committed,
				})),
				followUp: toQueuedPromptItems(followUp),
			},
		};
		const turnTiming = conv.turnTiming ?? null;
		const activeLiveUsage =
			localStreaming && turnTiming && turnTiming.finishedAt === undefined ? turnTiming.turnUsage : undefined;
		const [liveIn, liveOut, liveCr, liveCw] = [
			activeLiveUsage?.inputTokens ?? 0,
			activeLiveUsage?.outputTokens ?? 0,
			activeLiveUsage?.cacheReadTokens ?? 0,
			activeLiveUsage?.cacheWriteTokens ?? 0,
		];
		const hasLiveUsage = liveIn > 0 || liveOut > 0 || liveCr > 0 || liveCw > 0;
		const effectiveTokens = hasLiveUsage
			? {
					input: convStats.tokens.input + liveIn,
					output: convStats.tokens.output + liveOut,
					cacheRead: convStats.tokens.cacheRead + liveCr,
					cacheWrite: convStats.tokens.cacheWrite + liveCw,
					total: convStats.tokens.total + liveIn + liveOut + liveCr + liveCw,
				}
			: convStats.tokens;
		const pricingConv = hasLiveUsage
			? {
					...conv,
					messages: [
						...conv.messages,
						{
							role: "assistant" as const,
							model: viewedModelId ?? conv.lastModel ?? this.currentModel,
							usage: {
								inputTokens: liveIn,
								outputTokens: liveOut,
								cacheReadTokens: liveCr,
								cacheWriteTokens: liveCw,
								...(typeof turnTiming?.costUSD === "number" ? { costUSD: turnTiming.costUSD } : {}),
							},
						},
					],
					stats: { ...convStats, tokens: effectiveTokens },
				}
			: conv;
		const costInfo = computeConversationCostBreakdown(pricingConv, this.currentModel, this.driver?.id);
		const stats: UiState["stats"] = {
			totalMessages: conv.messages.length,
			tokens: effectiveTokens,
			cost: costInfo.total,
			costBreakdown: costInfo.breakdown
				? {
						input: costInfo.breakdown.input,
						output: costInfo.breakdown.output,
						cacheRead: costInfo.breakdown.cacheRead,
						cacheWrite: costInfo.breakdown.cacheWrite,
					}
				: null,
			contextUsage,
		};
		return {
			messages,
			streamingMessage:
				convTurn?.streamingMessage ??
				(localStreaming && (!this.turnConvId || this.turnConvId === convId) ? this.streamingMessage : null),
			isStreaming: localStreaming,
			turnTiming,
			turnDiffs: conv.turnDiffs ?? [],
			pendingQuestion: this.getPendingQuestionForConv(convId),
			pendingApproval: this.getPendingApprovalForConv(convId),
			pendingApprovals: this.getPendingApprovalsForConv(convId),
			queue,
			actionSuggestions: this.markerSvc.getActionSuggestions(convId) ?? null,
			plan: this.convStateStore.convPlans.get(convId) ?? null,
			modelId: viewedModelId,
			lastTurnClientId: conv.lastTurnClientId ?? convTurn?.conv.lastTurnClientId,
			stats,
			contextUsage,
		};
	}

	/**
	 * 当本端正在对 convId 进行本地流式生成时，向同引擎其他 viewer 提供会话级单源状态切片，
	 * 复用 buildConversationStateSlice 同一套构造逻辑（不再手抄镜像字段）。
	 */
	public buildConversationStateSliceForPeer(convId: string): UniversalConversationStateSlice | null {
		const activeTurn =
			this.isStreaming && this.turn && this.turnConvId === convId ? this.turn : (this.bgTurns.get(convId) ?? null);
		if (!activeTurn) return null;
		return this.buildConversationStateSlice(activeTurn.conv, true, activeTurn, activeTurn.model);
	}

	/** 将本地生成的自定义消息卡片（如 /usage）追加到目标会话；若正在流式产生工具结果则紧跟其后，并在宿主/查看端同步 */
	private appendCustomMessageToConv(conv: UniversalConversation, targetCwd: string, msg: UiMessage): void {
		const activeTurn =
			this.isStreaming && this.turn && this.turnConvId === conv.id ? this.turn : (this.bgTurns.get(conv.id) ?? null);
		if (activeTurn && activeTurn.pendingToolResults.length > 0) {
			// 流式期间已有未落盘工具结果时追加至其尾部，确保卡片出现在工作流底部而非被压在数十条工具调用之前
			activeTurn.pendingToolResults.push(msg);
		} else {
			conv.messages.push(msg);
			if (!conv.isEphemeral) {
				this.store.saveConversation(targetCwd, conv);
			}
		}
		conv.updatedAt = Date.now();
		if (this.activeConv === conv || this.activeConvId === conv.id) {
			this.flushSnapshot(true);
		}
		this.notifyPeerViewers?.(targetCwd, conv.id, { conv });
	}

	/** 接收协同查看端委托的自定义卡片写入请求；仅当本端仍在流式持有该会话时接管 */
	public appendCustomMessageFromPeer(convId: string, msg: UiMessage): boolean {
		return universalDelivery.appendPeerCustomMessage(this, convId, msg);
	}

	/** 接收正在运行同一会话的宿主端发来的实时状态或完成态内存同步 */
	public acceptPeerConversationUpdate(
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	): void {
		universalDelivery.applyPeerConversationUpdate(this, cwd, convId, opts);
	}

	clearSnapshotTimer(): void {
		this.snapshotScheduler.cancel();
	}

	flushSnapshot(forceFull = false): void {
		this.snapshotScheduler.flush(forceFull);
	}

	/** 真正产出一次快照（销毁拦截与定时器撤销由 SnapshotSchedulerHost 负责）。 */
	private emitSnapshotNow(forceFull = false): void {
		const rev = ++this.rev;
		this.version++;

		const conv = this.activeConv;
		const localStreaming = (!this.turnConvId || this.turnConvId === conv.id) && this.isStreaming;
		const peerOwner = !localStreaming ? this.findStreamingPeer?.(this.cwd, conv.id) : undefined;
		const convTurn = this.turn && this.turnConvId === conv.id ? this.turn : (this.bgTurns.get(conv.id) ?? null);
		const peerSlice = peerOwner && peerOwner !== this ? peerOwner.buildConversationStateSliceForPeer(conv.id) : null;
		// 对端正在流式运行当前会话：发送本帧前先确保本端已登记为只读 Room 订阅者，
		// 使首帧快照即带 readOnly=true，且后续 set_room_mode 可正常切换。
		if (peerOwner && peerSlice) {
			try {
				this.ensurePeerRoomViewer?.(conv.id, peerOwner.clientId);
			} catch {}
		}
		// 会话级单源状态统一由同一套切片构造：对端流式时复用对端切片，否则用本端单源构造
		const slice = peerSlice ?? this.buildConversationStateSlice(conv, localStreaming, convTurn);
		const curModel =
			slice.modelId && slice.modelId !== this.currentModel
				? this.resolveModelInfoById(slice.modelId)
				: this.resolveCurrentModelInfo();
		const peerLive = peerSlice;
		const curMessages = slice.messages;
		const lightState: Omit<UiState, "messages" | "rev"> & { rev: number } = {
			clientId: this.clientId,
			...(slice.lastTurnClientId ? { lastTurnClientId: slice.lastTurnClientId } : {}),
			sharedConversation: peerOwner && peerLive ? { owner: peerOwner.clientId, conversationId: conv.id } : null,
			cwd: this.cwd,
			sessionId: conv.id,
			sessionFile: conv.id,
			conversationId: conv.id,
			rev,
			streamingMessage: slice.streamingMessage,
			isStreaming: slice.isStreaming,
			externalWorking: Boolean(conv.externalWorking),
			turnTiming: slice.turnTiming,
			turnDiffs: slice.turnDiffs ?? [],
			pendingQuestion: slice.pendingQuestion,
			// 与原生 pi 引擎一致：把挂起审批写进快照，前端 snapshot 分支才能在其后重新收到弹窗
			pendingApproval: slice.pendingApproval,
			pendingApprovals: slice.pendingApprovals,
			isEphemeral: Boolean(conv.isEphemeral),
			draft: this.sessionDrafts.get(conv.id) ?? null,
			model: { id: curModel.id, name: curModel.name, provider: curModel.provider, vision: curModel.vision },
			thinkingLevel: this.thinkingLevel,
			availableThinkingLevels: this.getAvailableThinkingLevels(this.currentModel),
			queue: slice.queue,
			tools: [],
			version: this.version,
			engineCapabilities: this.driver.getEngineCapabilities?.() ?? DEFAULT_UNIVERSAL_CAPABILITIES,
			sandbox: this.sandboxes.getByCwd(this.cwd) ?? null,
			worktree: this.worktreeInfo,
			workspaceRoots: this.stateStore?.getWorkspaceRoots(this.clientId, this.cwd) ?? [],
			actionSuggestions: slice.actionSuggestions,
			plan: slice.plan,
			subagentHandoffs: this.subagentHandoffs.length > 0 ? [...this.subagentHandoffs] : undefined,
			piConfigured: true,
			piAgentInstalled: true,
			stats: slice.stats,
		};

		const frame = this.snapshotEmitter.buildFrame({
			conversationId: conv.id,
			rev,
			messages: curMessages,
			forceFull,
			allowIncremental: !peerLive,
			streaming: localStreaming,
			mutationSeq: this.convMutationSeq,
			buildLightState: () => lightState,
			buildEngineChrome: () => {
				const claudeModes = this.driver.permissionModeOptions?.();
				return buildEngineChromeSnapshot({
					goalModeEnabled: false,
					claudePermission:
						claudeModes && claudeModes.length > 0
							? { modes: claudeModes, current: this.driver.currentPermissionMode?.() ?? "" }
							: null,
				});
			},
		});
		this.send(frame);
		if (frame.type === "snapshot") this.emitQuestionQueue();
		if (localStreaming && !this.notifyingPeers) {
			this.notifyingPeers = true;
			try {
				this.notifyPeerViewers?.(this.cwd, conv.id);
			} finally {
				this.notifyingPeers = false;
			}
		}
	}

	getCapabilities() {
		return this.driver.getEngineCapabilities?.() ?? DEFAULT_UNIVERSAL_CAPABILITIES;
	}

	scheduleThrottledSnapshot(): void {
		this.snapshotScheduler.schedule();
	}

	activeConversationId(): string {
		return this.activeConvId;
	}

	async prompt(
		text: string,
		attachments?: PromptAttachment[],
		_queue?: boolean,
		targetConvOrTurnId: UniversalConversation | string = this.activeConv,
		rebuiltContext = "",
		opts?: {
			background?: boolean;
			cwd?: string;
			clientTurnId?: string;
			requeueEntry?: ReturnType<typeof createQueuedEntry>;
			deliveryTicket?: universalDelivery.DeliveryTicket;
			ignoreCompaction?: boolean;
		},
	): Promise<void> {
		await runUniversalPrompt(this, text, attachments, _queue, targetConvOrTurnId, rebuiltContext, opts);
	}

	/** 供 prompt 执行流调用：对齐本轮底层模型（失败不静默吞掉，E-01）。 */
	async applyTurnModel(turn: UniversalTurn, turnDriver: BaseAgentDriver, isForeground: () => boolean): Promise<void> {
		// 失败不能静默吞掉：驱动会继续用旧模型跑完本轮，用户必须知道模型没切过去（E-01）
		if (turn.model && turnDriver.setModel) {
			try {
				await turnDriver.setModel(turn.model);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				sessionLog.warn("model_set_failed", { convId: turn.conv.id, model: turn.model, err: msg });
				console.warn(`[universal-session] setModel(${turn.model}) 失败，本轮沿用驱动当前模型：${msg}`);
				if (isForeground()) {
					this.emitNotice(
						"warning",
						`模型切换失败（${turn.model}），本轮沿用当前模型：${msg}`,
						`Failed to switch model (${turn.model}); this turn keeps the current model: ${msg}`,
					);
				}
			}
		}
	}

	/** 供子代理协作者回调：写入思考块增量（隔离 agy-session-helpers 依赖，避免协作者直接 import agy-*） */
	appendSubagentThinkingDelta(
		msg: UiMessage,
		delta: string,
		recordTimestamps: boolean,
		finishPrev: () => void,
		setActive: (block: UiThinkingBlock) => void,
	): void {
		appendSubagentThinkingDeltaImpl(msg, delta, recordTimestamps, finishPrev, setActive);
	}

	/** 供 prompt 执行流调用：读取 agy 插队设置。 */
	resolveAgySteerSettings(): { steerOnSend: boolean; delayMs: number } {
		return this.driverHooks.resolveSteerSettings(this);
	}

	maybeStartAgyBgPollForTool(
		turnDriver: BaseAgentDriver,
		toolName: string,
		conv: UniversalConversation,
		turnDriverSessionId?: string | null,
	): void {
		maybeStartAgyBgPollForTool(this, turnDriver, toolName, conv, turnDriverSessionId);
	}

	onAgyToolUpdateBackgroundTask(
		conv: UniversalConversation,
		toolName: string,
		callId: string,
		safeText: string,
		meta: UniversalToolCallMeta | undefined,
	): boolean {
		return onAgyToolUpdateBackgroundTask(this, conv, toolName, callId, safeText, meta);
	}

	onAgyToolEndBackgroundTask(conv: UniversalConversation, text: string, meta: UniversalToolCallMeta): void {
		onAgyToolEndBackgroundTask(this, conv, text, meta);
	}

	onAgyUserMessageChunkBgCleanup(conv: UniversalConversation, chunkText: string): void {
		onAgyUserMessageChunkBgCleanup(this, conv, chunkText);
	}

	emitDelta(assistantMessageEvent: { type: string; delta?: string }): void {
		if (!this.streamingMessage) return;
		const targetConvId = this.turnConvId ?? this.activeConvId;
		const deltaMsg: ServerMessage = {
			type: "message_delta",
			conversationId: targetConvId,
			seq: ++this.deltaSeq,
			messageId: this.streamingMessage.id,
			usage: null,
			assistantMessageEvent,
		};
		this.emitConvEvent(this.cwd, targetConvId, deltaMsg, { local: true });
	}

	emitPeerDeltaForTurn(
		turn: NonNullable<UniversalSession["turn"]>,
		convId: string,
		assistantMessageEvent: { type: string; delta?: string },
	): void {
		if (!turn.streamingMessage) return;
		this.emitConvEvent(
			turn.cwd,
			convId,
			{
				type: "message_delta",
				conversationId: convId,
				seq: ++this.deltaSeq,
				messageId: turn.streamingMessage.id,
				usage: null,
				assistantMessageEvent,
			},
			{ local: false },
		);
	}

	/**
	 * 锁定本轮首个模型响应到达时间（首段 thinking/text delta 或首个 tool_call 均计入 TTFT）
	 */
	markFirstToken(
		turn: NonNullable<UniversalSession["turn"]>,
		conv: UniversalConversation,
		nowTs: number,
		flush = true,
	): void {
		if (!turn || turn.firstTokenAt) return;
		turn.firstTokenAt = nowTs;
		if (this.streamingMessage && !this.streamingMessage.firstTokenAt) {
			this.streamingMessage.firstTokenAt = nowTs;
		}
		if (conv.turnTiming && !conv.turnTiming.firstTokenAt) {
			conv.turnTiming.firstTokenAt = nowTs;
			if (typeof conv.turnTiming.startedAt === "number") {
				conv.turnTiming.ttftMs = Math.max(0, nowTs - conv.turnTiming.startedAt);
			}
			// 仅在首次锁定 TTFT 时推一次状态快照，让前端无需等到整块结束或工具调用即可立即展示 TTFT
			if (flush) {
				if (this.turn === turn && this.activeConvId === conv.id) {
					this.flushSnapshot();
				} else {
					this.notifyPeerViewers?.(turn.cwd, conv.id);
				}
			}
		}
	}

	/** 结算当前流式思考块的真实耗时（仅 agy 族记录块级时间，避免影响单步引擎沿用父消息起止时间） */
	finishActiveThinking(turn: NonNullable<UniversalSession["turn"]>): void {
		const tb = turn.activeThinkingBlock;
		if (tb && typeof tb.timestamp === "number" && typeof tb.durationMs !== "number") {
			tb.durationMs = Math.max(0, Date.now() - tb.timestamp);
		}
		turn.activeThinkingBlock = null;
	}

	/** 历史 agy 合并消息缺少块级时间时，从 transcript 精确回填并落盘（委托 agy-session-adapter） */
	private ensureAgyThinkingTimestamps(conv: UniversalConversation | undefined | null, cwd = this.cwd): void {
		ensureAgyThinkingTimestamps(this, conv, cwd);
	}

	/**
	 * 记录流式 delta 到达时的首字时间戳与当前纯生成段时长（扣除工具等待与中间网络排队）
	 */
	recordStreamDeltaTiming(
		turn: NonNullable<UniversalSession["turn"]>,
		conv: UniversalConversation,
		delta: string,
	): void {
		if (!turn || !delta) return;
		const nowTs = Date.now();
		this.markFirstToken(turn, conv, nowTs);
		turn.streamChunkCount += 1;
		if (turn.segStartAt == null) {
			turn.segStartAt = nowTs;
			turn.segLastAt = nowTs;
			turn.inToolWait = false;
		} else {
			turn.segLastAt = nowTs;
		}
		if (conv.turnTiming) {
			conv.turnTiming.inToolWait = false;
			conv.turnTiming.activeGenMs = turn.activeGenMs + Math.max(0, nowTs - turn.segStartAt);
		}
	}

	/**
	 * 在进入工具调用等待前结算本段 LLM 活跃生成耗时，避免将工具耗时计入输出速度
	 */
	pauseStreamGenTiming(turn: NonNullable<UniversalSession["turn"]>, conv: UniversalConversation): void {
		if (!turn) return;
		const nowTs = Date.now();
		if (turn.segStartAt != null) {
			// 用 nowTs 结算到 tool_call 发出为止，避免单 chunk 合并下发时 segLastAt === segStartAt 导致 activeGenMs 为 0
			turn.activeGenMs += Math.max(0, nowTs - turn.segStartAt);
			turn.segStartAt = null;
			turn.segLastAt = null;
		}
		turn.inToolWait = true;
		if (conv.turnTiming) {
			conv.turnTiming.activeGenMs = turn.activeGenMs;
			conv.turnTiming.inToolWait = true;
		}
	}

	refreshLiveRequestUsage(
		turn: NonNullable<UniversalSession["turn"]>,
		conv: UniversalConversation,
		force = false,
	): boolean {
		return refreshLiveRequestUsage(this, turn, conv, force);
	}

	/** 判断指定会话是否正在本客户端前台或后台流式生成 */
	public isConvStreamingLocal(convId: string): boolean {
		return (this.isStreaming && this.turnConvId === convId) || this.bgTurns.has(convId);
	}

	/** 返回本连接所有本地运行中轮次（含前台当前轮次与已切去后台的跨目录轮次），用于左侧栏跨项目运行态展示 */
	public listLocalStreamingTurns(): Array<{ cwd: string; conv: UniversalConversation }> {
		const out: Array<{ cwd: string; conv: UniversalConversation }> = [];
		const seen = new Set<string>();
		if (this.isStreaming && this.turn && !this.abortPromise) {
			seen.add(this.turn.conv.id);
			out.push({ cwd: this.turn.cwd, conv: this.turn.conv });
		}
		for (const bgTurn of this.bgTurns.values()) {
			if (seen.has(bgTurn.conv.id)) continue;
			seen.add(bgTurn.conv.id);
			out.push({ cwd: bgTurn.cwd, conv: bgTurn.conv });
		}
		return out;
	}

	/** 判断指定会话（默认当前活动会话）的最后一轮是否已正常完成，用于重启续跑前防误激活 */
	public isConversationLastTurnCompleted(convId?: string): boolean {
		const id = convId || this.activeConvId;
		const conv = (id ? this.conversations.get(id) : null) ?? (this.activeConv?.id === id ? this.activeConv : null);
		if (!conv) return false;
		return isUniversalMessagesLastTurnCompleted(conv.messages);
	}

	/** 判断指定会话是否正在本端或同工作区其他客户端流式生成 */
	isConvStreaming(convId: string): boolean {
		return this.isConvStreamingLocal(convId) || Boolean(this.findStreamingPeer?.(this.cwd, convId));
	}

	/** 按底层 driverSessionId 查找会话（优先当前激活会话；按需允许原生 agy-* 子代理走实时副作用同步） */
	findConversationByDriverSessionId(
		driverSessionId: string,
		options?: { includeAgySubagent?: boolean },
	): UniversalConversation | undefined {
		const sid = driverSessionId.trim();
		if (!sid) return undefined;
		const allowSubagent = options?.includeAgySubagent === true;
		const matches = (conv: UniversalConversation) =>
			conv.driverSessionId === sid &&
			(!conv.isSubagent || (allowSubagent && this.driverHooks.isMirrorConversationId(conv.id)));
		if (this.activeConv && matches(this.activeConv)) {
			return this.activeConv;
		}
		for (const conv of this.conversations.values()) {
			if (matches(conv)) {
				return conv;
			}
		}
		return undefined;
	}

	/** 为 driver 实例绑定会话级事件监听（如 ACP session_info_update 异步标题回写、原生 agy 单流外部状态与副作用同步） */
	private bindDriverListeners(driver: BaseAgentDriver): void {
		driver.onSessionTitleUpdate?.((sessionId, title) => {
			this.handleDriverSessionTitleUpdate(sessionId, title);
		});
		driver.onPermissionModeFallback?.((event) => {
			if (driver !== this.driver) return;
			const conv = this.activeConv;
			if (conv && conv.lastPermissionMode === event.requestedMode) {
				conv.lastPermissionMode = event.fallbackMode;
				this.store.queueWrite(this.cwd, conv);
			}
			this.pushClaudePermissionState();
			const fallbackLabel =
				event.fallbackMode === "default"
					? "Always Ask"
					: event.fallbackMode === "acceptEdits"
						? "Accept edits"
						: event.fallbackMode === "plan"
							? "Plan"
							: event.fallbackMode;
			this.emitNotice(
				"warning",
				`${event.requestedMode} 模式不可用（${event.reason}），已回退到 ${fallbackLabel}`,
				`Mode "${event.requestedMode}" is unavailable (${event.reason}); reverted to ${fallbackLabel}`,
			);
		});
		this.driverHooks.bindNativeListeners(this, driver);
	}

	/** 切换当前活跃 driver 并统一绑定会话级监听，避免复用池化/缓存 driver 时漏绑导致事件串到旧会话 */
	private setActiveDriver(nextDriver: BaseAgentDriver): void {
		this.driver = nextDriver;
		this.bindDriverListeners(nextDriver);
	}

	/**
	 * 查找标题推送对应的会话：先走常规当前工作区查找；若首轮运行中切走项目，
	 * setCwd 会清空 conversations，此时目标会话只挂在 bgTurns（或当前 turn）里，需回退命中。
	 */
	private findTitleUpdateTarget(driverSessionId: string): { conv: UniversalConversation; cwd: string } | undefined {
		const direct = this.findConversationByDriverSessionId(driverSessionId);
		if (direct) return { conv: direct, cwd: direct.cwd || this.cwd };
		if (this.turn && !this.turn.conv.isSubagent && this.turn.conv.driverSessionId === driverSessionId) {
			return { conv: this.turn.conv, cwd: this.turn.cwd || this.turn.conv.cwd || this.cwd };
		}
		for (const bgTurn of this.bgTurns.values()) {
			if (!bgTurn.conv.isSubagent && bgTurn.conv.driverSessionId === driverSessionId) {
				return { conv: bgTurn.conv, cwd: bgTurn.cwd || bgTurn.conv.cwd || this.cwd };
			}
		}
		return undefined;
	}

	/** 接收底层引擎异步推送的会话标题，回写未手动改名的 uconv-* 会话 */
	private handleDriverSessionTitleUpdate(driverSessionId: string, rawTitle: string): void {
		if (this.disposed) return;
		const sid = driverSessionId.trim();
		const title = rawTitle.trim();
		if (!sid || !title) return;

		const found = this.findTitleUpdateTarget(sid);
		if (!found) return;
		const target = found.conv;
		if (target.titleManual || target.title === title) return;
		if (!target.id.startsWith("uconv-")) return;

		target.title = title;
		const saveCwd = found.cwd || target.cwd || this.cwd;
		if (!target.isEphemeral) {
			void this.store.saveConversation(saveCwd, target);
		}
		if (this.stateStore) {
			this.stateStore.saveSessionTitle(saveCwd, target.id, title);
		}
		sessionLog.debug("title_updated", {
			convId: target.id,
			sid,
			cwd: saveCwd,
			title,
			source: "driver_push",
		});
		if (target.id === this.activeConvId) {
			this.flushSnapshot();
		}
		if (normalizePathKey(saveCwd) === normalizePathKey(this.cwd)) {
			void this.refreshSessions();
		} else {
			// 后台会话属于其他工作区：推送对应项目的会话列表，避免只刷新当前项目侧栏
			void this.pushSessionsForCwd(saveCwd);
		}
	}

	/** 创建并初始化指定工作区的新 driver 实例（继承权限模式、模型与思考等级） */
	private createPreparedDriver(cwd: string): BaseAgentDriver {
		if (!this.driverFactory) {
			throw new Error("driverFactory is not configured");
		}
		const nextDriver = universalDelivery.guardDriver(this.driverFactory(cwd));
		this.bindDriverListeners(nextDriver);
		restoreConversationPermissionMode(this.permModeCtx(nextDriver), this.activeConv);
		if (this.currentModel) {
			void Promise.resolve(nextDriver.setModel?.(this.currentModel)).catch(() => {});
		}
		if (typeof nextDriver.setThinkingLevel === "function") {
			nextDriver.setThinkingLevel(this.thinkingLevel);
		}
		sessionLog.debug("driver_create", {
			convId: this.activeConvId || undefined,
			engine: this.engine,
			driverId: nextDriver.id,
			cwd,
		});
		return nextDriver;
	}

	/** 计算 `(cwd, model)` 对应的常驻 driver 槽位键；`agy-acp`/`agy` 额外区分官方与 Magpie 路线。 */
	resolveDriverSlotKey(cwd: string, modelId?: string): string {
		const cwdKey = normalizePathKey(cwd);
		const routeKey = this.driverHooks.resolveRouteKey(this.driver.id, modelId ?? this.currentModel);
		return `${cwdKey}::${routeKey}`;
	}

	/** 清理已被超时或 `engineKeepCount` 淘汰的空壳缓存 driver，防止长周期残留引用。 */
	private pruneDeadDriverSlots(): void {
		for (const [key, drv] of this.driverSlots) {
			if (drv === this.driver) continue;
			if (typeof drv.hasLiveProcess === "function" && !drv.hasLiveProcess()) {
				this.driverSlots.delete(key);
			}
		}
	}

	/**
	 * 同标签页按 `(cwd, routeKey)` 切换/复用常驻 driver 槽：
	 * - `engineKeepCount !== 1` 且旧 driver 仍有存活进程时，将其留在 `driverSlots` 中交由全局池统一管理；
	 * - 复用缓存 driver 时重同步权限/模型/思考档位，并对当前会话执行 `invalidateSession` 防止跨路线切回读到过期上下文；
	 * - `engineKeepCount === 1` 时直接释放旧空闲 driver，避免新旧进程重叠占内存。
	 */
	switchDriverSlot(targetCwd: string, targetModel?: string, targetConv?: UniversalConversation): void {
		if (!this.driverFactory) {
			if (normalizePathKey(this.driver.getCwd()) !== normalizePathKey(targetCwd)) {
				this.driver.setCwd(targetCwd);
			}
			return;
		}
		this.pruneDeadDriverSlots();
		const nextKey = this.resolveDriverSlotKey(targetCwd, targetModel);
		const poolKey = buildIdleDriverPoolKey(this.engine, nextKey);
		const prevDriver = this.driver;
		const prevAlive = typeof prevDriver.hasLiveProcess === "function" ? prevDriver.hasLiveProcess() : false;
		const prevInUse =
			this.turn?.driver === prevDriver || Array.from(this.bgTurns.values()).some((t) => t.driver === prevDriver);

		if (
			this.activeDriverSlotKey === nextKey &&
			!prevInUse &&
			normalizePathKey(this.driver.getCwd()) === normalizePathKey(targetCwd)
		) {
			// 新建会话/刷新重连后的首次发消息：当前 driver 只是尚未拉起进程的空壳，优先从全局闲置池借出同槽位存活进程
			if (!prevAlive && !prevInUse) {
				const pooled = checkoutIdleDriver(poolKey);
				if (pooled && pooled !== prevDriver) {
					try {
						void prevDriver.dispose();
					} catch {}
					this.setActiveDriver(pooled);
					const conv = targetConv ?? this.activeConv;
					restoreConversationPermissionMode(this.permModeCtx(pooled), conv);
					const syncModel = targetModel || this.currentModel;
					if (syncModel) {
						void Promise.resolve(pooled.setModel?.(syncModel)).catch(() => {});
					}
					if (typeof pooled.setThinkingLevel === "function") {
						pooled.setThinkingLevel(this.thinkingLevel);
					}
					this.driverSlots.set(nextKey, pooled);
					sessionLog.debug("driver_reuse", {
						convId: conv?.id,
						sid: conv?.driverSessionId || undefined,
						engine: this.engine,
						driverId: pooled.id,
						source: "pool",
						slot: nextKey,
					});
				}
			}
			return;
		}

		const prevKey = this.activeDriverSlotKey || this.resolveDriverSlotKey(prevDriver.getCwd(), this.currentModel);
		const keepMultiple = getEngineKeepCount() !== 1;

		if (keepMultiple && prevAlive) {
			this.driverSlots.set(prevKey, prevDriver);
		} else {
			if (this.driverSlots.get(prevKey) === prevDriver) {
				this.driverSlots.delete(prevKey);
			}
			if (!keepMultiple && !prevInUse && prevAlive) {
				try {
					void prevDriver.dispose();
				} catch {}
			}
		}

		const cached = this.driverSlots.get(nextKey);
		const cachedInUse =
			Boolean(cached) &&
			(this.turn?.driver === cached || Array.from(this.bgTurns.values()).some((t) => t.driver === cached));
		const canReuseCached =
			Boolean(cached) &&
			cached !== prevDriver &&
			!cachedInUse &&
			(typeof cached!.hasLiveProcess !== "function" || cached!.hasLiveProcess());
		const pooled = !canReuseCached ? checkoutIdleDriver(poolKey) : null;
		const reused = canReuseCached && cached ? cached : pooled && pooled !== prevDriver ? pooled : null;

		if (reused) {
			if (!prevAlive && !prevInUse && prevDriver !== reused) {
				try {
					void prevDriver.dispose();
				} catch {}
			}
			this.setActiveDriver(reused);
			const conv = targetConv ?? this.activeConv;
			restoreConversationPermissionMode(this.permModeCtx(reused), conv);
			const syncModel = targetModel || this.currentModel;
			if (syncModel) {
				void Promise.resolve(reused.setModel?.(syncModel)).catch(() => {});
			}
			if (typeof reused.setThinkingLevel === "function") {
				reused.setThinkingLevel(this.thinkingLevel);
			}
			// 同标签页跨路线或跨目录切回已保活进程时，令当前 ACP 会话重走 session/resume 同步磁盘最新历史；
			// 原生 agy 驱动若已持有活跃长驻流，跳过 invalidateSession 避免误掐实时同步流。
			const reusedNativeStream = (reused as BaseAgentDriver & { hasActiveSessionStream?: (sid: string) => boolean })
				.hasActiveSessionStream;
			if (canReuseCached && conv?.driverSessionId && !reusedNativeStream?.call(reused, conv.driverSessionId)) {
				reused.invalidateSession?.(conv.driverSessionId);
			}
			sessionLog.debug("driver_reuse", {
				convId: conv?.id,
				sid: conv?.driverSessionId || undefined,
				engine: this.engine,
				driverId: reused.id,
				source: canReuseCached ? "slot_cache" : "pool",
				fromSlot: prevKey,
				toSlot: nextKey,
			});
		} else if (!prevAlive && !prevInUse && normalizePathKey(prevDriver.getCwd()) === normalizePathKey(targetCwd)) {
			// 当前 driver 尚未拉起子进程且目录一致，直接就地绑定到目标槽位，避免无谓重建
			this.driver = prevDriver;
		} else {
			if (cached && cached !== prevDriver) {
				this.driverSlots.delete(nextKey);
			}
			this.driver = this.createPreparedDriver(targetCwd);
		}

		this.activeDriverSlotKey = nextKey;
		this.driverSlots.set(nextKey, this.driver);
		sessionLog.debug("slot_switch", {
			convId: (targetConv ?? this.activeConv)?.id,
			engine: this.engine,
			driverId: this.driver.id,
			fromSlot: prevKey,
			toSlot: nextKey,
			action: reused ? "reuse" : this.driver === prevDriver ? "bind_current" : "create",
		});
	}

	/** 将当前前台流式轮次挂入后台继续运行，按需为新工作区准备独立 driver */
	detachForegroundTurnToBg(nextCwd: string, createNextDriver = true): boolean {
		if (!this.isStreaming || !this.turn || !this.driverFactory) return false;
		this.clearSnapshotTimer();
		this.bgTurns.set(this.turn.conv.id, this.turn);
		sessionLog.info("detach_to_bg", {
			convId: this.turn.conv.id,
			sid: this.turn.conv.driverSessionId || undefined,
			engine: this.turn.driver.id,
			fromCwd: this.turn.cwd,
			nextCwd,
			createNextDriver,
		});
		this.turn = null;
		this.turnConvId = null;
		this.isStreaming = false;
		this.streamingMessage = null;
		this.streamingThinking = "";
		this.streamingText = "";
		this.pendingToolResults = [];
		if (createNextDriver) {
			this.driver = this.createPreparedDriver(nextCwd);
			// 新建空壳 driver 尚未绑定具体路线槽位，清空 activeDriverSlotKey，确保下次发消息按目标路线重新分槽/复用
			this.activeDriverSlotKey = "";
		}
		return true;
	}

	/** 将指定会话的后台运行轮次无缝接回前台 */
	attachBgTurnToForeground(convId: string, disposeCurrentDriver = true): NonNullable<UniversalSession["turn"]> | null {
		const bgTurn = this.bgTurns.get(convId) ?? null;
		if (!bgTurn) return null;
		this.bgTurns.delete(convId);
		sessionLog.info("attach_to_fg", {
			convId,
			sid: bgTurn.conv.driverSessionId || undefined,
			engine: bgTurn.driver.id,
			cwd: bgTurn.cwd,
		});
		const hadNoTurnUsingDriver = !this.turn && !Array.from(this.bgTurns.values()).some((t) => t.driver === this.driver);
		if (disposeCurrentDriver && hadNoTurnUsingDriver && this.driver !== bgTurn.driver) {
			const disposedDriver = this.driver;
			// dispose 前同步清除 driverSlots 中指向旧 driver 的所有槽位，防止后续 switchDriverSlot 复用已销毁实例
			for (const [slotKey, cached] of this.driverSlots) {
				if (cached === disposedDriver) this.driverSlots.delete(slotKey);
			}
			try {
				void disposedDriver.dispose();
			} catch {}
		}
		this.driver = bgTurn.driver;
		// 同步当前前台 driver 的路线槽位键，防止切回后台 Magpie/官方轮次后 activeDriverSlotKey 仍停留在旧路线
		const bgSlotKey = this.resolveDriverSlotKey(bgTurn.cwd, bgTurn.model);
		const displaced = this.driverSlots.get(bgSlotKey);
		if (
			displaced &&
			displaced !== bgTurn.driver &&
			this.turn?.driver !== displaced &&
			!Array.from(this.bgTurns.values()).some((t) => t.driver === displaced)
		) {
			const parked = parkIdleDriver(buildIdleDriverPoolKey(this.engine, bgSlotKey), displaced);
			if (!parked) {
				try {
					void displaced.dispose();
				} catch {}
			}
		}
		this.activeDriverSlotKey = bgSlotKey;
		this.driverSlots.set(bgSlotKey, bgTurn.driver);
		this.turn = bgTurn;
		this.turnConvId = bgTurn.conv.id;
		this.isStreaming = true;
		this.streamingMessage = bgTurn.streamingMessage;
		this.streamingThinking = bgTurn.streamingThinking;
		this.streamingText = bgTurn.streamingText;
		this.pendingToolResults = bgTurn.pendingToolResults;
		this.conversations.set(bgTurn.conv.id, bgTurn.conv);
		// 切回后台运行中的会话时同步恢复该会话实际运行所使用的模型，防止对话框残留之前浏览的其他会话模型
		const resumedModel = this.normalizeModelForCurrentDriver(
			bgTurn.model || this.resolveConversationModelId(bgTurn.conv),
		);
		if (resumedModel) {
			void this.applyCurrentModel(resumedModel);
		}
		const resumedThinking = bgTurn.thinking || bgTurn.conv.lastThinking;
		if (resumedThinking) {
			this.applyCurrentThinking(resumedThinking);
		}
		return bgTurn;
	}

	finalizeTurn(
		meta?: AgentTurnMeta,
		targetTurn?: NonNullable<UniversalSession["turn"]>,
		opts?: { errorMessage?: string; stopReason?: string; aborted?: boolean },
	): void {
		finalizeUniversalTurn(this, meta, targetTurn, opts);
	}

	/** 1.5s 缓冲窗到期后，正式将 steer 消息通过 SendUserCascadeMessage 注入底层引擎 */
	async commitSteerItem(turn: NonNullable<UniversalSession["turn"]>, itemId: string): Promise<void> {
		if (this.disposed) return;
		const isAlive = this.turn === turn || this.bgTurns.get(turn.conv.id) === turn;
		if (!isAlive) return;
		const idx = turn.steeringQueue.findIndex((q) => q.id === itemId);
		if (idx < 0) return;
		const item = turn.steeringQueue[idx];
		if (!item || item.committed) return;
		if (item.timer) {
			clearTimeout(item.timer);
			item.timer = null;
		}
		item.committed = true;
		const isFg = this.turn === turn;
		if (isFg) {
			this.flushSnapshot(true);
		} else {
			this.notifyPeerViewers?.(turn.cwd, turn.conv.id);
		}
		const sessionId = turn.driverSessionId ?? turn.conv.driverSessionId;
		if (!sessionId || typeof turn.driver.steerTurn !== "function") {
			this.fallbackSteerToFollowUp(turn, item.id, "当前会话不支持中途插队，已转为排队发送");
			return;
		}
		let res: { ok: boolean; reason?: string };
		try {
			// 插话附件在入队时尚未经过 prompt() 的物化流程：提交前补做一次，
			// 让驱动拿到 uploadPath，同时后续 createAttachmentUiMessages 的卡片带 path 可点击预览。
			if (item.attachments && item.attachments.length > 0) {
				item.attachments = materializeUploads(item.attachments, {
					clientId: this.clientId,
					dataDir: this.dataDir,
					maxInlineImageBytes: turn.driver.maxInlineImageBytes,
				});
			}
			res = await universalDelivery.steerTurnDriver(turn.driver, sessionId, item.text, item.attachments);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.fallbackSteerToFollowUp(turn, item.id, `插队发送异常（${msg}），已自动降级为排队发送`);
			return;
		}
		if (!res.ok) {
			this.fallbackSteerToFollowUp(turn, item.id, `插队发送失败（${res.reason || "未知原因"}），已自动降级为排队发送`);
		}
	}

	fallbackSteerToFollowUp(turn: NonNullable<UniversalSession["turn"]>, itemId: string, noticeZh: string): void {
		const idx = turn.steeringQueue.findIndex((q) => q.id === itemId);
		if (idx < 0) return;
		const [removed] = turn.steeringQueue.splice(idx, 1);
		if (!removed) return;
		if (removed.timer) {
			clearTimeout(removed.timer);
			removed.timer = null;
		}
		this.pushFollowUpQueue(
			turn.conv.id,
			createQueuedEntry(removed.text, {
				id: removed.id,
				attachments: removed.attachments,
				createdAt: removed.createdAt,
			}),
		);
		if (this.turn === turn && !this.disposed) {
			this.flushSnapshot(true);
			this.emitNotice("warning", noticeZh, "Steer failed; moved to follow-up queue");
		} else {
			this.notifyPeerViewers?.(turn.cwd, turn.conv.id);
		}
	}

	/** 收到引擎回流的 user_message_chunk 时，封口当前助手消息、插入正式 user 消息并开启下一段流式回复 */
	handleUserMessageChunk(turn: NonNullable<UniversalSession["turn"]>, chunkText: string): void {
		const isFg = this.turn === turn && !this.disposed;
		const conv = turn.conv;
		const now = Date.now();

		// 匹配并消费一条已提交的 steer 条目（精确匹配优先；其次兼容纯图片占位或包含原文本的附件回流，不再盲目顶替无关 chunk）
		const trimmedChunk = chunkText.trim();
		let steerIdx = turn.steeringQueue.findIndex(
			(q) => q.committed && (q.text === chunkText || q.text.trim() === trimmedChunk),
		);
		if (steerIdx < 0) {
			steerIdx = turn.steeringQueue.findIndex((q) => {
				if (!q.committed) return false;
				const qTrim = q.text.trim();
				if ((trimmedChunk === "[图片]" || trimmedChunk === "[附件]") && !qTrim && (q.attachments?.length ?? 0) > 0) {
					return true;
				}
				if (qTrim.length === 0) return false;
				if (trimmedChunk.includes(qTrim)) return true;
				// 前缀匹配增加长度门槛，防止无关短 chunk 误消费已提交插话
				return (
					(trimmedChunk.length >= 6 || trimmedChunk.length >= Math.ceil(qTrim.length * 0.6)) &&
					qTrim.startsWith(trimmedChunk)
				);
			});
		}
		const matchedSteer = steerIdx >= 0 ? turn.steeringQueue.splice(steerIdx, 1)[0] : undefined;
		if (matchedSteer?.timer) {
			clearTimeout(matchedSteer.timer);
			matchedSteer.timer = null;
		}

		// 若当前 streamingMessage 已有实质内容或待落盘工具结果，先封口落盘
		const streamMsg = turn.streamingMessage;
		const hasStreamContent =
			Boolean(streamMsg) &&
			(turn.pendingToolResults.length > 0 ||
				streamMsg!.content.some((b) => {
					if (!b || typeof b !== "object") return false;
					if (b.type === "text") return typeof b.text === "string" && b.text.length > 0;
					if (b.type === "thinking") return typeof b.thinking === "string" && b.thinking.length > 0;
					return true;
				}));

		if (streamMsg && hasStreamContent) {
			if (turn.segStartAt != null) {
				turn.activeGenMs += Math.max(0, now - turn.segStartAt);
				turn.segStartAt = null;
				turn.segLastAt = null;
			}
			const startTs = conv.turnTiming?.startedAt ?? streamMsg.timestamp ?? now;
			if (typeof streamMsg.durationMs !== "number") {
				streamMsg.durationMs = Math.max(0, now - startTs);
			}
			const firstTokenAt = conv.turnTiming?.firstTokenAt ?? turn.firstTokenAt ?? streamMsg.firstTokenAt ?? null;
			if (firstTokenAt) {
				streamMsg.ttftMs = Math.max(0, firstTokenAt - startTs);
				if (turn.activeGenMs > 0) streamMsg.genDurationMs = turn.activeGenMs;
			}
			const convEngine = conv.engine || this.engine || turn.driver.id;
			const sid = turn.driverSessionId ?? conv.driverSessionId;
			const preSteerLive =
				this.driverHooks.supportsEngineTranscriptSync(convEngine) && sid
					? findAgyTurnLiveUsage(sid, { preSteer: true })
					: null;
			const segUsage = preSteerLive?.turnUsage ?? conv.turnTiming?.turnUsage ?? conv.turnTiming?.lastRequestUsage;
			if (segUsage) {
				streamMsg.usage = {
					inputTokens: segUsage.inputTokens ?? 0,
					outputTokens: segUsage.outputTokens ?? 0,
					cacheReadTokens: segUsage.cacheReadTokens ?? 0,
					cacheWriteTokens: segUsage.cacheWriteTokens ?? 0,
				};
			}
			const segSteps = preSteerLive?.stepUsages ?? conv.turnTiming?.stepUsages;
			if (Array.isArray(segSteps) && segSteps.length > 0) {
				streamMsg.stepUsages = segSteps;
			}
			const segOut = preSteerLive?.turnOutputTokens ?? streamMsg.usage?.outputTokens ?? 0;
			const genMs = streamMsg.genDurationMs ?? turn.activeGenMs ?? 0;
			if (segOut > 0 && genMs >= 100) {
				streamMsg.tokensPerSec = Math.round((segOut / (genMs / 1000)) * 10) / 10;
			}
			conv.messages.push(streamMsg);
			turn.hadPriorSegmentOutput = true;
			if (turn.pendingToolResults && turn.pendingToolResults.length > 0) {
				conv.messages.push(...turn.pendingToolResults);
				turn.pendingToolResults = [];
			}
			// 插队分段封口时同步读取的 bili 样本缓存可能尚未包含刚结束的最后一步（如收尾 compress 内部循环），
			// 锁定本段 lastStepIndex 后挂载短退避补刷，安全回写该历史分段消息自身
			if (
				this.driverHooks.supportsEngineTranscriptSync(convEngine) &&
				sid &&
				preSteerLive &&
				preSteerLive.lastStepIndex >= 0
			) {
				this.driverHooks.schedulePostTurnUsageRefresh(this, {
					conv,
					convEngine,
					streamMsg,
					turnCwd: turn.cwd,
					turnSid: sid,
					turnMaxStepRef: { value: preSteerLive.lastStepIndex },
				});
			}
		} else if (!matchedSteer) {
			// 若未匹配到新 steer 且上一条刚插入过 user 消息（多 chunk 拆分回流），避免重复插入空助手气泡与重复 user 消息
			const lastMsg = conv.messages.at(-1);
			if (lastMsg?.role === "user") {
				const firstText = lastMsg.content.find((b) => b.type === "text");
				if (firstText && "text" in firstText && typeof firstText.text === "string") {
					firstText.text += chunkText;
					// 仅当会话未记录 engine，或在同属编码模式 agy / agy-acp 之间时更新归属
					if (this.driverHooks.shouldAdoptConversationEngine(conv.engine)) {
						conv.engine = this.engine;
					}
					conv.updatedAt = now;
					if (!conv.isEphemeral) this.store.saveConversation(turn.cwd, conv);
					if (isFg) this.flushSnapshot(true);
					return;
				}
			}
		}

		const userText = matchedSteer ? matchedSteer.text : chunkText;
		const userMsg: UiMessage = {
			id: `u-${now}-${randomUUID().slice(0, 6)}`,
			role: "user",
			content: [{ type: "text", text: userText }],
			timestamp: now,
		};
		conv.messages.push(userMsg);
		turn.turnDiffAnchorUserMessageId = userMsg.id;
		if (turn.turnDiffCapture && Array.isArray(conv.turnDiffs)) {
			const diffIdx = conv.turnDiffs.findIndex((d) => d.turnId === turn.turnDiffCapture!.turnId);
			if (diffIdx !== -1 && conv.turnDiffs[diffIdx].anchorUserMessageId !== userMsg.id) {
				const nextDiffs = conv.turnDiffs.slice();
				nextDiffs[diffIdx] = { ...nextDiffs[diffIdx], anchorUserMessageId: userMsg.id };
				conv.turnDiffs = nextDiffs;
			}
		}
		if (matchedSteer?.attachments && matchedSteer.attachments.length > 0) {
			const attCards = createAttachmentUiMessages(matchedSteer.attachments, now, turn.cwd);
			for (const card of attCards) {
				conv.messages.push(card);
			}
		}
		conv.updatedAt = now;
		if (!conv.isEphemeral) {
			this.store.saveConversation(turn.cwd, conv);
		}

		const nextStreamMsg: UiMessage = {
			id: `a-${now}-${randomUUID().slice(0, 6)}`,
			role: "assistant",
			content: [],
			timestamp: now,
			model: formatMessageModelForEngine(turn.model, this.engine),
		};
		turn.streamingMessage = nextStreamMsg;
		turn.streamingThinking = "";
		turn.streamingText = "";
		turn.pendingToolResults = [];
		turn.firstTokenAt = null;
		turn.segStartAt = null;
		turn.segLastAt = null;
		turn.activeGenMs = 0;
		turn.streamChunkCount = 0;
		conv.turnTiming = {
			startedAt: now,
			inToolWait: false,
		};
		if (isFg) {
			this.streamingMessage = nextStreamMsg;
			this.streamingThinking = "";
			this.streamingText = "";
			this.pendingToolResults = turn.pendingToolResults;
			this.flushSnapshot(true);
		} else {
			this.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
		}
	}

	permModeCtx(driver = this.driver) {
		return permModeCtxImpl(this, driver);
	}

	private enginePlanMode(): boolean {
		return enginePlanModeImpl(this);
	}

	/**
	 * `/plan` → 引擎官方 plan 模式（ACP `session/set_mode`），而不是 pi-web-ui 应用层的只读工具闸门。
	 * 应用层闸门只在 pi 引擎存在；在这里必须落到引擎侧，否则 `/plan` 会静默空转（用户以为切了）。
	 */
	setEnginePlanMode(enabled: boolean): Promise<void> {
		return setEnginePlanModeImpl(this, enabled);
	}

	private setClaudePermissionModeState(mode: string): Promise<void> {
		return setClaudePermissionModeImpl(this, mode);
	}

	private pushClaudePermissionState(): void {
		pushClaudePermissionImpl(this);
	}

	/** Approval reply routed here from dispatch (`tool_approval_response`). */
	/**
	 * 使用显式具名委托 ScopedAgentEventSink 拦截过期轮次的迟到回调：
	 * 未实现的可选方法严格保持 undefined，且数据属性（supportsApproval/supportsQuestion）与返回值原样透传。
	 */
	guardSink(sink: AgentEventSink, isCurrent: () => boolean): AgentEventSink {
		return new ScopedAgentEventSink(sink, { isActive: isCurrent });
	}

	/**
	 * Ask the UI to approve one engine tool call. Shared by the session driver and its
	 * subagents: subagent prompts are surfaced in the parent conversation so a human can
	 * answer them, and they keep the same safety rails (deny when nobody is attached,
	 * watchdog for unattended clients).
	 */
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
	): void {
		requestApprovalImpl(this, requestId, toolName, params, driver, opts);
	}

	/** Strictly local approval resolution: reject cross-conversation decisions. */
	public resolveToolApprovalLocal(
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
		expectedConvId?: string,
	): boolean {
		return resolveToolApprovalLocalImpl(this, id, decision, editedParams, reason, expectedConvId);
	}

	/** Deny all pending approval requests (e.g. abort/dispose). */
	denyPendingApprovals(reason: string, convId?: string): void {
		denyPendingApprovalsImpl(this, reason, convId);
	}

	/** Look up the pending approval for a specific conversation (if any). */
	private getPendingApprovalForConv(convId: string): UiToolApproval | null {
		return getPendingApprovalForConvImpl(this, convId);
	}

	/** All pending approvals belonging to a conversation. */
	private getPendingApprovalsForConv(convId: string): UiToolApproval[] {
		return getPendingApprovalsForConvImpl(this, convId);
	}

	/** Look up the pending interactive question for a specific conversation (if any). */
	private getPendingQuestionForConv(convId: string): UiPendingQuestion | null {
		return getPendingQuestionForConvImpl(this, convId);
	}

	/** Broadcast the current pending question queue to all attached sinks. */
	emitQuestionQueue(): void {
		emitQuestionQueueImpl(this);
	}

	/** Ask the UI to answer one engine interactive question. */
	requestQuestion(
		requestId: string,
		questions: UiQuestion[],
		driver: QuestionResponder,
		opts?: { idPrefix?: string; conversationId?: string; conversationTitle?: string },
	): void {
		requestQuestionImpl(this, requestId, questions, driver, opts);
	}

	/** Resolve a pending interactive question initiated by this session or one of its subagents. */
	private resolveQuestionState(
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean {
		return resolveQuestionImpl(this, id, answers, cancelled, cancelReason);
	}

	/** Strictly local question resolution: reject cross-conversation answers. */
	public resolveQuestionLocal(
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
		expectedConvId?: string,
	): boolean {
		return resolveQuestionLocalImpl(this, id, answers, cancelled, cancelReason, expectedConvId);
	}

	/** Cancel all pending questions (e.g. abort/dispose). */
	cancelPendingQuestions(reason: string, convId?: string): void {
		cancelPendingQuestionsImpl(this, reason, convId);
	}

	async abort(): Promise<void> {
		this.denyPendingApprovals("aborted", this.activeConvId);
		this.cancelPendingQuestions("aborted", this.activeConvId);
		if (this.abortPromise) return this.abortPromise;
		if (!this.isStreaming || this.turnConvId !== this.activeConvId) {
			const peerOwner = !this.isConvStreamingLocal(this.activeConvId)
				? this.findStreamingPeer?.(this.cwd, this.activeConvId)
				: undefined;
			if (peerOwner) {
				await peerOwner.abortConversationFromPeer(this.activeConvId);
				this.emitNotice("info", "已停止生成", "Generation stopped");
				this.flushSnapshot(true);
				return;
			}
			const localBg = this.bgTurns.get(this.activeConvId);
			if (localBg) {
				this.finalizeTurn(undefined, localBg, { aborted: true, stopReason: "aborted" });
				await localBg.driver.abort();
				this.emitNotice("info", "已停止生成", "Generation stopped");
				this.flushSnapshot(true);
				return;
			}
			// 外部原生 agy / 子代理正在运行（旁观态）时定向中止目标会话，避免无目标 abort() 误杀父会话
			const activeConv = this.conversations.get(this.activeConvId);
			if (activeConv?.externalWorking) {
				const targetSid = activeConv.driverSessionId;
				const candidates: BaseAgentDriver[] = [];
				const addCandidate = (driver: BaseAgentDriver | undefined) => {
					if (driver && !candidates.includes(driver)) candidates.push(driver);
				};
				if (activeConv.subagentParentId) {
					addCandidate(this.bgTurns.get(activeConv.subagentParentId)?.driver);
				}
				addCandidate(this.driver);
				for (const bg of this.bgTurns.values()) {
					addCandidate(bg.driver);
				}
				let hasTargetedSupport = false;
				let cancelled = false;
				if (targetSid) {
					for (const candidate of candidates) {
						if (typeof candidate.abortExternalSession !== "function") continue;
						hasTargetedSupport = true;
						const ok = await candidate.abortExternalSession(targetSid).catch(() => false);
						if (ok) {
							cancelled = true;
							break;
						}
					}
				}
				// 仅当驱动未实现定向取消且本会话无任何活跃回合时，才回退到旧路径（绝不波及运行中父会话）
				if (!cancelled && !hasTargetedSupport && !this.isStreaming && this.bgTurns.size === 0) {
					if (
						targetSid &&
						this.driver.getSessionId?.() !== targetSid &&
						typeof this.driver.resumeSession === "function"
					) {
						await this.driver.resumeSession(targetSid).catch(() => {});
					}
					await this.driver.abort();
					cancelled = true;
				}
				if (cancelled) {
					markAgyExternalAborted(this, activeConv.id);
					this.emitNotice("info", "已停止生成", "Generation stopped");
					void this.refreshSessions();
				} else if (activeConv.isSubagent) {
					this.emitNotice(
						"warning",
						"无法单独停止该子代理，请到父会话停止",
						"Cannot stop this subagent independently; stop the parent conversation instead",
					);
				} else {
					this.emitNotice(
						"warning",
						"无法停止该外部会话，请到原会话端停止",
						"Cannot stop this external session from here",
					);
				}
				this.flushSnapshot(true);
				return;
			}
			if (!this.isStreaming || this.turnConvId !== this.activeConvId) return;
		}
		this.abortPromise = Promise.resolve().then(async () => {
			this.finalizeTurn(undefined, undefined, { aborted: true, stopReason: "aborted" });
			await this.driver.abort();
			await this.store.flush();
			this.emitNotice("info", "已停止生成", "Generation stopped");
		});
		try {
			await this.abortPromise;
		} finally {
			this.abortPromise = null;
			this.deliveryGate.drainAll();
		}
	}

	/** 接收协同查看端对正在运行的 convId 发起的发送/插话请求，按宿主当前策略入队或插队，不切换宿主前台焦点 */
	public async promptFromPeer(
		convId: string,
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
	): Promise<"queued" | "steer" | "abort_and_prompt" | "none"> {
		const activeTurn = this.turn && this.turnConvId === convId ? this.turn : (this.bgTurns.get(convId) ?? null);
		if (!activeTurn) {
			const conv = this.conversations.get(convId);
			if (!conv) return "none";
			const isBg = convId !== this.activeConvId;
			await this.prompt(text, attachments, queue, conv, "", isBg ? { background: true, cwd: this.cwd } : undefined);
			return "abort_and_prompt";
		}
		const driver = activeTurn.driver;
		const agySteer = this.driverHooks.resolveSteerSettings(this);
		const steerAsQueueByCapability = driver?.capabilities?.steerAsQueue === true;
		const forceFollowUp = this.driverHooks.shouldForceFollowUp({
			queue,
			steerOnSend: agySteer.steerOnSend,
			capabilityQueue: steerAsQueueByCapability,
		});
		if (forceFollowUp) {
			this.sessionDrafts.delete(convId);
			const entry = createQueuedEntry(text, { attachments });
			this.pushFollowUpQueue(convId, entry);
			this.notifyPeerViewers?.(activeTurn.cwd, convId);
			this.flushSnapshot(true);
			return "queued";
		}
		if (typeof driver.steerTurn === "function") {
			this.sessionDrafts.delete(convId);
			const base = createQueuedEntry(text, { attachments });
			const delayMs = agySteer.delayMs;
			const item: SteeringQueueItem = {
				id: base.id,
				text: base.text,
				attachments: base.attachments,
				createdAt: base.createdAt ?? Date.now(),
				committed: false,
				timer: null,
			};
			activeTurn.steeringQueue.push(item);
			if (delayMs <= 0) {
				void this.commitSteerItem(activeTurn, item.id);
			} else {
				item.timer = setTimeout(() => {
					void this.commitSteerItem(activeTurn, item.id);
				}, delayMs);
				item.timer.unref?.();
				this.flushSnapshot(true);
			}
			this.notifyPeerViewers?.(activeTurn.cwd, convId);
			return "steer";
		}
		if (activeTurn === this.turn) {
			await this.abort();
			await this.prompt(text, attachments, false, activeTurn.conv);
		} else {
			this.finalizeTurn(undefined, activeTurn, { aborted: true, stopReason: "aborted" });
			await activeTurn.driver.abort();
			await this.prompt(text, attachments, false, activeTurn.conv, "", {
				background: true,
				cwd: activeTurn.cwd,
			});
		}
		return "abort_and_prompt";
	}

	/** 接收协同查看端对正在运行的 convId 发起的停止请求，由本宿主唯一执行 finalizeTurn 与落盘 */
	public async abortConversationFromPeer(convId: string): Promise<void> {
		if (this.isStreaming && this.turn && this.turnConvId === convId) {
			if (this.turnConvId === this.activeConvId) {
				await this.abort();
				return;
			}
			// 当进行中的 turn 归属非当前前台会话时，不能复用只认 activeConvId 的 abort()，需直接中止该 turn 并落盘
			const activeTurn = this.turn;
			this.denyPendingApprovals("aborted", convId);
			this.cancelPendingQuestions("aborted", convId);
			if (this.abortPromise) return this.abortPromise;
			this.abortPromise = Promise.resolve().then(async () => {
				this.finalizeTurn(undefined, undefined, { aborted: true, stopReason: "aborted" });
				await activeTurn.driver.abort();
				await this.store.flush();
			});
			try {
				await this.abortPromise;
			} finally {
				this.abortPromise = null;
				this.deliveryGate.drainAll(convId);
			}
			return;
		}
		const bgTurn = this.bgTurns.get(convId);
		if (bgTurn) {
			this.finalizeTurn(undefined, bgTurn, { aborted: true, stopReason: "aborted" });
			await bgTurn.driver.abort();
		}
	}

	async abortBash(): Promise<void> {
		await this.abort();
	}

	async retryLast(): Promise<void> {
		const conv = this.activeConv;
		for (let i = conv.messages.length - 1; i >= 0; i--) {
			const m = conv.messages[i];
			if (m.role === "user") {
				const textBlock = m.content.find((b) => b.type === "text");
				if (textBlock && "text" in textBlock && typeof textBlock.text === "string") {
					await this.prompt(textBlock.text);
					return;
				}
			}
		}
	}

	/** 定位队列中的目标下标（优先按 id，其次按合法 index 与文本兜底，兼容带引用/附件的格式化文本） */
	private resolveQueueIndex<T extends { id: string; text: string; attachments?: PromptAttachment[] }>(
		list: readonly T[],
		text: string,
		index?: number,
		id?: string,
	): number {
		if (list.length === 0) return -1;
		let targetIdx = id ? list.findIndex((q) => q.id === id) : -1;
		if (
			targetIdx < 0 &&
			typeof index === "number" &&
			Number.isInteger(index) &&
			index >= 0 &&
			index < list.length &&
			(!text || matchesQueuedEntryText(list[index]!, text))
		) {
			targetIdx = index;
		}
		if (targetIdx < 0 && text !== undefined) {
			targetIdx = list.findIndex((q) => matchesQueuedEntryText(q, text));
		}
		return targetIdx;
	}

	/** 立即发送指定的排队或插队消息：steer 跳过 1.5s 缓冲窗；followUp 立即转为 steer 注入（空闲时直接发送） */
	sendQueuedNow(kind: "steer" | "followUp", text: string, index?: number, id?: string): void {
		const turn =
			this.turn && this.turnConvId === this.activeConvId ? this.turn : (this.bgTurns.get(this.activeConvId) ?? null);
		if (!turn) {
			const peerOwner = this.findStreamingPeer?.(this.cwd, this.activeConvId);
			if (peerOwner) {
				peerOwner.sendQueuedNowForConv(this.activeConvId, kind, text, index, id);
				this.flushSnapshot(true);
				return;
			}
			if (kind === "followUp") {
				this.sendQueuedNowForConv(this.activeConvId, kind, text, index, id);
			}
			return;
		}
		this.sendQueuedNowForConv(turn.conv.id, kind, text, index, id);
	}

	public sendQueuedNowForConv(
		convId: string,
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
	): void {
		const turn = this.turn && this.turnConvId === convId ? this.turn : (this.bgTurns.get(convId) ?? null);
		if (kind === "steer") {
			if (!turn) return;
			const targetIdx = this.resolveQueueIndex(turn.steeringQueue, text, index, id);
			if (targetIdx < 0) return;
			const target = turn.steeringQueue[targetIdx];
			if (!target || target.committed) return;
			void this.commitSteerItem(turn, target.id);
			return;
		}
		if (kind === "followUp") {
			const list = this.followUpQueues.get(convId);
			if (!list || list.length === 0) return;
			const targetIdx = this.resolveQueueIndex(list, text, index, id);
			if (targetIdx < 0) return;
			const target = list[targetIdx];
			if (!target) return;
			if (!turn) {
				// 当前已不在流式输出：直接出队并作为新轮次发送
				this.clearDeferredFollowUpTimer(convId);
				list.splice(targetIdx, 1);
				if (list.length === 0) this.followUpQueues.delete(convId);
				this.flushSnapshot(true);
				this.notifyPeerViewers?.(this.cwd, convId);
				const targetConv = this.conversations.get(convId) ?? this.activeConv;
				void this.prompt(target.text, target.attachments, undefined, targetConv);
				return;
			}
			const sessionId = turn.driverSessionId ?? turn.conv.driverSessionId;
			if (!sessionId || typeof turn.driver.steerTurn !== "function") {
				if (this.turn === turn && !this.disposed) {
					this.emitNotice(
						"warning",
						"当前会话不支持中途插队，将继续排队发送",
						"Steering is not supported for this session; message stays queued",
					);
				}
				return;
			}
			list.splice(targetIdx, 1);
			if (list.length === 0) this.followUpQueues.delete(convId);
			const steerItem: SteeringQueueItem = {
				id: target.id,
				text: target.text,
				attachments: target.attachments,
				createdAt: target.createdAt ?? Date.now(),
				committed: false,
				timer: null,
			};
			turn.steeringQueue.push(steerItem);
			void this.commitSteerItem(turn, steerItem.id);
		}
	}

	removeQueued(kind: "steer" | "followUp", text: string, index?: number, id?: string): boolean {
		if (kind === "steer") {
			const turn =
				this.turn && this.turnConvId === this.activeConvId ? this.turn : (this.bgTurns.get(this.activeConvId) ?? null);
			if (!turn) {
				const peerOwner = this.findStreamingPeer?.(this.cwd, this.activeConvId);
				if (peerOwner) {
					const ok = peerOwner.removeQueuedForConv(this.activeConvId, kind, text, index, id);
					this.flushSnapshot(true);
					return ok;
				}
				this.emitNotice(
					"warning",
					"插队消息已进入发送流程，无法撤销",
					"Steer message already dispatched; cannot cancel",
				);
				this.flushSnapshot(true);
				return false;
			}
			return this.removeQueuedForConv(turn.conv.id, kind, text, index, id);
		}
		if (kind === "followUp") {
			if (!this.isConvStreamingLocal(this.activeConvId)) {
				const peerOwner = this.findStreamingPeer?.(this.cwd, this.activeConvId);
				if (peerOwner) {
					const ok = peerOwner.removeQueuedForConv(this.activeConvId, kind, text, index, id);
					this.flushSnapshot(true);
					return ok;
				}
			}
			return this.removeQueuedForConv(this.activeConvId, kind, text, index, id);
		}
		return false;
	}

	public removeQueuedForConv(
		convId: string,
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
	): boolean {
		if (kind === "steer") {
			const turn = this.turn && this.turnConvId === convId ? this.turn : (this.bgTurns.get(convId) ?? null);
			if (!turn) {
				this.emitNotice(
					"warning",
					"插队消息已进入发送流程，无法撤销",
					"Steer message already dispatched; cannot cancel",
				);
				this.flushSnapshot(true);
				return false;
			}
			const targetIdx = this.resolveQueueIndex(turn.steeringQueue, text, index, id);
			if (targetIdx < 0) {
				this.emitNotice(
					"warning",
					"插队消息已进入发送流程，无法撤销",
					"Steer message already dispatched; cannot cancel",
				);
				this.flushSnapshot(true);
				return false;
			}
			const target = turn.steeringQueue[targetIdx];
			if (!target) {
				this.emitNotice(
					"warning",
					"插队消息已进入发送流程，无法撤销",
					"Steer message already dispatched; cannot cancel",
				);
				this.flushSnapshot(true);
				return false;
			}
			if (target.committed) {
				this.emitNotice(
					"warning",
					"插队消息已提交给引擎，无法撤销",
					"Steer message already committed to engine; cannot cancel",
				);
				this.flushSnapshot(true);
				this.notifyPeerViewers?.(turn.cwd, convId);
				return false;
			}
			if (target.timer) {
				clearTimeout(target.timer);
				target.timer = null;
			}
			turn.steeringQueue.splice(targetIdx, 1);
			this.flushSnapshot(true);
			this.notifyPeerViewers?.(turn.cwd, convId);
			return true;
		}
		if (kind === "followUp") {
			const list = this.followUpQueues.get(convId);
			if (!list || list.length === 0) {
				this.emitNotice(
					"warning",
					"排队消息已进入发送流程，无法撤销",
					"Queued message already dispatched; cannot cancel",
				);
				this.flushSnapshot(true);
				return false;
			}
			const next = removeQueuedEntry(list, { id, text, index });
			if (next.length !== list.length) {
				if (next.length === 0) {
					this.followUpQueues.delete(convId);
					this.clearDeferredFollowUpTimer(convId);
				} else {
					this.followUpQueues.set(convId, next);
				}
				this.flushSnapshot(true);
				this.notifyPeerViewers?.(this.cwd, convId);
				return true;
			}
			this.emitNotice(
				"warning",
				"排队消息已进入发送流程，无法撤销",
				"Queued message already dispatched; cannot cancel",
			);
			this.flushSnapshot(true);
			return false;
		}
		return false;
	}

	async newChat(_preset?: string, ephemeral = false, onReady?: (id: string) => void): Promise<boolean | void> {
		const isEphemeral = Boolean(ephemeral);
		const current = this.conversations.get(this.activeConvId);
		// 当前已是未发言的同类空白草稿时直接复用，避免连续点击新建产生冗余草稿
		if (
			current &&
			this.unpersistedConvIds.has(current.id) &&
			current.messages.length === 0 &&
			!this.isConvStreaming(current.id) &&
			Boolean(current.isEphemeral) === isEphemeral
		) {
			this.flushSnapshot(true);
			onReady?.(current.id);
			return true;
		}
		const newConv = this.createEmptyConversation("新对话", isEphemeral);
		this.conversations.set(newConv.id, newConv);
		this.unpersistedConvIds.add(newConv.id);
		this.setActiveConvId(newConv.id);
		this.pruneUnstartedDrafts(newConv.id);
		if (this.isStreaming && this.turnConvId && this.turnConvId !== newConv.id) {
			this.pendingResumeConvId = newConv.id;
			// 后台流式期间新建空白对话，等后台结束后再将共享 driver/currentModel 还原到项目默认模型
			this.pendingModelRestoreConvId = newConv.id;
		} else {
			this.pendingModelRestoreConvId = null;
			if (restoreConversationPermissionMode(this.permModeCtx(), newConv)) this.pushClaudePermissionState();
			const defaultModel = this.resolveNewChatModel();
			if (defaultModel && defaultModel !== this.currentModel) {
				void this.applyCurrentModel(defaultModel);
				this.lastAnnouncedModel = defaultModel;
				const info = this.resolveCurrentModelInfo();
				this.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
			} else {
				this.lastAnnouncedModel = this.currentModel;
			}
			// 新建会话的思考强度走全局记忆，不继承上一条会话残留的档位
			this.applyNewChatThinkingLevel();
		}
		// 延迟到首次发送消息再落盘并写入会话目录，避免仅点「新建会话」就在左侧留下空「新对话」
		this.flushSnapshot(true);
		void this.deliveryGate.drain(this.activeConv);
		void this.refreshSessions();
		onReady?.(newConv.id);
		return true;
	}

	async readQuickAskConversation(
		source: import("../quick-ask-context.js").QuickAskConversationSource,
		signal: AbortSignal,
	): Promise<import("../quick-ask-context.js").QuickAskConversationSnapshot | undefined> {
		return resolveQuickAskConversation(source, signal, {
			findInMemory: (src) => {
				const id = src.conversationId ?? src.sessionFile;
				if (
					!id ||
					!/^[a-zA-Z0-9_-]+$/.test(id) ||
					(src.conversationId && src.sessionFile && src.conversationId !== src.sessionFile)
				) {
					return undefined;
				}
				const conv = this.conversations.get(id) ?? this.store.loadConversation(this.cwd, id);
				return conv
					? {
							title: conv.title,
							sessionFile: conv.id,
							messages: conv.messages,
							cwd: this.cwd,
						}
					: undefined;
			},
		});
	}

	async switchConversation(id: string): Promise<void> {
		assertEngineWorkspaceSupported(this.sandboxes, this.cwd, this.engine);
		const mySeq = ++this.switchSeq;
		// 切换会话前立即取消旧会话尚未发出的防抖快照，避免旧会话在途增量或全量包抢占通道
		this.snapshotScheduler.cancel();
		let conv = this.conversations.get(id);
		if (!(this.turnConvId === id && this.isStreaming)) {
			// 单会话切换直接按 id 加载，不再先全目录扫 listConversations；原生 agy-* 会在下方 syncAgyWakeupForConv 精准同步
			const fresh = await this.store.loadConversationAsync(this.cwd, id);
			if (this.disposed || mySeq !== this.switchSeq) return;
			// 跨 await 后重新读取内存态：若期间已进入流式或内存已有更新快照，不用磁盘旧副本覆盖
			const latestConv = this.conversations.get(id) ?? conv;
			if (
				!(this.turnConvId === id && this.isStreaming) &&
				fresh &&
				(!latestConv || fresh.updatedAt > latestConv.updatedAt)
			) {
				// 从磁盘重载会话时，保留内存中已有但尚未过期的 turnTiming（防止刷丢完成时间/速率）
				if (latestConv?.turnTiming && !fresh.turnTiming && fresh.messages.length === latestConv.messages.length) {
					fresh.turnTiming = latestConv.turnTiming;
				}
				conv = fresh;
				this.conversations.set(conv.id, conv);
			} else if (latestConv) {
				conv = latestConv;
			}
		}
		if (!conv) {
			const loaded = await this.store.loadConversationAsync(this.cwd, id);
			if (this.disposed || mySeq !== this.switchSeq) return;
			const latestConv = this.conversations.get(id);
			if (latestConv) {
				// 跨 await 后若内存已装入该会话，优先保留内存最新版本
				conv = latestConv;
			} else if (loaded) {
				conv = loaded;
				this.conversations.set(conv.id, conv);
			}
		}
		if (!conv && typeof this.stateStore?.getRecentProjects === "function") {
			const projects = await this.stateStore.getRecentProjects(this.clientId);
			if (this.disposed || mySeq !== this.switchSeq) return;
			const candidateProjects: string[] = [];
			for (const proj of projects) {
				const p = typeof proj === "string" ? proj : proj?.path;
				if (!p || p === this.cwd) continue;
				candidateProjects.push(p);
			}
			// 第一遍：O(1) 按文件直接探测目标会话，避免把无关项目全目录 listConversations 扫一遍
			for (const p of candidateProjects) {
				const found = await this.store.loadConversationAsync(p, id);
				if (this.disposed || mySeq !== this.switchSeq) return;
				if (found) {
					await this.setCwd(p, { targetConv: found, deferSnapshot: true });
					if (this.disposed || mySeq !== this.switchSeq) return;
					conv = this.conversations.get(id) ?? found;
					this.conversations.set(conv.id, conv);
					break;
				}
			}
			// 原生 agy-* 会话若未在磁盘命中，直接从 agy 索引精准反查所属工作区，避免盲扫其他项目
			if (!conv && this.driverHooks.isMirrorConversationId(id)) {
				const hit = this.driverHooks.findMirrorConversation(id, this.cwd, this.store);
				if (hit) {
					await this.setCwd(hit.ws, { targetConv: hit.conv, deferSnapshot: true });
					if (this.disposed || mySeq !== this.switchSeq) return;
					conv = this.conversations.get(id) ?? hit.conv;
					this.conversations.set(conv.id, conv);
				}
			}
			// 兜底：若目标会话尚未从外部 CLI 落盘到磁盘，再回退逐项目触发列表同步
			if (!conv) {
				for (const p of candidateProjects) {
					await this.store.listConversationSummariesAsync(p);
					if (this.disposed || mySeq !== this.switchSeq) return;
					const found = await this.store.loadConversationAsync(p, id);
					if (this.disposed || mySeq !== this.switchSeq) return;
					if (found) {
						await this.setCwd(p, { targetConv: found, deferSnapshot: true });
						if (this.disposed || mySeq !== this.switchSeq) return;
						conv = this.conversations.get(id) ?? found;
						this.conversations.set(conv.id, conv);
						break;
					}
				}
			}
		} else if (!conv && this.driverHooks.isMirrorConversationId(id)) {
			// 无 recentProjects 时，直接从 agy 索引反查工作区路径并同步切换
			const hit = this.driverHooks.findMirrorConversation(id, this.cwd, this.store);
			if (hit) {
				await this.setCwd(hit.ws, { targetConv: hit.conv, deferSnapshot: true });
				if (this.disposed || mySeq !== this.switchSeq) return;
				conv = this.conversations.get(id) ?? hit.conv;
				this.conversations.set(conv.id, conv);
			}
		}
		if (conv) {
			this.setActiveConvId(conv.id);
			this.pruneUnstartedDrafts(conv.id);
			this.ensureAgyThinkingTimestamps(conv);
			const bgMatch = this.bgTurns.get(conv.id);
			if (bgMatch && normalizePathKey(bgMatch.cwd) === normalizePathKey(this.cwd)) {
				// 目标会话正在后台运行中：若当前前台也在跑另一个会话且支持多 driver，将当前会话挂入后台后无缝接回目标会话
				if (this.isStreaming && this.turn && this.turnConvId !== conv.id && this.driverFactory) {
					this.detachForegroundTurnToBg(this.cwd, false);
				}
				if (!this.isStreaming) {
					this.attachBgTurnToForeground(conv.id);
				}
			}
			const isBgStreamingOther = Boolean(this.isStreaming && this.turnConvId && this.turnConvId !== conv.id);
			const isReturningToStreamingTurn = Boolean(this.isStreaming && this.turnConvId === conv.id);
			const isPeerStreamingTarget = Boolean(this.findStreamingPeer?.(this.cwd, conv.id));
			if (isBgStreamingOther) {
				// 后台有其它会话正在流式输出时，仅切换查看视图，禁止改写共享 driver/model 避免串台与覆盖原会话指标
				this.pendingResumeConvId = conv.id;
				this.pendingModelRestoreConvId = conv.id;
			} else if (isReturningToStreamingTurn || isPeerStreamingTarget) {
				// 切回本端或另一端仍在流式生成中的会话时，保持运行中的流状态，避免中途重复触发 resumeSession 缓存残缺状态
				this.pendingResumeConvId = null;
				this.pendingModelRestoreConvId = null;
				if (isPeerStreamingTarget && conv.driverSessionId) {
					this.driver.invalidateSession?.(conv.driverSessionId);
				}
			} else {
				this.pendingResumeConvId = null;
				this.pendingModelRestoreConvId = null;
				// 切回历史会话时先恢复该会话上次使用的模型，再执行 resumeSession / watchAgyTranscript，
				// 确保 AgyNativeDriver 的 isMagpieRoute() 判定准确，避免把 Magpie 会话误挂入原生 cli-server 外部流
				await this.restoreConversationModel(conv);
				if (conv.driverSessionId) {
					await this.driver.resumeSession(conv.driverSessionId).catch(() => {});
					if (this.driverHooks.shouldWatchTranscript(this.driver.id, conv, this.disposed)) {
						this.watchAgyTranscript(conv, this.cwd);
					}
				}
			}
			this.rememberEngineSession(conv);
		} else {
			this.emitNotice(
				"warning",
				"未能找到目标会话，已保持在当前对话",
				"Target conversation not found, staying on current conversation",
			);
		}
		this.notifyConversationSwitched();
		this.flushSnapshot(true);
		void this.deliveryGate.drain(this.activeConv);
		// 切换会话后同步推送后台任务列表，避免上一个会话的 agy 只读任务残留到新会话视图
		this.bg.push();
		// 先让首屏快照发出，再在下一事件循环刷新侧边栏与按文件指纹校验 agy transcript，避免跨项目/冷目录全量扫描堵住首屏
		const switchGen = this.projectGeneration;
		const switchCwd = this.cwd;
		const shouldAsyncAgySync = Boolean(
			conv &&
			conv.driverSessionId &&
			this.driverHooks.supportsCodingTranscriptSyncFor(this.driver.id) &&
			!conv.isEphemeral &&
			!this.disposed &&
			!this.isConvStreamingLocal(conv.id) &&
			!this.findStreamingPeer?.(this.cwd, conv.id),
		);
		const targetConvId = conv?.id ?? "";
		setImmediate(() => {
			if (this.disposed || this.projectGeneration !== switchGen) return;
			if (shouldAsyncAgySync && targetConvId) {
				const current = this.conversations.get(targetConvId);
				if (current && this.activeConv?.id === targetConvId) {
					this.syncAgyWakeupForConv(current, switchCwd, false);
				}
			}
			void this.refreshSessions();
		});
	}

	/**
	 * 同族引擎（agy / agy-acp / agy-quick）热切换时，从上一个引擎继承当前目录与激活会话：
	 * - 先同步目标工作目录（复用或切换 cwd，避免停在旧实例缓存的无关目录）；
	 * - 若目标会话已落盘，从磁盘重读最新消息并失效同进程旧游标后精准切入，同时恢复该会话自己的模型；
	 * - 若上一个引擎停在未发言的空白草稿，则保持在新空白草稿并恢复项目默认模型，不弹误导警告。
	 */
	async adoptSiblingEngineContext(
		targetCwd: string,
		targetConvId?: string,
		opts?: { isEmptyDraft?: boolean },
	): Promise<void> {
		if (this.disposed) return;
		const resolvedCwd = targetCwd && existsSync(targetCwd) ? targetCwd : this.cwd;
		const needSwitchCwd = normalizePathKey(this.cwd) !== normalizePathKey(resolvedCwd);

		if (opts?.isEmptyDraft) {
			if (needSwitchCwd) {
				await this.setCwd(resolvedCwd, { deferSnapshot: true });
			}
			const current = this.conversations.get(this.activeConvId);
			const alreadyEmptyDraft = Boolean(
				current &&
				this.unpersistedConvIds.has(current.id) &&
				current.messages.length === 0 &&
				!this.isConvStreaming(current.id) &&
				!current.isEphemeral,
			);
			if (!alreadyEmptyDraft) {
				const draft = this.createEmptyConversation("新对话");
				this.conversations.set(draft.id, draft);
				this.unpersistedConvIds.add(draft.id);
				this.setActiveConvId(draft.id);
				this.pruneUnstartedDrafts(draft.id);
			}
			if (!this.isStreaming) {
				this.pendingResumeConvId = null;
				this.pendingModelRestoreConvId = null;
				const defaultModel = this.resolveNewChatModel();
				if (defaultModel && defaultModel !== this.currentModel) {
					await this.applyCurrentModel(defaultModel);
					this.lastAnnouncedModel = defaultModel;
					const info = this.resolveCurrentModelInfo();
					this.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
				} else {
					this.lastAnnouncedModel = this.currentModel;
				}
				this.applyNewChatThinkingLevel();
			}
			return;
		}

		const fresh = targetConvId
			? await this.store.loadConversationAsync(resolvedCwd, targetConvId, { allowSiblingEngines: true })
			: null;
		if (fresh && fresh.engine !== this.engine && !fresh.isEphemeral) {
			fresh.engine = this.engine;
			await this.store.saveConversation(resolvedCwd, fresh).catch(() => {});
		}
		if (needSwitchCwd) {
			await this.setCwd(resolvedCwd, { targetConv: fresh ?? undefined, deferSnapshot: true });
		}
		if (fresh) {
			this.conversations.set(fresh.id, fresh);
			this.setActiveConvId(fresh.id);
			this.pruneUnstartedDrafts(fresh.id);
			const isBgStreamingOther = Boolean(this.isStreaming && this.turnConvId && this.turnConvId !== fresh.id);
			if (isBgStreamingOther) {
				this.pendingResumeConvId = fresh.id;
				this.pendingModelRestoreConvId = fresh.id;
			} else if (!this.isStreaming) {
				this.pendingResumeConvId = null;
				this.pendingModelRestoreConvId = null;
				if (fresh.driverSessionId) {
					// 失效同进程旧游标，确保在新引擎发消息时重新加载上一个引擎写入的最新轨迹
					this.driver.invalidateSession?.(fresh.driverSessionId);
					await this.driver.resumeSession(fresh.driverSessionId).catch(() => {});
					if (this.driverHooks.shouldWatchTranscript(this.driver.id, fresh, this.disposed)) {
						this.watchAgyTranscript(fresh, this.cwd);
						// 同族引擎接管外部原生 agy-* 会话时，下一事件循环立即校准工作中状态，避免首帧不展开工作小窗
						setImmediate(() => {
							if (this.disposed || this.activeConvId !== fresh.id) return;
							this.syncAgyWakeupForConv(fresh, this.cwd, false);
						});
					}
				}
				await this.restoreConversationModel(fresh, { silent: true }).catch(() => {});
				this.lastAnnouncedModel = this.currentModel;
			}
			this.rememberEngineSession(fresh);
		} else if (!this.isStreaming) {
			await this.restoreConversationModel(this.activeConv, { silent: true }).catch(() => {});
			this.lastAnnouncedModel = this.currentModel;
		}
	}

	restoreConversationModel(
		conv: UniversalConversation,
		opts?: { silent?: boolean; flushAfter?: boolean },
	): Promise<void> {
		return restoreConversationModelImpl(this, conv, opts);
	}

	async switchSession(path: string, sessionId?: string): Promise<void> {
		const targetId = sessionId || path;
		try {
			if (targetId) {
				await this.switchConversation(targetId);
			} else {
				this.flushSnapshot(true);
			}
			this.send({
				type: "transition_progress",
				kind: "session",
				target: path,
				phase: "done",
				progress: 100,
				text: "会话加载完成",
				textEn: "Session loaded",
			});
		} catch (err: unknown) {
			const errMsg = err instanceof Error ? err.message : String(err);
			sessionLog.warn("session_switch_failed", { path, sessionId, err: errMsg });
			this.send({
				type: "transition_progress",
				kind: "session",
				target: path,
				phase: "error",
				progress: 100,
				text: `会话加载失败：${errMsg}`,
				textEn: `Failed to load session: ${errMsg}`,
			});
			throw err;
		}
	}

	renameConversation(id: string, name: string): Promise<void> {
		return renameConversationImpl(this.convOpsHost, id, name);
	}

	renameSession(path: string, name: string): Promise<void> {
		return renameSessionImpl(this.convOpsHost, path, name);
	}

	deleteSession(path: string, cwdHint?: string): Promise<void> {
		return deleteSessionImpl(this.convOpsHost, path, cwdHint);
	}

	dismissConversation(id: string, withFinishedSubagents = false, force = false): Promise<void> {
		return dismissConversationImpl(this.convOpsHost, id, withFinishedSubagents, force);
	}

	dismissFinishedSubagents(parentId?: string): Promise<void> {
		return dismissFinishedSubagentsImpl(this.convOpsHost, parentId);
	}

	pinSession(path: string, pinned: boolean): Promise<void> {
		return pinSessionImpl(this.convOpsHost, path, pinned);
	}

	setConversationPinned(id: string, pinned: boolean): Promise<void> {
		return setConversationPinnedImpl(this.convOpsHost, id, pinned);
	}

	saveDraft(sessionId: string, text: string, ts: number): void {
		saveDraftImpl(this.convOpsHost, sessionId, text, ts);
	}

	rollbackSession(messageId: string, conversationId?: string, _restoreWorkspace?: boolean): Promise<void> {
		return rollbackSessionImpl(this.historyOpsHost, messageId, conversationId, _restoreWorkspace);
	}

	persistConversation(id: string): Promise<void> {
		return persistConversationImpl(this.historyOpsHost, id);
	}

	forkSession(messageId: string, position: "before" | "at" = "before", targetConvId?: string): Promise<void> {
		return forkSessionImpl(this.historyOpsHost, messageId, position, targetConvId);
	}

	revertTurnFiles(turnId: string, paths?: string[], conversationId?: string): Promise<void> {
		return revertTurnFilesImpl(this.historyOpsHost, turnId, paths, conversationId);
	}

	editMessage(messageId: string, text: string, attachments?: PromptAttachment[], clientTurnId?: string): Promise<void> {
		return editMessageImpl(this.historyOpsHost, messageId, text, attachments, clientTurnId);
	}

	/** 每项目会话列表分页上限状态存于 universal-session-list 切片模块，此处保留读写视图兼容 */
	private get sessionListLimits(): Map<string, number> {
		return sessionListState(this).limits;
	}
	private set sessionListLimits(next: Map<string, number>) {
		sessionListState(this).limits = next;
	}

	async refreshSessions(_opts?: { force?: boolean }): Promise<void> {
		await refreshSessions(this as unknown as UniversalSessionListHost, _opts);
	}

	/**
	 * 接收同工作目录下其他客户端的对话落盘变更通知：
	 * - 不抢切当前正在查看的对话；
	 * - 若正好停留在同一对话且未在流式生成，立即重载并推送快照；
	 * - 始终同步刷新内存副本与左侧会话列表。
	 */
	syncExternalConversation(cwd: string, convId: string, kind: "updated" | "deleted"): void {
		syncExternalConversation(this as unknown as UniversalSessionListHost, cwd, convId, kind);
	}

	setSessionListLimit(cwd: string, limit?: number): number {
		return setSessionListLimit(this as unknown as UniversalSessionListHost, cwd, limit);
	}

	async pushSessionsForCwd(targetCwd: string, _opts?: { force?: boolean }): Promise<void> {
		await pushSessionsForCwd(this as unknown as UniversalSessionListHost, targetCwd, _opts);
	}

	/**
	 * 会话列表推送已下沉到 universal-session-list：refreshSessions 内发送 type: "conversations"，
	 * 行归属由 conversationRowKind(...) 裁定并写入 rowKind: "open" / "history" 字段；此处保留薄转发兼容既有调用。
	 */
	private sendSessionList(targetCwd: string, allList: UniversalConversation[]) {
		sendSessionList(this as unknown as UniversalSessionListHost, targetCwd, allList);
	}

	resolveSessionDisplayName(conv: UniversalConversation, firstMsg: string): string {
		return resolveSessionDisplayName(this as unknown as { lang: string }, conv, firstMsg);
	}

	pushProjects(): Promise<void> {
		return pushProjectsImpl(this.convOpsHost);
	}

	async removeProject(path: string): Promise<void> {
		if (typeof this.stateStore?.removeProject !== "function") return;
		this.stateStore.removeProject(this.clientId, path);
		const targetKey = normalizePathKey(path);
		// 将该项目下非运行中的已挂载对话从当前对话列表移出，避免前端依据 conversations 自动回填已移除项目
		let removedAnyConv = false;
		for (const [id, conv] of Array.from(this.conversations.entries())) {
			if (!conv.cwd || normalizePathKey(conv.cwd) !== targetKey) continue;
			const isRunning =
				(this.isStreaming && this.turnConvId === id) || this.bgTurns.has(id) || Boolean(conv.subagentStreaming);
			if (isRunning) continue;
			this.stopAgyWatcher(id);
			this.conversations.delete(id);
			this.sessionDrafts.delete(id);
			this.markerOrigins.delete(id);
			capEntries(this.markerOrigins, MAX_MARKER_ORIGINS);
			removedAnyConv = true;
		}
		if (removedAnyConv) {
			if (!this.conversations.has(this.activeConvId)) {
				const fallback =
					Array.from(this.conversations.values()).find((c) => !c.isSubagent) ??
					Array.from(this.conversations.values())[0];
				if (fallback) this.setActiveConvId(fallback.id);
			}
			// 清理完立刻推送最新 conversations + snapshot，避免刷新后前端按 conversations 把已移除项目补位回左栏
			this.sendSessionList(
				this.cwd,
				(await sessionConversationsAsync(this as unknown as UniversalSessionListHost, this.cwd)).list,
			);
			this.flushSnapshot(true);
		}
		// 若删除的正是当前工作区，需先切换到其他剩余项目（或用户主目录），否则前端收到 projects 后会因 state.cwd 仍指向被删目录而立即回填
		if (targetKey === normalizePathKey(this.cwd) && !this.switchingProject) {
			const remaining =
				typeof this.stateStore?.getRecentProjects === "function"
					? await this.stateStore.getRecentProjects(this.clientId)
					: [];
			const nextCwd = pickFallbackCwdAfterProjectRemoval(path, remaining);
			if (nextCwd) {
				await this.setCwd(nextCwd);
				await this.pushProjects();
				this.flushSnapshot(true);
				return;
			}
		}
		await this.pushProjects();
	}

	searchSessions(query: string, reqId: number): Promise<void> {
		return searchSessionsImpl(this.convOpsHost, query, reqId);
	}

	/** SCM 提交信息生成宿主视图（实时读取会话状态，避免缓存陈旧字段）。 */
	private scmCommitHost(): UniversalScmCommitHost {
		return this;
	}

	/** 工作区文件/SCM 端口（惰性缓存，兼容 `Object.create(原型)` 测试假体）。 */
	get files(): WorkspaceFilesPort {
		let port = universalFilesPortCache.get(this);
		if (!port) {
			port = createStandardFilesPort({
				getFiles: () => this.filesHost,
				scmGenCommitMessage: (reqId) => scmGenCommitMessageImpl(this.scmCommitHost(), reqId),
			});
			universalFilesPortCache.set(this, port);
		}
		return port;
	}

	/** 模型与供应商域端口（DF-A7，惰性缓存，兼容 `Object.create(原型)` 测试假体）。 */
	get models(): ModelProviderPort {
		let port = universalModelsPortCache.get(this);
		if (!port) {
			port = createStandardModelProviderPort({
				getModelAdmin: () => this.modelAdmin,
				getLang: () => this.getLang(),
				listModels: () => this.listModels(),
				setModel: (modelId) => this.setModel(modelId),
				setDefaultModel: (modelId) => this.setDefaultModel(modelId),
				clearDefaultModel: () => this.clearDefaultModel(),
				setThinking: (level) => this.setThinking(level),
				installPiAgent: () => Promise.resolve(),
			});
			universalModelsPortCache.set(this, port);
		}
		return port;
	}

	/** 设置与插件域端口（DF-A8，惰性缓存，兼容 `Object.create(原型)` 测试假体）。 */
	get settings(): SettingsPluginPort {
		let port = universalSettingsPortCache.get(this);
		if (!port) {
			port = {
				refreshSettings: () => this.pushSettings(),
				setSettings: (partial) => this.setSettingsImpl(partial),
				reloadExtensions: async () => {},
				pushClaudePermission: () => this.pushClaudePermissionState(),
				setClaudePermissionMode: (mode) => this.setClaudePermissionModeState(mode),
				savePreset: (name, groups) => this.savePresetImpl(name, groups),
				applyPreset: (name) => this.applyPresetImpl(name),
				deletePreset: (name) => this.deletePresetImpl(name),
				saveMcpServer: (server, prevName, prevScope) => this.saveMcpServerImpl(server, prevName, prevScope),
				deleteMcpServer: (name, scope, engine) => this.deleteMcpServerImpl(name, scope, engine),
				toggleMcpServer: (name, scope, enabled, engine) => this.toggleMcpServerImpl(name, scope, enabled, engine),
				reloadMcp: (engine) => this.reloadMcpImpl(engine),
				installSkill: (name, scope, content, engine) => installSkillImpl(this, name, scope, content, engine),
				uninstallSkill: (name, scope, engine) => uninstallSkillImpl(this, name, scope, engine),
				fetchMcpMarket: (source, query, page, refresh) => fetchMcpMarketImpl(this, source, query, page, refresh),
				fetchSkillMarket: (repo, refresh) => fetchSkillMarketImpl(this, repo, refresh),
				fetchSkillContent: (repo, skillId, engine) => fetchSkillContentImpl(this, repo, skillId, engine),
				listEngineRules: () => listEngineRulesForHostImpl(this),
				readEngineRule: (scope, name) => readEngineRuleForHostImpl(this, scope, name),
				saveEngineRule: (scope, content, name, prevName) =>
					saveEngineRuleForHostImpl(this, scope, content, name, prevName),
				deleteEngineRule: (scope, name) => deleteEngineRuleForHostImpl(this, scope, name),
				exportPreset: (msg) => exportPresetImpl(this, msg),
				importPreset: (msg) => importPresetImpl(this, msg),
				importPresetFromUrl: (msg) => importPresetFromUrlImpl(this, msg),
				pushPresetCatalog: (msg) => pushPresetCatalogImpl(this, msg),
				sharePreset: (msg) => sharePresetImpl(this, msg),
				saveSubagentTemplate: (template) => saveSubagentTemplateImpl(this, template),
				deleteSubagentTemplate: (name) => deleteSubagentTemplateImpl(this, name),
			};
			universalSettingsPortCache.set(this, port);
		}
		return port;
	}

	/** UI 交互应答端口（DF-A8，惰性缓存，兼容 `Object.create(原型)` 测试假体）。 */
	get interaction(): InteractionPort {
		let port = universalInteractionPortCache.get(this);
		if (!port) {
			port = {
				resolveDialog: (id, value) => this.resolveDialogImpl(id, value),
				handleTuiOverlayInput: (id, data) => this.handleTuiOverlayInputImpl(id, data),
				handleTuiOverlayResize: (id, cols, rows) => this.handleTuiOverlayResizeImpl(id, cols, rows),
				handleTuiOverlayCancel: (id) => this.handleTuiOverlayCancelImpl(id),
				resolveQuestion: (id, answers, cancelled, cancelReason) =>
					this.resolveQuestionState(id, answers, cancelled, cancelReason),
			};
			universalInteractionPortCache.set(this, port);
		}
		return port;
	}

	/** 终端与后台任务域端口（惰性缓存）。 */
	get terminals(): TerminalPort {
		let port = universalTerminalPortCache.get(this);
		if (!port) {
			port = createStandardTerminalPort({
				getBg: () => this.bg,
				getTerminalManager: () => this.terminalMgr,
				getUserTerminalManager: () => this.terminalMgr,
				findTerminalManager: (terminalId, _conversationId, ownerKind) => {
					if (ownerKind === "conversation") return undefined;
					return this.terminalMgr.has(terminalId) ? this.terminalMgr : undefined;
				},
				getTerminalCwd: () => this.cwd,
			});
			universalTerminalPortCache.set(this, port);
		}
		return port;
	}

	/** 仅向本客户端推送最新后台任务列表（不反向触发兄弟引擎，避免循环推送） */
	refreshBgTasks(): void {
		this.bg.push();
	}

	pushLocalBgTasksChanged(): void {
		pushLocalBgTasksChanged(this);
	}

	/**
	 * 保证每个会话只有一个 agy 后台任务轮询器（2.5s）。
	 * 以前每次 run_command 都新起一个 setInterval，长会话里几十个轮询并行、各自全量读 transcript，
	 * 会把主线程 CPU 吃满并阻塞事件循环；现在重复调用只续期已有轮询。
	 */
	/** 判断指定 driverSessionId 是否已由当前原生 agy 驱动的长驻流实时接管 */
	hasActiveNativeSessionStream(sessionId: string): boolean {
		return hasActiveAgyNativeSessionStream(this.driver, sessionId);
	}

	ensureAgyBgPoll(): void {
		ensureAgyBgPoll(this);
	}

	stopAgyBgPoll(): void {
		stopAgyBgPoll(this);
	}

	/**
	 * 汇总本 UniversalSession 内的 agy 后台任务（内存实时态 + 活跃/当前会话 transcript 兜底）
	 */
	public collectLocalAgyBgTasks(): BgServer[] {
		return collectLocalAgyBgTasks(this);
	}

	/** 聚合本会话、同引擎其他客户端及同底层 CLI 引擎实例的 agy 后台任务 */
	private collectAgyBgTasks(): BgServer[] {
		return collectAgyBgTasks(this);
	}

	clearPlanClearTimer(convId: string): void {
		this.convStateStore.clearPlanClearTimer(convId);
	}

	emitPlanUpdated(convId: string, plan: PlanState | null, cwd?: string): void {
		const msg: ServerMessage = { type: "plan_updated", conversationId: convId, plan };
		this.emitConvEvent(cwd || this.cwd, convId, msg, { local: convId === this.activeConvId });
	}

	/** 外部原生会话/后台唤醒流推送 update_steps 时同步任务面板 */
	syncAgyPlanSteps(convId: string, rawSteps: unknown): void {
		syncAgyPlanSteps(this, convId, rawSteps);
	}

	applyPlanStepsToBoard(convId: string, turn: { planTouched?: boolean; cwd: string }, steps: PlanStep[]): void {
		if (steps.length === 0) return;
		const active = steps.find((s) => s.status === "in_progress");
		const plan: PlanState = {
			steps,
			activeStepId: active?.id ?? null,
			updatedAt: Date.now(),
		};
		turn.planTouched = true;
		this.clearPlanClearTimer(convId);
		this.convStateStore.setPlan(convId, plan);
		this.emitPlanUpdated(convId, plan, turn.cwd);
		// 全部步骤已完成时，延迟 1.5s 自动收起清空，避免后续还有后台任务时一直挂在输入框上方
		if (steps.every((s) => s.status === "done")) {
			this.scheduleAutoClearPlan(convId, turn.cwd);
		}
	}

	private scheduleAutoClearPlan(convId: string, cwd?: string): void {
		// 定时器生命周期与广播回调由共享仓库/服务层驱动，绝不绑定本 session.disposed
		this.convStateStore.schedulePlanClear(convId, cwd, 1500);
	}

	hasRunningBgTaskForConv(conv: UniversalConversation): boolean {
		for (const [taskId, item] of this.agyBgTasks.entries()) {
			if (item.origin === conv.id) return true;
			if (conv.driverSessionId && taskId.startsWith(`${conv.driverSessionId}/task-`)) return true;
		}
		return false;
	}

	private updatePlanInternal(steps: PlanStep[], activeStepId?: string | null, conversationId?: string): void {
		const targetConvId = conversationId || this.activeConvId;
		if (!targetConvId) return;
		this.clearPlanClearTimer(targetConvId);
		const targetCwd = this.convCwdFor(targetConvId);
		if (!Array.isArray(steps) || steps.length === 0) {
			this.convStateStore.deletePlan(targetConvId);
			this.emitPlanUpdated(targetConvId, null, targetCwd);
			return;
		}
		// 仅保留仍处于 in_progress 的 activeStepId，避免步骤已完成后仍高亮边框
		const validActiveId =
			activeStepId && steps.some((s) => s.id === activeStepId && s.status === "in_progress")
				? activeStepId
				: (steps.find((s) => s.status === "in_progress")?.id ?? null);
		const plan: PlanState = {
			steps,
			activeStepId: validActiveId,
			updatedAt: Date.now(),
		};
		this.convStateStore.setPlan(targetConvId, plan);
		this.emitPlanUpdated(targetConvId, plan, targetCwd);
		if (steps.every((s) => s.status === "done")) {
			this.scheduleAutoClearPlan(targetConvId, targetCwd);
		}
	}

	private goalsPortCache?: GoalPlanPort;
	get goals(): GoalPlanPort {
		return (this.goalsPortCache ??= {
			resolveToolApproval: (id, decision, editedParams, reason, scope) =>
				resolveToolApprovalImpl(this, id, decision, editedParams as Record<string, unknown> | undefined, reason, scope),
			updatePlan: (steps, activeStepId, conversationId) => this.updatePlanInternal(steps, activeStepId, conversationId),
			updatePlanStep: (stepId, patch, conversationId) => {
				const targetConvId = conversationId || this.activeConvId;
				if (!targetConvId) return;
				const existing = this.convPlans.get(targetConvId);
				if (!existing) return;
				const nextSteps = existing.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s));
				const nextActiveId =
					patch.status === "in_progress"
						? stepId
						: existing.activeStepId === stepId && patch.status
							? null
							: existing.activeStepId;
				this.updatePlanInternal(nextSteps, nextActiveId, targetConvId);
			},
		});
	}

	listModels(): Promise<void> {
		return listModelsImpl(this);
	}

	setModel(modelId: string, opts?: { silent?: boolean }): Promise<void> {
		return setModelImpl(this, modelId, opts);
	}

	setDefaultModel(modelId: string): Promise<void> {
		return setDefaultModelImpl(this, modelId);
	}

	clearDefaultModel(): void {
		clearDefaultModelImpl(this);
	}

	getAvailableThinkingLevels(modelId = this.currentModel): string[] {
		return getAvailableThinkingLevelsImpl(this, modelId);
	}

	setThinking(level: string): void {
		setThinkingImpl(this, level);
	}

	/**
	 * 新建会话应使用的思考强度：按模型的全局记忆优先，其次全局默认档位。
	 * 刻意不读会话自己的 lastThinking——新建会话继承上一条会话的档位，会让思考强度随工作目录/会话漂移。
	 */
	private applyNewChatThinkingLevel(): void {
		applyNewChatThinkingLevelImpl(this);
	}

	async setCwd(
		path: string,
		opts?: { targetConv?: UniversalConversation; deferSnapshot?: boolean; forNewChat?: boolean },
	): Promise<void> {
		assertEngineWorkspaceSupported(this.sandboxes, path, this.engine);
		if (this.switchingProject) throw new Error("Workspace switch already in progress");
		this.switchingProject = true;
		try {
			this.pendingResumeConvId = null;
			this.pendingModelRestoreConvId = null;

			// 若当前项目正在流式输出且具备 driverFactory，将其转入后台保活，不中断输出流
			const prevCwdKey = normalizePathKey(this.cwd);
			const nextCwdKey = normalizePathKey(path);
			// 同目录重复切工作区（前端恢复/重复 set_cwd）不改变任何状态，直接忽略，避免打断运行中的轮次
			if (prevCwdKey === nextCwdKey && !opts?.targetConv && !opts?.forNewChat) {
				return;
			}
			let detachedToBg = false;
			if (this.isStreaming && this.turn && this.driverFactory && prevCwdKey !== nextCwdKey) {
				this.clearSnapshotTimer();
				this.bgTurns.set(this.turn.conv.id, this.turn);
				sessionLog.info("detach_to_bg", {
					convId: this.turn.conv.id,
					sid: this.turn.conv.driverSessionId || undefined,
					engine: this.turn.driver.id,
					fromCwd: this.turn.cwd,
					nextCwd: path,
					reason: "set_cwd",
				});
				this.turn = null;
				this.turnConvId = null;
				this.isStreaming = false;
				this.streamingMessage = null;
				this.streamingThinking = "";
				this.streamingText = "";
				this.pendingToolResults = [];
				detachedToBg = true;
			}
			// 注意：此处不得调用 abort()：后台 bgTurns 属于各自会话，切工作区应让其继续运行；
			// 前台无流式时也没有可中止的轮次。此前 else 分支的 abort() 在 activeConvId 指向后台运行会话时会误杀它。

			for (const id of this.subagentDrivers.keys()) await this.stopSubagent(id);
			this.projectGeneration++;
			const currentGen = this.projectGeneration;
			this.cwd = path;

			const forNewChat = opts?.forNewChat === true;
			// 若目标项目已有后台运行中的轮次，优先接回第一个匹配的后台会话及其独立 driver；
			// 但若是跨目录直接新建会话，不接回旧后台轮次，避免界面先闪出旧会话。
			let resumedBgTurn: NonNullable<UniversalSession["turn"]> | null = null;
			if (!forNewChat) {
				for (const bgTurn of this.bgTurns.values()) {
					if (normalizePathKey(bgTurn.cwd) === nextCwdKey) {
						// 跨项目指定切换某个会话时，仅在后台轮次正好是该会话时接回前台，否则继续保留后台运行
						if (opts?.targetConv && bgTurn.conv.id !== opts.targetConv.id) continue;
						resumedBgTurn = this.attachBgTurnToForeground(bgTurn.conv.id, !detachedToBg);
						break;
					}
				}
			}
			if (!resumedBgTurn && detachedToBg && this.driverFactory) {
				this.driver = this.createPreparedDriver(path);
				this.activeDriverSlotKey = this.resolveDriverSlotKey(path, opts?.targetConv?.lastModel ?? this.currentModel);
				this.driverSlots.set(this.activeDriverSlotKey, this.driver);
			} else if (!resumedBgTurn) {
				this.switchDriverSlot(path, opts?.targetConv?.lastModel ?? this.currentModel, opts?.targetConv);
			}

			this.conversations.clear();
			this.unpersistedConvIds.clear();
			this.sessionDrafts.clear();
			if (opts?.targetConv) {
				// 跨项目直达指定会话：先直接装入目标会话，不阻塞等待全目录 listConversations
				this.conversations.set(opts.targetConv.id, opts.targetConv);
				this.setActiveConvId(opts.targetConv.id);
			} else if (forNewChat) {
				// 跨目录新建会话：跳过恢复目标目录历史会话，直接准备空白草稿等待 newChat 收尾推快照
				const initialConv = this.createEmptyConversation("新对话");
				this.setActiveConvId(initialConv.id);
				this.conversations.set(initialConv.id, initialConv);
				this.unpersistedConvIds.add(initialConv.id);
			} else if (!resumedBgTurn) {
				// 切工作区同样只按需加载最新一条完整会话，其余条目由侧栏摘要索引提供
				const summaries =
					typeof this.store.listConversationSummariesAsync === "function"
						? await this.store.listConversationSummariesAsync(this.cwd)
						: typeof this.store.listConversationSummaries === "function"
							? this.store.listConversationSummaries(this.cwd)
							: await this.store.listConversationsAsync(this.cwd);
				let targetConv: UniversalConversation | null = null;
				for (const summary of summaries) {
					const loaded =
						typeof this.store.loadConversationAsync === "function"
							? await this.store.loadConversationAsync(this.cwd, summary.id)
							: this.store.loadConversation(this.cwd, summary.id);
					if (loaded) {
						targetConv = loaded;
						break;
					}
				}
				if (targetConv) {
					this.conversations.set(targetConv.id, targetConv);
					this.setActiveConvId(targetConv.id);
				} else {
					const initialConv = this.createEmptyConversation("新对话");
					this.setActiveConvId(initialConv.id);
					this.conversations.set(initialConv.id, initialConv);
					this.unpersistedConvIds.add(initialConv.id);
				}
			}
			if (resumedBgTurn) {
				this.conversations.set(resumedBgTurn.conv.id, resumedBgTurn.conv);
				this.setActiveConvId(resumedBgTurn.conv.id);
			}

			if (typeof this.stateStore?.remember === "function") {
				this.stateStore.remember(this.clientId, path, { promote: false });
			}
			this.rememberEngineSession();
			void this.pushProjects();
			void handleListCommands(this.cwd, (m) => this.send(m));
			// git worktree 探测异步执行，不阻塞首屏聊天画面上屏
			void this.refreshWorktreeInfoInternal().catch(() => {});

			// 跨项目切指定会话时，模型恢复、transcript 同步、首屏快照与侧边栏刷新由 switchConversation 统一完成，避免对无关会话白做一遍
			if (opts?.deferSnapshot) {
				return;
			}

			const savedModel =
				this.stateStore?.getNewChatModel(this.engine) ??
				this.stateStore?.getProjectModel(this.clientId, path, this.engine) ??
				this.stateStore?.getDefaultModel(this.engine);
			// 切项目前先记录当前已确认的模型，静默同步目标项目模型，避免弹出过时提示并保留跨项目切会话的精确提示
			if (!this.lastAnnouncedModel) this.lastAnnouncedModel = this.currentModel;
			const activeHasModel =
				(typeof this.activeConv?.lastModel === "string" && !!this.activeConv.lastModel.trim()) ||
				(Array.isArray(this.activeConv?.messages) &&
					this.activeConv.messages.some(
						(m) => m?.role === "assistant" && typeof m.model === "string" && !!m.model.trim(),
					));
			if (activeHasModel) {
				await this.restoreConversationModel(this.activeConv, { silent: true }).catch(() => {});
			} else if (savedModel && savedModel !== this.currentModel) {
				await this.setModel(savedModel, { silent: true }).catch(() => {});
			}
			// 跨目录新建会话由紧随其后的 newChat() 统一推送快照与刷新侧边栏，避免先推一次空白/旧状态
			if (forNewChat) {
				return;
			}
			const activeSnapshotConv = this.activeConv;
			if (this.driverHooks.shouldWatchTranscript(this.driver.id, activeSnapshotConv, this.disposed)) {
				this.watchAgyTranscript(activeSnapshotConv!, this.cwd);
			}
			this.flushSnapshot(true);
			// 首屏推完后再异步刷新侧边栏与校验 transcript 增量，消除切项目白卡
			const targetConvId = activeSnapshotConv?.id ?? "";
			const targetCwd = this.cwd;
			setImmediate(() => {
				if (this.disposed || this.projectGeneration !== currentGen) return;
				if (
					this.driverHooks.supportsCodingTranscriptSyncFor(this.driver.id) &&
					targetConvId &&
					this.activeConv?.id === targetConvId
				) {
					const current = this.conversations.get(targetConvId);
					if (current && current.driverSessionId && !current.isEphemeral) {
						this.syncAgyWakeupForConv(current, targetCwd, false);
					}
				}
				void this.refreshSessions();
			});
		} finally {
			this.switchingProject = false;
			void this.deliveryGate.drainAfterProjectSwitch(this.activeConv);
		}
	}

	async setWorkspaceRoots(roots?: string[]): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveWorkspaceRoots(this.clientId, this.cwd, roots ?? []);
		}
		this.flushSnapshot();
	}

	private async refreshWorktreeInfoInternal(): Promise<void> {
		// 异步探测完成时若已切到别的项目/会话，不再用旧工作树结果触发旧会话快照，避免跨项目切换首屏串台
		const gen = this.projectGeneration;
		const convId = this.activeConvId;
		const host = this.workspaceSandboxHost;
		await refreshHostWorktreeInfo({
			...host,
			flushSnapshot: () => {
				if (!this.disposed && this.projectGeneration === gen && this.activeConvId === convId) {
					this.flushSnapshot();
				}
			},
		});
	}

	getTerminalTools(): ToolDefinition[] {
		return makePersistentTerminalTools(this.terminalMgr, this.cwd, () => this.lang as ServerLang);
	}

	async execTerminalTool(
		name: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ output: string; details?: unknown }> {
		const tools = this.getTerminalTools();
		const tool = tools.find((t) => t.name === name);
		if (!tool) {
			throw new Error(`Terminal tool "${name}" not found`);
		}
		const res = (await tool.execute(
			`call_${Date.now()}`,
			args as never,
			signal as any,
			undefined as any,
			undefined as any,
		)) as { content?: Array<{ type: string; text?: string }>; details?: unknown };
		const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
		return { output: text, details: res.details };
	}

	getToolInfo(name: string): void {
		if (name === CONVERSATION_TOOL_NAME) {
			const tools = makeSubagentTools(this.subagentHost);
			const target = tools.find((t) => t.name === name) ?? tools[0];
			if (target) {
				this.send({
					type: "tool_info",
					name: target.name,
					found: true,
					description: target.description,
					promptSnippet: (target as any).promptSnippet,
					parameters: target.parameters as Record<string, unknown>,
				});
				return;
			}
		}

		if ((TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
			const tools = this.getTerminalTools();
			const target = tools.find((t) => t.name === name);
			if (target) {
				this.send({
					type: "tool_info",
					name: target.name,
					found: true,
					label: (target as any).label,
					description: target.description,
					promptSnippet: (target as any).promptSnippet,
					promptGuidelines: (target as any).promptGuidelines,
					parameters: target.parameters as Record<string, unknown>,
				});
				return;
			}
		}

		this.send({ type: "tool_info", ...unsupportedToolInfo(name) });
	}

	getToolPrompt(name: string): void {
		let targetTool: ToolDefinition | undefined;
		if (name === CONVERSATION_TOOL_NAME) {
			const tools = makeSubagentTools(this.subagentHost);
			targetTool = tools.find((t) => t.name === name) ?? tools[0];
		} else if ((TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
			const tools = this.getTerminalTools();
			targetTool = tools.find((t) => t.name === name);
		}

		if (targetTool) {
			this.send({
				type: "tool_prompt",
				name,
				found: true,
				defaultDescription: targetTool.description,
				defaultPromptSnippet: (targetTool as any).promptSnippet,
				defaultPromptGuidelines: (targetTool as any).promptGuidelines,
			});
			return;
		}

		this.send({
			type: "tool_prompt",
			name,
			found: false,
			unsupported: true,
		});
	}

	getCompactedMessages(compactionMessageId: string, conversationId?: string): void {
		const conv = conversationId ? this.conversations.get(conversationId) : this.activeConv;
		const msgs = conv?.messages ?? [];
		const idx = msgs.findIndex((m) => m.id === compactionMessageId);
		const msg = idx >= 0 ? msgs[idx] : undefined;
		let compacted = (msg?.details as { compactedMessages?: UiMessage[] } | undefined)?.compactedMessages;
		// agy / agy-acp 的原生压缩只落盘摘要文本；无快照时兜底截取上一处压缩点之后的原始消息段
		if ((!Array.isArray(compacted) || compacted.length === 0) && idx > 0) {
			let prevCmpIdx = -1;
			for (let i = idx - 1; i >= 0; i--) {
				if (msgs[i]?.role === "compactionSummary") {
					prevCmpIdx = i;
					break;
				}
			}
			compacted = msgs.slice(prevCmpIdx + 1, idx).filter((m) => m && m.role !== "compactionSummary");
		}
		this.send({
			type: "compacted_messages_result",
			compactionMessageId,
			conversationId: conv?.id ?? this.activeConvId,
			messages: compacted ?? [],
		});
	}

	/** 按需返回单轮完整 UiTurnDiff（含各文件完整 patch），供审查抽屉展开时加载。 */
	getTurnDiff(turnId: string, conversationId?: string): void {
		const conv = conversationId ? this.conversations.get(conversationId) : this.activeConv;
		const found = (conv?.turnDiffs ?? []).find((d) => d.turnId === turnId);
		this.send({
			type: "turn_diff_result",
			turnId,
			conversationId: conv?.id ?? this.activeConvId,
			...(found ? { turnDiff: found } : { error: "Turn diff not found" }),
		});
	}

	private get workspaceSandboxHost(): WorkspaceSandboxHost {
		return {
			cwd: this.cwd,
			sandboxes: this.sandboxes,
			getLang: () => this.getLang() as "zh" | "en",
			emit: (msg) => this.send(msg),
			setCwd: (cwd) => this.setCwd(cwd),
			pushProjects: () => this.pushProjects(),
			flushSnapshot: () => this.flushSnapshot(),
			removeProjectFromStore: (path) => this.stateStore?.removeProject?.(this.clientId, path),
			getWorktreeInfo: () => this.worktreeInfo,
			setWorktreeInfo: (info) => {
				this.worktreeInfo = info;
			},
		};
	}

	private sandboxPortCache?: SandboxPort;
	get sandbox(): SandboxPort {
		if (!this.sandboxPortCache) {
			const port = createWorkspaceSandboxPort(() => this.workspaceSandboxHost, {
				unsupportedNotice: `引擎 ${this.engine} 不支持受管沙盒执行，请使用 pi。 Engine "${this.engine}" does not support managed sandbox execution; use pi.`,
				withWorktree: true,
			});
			port.refreshWorktreeInfo = () => this.refreshWorktreeInfoInternal();
			this.sandboxPortCache = port;
		}
		return this.sandboxPortCache;
	}

	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void {
		this.send({ type: "notice", level, text, textEn });
	}

	getLang(): string {
		return this.lang;
	}

	async setLocale(locale: string): Promise<void> {
		this.lang = locale;
	}

	activeConversations(): number {
		return this.isStreaming ? 1 : 0;
	}

	pendingMessages(): number {
		return 0;
	}

	async pushSlashCommands(): Promise<void> {
		await this.slash.push();
	}

	async listAvailableModelsForSlash(): Promise<Array<{ id: string; name: string; provider?: string }>> {
		const out: Array<{ id: string; name: string; provider?: string }> = [];
		for (const m of this.modelsMap.values()) {
			if (!out.some((x) => x.id === m.id)) {
				out.push({ id: m.id, name: m.name, provider: m.provider });
			}
		}
		if (this.driver.listModels) {
			try {
				const driverModels = await this.driver.listModels();
				for (const dm of driverModels) {
					if (!out.some((x) => x.id === dm.id)) {
						out.push({ id: dm.id, name: dm.name, provider: this.driver.id });
					}
				}
			} catch {}
		}
		return out;
	}

	async collectUniversalSkills(): Promise<DiscoveredSkill[]> {
		const disk = discoverDiskSkills({ cwd: this.cwd, agentDir: this.agentDir });
		const out = [...disk];
		this.driverHooks.appendDiscoveredSkills(out, this.cwd, this.driver.id);
		if (this.driver.getSkills) {
			try {
				const extra = await this.driver.getSkills();
				for (const es of extra) {
					if (!out.some((s) => s.name === es.name)) {
						out.push({
							name: es.name,
							description: es.description,
							filePath: es.filePath || "",
							dirPath: this.cwd,
						});
					}
				}
			} catch {}
		}
		this.skillsCache = out;
		this.skillsCacheLoaded = true;
		return out;
	}

	async compactActiveConversation(instructions?: string): Promise<void> {
		// 在异步压缩开始前锁定目标会话、驱动实例与工作区，避免中途切换会话/驱动后将摘要写入错位会话
		const targetConv = this.activeConv;
		const targetCwd = this.cwd;
		const driver = this.driver;
		if (!targetConv) return;
		if (targetConv.compaction) {
			this.emitNotice("warning", "当前对话正在压缩，请稍候", "Compaction is already in progress for this conversation");
			return;
		}
		if (typeof driver.compactSession === "function") {
			const targetDriverSessionId = targetConv.driverSessionId;
			if (!targetDriverSessionId) {
				this.emitNotice("info", "当前是空白新对话，无需压缩", "Current conversation is empty, no compaction needed");
				return;
			}
			const isTargetStillBound = () =>
				!this.disposed &&
				this.driver === driver &&
				this.conversations.get(targetConv.id) === targetConv &&
				targetConv.driverSessionId === targetDriverSessionId;
			const compactionToken = this.deliveryGate.beginCompaction(targetConv, "manual");
			sessionLog.info("compaction_start", { convId: targetConv.id, hasInstructions: Boolean(instructions?.trim()) });
			this.emitNotice("info", "正在压缩上下文，请稍候…", "Compacting conversation context...");
			try {
				if (driver.getSessionId?.() !== targetDriverSessionId && typeof driver.resumeSession === "function") {
					await driver.resumeSession(targetDriverSessionId).catch(() => {});
					if (!isTargetStillBound()) return;
				}
				const res = await driver.compactSession(instructions);
				if (!isTargetStillBound()) return;
				if (res?.ok) {
					const summaryBody = res.checkpointSummary || res.summary || "已完成上下文压缩";
					targetConv.messages.push({
						id: `cmp-${Date.now()}`,
						role: "compactionSummary",
						content: [{ type: "text", text: summaryBody }],
						summary: summaryBody,
						...(typeof res.tokensBefore === "number" ? { tokensBefore: res.tokensBefore } : {}),
						timestamp: Date.now(),
					});
					targetConv.updatedAt = Date.now();
					if (typeof res.tokensAfter === "number") {
						const win = targetConv.stats?.contextUsage?.contextWindow ?? this.resolveCurrentModelContextWindow();
						targetConv.stats = targetConv.stats ?? {
							tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							cost: 0,
							contextUsage: { tokens: null, contextWindow: win, percent: null },
						};
						targetConv.stats.contextUsage = {
							tokens: res.tokensAfter,
							contextWindow: win,
							percent: win > 0 ? Math.min(100, Math.round((res.tokensAfter / win) * 100)) : null,
						};
					}
					if (!targetConv.isEphemeral) this.store.saveConversation(targetCwd, targetConv);
					// 仅当用户仍停留在原会话时才刷新当前视图快照
					if (this.activeConvId === targetConv.id) this.flushSnapshot(true);
					sessionLog.info("compaction_end", {
						convId: targetConv.id,
						ok: true,
						tokensBefore: res.tokensBefore,
						tokensAfter: res.tokensAfter,
					});
					this.emitNotice(
						"info",
						`上下文压缩完成${res.summary ? `：${res.summary}` : ""}`,
						`Context compacted${res.summary ? `: ${res.summary}` : ""}`,
					);
				} else {
					sessionLog.warn("compaction_end", { convId: targetConv.id, ok: false, err: res?.error || "unknown" });
					console.warn(`[compactActiveConversation] failed: ${res?.error || "unknown"}`);
					this.emitNotice(
						"warning",
						res?.error || "当前会话暂无法压缩",
						res?.error || "Unable to compact current session",
					);
				}
			} catch (err) {
				sessionLog.warn("compaction_end", {
					convId: targetConv.id,
					ok: false,
					err: err instanceof Error ? err.message : String(err),
				});
				console.warn(`[compactActiveConversation] error:`, err);
				this.emitNotice(
					"error",
					`压缩失败：${err instanceof Error ? err.message : String(err)}`,
					`Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			} finally {
				this.deliveryGate.endCompaction(targetConv, compactionToken);
			}
			return;
		}
		// Compaction must happen inside the engine's own context; trimming UI messages would only hide
		// history while the CLI session keeps the full context.
		if (this.driver.handlesNativeSlashCommand?.("compact")) {
			const compactionToken = this.deliveryGate.beginCompaction(targetConv, "manual");
			try {
				await this.prompt(`/compact ${instructions ?? ""}`.trim(), undefined, undefined, targetConv, "", {
					ignoreCompaction: true,
				});
			} finally {
				this.deliveryGate.endCompaction(targetConv, compactionToken);
			}
			return;
		}
		this.emitNotice(
			"info",
			`${this.driver.name} 引擎不支持手动压缩，上下文由 CLI 自动管理`,
			`${this.driver.name} does not support manual compaction; the CLI manages its context automatically`,
		);
	}

	async reloadSessionResources(): Promise<void> {
		await this.collectUniversalSkills();
		if (this.modelAdmin) {
			await this.listModels();
		}
		await this.pushSlashCommands();
	}

	pushSettings(): void {
		pushSettingsImpl(this);
	}

	private mcpOpts() {
		return {
			agentDir: this.agentDir,
			cwd: this.cwd,
			dataDir: this.stateStore?.dataDir,
			send: (msg: ServerMessage) => this.send(msg),
			pushSettings: () => this.pushSettings(),
		};
	}

	private async saveMcpServerImpl(server: UiMcpServer, prevName?: string, prevScope?: McpScope): Promise<void> {
		await executeSessionMcpMutation({ ...this.mcpOpts(), action: { type: "save", server, prevName, prevScope } });
	}

	private async deleteMcpServerImpl(name: string, scope: McpScope, engine?: McpEngineId): Promise<void> {
		await executeSessionMcpMutation({ ...this.mcpOpts(), action: { type: "delete", name, scope, engine } });
	}

	private async toggleMcpServerImpl(
		name: string,
		scope: McpScope,
		enabled: boolean,
		engine?: McpEngineId,
	): Promise<void> {
		await executeSessionMcpMutation({
			...this.mcpOpts(),
			action: { type: "toggle", name, scope, enabled, engine },
		});
	}

	private async reloadMcpImpl(engine?: McpEngineId): Promise<void> {
		await executeSessionMcpMutation({ ...this.mcpOpts(), action: { type: "reload", engine } });
	}

	private async setSettingsImpl(partial: Record<string, unknown>): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveSettings(this.clientId, partial as Partial<ClientSettings>);
		}
		if (partial.billionContextEnabled !== undefined) {
			void syncBillionContextProxyState(Boolean(partial.billionContextEnabled)).catch(() => {});
		}
		this.pushSettings();
	}

	async checkUpdate(): Promise<void> {}

	private resolveDialogImpl(id: number, value: string | boolean | null): void {
		this.webUi.resolveDialog(id, value);
	}

	private handleTuiOverlayInputImpl(id: number, data: string): void {
		this.webUi.handleTuiOverlayInput(id, data);
	}

	private handleTuiOverlayResizeImpl(id: number, cols: number, rows: number): void {
		this.webUi.handleTuiOverlayResize(id, cols, rows);
	}

	private handleTuiOverlayCancelImpl(id: number): void {
		this.webUi.handleTuiOverlayCancel(id);
	}

	private presetHostCache: SettingsPresetHost | null = null;
	/**
	 * 预设读写全走 session-core 的 SettingsPresetHost（ARCH-02 域 Host），这里只保留 stateStore 可选性。
	 * 用 getter 惰性创建：测试假体（`Object.create(原型)`）不跑构造器，字段初始化不会执行。
	 */
	private get presetHost(): SettingsPresetHost {
		return (this.presetHostCache ??= new SettingsPresetHost({
			getSettings: () => this.stateStore?.getSettings(this.clientId) ?? {},
			saveSettings: (patch) => this.stateStore?.saveSettings(this.clientId, patch),
			getPresets: () => this.stateStore?.getPresets(this.clientId) ?? [],
			savePresets: (presets) => this.stateStore?.savePresets(this.clientId, presets),
			pushSettings: () => this.pushSettings(),
			emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
		}));
	}

	private async savePresetImpl(name: string, groups?: readonly string[]): Promise<void> {
		if (!this.stateStore) return;
		await this.presetHost.savePreset(name, groups);
	}

	private async applyPresetImpl(name: string): Promise<void> {
		if (!this.stateStore) return;
		await this.presetHost.applyPreset(name);
	}

	private async deletePresetImpl(name: string): Promise<void> {
		if (!this.stateStore) return;
		await this.presetHost.deletePreset(name);
	}

	spawnSubagent(
		prompt: string,
		type: string,
		cwd: string,
		templateName?: string,
		model?: string,
		parentId?: string,
		persist = false,
		title?: string,
		_thinking?: string,
		_notifyOnDone?: boolean | "manual",
	): Promise<{ convId: string }> {
		return spawnSubagentImpl(
			this,
			prompt,
			type,
			cwd,
			templateName,
			model,
			parentId,
			persist,
			title,
			_thinking,
			_notifyOnDone,
		);
	}

	getSubagentResult(convId: string): Promise<SubagentSnapshot> {
		return getSubagentResultImpl(this, convId);
	}

	stopSubagent(convId: string): Promise<void> {
		return stopSubagentImpl(this, convId);
	}

	waitSubagents(timeoutSeconds?: number, runIds?: string[], callerId?: string): Promise<SubagentSnapshot[]> {
		return waitSubagentsOpsImpl(this, timeoutSeconds, runIds, callerId);
	}

	listSubagents(scope: "all" | "subagent" | "persistent" = "all"): SubagentSnapshot[] {
		return listSubagentsOpsImpl(this, scope);
	}

	steerSubagent(convId: string, message: string): Promise<void> {
		return steerSubagentOpsImpl(this, convId, message);
	}

	handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void> {
		return handoffSubagentOpsImpl(this, fromRunId, toRunId, payload);
	}

	/** 保留 AgySessionAdapterHost 原型契约；实际回滚/重发路径由 history-ops 直接调用适配层 */
	private async retireSupersededAgyDriverSession(
		conv: UniversalConversation,
		oldDriverSessionId: string | undefined,
	): Promise<void> {
		return retireSupersededAgyDriverSession(this, conv, oldDriverSessionId);
	}

	setDriverSessionId(conv: UniversalConversation | null | undefined, sessionId: string | undefined): void {
		setDriverSessionId(this, conv, sessionId);
	}

	extractLastAssistantText(conv: UniversalConversation | null | undefined): string {
		return extractLastAssistantText(conv);
	}

	/**
	 * 提取最后一轮流式助手消息（排除 agy-wakeup-*）中最后一条原生 stepUsages 的 token 签名，
	 * 用于流式跨越定时唤醒或被中断时精确对齐 transcript 的 step_index 水位线。
	 */
	extractLastStreamingAssistantStepUsage(
		conv: UniversalConversation | null | undefined,
	): { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined {
		return extractLastStreamingAssistantStepUsage(conv);
	}

	/**
	 * 停止单个对话的 Antigravity transcript 文件监听与定时轮询
	 */
	stopAgyWatcher(convId: string): void {
		stopAgyWatcher(this, convId);
	}

	/**
	 * 停止当前会话内全部 Antigravity transcript 监听器
	 */
	private stopAllAgyWatchers(): void {
		stopAllAgyWatchers(this);
	}

	/**
	 * 比较两组 agy 重建消息是否存在实质变化（覆盖中间历史消息被改写的场景）
	 */
	hasAgyMessagesChanged(prevMsgs: UiMessage[], nextMsgs: UiMessage[]): boolean {
		return hasAgyMessagesChanged(prevMsgs, nextMsgs);
	}

	/**
	 * 增量同步 Antigravity 后台唤醒写入 transcript.jsonl 的后续助手消息；
	 * 对外部原生 agy-* 会话在非流式状态下直接以 transcript.jsonl 为唯一真值全量对齐，避免跨轮跳步丢消息
	 */
	syncAgyWakeupForConv(conv: UniversalConversation | null | undefined, cwd: string, force = false): boolean {
		return syncAgyWakeupForConv(this, conv, cwd, force);
	}

	/** 外部原生会话/transcript 同步导致活跃会话 lastModel 变化时，同步当前模型与思考强度 */
	onAgyExternalModelChanged(conv: UniversalConversation): void {
		onAgyExternalModelChanged(this, conv);
	}

	/** 根据会话消息明细全量重算 agy 会话累计 token 统计，修复重启或唤醒同步导致的增量漏计 */
	reconcileAgyStatsFromMessages(conv: UniversalConversation | null | undefined): boolean {
		return reconcileAgyStatsFromMessages(this, conv);
	}
	/** 应用原生 agy 外部旁观/后台唤醒推送的投影快照 */
	applyAgyNativeExternalSnapshot(
		cascadeId: string,
		snapshot: AgyProjectedSnapshot,
		sourceDriver?: { detachExternalSession?: (sessionId: string) => void },
	): void {
		applyAgyNativeExternalSnapshot(this, cascadeId, snapshot, sourceDriver);
	}
	/** 监听 Antigravity 对话对应的 transcript.jsonl，在后台唤醒产出新步骤时自动推入聊天区 */
	watchAgyTranscript(
		conv: UniversalConversation | null | undefined,
		cwd: string,
		opts?: { forceTranscriptFallback?: boolean },
	): void {
		watchAgyTranscript(this, conv, cwd, opts);
	}

	/** 同步原生引擎与外部旁观流推送的后台任务快照 */
	syncAgyBackgroundTasks(
		convId: string,
		tasks: Parameters<typeof syncAgyBackgroundTasks>[2],
		originCwd?: string,
	): void {
		syncAgyBackgroundTasks(this, convId, tasks, originCwd);
	}

	/** 外部原生会话交互已在终端侧处理或旁观结束时同步消框 */
	onAgyExternalInteractionResolved(convId: string, requestId: string, kind: "approval" | "question"): void {
		onAgyExternalInteractionResolved(this, convId, requestId, kind);
	}

	dispose(): void {
		this.disposed = true;
		this.deliveryGate.closeAll();
		this.unsubModelPricing?.();
		this.stopAllAgyWatchers();
		this.agyRollbackSyncSuppressed.clear();
		this.stopAgyBgPoll();
		clearTurnSteeringTimers(this.turn);
		for (const timer of this.deferredFollowUpTimers.values()) {
			clearTimeout(timer);
		}
		this.deferredFollowUpTimers.clear();
		const hadForegroundTurn = Boolean(this.turn || this.isStreaming);
		this.finalizeTurn(undefined, undefined, { aborted: true, stopReason: "aborted" });
		if (hadForegroundTurn) {
			try {
				void this.driver.abort();
			} catch {}
		}
		this.projectGeneration++;
		this.clearSnapshotTimer();
		// 仅本地 fallback 仓库随会话销毁；共享仓库的计划/标记态与定时器归服务层统一管理，
		// 避免发起端提前关闭页签导致其他端计划卡死不消
		if (this.ownsConvStateStore) this.convStateStore.dispose();
		for (const bgTurn of [...this.bgTurns.values()]) {
			clearTurnSteeringTimers(bgTurn);
			this.finalizeTurn(undefined, bgTurn, { aborted: true, stopReason: "aborted" });
			try {
				void bgTurn.driver.abort();
				void bgTurn.driver.dispose();
			} catch (err) {
				sessionLog.warn("driver_dispose_failed", { convId: bgTurn.conv.id, err });
			}
		}
		this.bgTurns.clear();
		this.markerOrigins.clear();
		for (const driver of this.subagentDrivers.values()) {
			try {
				void driver.abort();
				void driver.dispose();
			} catch (err) {
				sessionLog.warn("driver_dispose_failed", { err });
			}
		}
		this.subagentDrivers.clear();
		this.subagentWaitListeners.clear();
		this.filesHost.unwatchDir();
		this.approvalCoordinator.dispose();
		this.approvalConvIds.clear();
		this.modelAdmin.dispose();
		this.webUi.dispose();
		this.terminalMgr.killAll({ shutdown: true });
		// 标签页销毁（刷新/断连重连/切引擎）时，将空闲且存活的常驻 driver 归还全局闲置池，
		// 避免误杀 `agy-acp` 进程导致下次发消息冷启动重启与上下文回退。
		for (const [slotKey, drv] of this.driverSlots) {
			if (drv === this.driver) continue;
			const parked = parkIdleDriver(buildIdleDriverPoolKey(this.engine, slotKey), drv);
			if (!parked) {
				try {
					void drv.dispose();
				} catch (err) {
					sessionLog.warn("driver_dispose_failed", { slotKey, err });
				}
			}
		}
		this.onDisposed?.();
		this.driverSlots.clear();
		const activeSlotKey =
			this.activeDriverSlotKey || this.resolveDriverSlotKey(this.driver.getCwd(), this.currentModel);
		if (!parkIdleDriver(buildIdleDriverPoolKey(this.engine, activeSlotKey), this.driver)) {
			this.driver.dispose();
		}
	}
}
