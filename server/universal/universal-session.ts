import { startTurnTiming, finishTurnTiming } from "../turn-timing.js";
import { isUniversalMessagesLastTurnCompleted } from "../domains/restart-resume.js";
import { capEntries, isDefaultTitle, MAX_MARKER_ORIGINS } from "../domains/session-common.js";
import { SettingsPresetHost, SnapshotSchedulerHost } from "../domains/session-core/index.js";
import { getQuickAskAcpDriver } from "./drivers/agy-acp.js";
import { buildIdleDriverPoolKey, checkoutIdleDriver, parkIdleDriver } from "./driver-pool.js";
import { getEngineKeepCount } from "../domains/engine-idle-timeout.js";
import { resolveAgyGeminiRoute } from "../domains/agy-magpie-route.js";
// 直接从实现模块导入，避免经 barrel 反向回流形成 universal 运行时循环依赖。
import { stripAgyEnginePrefix } from "./drivers/agy.js";
import { normalizeAgySteerDelaySec } from "../client-state.js";
import {
	startTurnDiffCapture,
	recordToolPreEdit,
	isPotentialFileMutatingTool,
	scheduleLiveTurnDiff,
	finalizeTurnDiff,
	revertTurnFiles as revertTurnFilesSnapshot,
	type TurnDiffCaptureState,
} from "../domains/turn-diff.js";
import { upsertTurnDiff } from "../domains/turn-diff-store.js";
import { normalizeQuickAskSettings } from "../quick-ask-settings.js";
import { normalizeBotDraftSettings } from "../bot-draft-settings.js";
import { resolveQuickAskConversation, runQuickAskStatelessPrompt } from "../domains/quick-ask.js";
import { executeSessionMcpMutation, listAllEnginesMcpServers } from "../domains/engine-mcp-config.js";
import { buildEngineChromeSnapshot } from "../domains/engine-chrome.js";
import {
	applyUserPermissionMode,
	ENGINE_PLAN_MODE,
	restoreConversationPermissionMode,
	toggleEnginePlanMode,
} from "./permission-mode-state.js";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	openSync,
	readSync,
	closeSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
	type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveDataDir } from "../data-dir.js";
import type { DispatchSession, TerminalManagerLike } from "../engine-service.js";
import type {
	BgServer,
	ClientMessage,
	CommandDef,
	ConversationSummary,
	EngineId,
	McpEngineId,
	McpScope,
	ModelInfo,
	UiMcpServer,
	PlanState,
	PlanStep,
	PlanStepStatus,
	PromptAttachment,
	QuestionAnswer,
	ServerMessage,
	SessionSummary,
	SessionSearchResult,
	UiMessage,
	UiPendingQuestion,
	UiToolApproval,
	UiQuestion,
	UiState,
	UiSettingsState,
	UiContentBlock,
	UiTextBlock,
	UiModelConfigEntry,
	WorktreeInfo,
	SlashCommandInfo,
} from "../protocol.js";
import { isEngineId } from "../engine-catalog.js";
import { FilesService } from "../files-service.js";
import { uploadLimitBytes } from "../payload-limits.js";
import { TerminalManager, loadCommands, makePersistentTerminalTools, saveCommandsFile } from "../terminals.js";
import { createClientTerminalManager, pushTerminalHostSnapshot } from "../domains/terminal-host.js";
import { TERMINAL_TOOL_NAMES } from "../tool-manager.js";
import { ApprovalCoordinator } from "../domains/approval-coordinator.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BgTaskCoordinator } from "../domains/bg-tasks.js";
import {
	applyTokenBillingDelta,
	computeNormalizedContextUsage,
	matchesTurnReceipt,
	normalizeTurnUsage,
	reconcileHangingToolCallsOnTurnEnd,
	upsertStreamingToolCall,
} from "../domains/turn-normalizer.js";
import { ModelAdminService, resolveCatalogThinkingLevels, clampThinkingLevelToAvailable } from "../model-admin.js";
import { WebUIContext } from "../webui-context.js";
import type { BaseAgentDriver, AgentEventSink, AgentTurnMeta, DriverHookEvent } from "./driver-base.js";
import { insertHookEventIntoStream, type InvocationStreamAnchor } from "./hook-stream-anchor.js";
import {
	CLAUDE_CODE_MODELS,
	ClaudeCodeDriver,
	normalizeClaudeModelId,
	probeClaudeCode,
} from "./drivers/claude-code.js";
import { CodexDriver, probeCodex } from "./drivers/codex.js";
import { AGY_DEFAULT_MODELS, AgyDriver, probeAgy } from "./drivers/agy.js";
import {
	type AgySyncedConversation,
	type AgyUiMessage,
	applyAgyBackgroundTaskResults,
	buildAgyStatsFromMessages,
	collectAgyBackgroundTaskResults,
	collectAgyWakeupMessages,
	extractAgyWakeupSenderIds,
	findAgyTurnWatermark,
	findAgyConversationWorkspaces,
	findAgyTurnLiveUsage,
	findCodebuddyTurnUsage,
	getAgyTranscriptFingerprint,
	getAgyTranscriptPath,
	isAgyConversationWorking,
	isAgyOneShotTimerText,
	prefetchAgyBiliSamples,
	prefetchBiliCacheSamples,
	rebuildAgyConversationFromTranscript,
} from "./agy-session-sync.js";
import { computeConversationCostBreakdown, subscribeModelPricingChanges } from "../domains/model-pricing.js";
import {
	applyContextUsageUpdate as applyContextUsageUpdatePure,
	normalizeModelForDriver,
	recalculateStatsFromMessages as recalculateStatsFromMessagesPure,
	resolveConversationModelId as resolveConversationModelIdPure,
	resolveCurrentModelContextWindow as resolveCurrentModelContextWindowPure,
	formatMessageModelForEngine,
	resolveModelInfoById as resolveModelInfoByIdPure,
	type UniversalModelInfo,
} from "./universal-model-stats.js";
import { isBillionContextEnabled, syncBillionContextProxyState } from "../domains/billion-context-proxy.js";
import type { UniversalSessionStore } from "./session-store.js";
import type { UniversalConversation } from "./universal-types.js";
import {
	type ClientStateStore,
	normalizePathKey,
	normalizeUiLayout,
	type ClientSettings,
	settingsPresetToUi,
} from "../client-state.js";

import { buildRebuiltContext, clampThinkingLevelToSupported } from "./universal-context-rebuild.js";
import { externalizeUiMessageImages } from "./media-externalize.js";
import type { QuestionResult } from "../pending-question.js";
import {
	assertProviderEnabled,
	filterEnabledModels,
	getDisabledProviderIds,
	getModelThinkingLevelFromSettings,
	saveModelThinkingLevelToSettings,
} from "../model-resolver.js";
import { DEFAULT_UNIVERSAL_CAPABILITIES } from "../engine-capabilities.js";
import { unsupportedToolInfo } from "../tool-info.js";
import { conversationRowKind } from "../conversation-rows.js";
import { SandboxManager } from "../sandbox-service.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import {
	applyWorkspaceSandboxToSource,
	createWorkspaceSandbox,
	destroyWorkspaceSandbox,
	diffWorkspaceSandbox,
	persistWorkspaceSandbox,
	promoteWorkspaceSandbox,
	refreshHostWorktreeInfo,
	removeHostWorktree,
	resetWorkspaceSandbox,
	switchHostWorktree,
	type WorkspaceSandboxHost,
} from "../domains/workspace-sandbox.js";
import { buildRemovedProjectKeys, pickFallbackCwdAfterProjectRemoval } from "../domains/project-registry.js";
import { MarkerService } from "../marker-service.js";
import { SlashCommandsService, parseSlash } from "../slash-commands.js";
import { discoverDiskSkills, readSkillInstruction, type DiscoveredSkill } from "../skill-discovery.js";
import {
	buildUniversalUiSkills,
	discoverAgySkills,
	getAgySkillsDir,
	installEngineSkill,
	readLocalSkillInstruction,
	uninstallEngineSkill,
} from "../domains/engine-skill-config.js";
import { listEngineRules, readEngineRule, executeEngineRulesMutation } from "../domains/engine-rules-config.js";
import {
	scanAtMentions,
	createAttachmentUiMessages,
	formatPromptWithSkills,
	materializeUploads,
} from "../domains/attachments.js";
import { SessionDraftCache, emitSessionSearchResults, finalizeSessionSearchResults } from "../domains/session-meta.js";
import type { PluginCommandDef } from "../plugins.js";
import { scmCommitContext } from "../scm.js";
import {
	SCM_COMMITMSG_TIMEOUT_MS,
	buildCommitMsgInput,
	buildCommitMsgPrompt,
	sanitizeCommitMessage,
} from "../scm-commitmsg.js";

import { getAppVersion } from "../pkg-info.js";
import {
	createQueuedEntry,
	matchesQueuedEntryText,
	removeQueuedEntry,
	toQueuedPromptItems,
	type QueuedMessageEntry,
} from "../queue-utils.js";
import { formatQueuedPromptDisplay, splitQuotedPrompt } from "../text-quote.js";
import {
	SubagentTemplatesStore,
	DEFAULT_TEMPLATES,
	type SubagentTemplate,
	pickTemplatePrompt,
} from "../subagent-templates.js";
import {
	type SubagentToolHost,
	type SubagentSnapshot,
	type SubagentState,
	subagentTitle,
	isSubagentTerminal,
	computeWaitCapMs,
	makeSubagentTools,
	CONVERSATION_TOOL_NAME,
} from "../subagents.js";
import type { SettleWakeReason } from "../subagent-settle.js";
import {
	recordSubagentHandoff,
	formatSubagentHandoffMessage,
	type SubagentHandoffRecord,
} from "../subagent-handoff.js";
import type { DriverFactory } from "./universal-service.js";
import { pick, type ServerLang } from "../i18n.js";
import { fetchRemoteSkillMarket, fetchRemoteSkillContent, fetchRemoteMcpMarket } from "../market-service.js";
import {
	exportPresetVia,
	importPresetVia,
	importPresetFromUrlVia,
	pushPresetCatalogVia,
	sharePresetVia,
	type PresetSharePort,
} from "../preset-share.js";

/**
 * transcript 尾部窗口缓存：轮询后台任务状态时只读文件末尾若干 KB，并按 (mtime, size, 窗口大小) 命中缓存。
 * 背景：此前每次轮询都对每个会话整份 readFileSync（单份可达 1MB），多个会话叠加直接把主线程 CPU 打满，
 * 事件循环被阻塞导致切会话要等数秒。文件未变更时这里只做一次 stat，零读盘。
 */
const TRANSCRIPT_TAIL_CACHE_MAX = 8;
const transcriptTailCache = new Map<string, { mtimeMs: number; size: number; maxBytes: number; tail: string }>();

/**
 * universal 内部快照节流间隔：降低流式期间高频回调触发全量快照的压力。
 * 仅影响整包/增量快照调度，不改变 message_delta / tool_delta 的独立实时通道；
 * 其他引擎共用的 SNAPSHOT_INTERVAL_MS 单源保持不变。
 */
const UNIVERSAL_SNAPSHOT_INTERVAL_MS = 350;

export function readTranscriptTailCached(path: string, maxBytes: number): string {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(path);
	} catch {
		transcriptTailCache.delete(path);
		return "";
	}
	const hit = transcriptTailCache.get(path);
	if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.maxBytes === maxBytes) return hit.tail;
	const readLen = Math.min(st.size, maxBytes);
	const start = st.size - readLen;
	// 多读 1 字节：用于判断窗口起点是否正好落在行首（是则保留首行，否则丢弃残缺行）
	const readStart = start > 0 ? start - 1 : 0;
	const toRead = st.size - readStart;
	let text = "";
	if (toRead > 0) {
		let fd: number | null = null;
		try {
			fd = openSync(path, "r");
			const buf = Buffer.allocUnsafe(toRead);
			let filled = 0;
			while (filled < toRead) {
				const n = readSync(fd, buf, filled, toRead - filled, readStart + filled);
				if (n <= 0) break;
				filled += n;
			}
			text = buf.subarray(0, filled).toString("utf8");
		} catch {
			text = "";
		} finally {
			if (fd !== null) {
				try {
					closeSync(fd);
				} catch {}
			}
		}
		// 起点在行中：丢弃残缺首行；起点正好在行首：只丢弃用于判定的那个换行符
		if (start > 0) {
			const nl = text.indexOf("\n");
			text = nl >= 0 ? text.slice(nl + 1) : "";
		}
	}
	if (transcriptTailCache.size >= TRANSCRIPT_TAIL_CACHE_MAX) {
		const oldest = transcriptTailCache.keys().next().value;
		if (oldest !== undefined) transcriptTailCache.delete(oldest);
	}
	transcriptTailCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, maxBytes, tail: text });
	return text;
}

interface SteeringQueueItem {
	id: string;
	text: string;
	attachments?: PromptAttachment[];
	createdAt: number;
	committed: boolean;
	timer: NodeJS.Timeout | null;
}

export class UniversalSession implements DispatchSession {
	public cwd: string;
	private readonly clientId: string;
	private readonly sinks = new Set<(msg: ServerMessage) => void>();
	private readonly store: UniversalSessionStore;
	private readonly stateStore?: ClientStateStore;
	private driver: BaseAgentDriver;
	private readonly sandboxes: SandboxManager;
	private readonly markerSvc: MarkerService;
	private worktreeInfo: WorktreeInfo | null = null;
	private readonly dataDir: string;

	private readonly files: FilesService;
	private readonly terminals: TerminalManager;
	private readonly bg: BgTaskCoordinator;
	private readonly modelAdmin: ModelAdminService;
	private readonly agentDir: string;

	private readonly slash: SlashCommandsService;
	private readonly pluginCommandsProvider?: () => PluginCommandDef[];
	private readonly onQuit?: () => boolean;
	private readonly subagentTemplates: SubagentTemplatesStore;
	private skillsCache: DiscoveredSkill[] = [];
	private skillsCacheLoaded = false;

	private disposed = false;
	private rev = 1;
	private version = 1;
	private activeConvId: string;
	private conversations = new Map<string, UniversalConversation>();

	public isStreaming = false;
	private turnConvId: string | null = null;
	private turn: {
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
		/** 本轮是否调用过 update_steps（用于回合结束时清理跨轮僵尸任务看板） */
		planTouched?: boolean;
		/** 每轮模型调用（invocation）在 streamingMessage.content 中的首块锚点，用于滞后 Hook 原地归位 */
		invocationAnchors: InvocationStreamAnchor[];
		/** 当前是否正等待下一轮 invocation 的首块到达 */
		awaitingInvocationAnchor: boolean;
		/**
		 * agy 正文块已在流中时，新插入到该正文块之前的那块思考。
		 * 同一段思考的后续 delta 续写进它，避免每个 delta 各插一块把思考切碎；正文开始吐字即失效。
		 */
		pendingThinkingBlock: UiContentBlock | null;
	} | null = null;
	/** 跨项目切换时暂存的后台运行中轮次（key = normalizePathKey(cwd)），切回原项目时可无缝续上实时流 */
	// 后台运行中的会话轮次表（按 conv.id 索引），支持同项目多会话及跨项目切换时保活不中断
	private readonly bgTurns = new Map<string, NonNullable<UniversalSession["turn"]>>();
	/** 尚未开始对话（未落盘且无消息）的空白新建草稿会话 ID，首次发言后再正式落盘并加入会话目录 */
	private readonly unpersistedConvIds = new Set<string>();
	private pendingResumeConvId: string | null = null;
	private pendingModelRestoreConvId: string | null = null;
	/** 最近一次已对用户确认/提示的模型 ID（用于跨项目切会话时避免漏报或误报） */
	private lastAnnouncedModel: string | null = null;
	private projectGeneration = 0;
	private switchingProject = false;
	private abortPromise: Promise<void> | null = null;
	private markerOrigins = new Map<string, { conv: UniversalConversation; cwd: string }>();
	private streamingMessage: UiMessage | null = null;
	private streamingThinking = "";
	private streamingText = "";
	private deltaSeq = 0;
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
			getIntervalMs: () => UNIVERSAL_SNAPSHOT_INTERVAL_MS,
			checkDisposedOnFlush: true,
		}));
	}
	/** agy 后台任务轮询器（每会话唯一，2.5s；禁止每次 run_command 各起一个） */
	private agyBgPollTimer: NodeJS.Timeout | null = null;
	private agyBgPollTicks = 0;
	private agyBgPollLastCount = 0;
	private agyBgPollSeenActive = false;
	private emittedMessages: UiMessage[] | null = null;
	private emittedRev = 0;
	private emittedConvId: string | null = null;
	private convMutationSeq = 0;
	private emittedMutationSeq = 0;

	/** 标记已发消息存在原地修改（非末尾追加），下次 flushSnapshot 需强制全量 */
	private markMessagesMutated(schedule = false): void {
		this.convMutationSeq++;
		if (schedule) this.scheduleThrottledSnapshot();
	}
	private pendingToolResults: UiMessage[] = [];
	/** Engine permission requests awaiting a human answer, managed by ApprovalCoordinator. */
	private readonly approvalCoordinator = new ApprovalCoordinator<BaseAgentDriver | undefined>({
		getClientId: () => this.clientId,
		hasAttachedClients: () => this.sinks.size > 0,
		send: (msg) => this.send(msg),
		flushSnapshot: () => this.flushSnapshot(),
		emitNotice: (level, text, textEn) => this.emitNotice(level, text, textEn),
	});
	/** 引擎交互式提问挂起表（例如 ACP elicitation/create）：question id -> 请求上下文 */
	private readonly pendingQuestions = new Map<
		string,
		{ requestId: string; driver?: BaseAgentDriver; pending: UiPendingQuestion }
	>();
	private readonly sessionDrafts = new SessionDraftCache();
	private followUpQueues = new Map<string, QueuedMessageEntry[]>();
	/** 未满缓冲窗的 steer 在本轮提前结束转入 followUp 后，保留剩余撤回窗口的延迟发送定时器 */
	private deferredFollowUpTimers = new Map<string, ReturnType<typeof setTimeout>>();

	private clearDeferredFollowUpTimer(convId: string): void {
		const timer = this.deferredFollowUpTimers.get(convId);
		if (timer) {
			clearTimeout(timer);
			this.deferredFollowUpTimers.delete(convId);
		}
	}

	private getFollowUpQueue(convId: string): QueuedMessageEntry[] {
		return this.followUpQueues.get(convId) ?? [];
	}

	private pushFollowUpQueue(convId: string, entry: QueuedMessageEntry): void {
		const list = this.followUpQueues.get(convId);
		if (list) list.push(entry);
		else this.followUpQueues.set(convId, [entry]);
	}

	private unshiftFollowUpQueue(convId: string, entries: QueuedMessageEntry[]): void {
		if (entries.length === 0) return;
		const list = this.followUpQueues.get(convId);
		if (list) list.unshift(...entries);
		else this.followUpQueues.set(convId, [...entries]);
	}

	private shiftFollowUpQueue(convId: string): QueuedMessageEntry | undefined {
		const list = this.followUpQueues.get(convId);
		if (!list || list.length === 0) return undefined;
		const next = list.shift();
		if (list.length === 0) this.followUpQueues.delete(convId);
		return next;
	}

	private clearFollowUpQueue(convId: string): void {
		this.followUpQueues.delete(convId);
	}

	private readonly engine: string;
	private currentModel = "default";
	private thinkingLevel = "medium";
	private lang = "zh";
	private readonly modelsMap = new Map<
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
	private dynamicModelsLoaded = false;
	private unsubModelPricing?: () => void;
	private readonly agyWatchers = new Map<
		string,
		{
			conv: UniversalConversation;
			logPath: string;
			cwd: string;
			expiresAt: number;
			lastMtimeMs: number;
			lastSize: number;
			debounceTimer: NodeJS.Timeout | null;
			pollTimer: NodeJS.Timeout | null;
			watcher: FSWatcher | null;
		}
	>();
	/**
	 * 回滚后的一次性 transcript 同步抑制集合（仅内存态）。
	 * 回滚刚结束时 transcript.jsonl 的旧尾部仍在磁盘上，此时任何后台同步都会把刚回退的消息重新拉回来；
	 * 抑制持续到该会话下一轮收尾（新回合已用新尾部覆盖 transcript）为止。
	 */
	private readonly agyRollbackSyncSuppressed = new Set<string>();

	get isDisposed(): boolean {
		return this.disposed;
	}

	get currentCwd(): string {
		return this.cwd;
	}

	private readonly driverFactory?: DriverFactory;
	/** 按 `${cwdKey}::${routeKey}` 缓存同标签页内多目录/多路线（官方↔Magpie）的常驻空闲 driver 槽 */
	private driverSlots = new Map<string, BaseAgentDriver>();
	/** 当前前台 `this.driver` 所属的槽位键 */
	private activeDriverSlotKey = "";
	private readonly findStreamingPeer?: (cwd: string, convId: string) => UniversalSession | undefined;
	private readonly listPeerStreamingTurns?: () => Array<{ cwd: string; conv: UniversalConversation }>;
	private readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	private readonly broadcastPeerDelta?: (cwd: string, convId: string, msg: ServerMessage) => void;
	private readonly listPeerBgTasks?: () => BgServer[];
	private readonly listSiblingEngineBgTasks?: () => BgServer[];
	private readonly onBgTasksChanged?: () => void;
	private readonly onLocalConversations?: (conversations: ConversationSummary[]) => void;
	private readonly onDisposed?: () => void;
	private notifyingPeers = false;
	private readonly subagentDrivers = new Map<string, BaseAgentDriver>();
	private subagentHandoffs: SubagentHandoffRecord[] = [];
	/** 按会话隔离保存 update_steps 同步过来的 PlanState，供现有 PlanBoard 展示 */
	private convPlans = new Map<string, PlanState>();
	/** 引擎官方 plan 模式：按会话记住进入前的权限模式，供 `/plan off` 还原 */
	private planModePrevByConv = new Map<string, string>();

	/** 按会话隔离管理“全部 done 后延迟清空看板”的定时器，防止旧定时器误删新计划 */
	private convPlanClearTimers = new Map<string, NodeJS.Timeout>();
	/** 追踪 agy 运行中的后台任务，通过 BgServerTracker 暴露给现有 BgTasksModal */
	private agyBgTasks = new Map<string, BgServer>();
	private agyOneShotTimers = new Set<string>();
	/** 临时记录进行中 toolCall 的元数据，供 onToolEnd 识别 agy / Claude 后台任务 */
	private toolCallMeta = new Map<
		string,
		{
			name: string;
			summary?: string;
			command?: string;
			action?: string;
			taskId?: string;
			runInBackground?: boolean;
			description?: string;
			taskStopId?: string;
		}
	>();
	private readonly subagentWaitListeners = new Set<() => void>();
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
		pluginCommandsProvider?: () => PluginCommandDef[];
		onQuit?: () => boolean;
		findStreamingPeer?: (cwd: string, convId: string) => UniversalSession | undefined;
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
	}) {
		this.clientId = opts.clientId;
		this.cwd = opts.cwd;
		this.dataDir = opts.dataDir ?? (opts.stateStore as any)?.dataDir ?? "";
		this.agentDir = opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? "";
		this.engine = opts.engine ?? (opts.driver.id === "claude-code" ? "claude" : opts.driver.id);
		this.sinks.add(opts.send);
		this.store = opts.store;
		this.stateStore = opts.stateStore;
		this.driver = opts.driver;
		this.bindDriverListeners(this.driver);
		restoreConversationPermissionMode(this.permModeCtx());
		this.driverFactory = opts.driverFactory;
		this.findStreamingPeer = opts.findStreamingPeer;
		this.listPeerStreamingTurns = opts.listPeerStreamingTurns;
		this.notifyPeerViewers = opts.notifyPeerViewers;
		this.broadcastPeerDelta = opts.broadcastPeerDelta;
		this.listPeerBgTasks = opts.listPeerBgTasks;
		this.listSiblingEngineBgTasks = opts.listSiblingEngineBgTasks;
		this.onBgTasksChanged = opts.onBgTasksChanged;
		this.onLocalConversations = opts.onLocalConversations;
		this.onDisposed = opts.onDisposed;
		this.pluginCommandsProvider = opts.pluginCommandsProvider;
		this.onQuit = opts.onQuit;
		this.sandboxes = new SandboxManager(this.dataDir);
		assertEngineWorkspaceSupported(this.sandboxes, this.cwd, this.engine);
		void this.refreshWorktreeInfo();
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
				return this.subagentToSnapshot(conv);
			},
			listSubagents: (scope?: "all" | "subagent" | "persistent") => this.listSubagents(scope),
			steerSubagent: async (convId: string, message: string) => {
				await this.steerSubagent(convId, message);
				return { state: "queued" as const };
			},
			waitForSubagentSettle: (ids, opts) => this.waitForSubagentChange(ids, opts),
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
			},
			lang: () => this.getLang() as any,
		});
		if (opts.driver.id === "claude-code") {
			this.currentModel = "default";
			this.seedDefaultClaudeModels();
		} else if (opts.driver.id === "codex") {
			this.currentModel = "default";
			this.thinkingLevel = "medium";
		} else if (opts.driver.id === "agy" || opts.driver.id === "agy-acp") {
			this.currentModel = "default";
			this.thinkingLevel = "off";
			for (const d of AGY_DEFAULT_MODELS) {
				const canonicalId = `${this.driver.id}/${d.id}`;
				const entry = { id: d.id, name: d.name, provider: this.driver.id, vision: false };
				this.modelsMap.set(canonicalId, entry);
				this.modelsMap.set(d.id, entry);
			}
		} else if (opts.driver.id === "dsh") {
			this.currentModel = "deepseek/deepseek-v4-flash";
			this.thinkingLevel = "high";
			this.seedDefaultDshModels();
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

		this.files = new FilesService({
			emit: (msg) => this.send(msg),
			isDisposed: () => this.disposed,
			getCwd: () => this.cwd,
			getActiveCwd: () => this.cwd,
			getUploadMaxBytes: () => uploadLimitBytes(this.stateStore?.getSettings(this.clientId) ?? {}, "workspace"),
		});

		this.terminals = createClientTerminalManager({
			emit: (msg) => this.send(msg),
			onPushTerminals: () =>
				this.send({
					type: "terminal_list",
					conversationId: this.activeConvId,
					terminals: this.terminals.list(),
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

		const existing = this.store.listConversations(this.cwd);
		if (existing.length > 0) {
			for (const conv of existing) {
				this.conversations.set(conv.id, conv);
			}
			let targetConv = opts.initialConvId ? existing.find((c) => c.id === opts.initialConvId) : undefined;
			if (!targetConv && opts.initialConvId) {
				const loaded = this.store.loadConversation(this.cwd, opts.initialConvId);
				if (loaded) {
					this.conversations.set(loaded.id, loaded);
					targetConv = loaded;
				}
			}
			targetConv ??= existing[0];
			this.activeConvId = targetConv.id;
			// 服务重启或新连接加载已有会话时，优先恢复该会话上次使用的模型（currentModel 在首个 await 前同步赋值，无需额外异步补发快照）
			void this.restoreConversationModel(targetConv, { silent: true }).catch(() => {});
		} else {
			const initialConv = this.createEmptyConversation("新对话");
			this.activeConvId = initialConv.id;
			this.conversations.set(initialConv.id, initialConv);
			// 空白初始对话延迟到首次发言再落盘，避免未对话就在会话目录中留下空条目
			this.unpersistedConvIds.add(initialConv.id);
		}
		this.rememberEngineSession();

		// 项目登记由服务层负责：只有真的从历史恢复到别的目录、或用户主动切目录（setCwd）时才 remember，
		// 这里不再无条件登记启动 cwd，避免「从没打开过的默认目录」出现在左栏项目列表。
		if (
			(this.driver.id === "agy" || this.driver.id === "agy-acp") &&
			this.activeConv?.driverSessionId &&
			!this.activeConv.isEphemeral
		) {
			this.syncAgyWakeupForConv(this.activeConv, this.cwd);
			this.watchAgyTranscript(this.activeConv, this.cwd);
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

		if (this.driver instanceof AgyDriver) {
			void probeAgy().then((probe) => {
				if (!probe.installed && !this.disposed) {
					this.emitNotice(
						"warning",
						"未检测到 Antigravity CLI (agy)。请先安装 agy 并完成登录。",
						"Antigravity CLI (agy) not found; please install agy and log in.",
					);
				}
			});
		}
	}

	private seedDefaultClaudeModels(): void {
		for (const d of CLAUDE_CODE_MODELS) {
			const canonicalId = `${this.driver.id}/${d.id}`;
			const entry = { id: d.id, name: d.name, provider: this.driver.id, vision: true };
			this.modelsMap.set(canonicalId, entry);
			this.modelsMap.set(d.id, entry);
		}
	}

	private seedDefaultDshModels(): void {
		const defaults = [
			{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", vision: false },
			{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", vision: false },
			{ id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision (exp)", vision: true },
		];
		for (const d of defaults) {
			const canonicalId = `deepseek/${d.id}`;
			const entry = { id: d.id, name: d.name, provider: "deepseek", vision: d.vision };
			this.modelsMap.set(canonicalId, entry);
			this.modelsMap.set(d.id, entry);
		}
	}

	/** 将内存 currentModel 与底层 driver.setModel 收口到唯一同步出口，避免前后端模型状态分裂 */
	private async applyCurrentModel(modelId: string, driver: BaseAgentDriver = this.driver): Promise<void> {
		if (!modelId) return;
		if (driver === this.driver) {
			this.currentModel = modelId;
		}
		if (driver.setModel) {
			await driver.setModel(modelId).catch(() => {});
		}
	}

	/** 将内存 thinkingLevel 与底层 driver.setThinkingLevel 收口到唯一同步出口，避免前后端思考强度分裂 */
	private applyCurrentThinking(level: string, driver: BaseAgentDriver = this.driver): void {
		if (!level) return;
		if (driver === this.driver) {
			this.thinkingLevel = level;
		}
		if (typeof driver.setThinkingLevel === "function") {
			driver.setThinkingLevel(level);
		}
	}

	/** 提取指定会话最后一次使用的模型 ID（优先 conv.lastModel，缺省时回溯最后一条 assistant 消息） */
	private resolveConversationModelId(conv: UniversalConversation | null | undefined): string {
		return resolveConversationModelIdPure(conv);
	}

	/** 将模型 ID 归一化为当前 driver 的规范标识（实现见 universal-model-stats） */
	private normalizeModelForCurrentDriver(rawModel: string): string {
		return normalizeModelForDriver(rawModel, this.driver.id, this.modelsMap, normalizeClaudeModelId);
	}

	/** 获取当前项目/引擎的默认模型（用于空白新对话回退，避免沿用上一个浏览过的旧会话模型） */
	private resolveProjectDefaultModel(): string {
		const saved =
			this.stateStore?.getProjectModel(this.clientId, this.cwd, this.engine) ??
			this.stateStore?.getDefaultModel(this.engine);
		if (saved && saved.trim()) {
			return this.normalizeModelForCurrentDriver(saved);
		}
		if (this.driver.id === "dsh") return "deepseek/deepseek-v4-flash";
		return "default";
	}

	/** 获取全局按引擎记忆的「上次新建会话模型」，未记录时回退到项目/全局默认模型 */
	private resolveNewChatModel(): string {
		const saved = this.stateStore?.getNewChatModel(this.engine);
		if (saved && saved.trim()) {
			return this.normalizeModelForCurrentDriver(saved);
		}
		return this.resolveProjectDefaultModel();
	}

	private resolveModelInfoById(modelId: string): UniversalModelInfo {
		return resolveModelInfoByIdPure(
			modelId,
			(rawModel) => this.normalizeModelForCurrentDriver(rawModel),
			this.modelsMap,
			this.driver.id,
		);
	}

	private resolveCurrentModelInfo(): UniversalModelInfo {
		return this.resolveModelInfoById(this.currentModel);
	}

	/**
	 * 流式期间收到上下文占用更新时立即写入会话 stats
	 */
	private applyContextUsageUpdate(
		conv: UniversalConversation,
		usage: { contextTokens?: number; contextWindow?: number },
		fallbackWin?: number,
	): void {
		applyContextUsageUpdatePure(conv, usage, fallbackWin, () => this.resolveCurrentModelContextWindow());
	}

	/**
	 * 截断、回滚或分叉消息列表后，按剩余消息重算会话累计 token、费用与上下文占用，防止残留已回退轮次的旧统计
	 */
	private recalculateStatsFromMessages(conv: UniversalConversation): void {
		recalculateStatsFromMessagesPure(conv, this.resolveCurrentModelContextWindow());
	}

	private resolveCurrentModelContextWindow(): number {
		return resolveCurrentModelContextWindowPure(this.agentDir, this.currentModel, this.driver);
	}

	private get activeConv(): UniversalConversation {
		let conv = this.conversations.get(this.activeConvId);
		if (!conv) {
			conv = this.createEmptyConversation("新对话");
			this.activeConvId = conv.id;
			this.conversations.set(conv.id, conv);
			this.unpersistedConvIds.add(conv.id);
		}
		return conv;
	}

	/** 清理非当前激活且尚未发送过消息的空白草稿会话，避免在内存中残留 */
	private pruneUnstartedDrafts(keepConvId?: string): void {
		for (const id of [...this.unpersistedConvIds]) {
			if (id === keepConvId) continue;
			const c = this.conversations.get(id);
			if (!c || (c.messages.length === 0 && !this.isConvStreaming(id))) {
				this.conversations.delete(id);
				this.unpersistedConvIds.delete(id);
			}
		}
	}

	private createEmptyConversation(title: string, ephemeral = false): UniversalConversation {
		const now = Date.now();
		return {
			id: `uconv-${now}-${randomUUID().slice(0, 8)}`,
			title,
			engine: this.engine,
			createdAt: now,
			updatedAt: now,
			messages: [],
			isEphemeral: Boolean(ephemeral),
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: this.resolveCurrentModelContextWindow(), percent: null },
			},
		};
	}

	attachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.add(send);
		this.pushClaudePermission();
		this.pushSettings();
		void this.pushSlashCommands();
		void this.listCommands();
		const defModel = this.stateStore?.getDefaultModel(this.engine);
		if (defModel) {
			send({ type: "default_model", modelId: defModel });
		}
		pushTerminalHostSnapshot({
			emit: (msg) => this.send(msg),
			conversationId: this.activeConvId,
			userTerminals: this.terminals,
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

	private rememberEngineSession(convOverride?: UniversalConversation): void {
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

	private send(msg: ServerMessage): void {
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
			this.send({ ...msg, seq: ++this.deltaSeq });
			return;
		}
		if (msg.type === "tool_delta") {
			this.send({ ...msg, seq: ++this.deltaSeq });
			return;
		}
		this.send(msg);
	}

	/** 当本端正在对 convId 进行本地流式生成时，向其他协同查看端提供实时内存视图 */
	public getLiveTurnSnapshotForPeer(convId: string): {
		messages: UiMessage[];
		streamingMessage: UiMessage | null;
		turnTiming: UniversalConversation["turnTiming"] | null;
		turnDiffs: UniversalConversation["turnDiffs"];
		queue: UiState["queue"];
		pendingQuestion: UiPendingQuestion | null;
		model: string;
	} | null {
		const activeTurn =
			this.isStreaming && this.turn && this.turnConvId === convId ? this.turn : (this.bgTurns.get(convId) ?? null);
		if (!activeTurn) return null;
		const conv = activeTurn.conv;
		return {
			messages:
				activeTurn.pendingToolResults.length > 0 ? [...conv.messages, ...activeTurn.pendingToolResults] : conv.messages,
			streamingMessage: activeTurn.streamingMessage,
			turnTiming: conv.turnTiming ?? null,
			turnDiffs: conv.turnDiffs ?? [],
			pendingQuestion: this.getPendingQuestionForConv(convId),
			model: activeTurn.model,
			queue: {
				steering: activeTurn.steeringQueue.map((q) => formatQueuedPromptDisplay(q.text, q.attachments)),
				followUp: this.getFollowUpQueue(convId).map((q) => formatQueuedPromptDisplay(q.text, q.attachments)),
				entries: {
					steering: activeTurn.steeringQueue.map((q) => ({
						id: q.id,
						text: q.text,
						attachments: q.attachments,
						createdAt: q.createdAt,
						committed: q.committed,
					})),
					followUp: toQueuedPromptItems(this.getFollowUpQueue(convId)),
				},
			},
		};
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
		const activeTurn =
			this.isStreaming && this.turn && this.turnConvId === convId ? this.turn : (this.bgTurns.get(convId) ?? null);
		if (!activeTurn) return false;
		this.appendCustomMessageToConv(activeTurn.conv, activeTurn.cwd, msg);
		return true;
	}

	/** 接收正在运行同一会话的宿主端发来的实时状态或完成态内存同步 */
	public acceptPeerConversationUpdate(
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	): void {
		if (this.disposed || !convId || this.isConvStreamingLocal(convId)) return;
		if (normalizePathKey(this.cwd) !== normalizePathKey(cwd)) {
			// 跨目录对端开始/结束流式时，仅刷新左侧运行中会话徽章，不污染当前目录会话缓存
			if (opts?.refreshSessions && this.sinks.size > 0) {
				void this.refreshSessions();
			}
			return;
		}
		if (opts?.conv) {
			try {
				const cloned = structuredClone(opts.conv);
				this.conversations.set(convId, cloned);
				if (cloned.driverSessionId) {
					this.driver.invalidateSession?.(cloned.driverSessionId);
				}
			} catch {}
		}
		if (this.sinks.size > 0) {
			if (this.activeConvId === convId) {
				this.scheduleThrottledSnapshot();
			}
			if (opts?.refreshSessions) {
				void this.refreshSessions();
			}
		}
	}

	private clearSnapshotTimer(): void {
		this.snapshotScheduler.cancel();
	}

	flushSnapshot(forceFull = false): void {
		this.snapshotScheduler.flush(forceFull);
	}

	/** 真正产出一次快照（销毁拦截与定时器撤销由 SnapshotSchedulerHost 负责）。 */
	private emitSnapshotNow(forceFull = false): void {
		const baseRev = this.emittedRev;
		const rev = ++this.rev;
		this.version++;

		const conv = this.activeConv;
		const localStreaming = (!this.turnConvId || this.turnConvId === conv.id) && this.isStreaming;
		const peerOwner = !localStreaming ? this.findStreamingPeer?.(this.cwd, conv.id) : undefined;
		const peerLive = peerOwner?.getLiveTurnSnapshotForPeer(conv.id) ?? null;
		const viewingOtherDuringBgTurn = Boolean(this.isStreaming && this.turnConvId && this.turnConvId !== conv.id);
		const convModelId = this.resolveConversationModelId(conv);
		const viewedModelId = peerLive?.model
			? peerLive.model
			: viewingOtherDuringBgTurn
				? convModelId || (conv.messages.length === 0 ? this.resolveNewChatModel() : this.resolveProjectDefaultModel())
				: this.currentModel;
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
		const curMessages = externalizeUiMessageImages(
			peerLive
				? [...peerLive.messages]
				: this.turnConvId === conv.id && this.pendingToolResults.length > 0
					? [...conv.messages, ...this.pendingToolResults]
					: [...conv.messages],
		);
		const convTurn = this.turn && this.turnConvId === conv.id ? this.turn : (this.bgTurns.get(conv.id) ?? null);
		const convFollowUp = this.getFollowUpQueue(conv.id);
		const liveTurnTiming = peerLive ? peerLive.turnTiming : (conv.turnTiming ?? null);
		const activeLiveUsage =
			(localStreaming || Boolean(peerLive)) && liveTurnTiming && liveTurnTiming.finishedAt === undefined
				? liveTurnTiming.turnUsage
				: undefined;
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
							usage: { inputTokens: liveIn, outputTokens: liveOut, cacheReadTokens: liveCr, cacheWriteTokens: liveCw },
						},
					],
					stats: { ...convStats, tokens: effectiveTokens },
				}
			: conv;
		const costInfo = computeConversationCostBreakdown(pricingConv, this.currentModel, this.driver?.id);
		const lightState: Omit<UiState, "messages" | "rev"> & { rev: number } = {
			clientId: this.clientId,
			sharedConversation: peerOwner && peerLive ? { owner: peerOwner.clientId, conversationId: conv.id } : null,
			cwd: this.cwd,
			sessionId: conv.id,
			sessionFile: conv.id,
			conversationId: conv.id,
			rev,
			streamingMessage: peerLive
				? peerLive.streamingMessage
				: !this.turnConvId || this.turnConvId === conv.id
					? this.streamingMessage
					: null,
			isStreaming: Boolean(peerLive) || localStreaming,
			...(conv.externalWorking ? { externalWorking: true } : {}),
			turnTiming: peerLive ? peerLive.turnTiming : (conv.turnTiming ?? null),
			turnDiffs: peerLive ? (peerLive.turnDiffs ?? []) : (conv.turnDiffs ?? []),
			pendingQuestion: peerLive ? (peerLive.pendingQuestion ?? null) : this.getPendingQuestionForConv(conv.id),
			// 与原生 pi 引擎一致：把挂起审批写进快照，前端 snapshot 分支才能在其后重新收到弹窗
			pendingApproval: this.getPendingApprovalForConv(conv.id),
			pendingApprovals: this.getPendingApprovalsForConv(conv.id),
			isEphemeral: Boolean(conv.isEphemeral),
			draft: this.sessionDrafts.get(conv.id) ?? null,
			model: { id: curModel.id, name: curModel.name, provider: curModel.provider, vision: curModel.vision },
			thinkingLevel: this.thinkingLevel,
			availableThinkingLevels: this.getAvailableThinkingLevels(this.currentModel),
			queue: peerLive
				? peerLive.queue
				: {
						steering: (convTurn?.steeringQueue ?? []).map((q) => formatQueuedPromptDisplay(q.text, q.attachments)),
						followUp: convFollowUp.map((q) => formatQueuedPromptDisplay(q.text, q.attachments)),
						entries: {
							steering: (convTurn?.steeringQueue ?? []).map((q) => ({
								id: q.id,
								text: q.text,
								attachments: q.attachments,
								createdAt: q.createdAt,
								committed: q.committed,
							})),
							followUp: toQueuedPromptItems(convFollowUp),
						},
					},
			tools: [],
			version: this.version,
			engineCapabilities: this.driver.getEngineCapabilities?.() ?? DEFAULT_UNIVERSAL_CAPABILITIES,
			sandbox: this.sandboxes.getByCwd(this.cwd) ?? null,
			worktree: this.worktreeInfo,
			workspaceRoots: this.stateStore?.getWorkspaceRoots(this.clientId, this.cwd) ?? [],
			actionSuggestions: this.markerSvc.getActionSuggestions(conv.id) ?? null,
			plan: this.convPlans.get(conv.id) ?? null,
			subagentHandoffs: this.subagentHandoffs.length > 0 ? [...this.subagentHandoffs] : undefined,
			piConfigured: true,
			piAgentInstalled: true,
			stats: {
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
			},
		};

		const prev = this.emittedMessages;
		const incremental =
			!forceFull &&
			!peerLive &&
			this.emittedMutationSeq === this.convMutationSeq &&
			this.emittedConvId === conv.id &&
			prev !== null &&
			baseRev > 0 &&
			prev.length <= curMessages.length &&
			prev.every((m, i) => m === curMessages[i]);
		this.emittedMutationSeq = this.convMutationSeq;
		this.emittedConvId = conv.id;
		this.emittedMessages = curMessages;
		this.emittedRev = rev;
		if (incremental && prev) {
			this.send({
				type: "snapshot_delta",
				conversationId: conv.id,
				rev,
				baseRev,
				appended: curMessages.slice(prev.length),
				state: lightState,
			});
		} else {
			const claudeModes = this.driver.permissionModeOptions?.();
			this.send({
				type: "snapshot",
				state: { ...lightState, messages: curMessages },
				engineChrome: buildEngineChromeSnapshot({
					goalModeEnabled: false,
					claudePermission:
						claudeModes && claudeModes.length > 0
							? { modes: claudeModes, current: this.driver.currentPermissionMode?.() ?? "" }
							: null,
				}),
			});
		}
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

	private scheduleThrottledSnapshot(): void {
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
		},
	): Promise<void> {
		const clientTurnId = typeof targetConvOrTurnId === "string" ? targetConvOrTurnId : opts?.clientTurnId;
		const targetConv = typeof targetConvOrTurnId === "string" ? this.activeConv : targetConvOrTurnId;
		const effectiveCwd = opts?.cwd || this.cwd;
		const isBgStart = Boolean(opts?.background && this.driverFactory);
		const requeueIfSkipped = () => {
			if (!opts?.requeueEntry || this.disposed) return;
			this.unshiftFollowUpQueue(targetConv.id, [opts.requeueEntry]);
			if (this.activeConvId === targetConv.id) {
				this.flushSnapshot(true);
			} else {
				this.notifyPeerViewers?.(effectiveCwd, targetConv.id);
			}
		};
		assertEngineWorkspaceSupported(this.sandboxes, effectiveCwd, this.engine);
		if (this.disposed) return;
		this.clearDeferredFollowUpTimer(targetConv.id);
		if (!isBgStart && (this.switchingProject || this.abortPromise)) {
			requeueIfSkipped();
			return;
		}
		const generation = this.projectGeneration;
		// 纯只读本地查询斜杠命令不修改对话流，流式生成期间也直接执行而不中断正在输出的回合
		const preSlash = parseSlash(text);
		if (
			preSlash &&
			new Set(["usage", "help", "?", "", "copy", "resume"]).has(preSlash.name) &&
			!this.driver.handlesNativeSlashCommand?.(preSlash.name)
		) {
			const handled = await this.slash.exec(preSlash.name, preSlash.args);
			if (handled) return;
		}
		// 流式期间也先展开本地 skill: 指令，避免原始 /skill:xxx 文本被直接当作 steer 注入底层引擎
		if (preSlash && preSlash.name.startsWith("skill:")) {
			const skillName = preSlash.name.slice(6);
			const skills = await this.collectUniversalSkills();
			if (this.disposed) return;
			const found = skills.find(
				(s) =>
					s.name.toLowerCase() === skillName.toLowerCase() ||
					`skill:${s.name}`.toLowerCase() === preSlash.name.toLowerCase(),
			);
			if (found) {
				const instruction = readSkillInstruction(found.filePath);
				text = instruction
					? `[Skill: ${found.name}]\n${instruction}\n\n[User Prompt]\n${preSlash.args || "执行此技能"}`
					: preSlash.args || text;
			}
		}
		// /subagent 派发独立子代理会话，流式期间也直接执行而不误走 steer 注入
		if (preSlash && (preSlash.name === "subagent" || preSlash.name.startsWith("subagent:"))) {
			const type = preSlash.name.startsWith("subagent:") ? preSlash.name.slice(9) : "general";
			const subPrompt = preSlash.args.trim();
			if (!subPrompt) {
				this.emitNotice(
					"warning",
					"请提供子代理的任务指令，如 /subagent 探索当前代码库",
					"Please provide a prompt for the subagent, e.g. /subagent explore code repository",
				);
				return;
			}
			try {
				const { convId } = await this.spawnSubagent(subPrompt, type, this.cwd);
				const dispatchNow = Date.now();
				const dispatchConv = targetConv;
				if (dispatchConv) {
					dispatchConv.messages.push({
						id: `u-${dispatchNow}-${randomUUID().slice(0, 6)}`,
						role: "user",
						content: [{ type: "text", text }],
						timestamp: dispatchNow,
					});
					dispatchConv.updatedAt = dispatchNow;
					const wasUnpersisted = this.unpersistedConvIds.delete(dispatchConv.id);
					if (!dispatchConv.isEphemeral) {
						await this.store.saveConversation(this.cwd, dispatchConv);
					}
					if (wasUnpersisted) {
						void this.refreshSessions();
					}
					this.flushSnapshot();
				}
				this.emitNotice(
					"info",
					`已派发子代理（ID: ${convId.slice(0, 8)}），可在左侧对话列表查看其流式进展`,
					`Spawned subagent (${convId.slice(0, 8)}). Track its progress in the left conversation list`,
				);
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				this.emitNotice("error", `派发子代理失败: ${msg}`, `Failed to spawn subagent: ${msg}`);
			}
			return;
		}
		if (!this.isConvStreamingLocal(targetConv.id)) {
			const peerOwner = this.findStreamingPeer?.(this.cwd, targetConv.id);
			if (peerOwner) {
				this.sessionDrafts.delete(targetConv.id);
				const result = await peerOwner.promptFromPeer(targetConv.id, text, attachments, _queue);
				if (result === "queued") {
					this.emitNotice(
						"info",
						"已加入排队，将在当前回复生成完成后自动发送",
						"Queued — will send after current response settles",
					);
				} else if (result === "abort_and_prompt") {
					this.emitNotice(
						"info",
						"正在插队，中断当前生成并提交新问题...",
						"Steering: aborting current turn and submitting prompt...",
					);
				}
				this.flushSnapshot(true);
				return;
			}
		}
		if (!isBgStart && this.bgTurns.has(targetConv.id) && this.driverFactory) {
			if (this.isStreaming && this.turn && this.turnConvId !== targetConv.id) {
				this.detachForegroundTurnToBg(this.cwd, false);
			}
			this.attachBgTurnToForeground(targetConv.id);
		}
		if (!isBgStart && this.isStreaming) {
			if (this.turnConvId && this.turnConvId !== targetConv.id && this.driverFactory) {
				// 切到同项目其他会话发送消息时，将原正在生成的会话挂入后台继续跑，不中断原会话
				this.detachForegroundTurnToBg(this.cwd);
			} else {
				const steerSettingOn = this.stateStore?.getSettingsSnapshot(this.clientId)?.agySteerOnSend ?? true;
				// 保守引擎（如 codebuddy-acp）通过驱动能力声明"默认排队"，不依赖 agy 专属设置项名，也不硬编码引擎名
				const steerAsQueueByCapability = this.driver?.capabilities?.steerAsQueue === true;
				const forceFollowUp =
					_queue === true ||
					((this.engine === "agy-acp" || this.engine === "agy-quick") && !steerSettingOn) ||
					steerAsQueueByCapability;
				if (forceFollowUp) {
					this.sessionDrafts.delete(targetConv.id);
					const entry = createQueuedEntry(text, { attachments });
					this.pushFollowUpQueue(targetConv.id, entry);
					this.flushSnapshot(true);
					this.emitNotice(
						"info",
						"已加入排队，将在当前回复生成完成后自动发送",
						"Queued — will send after current response settles",
					);
					return;
				}
				const steerCrossRoute =
					this.turn &&
					this.resolveDriverSlotKey(this.turn.cwd, this.turn.model) !==
						this.resolveDriverSlotKey(effectiveCwd, targetConv.lastModel || this.currentModel);
				if (this.turn && typeof this.driver.steerTurn === "function" && !steerCrossRoute) {
					this.sessionDrafts.delete(targetConv.id);
					const activeTurn = this.turn;
					const base = createQueuedEntry(text, { attachments });
					const delayMs = Math.round(
						normalizeAgySteerDelaySec(this.stateStore?.getSettingsSnapshot(this.clientId)?.agySteerDelaySec) * 1000,
					);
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
					return;
				}
				this.emitNotice(
					"info",
					"正在插队，中断当前生成并提交新问题...",
					"Steering: aborting current turn and submitting prompt...",
				);
				await this.abort();
			}
		}

		const slash = parseSlash(text);
		if (slash) {
			// Native CLI commands (e.g. Claude Code's /compact, /init, skills) go to the engine verbatim.
			if (!this.driver.handlesNativeSlashCommand?.(slash.name)) {
				const handled = await this.slash.exec(slash.name, slash.args);
				if (handled) return;
			}
		}

		if (this.disposed) return;
		if (!isBgStart) {
			if (this.switchingProject || this.abortPromise || generation !== this.projectGeneration) {
				requeueIfSkipped();
				return;
			}
			if (this.activeConv !== targetConv) {
				requeueIfSkipped();
				return;
			}
			if (this.pendingModelRestoreConvId === targetConv.id) {
				this.pendingModelRestoreConvId = null;
				await this.restoreConversationModel(targetConv);
				if (
					this.switchingProject ||
					this.disposed ||
					this.abortPromise ||
					generation !== this.projectGeneration ||
					this.activeConv !== targetConv
				) {
					requeueIfSkipped();
					return;
				}
			}
		}
		if (this.pendingResumeConvId === targetConv.id) {
			this.pendingResumeConvId = null;
		}
		if (
			(this.driver.id === "agy" || this.driver.id === "agy-acp") &&
			targetConv.driverSessionId &&
			!targetConv.isEphemeral
		) {
			this.syncAgyWakeupForConv(targetConv, effectiveCwd);
		}
		// 真的发消息才算「项目最近对话」：左栏项目排序只认这个，浏览/切换不刷新
		if (!isBgStart) {
			if (typeof this.stateStore?.remember === "function") this.stateStore.remember(this.clientId, this.cwd);
			void this.pushProjects().catch(() => {});
			this.isStreaming = true;
		}
		const conv = targetConv;
		// 启动新回合时强制重置 turnTiming，避免上一轮未正常收尾残留旧 startedAt 污染本轮耗时与 TTFT
		startTurnTiming(conv, Date.now(), true);
		const convModelId = this.normalizeModelForCurrentDriver(this.resolveConversationModelId(conv));
		const convModelAllowed =
			Boolean(convModelId) &&
			!(this.dynamicModelsLoaded && this.modelsMap && this.modelsMap.size > 0 && !this.modelsMap.has(convModelId));
		// 已有会话（或已手动设置 lastModel）优先以会话自身模型为准，防止跨会话/后台切回残留串台模型
		const turnModel = convModelAllowed ? convModelId : this.currentModel;
		if (!isBgStart && turnModel && this.currentModel !== turnModel) {
			this.currentModel = turnModel;
		}
		if (!isBgStart) {
			// 发消息前按 (cwd, routeKey) 切换或复用同标签页的常驻 driver 槽
			this.switchDriverSlot(effectiveCwd, turnModel, conv);
		}
		const turnDriver = isBgStart ? this.driverFactory!(effectiveCwd) : this.driver;
		// 本轮实际使用的思考强度：已有会话优先以 conv.lastThinking 为准并按本轮模型支持范围对齐，防止串台
		const rawTurnThinking = conv.lastThinking || this.thinkingLevel;
		const turnSupportedThinking = this.getAvailableThinkingLevels(turnModel);
		const turnThinking =
			turnSupportedThinking.length > 0
				? clampThinkingLevelToAvailable(rawTurnThinking, turnSupportedThinking)
				: rawTurnThinking;
		if (!isBgStart && turnThinking && this.thinkingLevel !== turnThinking) {
			this.thinkingLevel = turnThinking;
		}
		const turn = {
			conv,
			cwd: effectiveCwd,
			model: turnModel,
			thinking: turnThinking,
			driver: turnDriver,
			driverSessionId: conv.driverSessionId ?? null,
			contextWindow: this.resolveCurrentModelContextWindow(),
			firstTokenAt: null as number | null,
			segStartAt: null as number | null,
			segLastAt: null as number | null,
			activeGenMs: 0,
			streamChunkCount: 0,
			inToolWait: false,
			streamingMessage: null as UiMessage | null,
			streamingThinking: "",
			streamingText: "",
			pendingToolResults: [] as UiMessage[],
			steeringQueue: [] as SteeringQueueItem[],
			turnDiffCapture: null as TurnDiffCaptureState | null,
			userMessageId: undefined as string | undefined,
			turnDiffAnchorUserMessageId: undefined as string | undefined,
			userPreview: undefined as string | undefined,
			planTouched: false,
			invocationAnchors: [] as InvocationStreamAnchor[],
			awaitingInvocationAnchor: true,
			pendingThinkingBlock: null as UiContentBlock | null,
		};
		if (isBgStart) {
			this.bgTurns.set(conv.id, turn);
			// 后台续跑轮开始也要推列表：客户端切走后只能靠 conversations 帧判断运行态，
			// 缺了开始帧，结束帧就没有可配对的边沿（完成铃声 / 未读都不会触发）。
			void this.refreshSessions();
		} else {
			this.turn = turn;
			this.turnConvId = conv.id;
		}
		const isForeground = () => this.turn === turn && !this.disposed;
		const isAlive = () => !this.disposed && (this.turn === turn || this.bgTurns.get(conv.id) === turn);
		const isCurrent = isAlive;
		const now = Date.now();

		try {
			const availableSkills = await this.collectUniversalSkills();
			if (!isCurrent()) return;
			const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
			const effectiveAttachments = materializeUploads([...(attachments ?? []), ...scanResult.detectedAttachments], {
				clientId: this.clientId,
				dataDir: this.dataDir,
				maxInlineImageBytes: turnDriver.maxInlineImageBytes,
			});
			const finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);

			const hasNoUserMessages = !conv.messages.some((m) => m.role === "user");
			let becamePersisted = false;
			if (isDefaultTitle(conv.title) && hasNoUserMessages && text.trim()) {
				const trimmed = text.trim().replace(/\s+/g, " ");
				const cleanTitle = trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed;
				conv.title = cleanTitle;
				if (this.stateStore) {
					this.stateStore.saveSessionTitle(turn.cwd, conv.id, cleanTitle);
				}
				if (this.unpersistedConvIds.delete(conv.id)) {
					becamePersisted = true;
				}
				if (!conv.isEphemeral) {
					await this.store.saveConversation(turn.cwd, conv);
				}
				void this.refreshSessions();
			}

			const effectiveRebuiltContext =
				rebuiltContext ||
				(!conv.driverSessionId && conv.pendingContextRebuild && conv.messages.length > 0
					? buildRebuiltContext(conv.messages)
					: "");
			if (conv.pendingContextRebuild) conv.pendingContextRebuild = false;

			const userMsg: UiMessage = {
				id: `u-${now}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content: [{ type: "text", text }],
				...(clientTurnId ? { clientTurnId } : {}),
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
			const turnDiffId = `td-${now}-${randomUUID().slice(0, 6)}`;
			const turnDiffBackupRoot = join(resolveDataDir(this.dataDir), "turn-backups");
			turn.turnDiffCapture = startTurnDiffCapture(turn.cwd, conv.id, turnDiffId, turnDiffBackupRoot);
			turn.userMessageId = userMsg.id;
			turn.turnDiffAnchorUserMessageId = userMsg.id;
			turn.userPreview = text.trim().replace(/\s+/g, " ").slice(0, 80);

			if (effectiveAttachments.length > 0) {
				const attCards = createAttachmentUiMessages(effectiveAttachments, now, turn.cwd);
				for (let i = 0; i < attCards.length; i++) {
					const card = attCards[i]!;
					conv.messages.push(clientTurnId ? { ...card, clientTurnId, clientAttachmentIndex: i } : card);
				}
			}

			// 仅当会话未记录 engine，或在同属编码模式 agy / agy-acp 之间时更新归属，避免覆盖 agy-quick 与原生 agy 的原始归属
			if (
				!conv.engine ||
				((this.engine === "agy" || this.engine === "agy-acp") && (conv.engine === "agy" || conv.engine === "agy-acp"))
			) {
				conv.engine = this.engine;
			}
			conv.updatedAt = now;
			const newlyStarted = this.unpersistedConvIds.delete(conv.id) || becamePersisted;
			if (!conv.isEphemeral) {
				await this.store.saveConversation(turn.cwd, conv);
			}
			if (newlyStarted) {
				this.rememberEngineSession(conv);
				void this.refreshSessions();
			}

			this.sessionDrafts.delete(conv.id);

			const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
			const initStreamMsg: UiMessage = {
				id: assistantMsgId,
				role: "assistant",
				content: [],
				timestamp: now,
				model: formatMessageModelForEngine(turn.model, this.engine),
			};
			turn.streamingThinking = "";
			turn.streamingText = "";
			turn.streamingMessage = initStreamMsg;
			turn.pendingToolResults = [];
			if (isForeground()) {
				this.streamingThinking = "";
				this.streamingText = "";
				this.streamingMessage = initStreamMsg;
				this.pendingToolResults = turn.pendingToolResults;
				this.flushSnapshot();
			}
			// 前台已有会话发消息时也要推 conversations 帧：本端左栏只能靠它判断运行态，
			// 此前只通知了对端（notifyPeerViewers），本端一直停留在旧的 isStreaming=false / rowKind=history，
			// 整个流式期间左栏都没有运行态（新建会话已在 newlyStarted 分支推过，后台轮次在启动处推过）。
			if (!isBgStart && !newlyStarted) {
				void this.refreshSessions();
			}
			this.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });

			if (conv.driverSessionId) {
				await turnDriver.resumeSession(conv.driverSessionId);
				if (!isCurrent()) return;
				turn.driverSessionId = conv.driverSessionId;
			} else {
				const sid = await turnDriver.createSession();
				if (!isCurrent()) return;
				turn.driverSessionId = sid || null;
				this.setDriverSessionId(conv, sid);
				if (!conv.isEphemeral) {
					await this.store.saveConversation(turn.cwd, conv);
				}
			}

			const recordInvocationAnchor = (block: UiContentBlock) => {
				if (!turn.awaitingInvocationAnchor) return;
				turn.awaitingInvocationAnchor = false;
				turn.invocationAnchors.push({ startedAt: Date.now(), anchorBlock: block });
			};

			const sink: AgentEventSink = {
				onSessionStarted: (sessionId) => {
					if (sessionId) turn.driverSessionId = sessionId;
					this.setDriverSessionId(conv, sessionId);
					if (!conv.isEphemeral) this.store.queueWrite(turn.cwd, conv);
				},
				onTurnStatus: (level, text) => {
					this.emitNotice(level, text, text);
				},
				onThinkingLevelsChanged: () => {
					const supported = this.getAvailableThinkingLevels(this.currentModel);
					if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
						this.thinkingLevel = clampThinkingLevelToAvailable(this.thinkingLevel, supported);
						if (typeof turnDriver.setThinkingLevel === "function") {
							turnDriver.setThinkingLevel(this.thinkingLevel);
						}
					}
					if (isForeground()) this.scheduleThrottledSnapshot();
				},
				onThinkingDelta: (delta: string) => {
					turn.streamingThinking += delta;
					const sm = turn.streamingMessage;
					if (!sm) return;
					this.recordStreamDeltaTiming(turn, conv, delta);
					const lastBlock = sm.content.at(-1);
					if (lastBlock?.type === "thinking") {
						lastBlock.thinking += delta;
					} else if ((turnDriver.id === "agy" || turnDriver.id === "agy-acp") && lastBlock?.type === "text") {
						// 正文块已占住末尾时，思考要插在它前面；同一段思考的后续 delta 必须续写进刚插入的那块，
						// 否则每个 delta 各插一块，一段思考被切成碎片（卡片标题只剩半个单词）。
						// 指针仅在仍紧贴末尾正文块时生效：换了流式消息、中间插了工具/hook 块或已开始吐正文都会校验不过，
						// 退化成原来的「新建一块」，不会把两段不同步骤的思考错并。
						const pendingThinking = turn.pendingThinkingBlock;
						if (pendingThinking?.type === "thinking" && sm.content.at(sm.content.length - 2) === pendingThinking) {
							pendingThinking.thinking += delta;
						} else {
							const thinkingBlock: UiContentBlock = {
								type: "thinking",
								thinking: delta,
							};
							sm.content.splice(sm.content.length - 1, 0, thinkingBlock);
							turn.pendingThinkingBlock = thinkingBlock;
							// 若当前步锚点正好指在刚到达的 text 块上，将锚点前移至新插在前面的 thinking 块
							const latestAnchor = turn.invocationAnchors[turn.invocationAnchors.length - 1];
							if (latestAnchor && latestAnchor.anchorBlock === lastBlock) {
								latestAnchor.anchorBlock = thinkingBlock;
							}
						}
						if (isForeground()) {
							this.streamingThinking = turn.streamingThinking;
							this.scheduleThrottledSnapshot();
						} else {
							this.notifyPeerViewers?.(turn.cwd, conv.id);
						}
						return;
					} else {
						const thinkingBlock: UiContentBlock = { type: "thinking", thinking: delta };
						sm.content.push(thinkingBlock);
						recordInvocationAnchor(thinkingBlock);
					}
					if (isForeground()) {
						this.streamingThinking = turn.streamingThinking;
						this.emitDelta({ type: "thinking_delta", delta });
					} else {
						this.emitPeerDeltaForTurn(turn, conv.id, { type: "thinking_delta", delta });
					}
				},
				onTextDelta: (delta: string) => {
					turn.streamingText += delta;
					const sm = turn.streamingMessage;
					if (!sm) return;
					this.recordStreamDeltaTiming(turn, conv, delta);
					// 正文开始吐字说明上一段思考已结束：之后到达的思考必须新起一块，不能续写进它前面那块
					turn.pendingThinkingBlock = null;
					const lastBlock = sm.content[sm.content.length - 1];
					if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
						(lastBlock as UiTextBlock).text += delta;
					} else {
						const textBlock: UiContentBlock = { type: "text", text: delta };
						sm.content.push(textBlock);
						recordInvocationAnchor(textBlock);
					}
					if (isForeground()) {
						this.streamingText = turn.streamingText;
						this.emitDelta({ type: "text_delta", delta });
					} else {
						this.emitPeerDeltaForTurn(turn, conv.id, { type: "text_delta", delta });
					}
				},
				onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
					const sm = turn.streamingMessage;
					if (!sm) return;
					recordToolPreEdit(turn.turnDiffCapture, toolName, args);
					// 记录工具调用元数据，供 onToolEnd 识别 agy / Claude 后台任务标题与命令
					this.toolCallMeta.set(callId, {
						name: toolName,
						summary: typeof args.toolSummary === "string" ? args.toolSummary : undefined,
						command:
							typeof args.CommandLine === "string"
								? args.CommandLine
								: typeof args.command === "string"
									? args.command
									: undefined,
						action: typeof args.Action === "string" ? args.Action : undefined,
						taskId: typeof args.TaskId === "string" ? args.TaskId : undefined,
						runInBackground: args.run_in_background === true,
						description: typeof args.description === "string" ? args.description : undefined,
						taskStopId: typeof args.task_id === "string" ? args.task_id : undefined,
					});
					// agy 的 run_command 超时转后台或 schedule 定时器启动后 ACP 可能不推文本，启动轻量轮询同步 transcript.jsonl 的后台任务状态（启动与结束均及时推送）
					if (
						(toolName === "run_command" || toolName === "schedule") &&
						(turnDriver.id === "agy" || turnDriver.id === "agy-acp" || turnDriver.id === "agy-quick")
					) {
						// 每个会话只保留一个后台任务轮询：以前每次 run_command 各起一个 2.5s 定时器，
						// 长会话里会累积成几十个并行轮询（各自全量读所有会话 transcript），直接把主线程 CPU 吃满。
						this.ensureAgyBgPoll();
					}
					// 将 agy 的 update_steps 或 Claude 的 TodoWrite 同步到现有 PlanBoard（保留原工具调用行）
					if (toolName === "update_steps" && Array.isArray(args.steps)) {
						const steps: PlanStep[] = args.steps
							.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
							.map((item, idx) => {
								const rawStatus = String(item.status ?? "pending");
								const status: PlanStepStatus =
									rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "failed"
										? rawStatus
										: rawStatus === "skipped" || rawStatus === "completed"
											? "done"
											: "pending";
								return {
									id: `step-${idx + 1}`,
									title: String(item.title ?? ""),
									status,
								};
							});
						this.applyPlanStepsToBoard(conv.id, turn, steps);
					} else if (toolName === "TodoWrite" && Array.isArray(args.todos)) {
						const steps: PlanStep[] = args.todos
							.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
							.map((item, idx) => {
								const rawStatus = String(item.status ?? "pending");
								const status: PlanStepStatus =
									rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "failed"
										? rawStatus
										: rawStatus === "completed" || rawStatus === "skipped"
											? "done"
											: "pending";
								const title =
									status === "in_progress" && typeof item.activeForm === "string" && item.activeForm.trim()
										? item.activeForm.trim()
										: String(item.content ?? item.title ?? "");
								return { id: `step-${idx + 1}`, title, status };
							})
							.filter((s) => s.title.length > 0);
						this.applyPlanStepsToBoard(conv.id, turn, steps);
					}
					this.markFirstToken(turn, conv, Date.now(), false);
					this.pauseStreamGenTiming(turn, conv);
					const usageUpdated = this.refreshLiveRequestUsage(turn, conv, false);
					if (!usageUpdated && (turnDriver.id === "agy" || turnDriver.id === "agy-acp")) {
						// agy 可能在发出 tool_call 事件后才异步落盘 PLANNER_RESPONSE，延迟补查两次以免首轮缓存率与 t/s 滞后
						for (const delayMs of [150, 450]) {
							const timer = setTimeout(() => {
								if (this.disposed || (this.turn !== turn && this.bgTurns.get(conv.id) !== turn)) return;
								if (this.refreshLiveRequestUsage(turn, conv, true)) {
									if (this.turn === turn && this.activeConvId === conv.id) {
										this.scheduleThrottledSnapshot();
									} else {
										this.notifyPeerViewers?.(turn.cwd, conv.id);
									}
								}
							}, delayMs);
							timer.unref?.();
						}
					}
					upsertStreamingToolCall(sm.content, {
						id: callId,
						name: toolName,
						args,
					});
					if (toolName !== "hook" && turn.awaitingInvocationAnchor) {
						const tcBlock = sm.content.find((b) => b.type === "toolCall" && b.id === callId);
						if (tcBlock) recordInvocationAnchor(tcBlock);
					}
					if (isForeground()) this.scheduleThrottledSnapshot();
					else this.notifyPeerViewers?.(turn.cwd, conv.id);
				},
				onToolArgsUpdate: (callId: string, args: Record<string, unknown>, toolName?: string) => {
					const sm = turn.streamingMessage;
					if (!sm) return;
					const existed = sm.content.some((b) => b.type === "toolCall" && b.id === callId);
					if (!existed) return;
					upsertStreamingToolCall(sm.content, {
						id: callId,
						name: toolName,
						args,
					});
					if (toolName !== "hook" && turn.awaitingInvocationAnchor) {
						const tcBlock = sm.content.find((b) => b.type === "toolCall" && b.id === callId);
						if (tcBlock) recordInvocationAnchor(tcBlock);
					}
					if (isForeground()) this.scheduleThrottledSnapshot();
					else this.notifyPeerViewers?.(turn.cwd, conv.id);
				},
				onToolUpdate: (callId: string, outputDelta: string) => {
					if (!outputDelta) return;
					const sm = turn.streamingMessage;
					const matched = sm?.content.find((b) => b.type === "toolCall" && b.id === callId);
					const toolName =
						matched && matched.type === "toolCall" && typeof matched.name === "string" ? matched.name : "tool";
					const safeText =
						outputDelta.length > 64 * 1024 ? outputDelta.slice(outputDelta.length - 64 * 1024) : outputDelta;
					// agy-acp 转后台任务时会在 in_progress 阶段通过 onToolUpdate 推送 task id 与日志路径
					// 必须锚定在输出开头且 taskId 归属当前会话，避免 grep/read_file 读到日志文本时误判为后台任务
					const bgUpdateMatch =
						/^(?:Created At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\s\r\n]+)/i.exec(
							safeText.trimStart(),
						);
					if (bgUpdateMatch?.[1]) {
						// 工具转后台后即将开启下一轮模型调用，标记等待新一步锚点
						turn.awaitingInvocationAnchor = true;
						const taskId = bgUpdateMatch[1].replace(/[.,;]+$/, "");
						if (!conv.driverSessionId || taskId.startsWith(`${conv.driverSessionId}/task-`)) {
							if (isAgyOneShotTimerText(safeText)) {
								this.agyOneShotTimers.add(taskId);
							}
							const meta = this.toolCallMeta.get(callId);
							const logMatch = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n"']+?\.log)/i.exec(safeText);
							const existing = this.agyBgTasks.get(taskId);
							if (!existing) {
								this.agyBgTasks.set(taskId, {
									taskId,
									kind: "job",
									name: meta?.summary || meta?.command || meta?.name || toolName,
									command: meta?.command,
									since: Date.now(),
									status: "agy-readonly",
									origin: conv.id,
									originTitle: conv.title || undefined,
									originCwd: this.cwd,
									logPath: logMatch?.[1],
								});
								this.pushLocalBgTasksChanged();
							} else if ((!existing.logPath && logMatch?.[1]) || (!existing.command && meta?.command)) {
								this.agyBgTasks.set(taskId, {
									...existing,
									name: meta?.summary || existing.name,
									command: existing.command || meta?.command,
									logPath: existing.logPath || logMatch?.[1],
								});
								this.pushLocalBgTasksChanged();
							}
						}
					}
					const deltaMsg: ServerMessage = {
						type: "tool_delta",
						conversationId: conv.id,
						seq: ++this.deltaSeq,
						toolCallId: callId,
						toolName,
						delta: safeText,
					};
					if (isForeground()) {
						this.send(deltaMsg);
					}
					this.broadcastPeerDelta?.(turn.cwd, conv.id, deltaMsg);
				},
				onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
					turn.inToolWait = false;
					if (conv.turnTiming) {
						conv.turnTiming.inToolWait = false;
					}
					this.refreshLiveRequestUsage(turn, conv, false);
					const text = result.output ?? result.error ?? "";
					const isError = Boolean(result.error);
					// 识别 agy 转后台任务与 manage_task kill，同步到现有 BgTasksModal
					const meta = this.toolCallMeta.get(callId);
					if (meta) {
						this.toolCallMeta.delete(callId);
						const bgMatch =
							/^(?:Created At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\s\r\n]+)/i.exec(
								text.trimStart(),
							);
						if (bgMatch?.[1]) {
							const taskId = bgMatch[1].replace(/[.,;]+$/, "");
							if (!conv.driverSessionId || taskId.startsWith(`${conv.driverSessionId}/task-`)) {
								if (isAgyOneShotTimerText(text)) {
									this.agyOneShotTimers.add(taskId);
								}
								const logMatch = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n"']+?\.log)/i.exec(text);
								this.agyBgTasks.set(taskId, {
									taskId,
									kind: "job",
									name: meta.summary || meta.name,
									command: meta.command,
									since: Date.now(),
									status: "agy-readonly",
									origin: conv.id,
									originTitle: conv.title || undefined,
									originCwd: this.cwd,
									logPath: logMatch?.[1],
								});
								this.pushLocalBgTasksChanged();
							}
						} else if (meta.name === "manage_task" && meta.action === "kill" && meta.taskId) {
							let deleted = this.agyBgTasks.delete(meta.taskId);
							if (deleted) this.agyOneShotTimers.delete(meta.taskId);
							if (!deleted && !meta.taskId.includes("/")) {
								const suffix = `/${meta.taskId}`;
								for (const existingTid of [...this.agyBgTasks.keys()]) {
									if (
										existingTid.endsWith(suffix) &&
										(!conv.driverSessionId || existingTid.startsWith(`${conv.driverSessionId}/`))
									) {
										this.agyBgTasks.delete(existingTid);
										this.agyOneShotTimers.delete(existingTid);
										deleted = true;
									}
								}
							}
							if (deleted) {
								this.pushLocalBgTasksChanged();
							}
						} else if (meta.name === "Bash" || meta.name === "bash") {
							const claudeBgMatch =
								/Command running in background with ID:\s*([^\s.,;]+)|"backgroundTaskId"\s*:\s*"([^"]+)"/i.exec(text);
							const bgTaskId = claudeBgMatch?.[1] || claudeBgMatch?.[2];
							if (bgTaskId) {
								const outFileMatch = /Output file:\s*([^\s\r\n]+)|"outputFilePath"\s*:\s*"([^"]+)"/i.exec(text);
								const logPath = outFileMatch?.[1] || outFileMatch?.[2];
								this.agyBgTasks.set(bgTaskId, {
									taskId: bgTaskId,
									kind: "job",
									name: meta.description || meta.command || meta.name,
									command: meta.command,
									since: Date.now(),
									status: "agy-readonly",
									origin: conv.id,
									originTitle: conv.title || undefined,
									originCwd: this.cwd,
									...(logPath ? { logPath } : {}),
								});
								this.pushLocalBgTasksChanged();
							}
						} else if ((meta.name === "TaskStop" || meta.name === "StopShell") && meta.taskStopId) {
							if (this.agyBgTasks.delete(meta.taskStopId)) {
								this.pushLocalBgTasksChanged();
							}
						} else if (meta.name === "TaskOutput" && meta.taskStopId) {
							if (!/"status"\s*:\s*"running"/i.test(text) && !/Status:\s*running/i.test(text)) {
								if (this.agyBgTasks.delete(meta.taskStopId)) {
									this.pushLocalBgTasksChanged();
								}
							}
						}
					}
					if (turn.turnDiffCapture && isPotentialFileMutatingTool(meta?.name)) {
						scheduleLiveTurnDiff(
							turn.turnDiffCapture,
							() => ({
								userMessageId: turn.userMessageId,
								anchorUserMessageId: turn.turnDiffAnchorUserMessageId ?? turn.userMessageId,
								userPreview: turn.userPreview,
							}),
							(liveDiff, liveTurnId) => {
								if (this.disposed) return;
								conv.turnDiffs = upsertTurnDiff(conv.turnDiffs, liveDiff, liveTurnId);
								if (this.activeConvId === conv.id) this.scheduleThrottledSnapshot();
								this.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
							},
						);
					}
					const existingPending = turn.pendingToolResults.find((m) => m?.toolCallId === callId);
					if (existingPending) {
						existingPending.content = [{ type: "text", text }];
						existingPending.isError = isError;
						this.markMessagesMutated(isForeground());
						if (!isForeground()) this.notifyPeerViewers?.(turn.cwd, conv.id);
						return;
					}
					const existingSaved = conv.messages.find((m) => m?.role === "toolResult" && m?.toolCallId === callId);
					if (existingSaved) {
						existingSaved.content = [{ type: "text", text }];
						existingSaved.isError = isError;
						if (!conv.isEphemeral) this.store.saveConversation(turn.cwd, conv);
						this.markMessagesMutated(isForeground());
						if (!isForeground()) this.notifyPeerViewers?.(turn.cwd, conv.id);
						return;
					}
					const toolMsg: UiMessage = {
						id: `t-${callId}`,
						role: "toolResult",
						toolCallId: callId,
						content: [{ type: "text", text }],
						isError,
						timestamp: Date.now(),
					};
					turn.pendingToolResults.push(toolMsg);
					if (meta?.name !== "hook") {
						turn.awaitingInvocationAnchor = true;
					}
					if (isForeground()) this.scheduleThrottledSnapshot();
					else this.notifyPeerViewers?.(turn.cwd, conv.id);
				},
				onHookEvent: (hook: DriverHookEvent) => {
					const sm = turn.streamingMessage;
					if (!sm) return;
					const inserted = insertHookEventIntoStream(
						sm.content,
						turn.invocationAnchors,
						hook,
						turn.awaitingInvocationAnchor,
					);
					const existingPending = turn.pendingToolResults.find((m) => m?.toolCallId === hook.callId);
					if (!existingPending) {
						turn.pendingToolResults.push({
							id: `t-${hook.callId}`,
							role: "toolResult",
							toolCallId: hook.callId,
							content: [{ type: "text", text: hook.message }],
							isError: false,
							timestamp: hook.timestamp ?? Date.now(),
						});
					}
					if (inserted) {
						// 原地 splice 插入到正在流式的块之前，必须立刻 flushSnapshot 让前端同步新顺序；
						// 末尾正在吐字的 text/thinking 块保持在 content 末尾，后续 delta 无缝续写
						if (isForeground()) this.flushSnapshot();
						else this.notifyPeerViewers?.(turn.cwd, conv.id);
					}
				},
				onUserMessageChunk: (chunkText: string) => {
					// 识别 agy 后台任务完成/取消/失败等终态通知，及时从 BgTasksModal 移除
					const doneRe =
						/Task id "([^"]+)"\s+(?:finished|was cancel(?:l)?ed|cancel(?:l)?ed|failed|timed out|terminated|stopped|exited)|Task "([^"]+)"\s+(?:cancel(?:l)?ed|killed|stopped|terminated|finished)/gi;
					let doneMatch: RegExpExecArray | null;
					let bgChanged = false;
					while ((doneMatch = doneRe.exec(chunkText)) !== null) {
						const fid = doneMatch[1] || doneMatch[2];
						if (fid && this.agyBgTasks.delete(fid)) {
							this.agyOneShotTimers.delete(fid);
							bgChanged = true;
						}
					}
					// agy 重启或用户强制中断时会一次性停止该会话所有后台任务，通知本身不带 task id，需按会话清理
					if (/stopped due to (?:server restart|user force cancellation)/i.test(chunkText)) {
						for (const [tid, item] of this.agyBgTasks.entries()) {
							if (
								item.origin === conv.id ||
								(conv.driverSessionId && tid.startsWith(`${conv.driverSessionId}/task-`))
							) {
								this.agyBgTasks.delete(tid);
								this.agyOneShotTimers.delete(tid);
								bgChanged = true;
							}
						}
					}
					if (bgChanged) this.pushLocalBgTasksChanged();
					this.handleUserMessageChunk(turn, chunkText);
				},
				onContextUsageUpdate: (usage) => {
					if (typeof usage.contextWindow === "number" && usage.contextWindow > 0) {
						turn.contextWindow = usage.contextWindow;
					}
					this.applyContextUsageUpdate(conv, usage, turn.contextWindow);
					if (conv.turnTiming && (usage.lastRequestUsage || usage.turnUsage || usage.stepUsages)) {
						if (usage.lastRequestUsage) conv.turnTiming.lastRequestUsage = usage.lastRequestUsage;
						if (usage.turnUsage) {
							conv.turnTiming.turnUsage = usage.turnUsage;
							if (usage.turnUsage.outputTokens > 0 && turn.activeGenMs >= 100) {
								conv.turnTiming.outputTokens = usage.turnUsage.outputTokens;
								conv.turnTiming.tokensPerSec = Number(
									((usage.turnUsage.outputTokens * 1000) / turn.activeGenMs).toFixed(1),
								);
							}
						}
						if (usage.stepUsages) conv.turnTiming.stepUsages = usage.stepUsages;
						// codebuddy-acp 的 usage_update 会用同 requestId 覆盖前步，优先用 bili 样本保持实时分步与真实速度
						if ((conv.engine || this.engine || this.driver.id) === "codebuddy-acp") {
							this.refreshLiveRequestUsage(turn, conv, false);
						}
					} else {
						this.refreshLiveRequestUsage(turn, conv, false);
					}
					if (isForeground()) this.scheduleThrottledSnapshot();
					else this.notifyPeerViewers?.(turn.cwd, conv.id);
				},
				onPlanUpdate: (entries) => {
					const steps: PlanStep[] = entries
						.filter((item) => item && typeof item.content === "string" && item.content.trim().length > 0)
						.map((item, idx) => {
							const rawStatus = String(item.status ?? "pending");
							const status: PlanStepStatus =
								rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "failed"
									? rawStatus
									: rawStatus === "completed" || rawStatus === "skipped"
										? "done"
										: "pending";
							return {
								id: `step-${idx + 1}`,
								title: item.content.trim(),
								status,
							};
						});
					this.applyPlanStepsToBoard(conv.id, turn, steps);
				},
				onTurnComplete: (meta) => {
					this.finalizeTurn(meta, turn);
				},
				onError: (err) => {
					const errText = typeof err === "string" ? err : err.message;
					if (isForeground()) {
						this.emitNotice("error", `执行出错: ${errText}`, `Execution error: ${errText}`);
					}
					this.finalizeTurn(undefined, turn, { errorMessage: `执行出错: ${errText}`, stopReason: "error" });
				},
				onSteerRejected: (rejectedText, reason) => {
					// 迟到拒绝时若已提交条目仍在 steeringQueue 中，降级回 followUp 队列避免消息丢失
					const trimmed = rejectedText.trim();
					const matched =
						turn.steeringQueue.find((q) => q.committed && (q.text === rejectedText || q.text.trim() === trimmed)) ??
						turn.steeringQueue.find((q) => q.committed);
					if (matched) {
						this.fallbackSteerToFollowUp(turn, matched.id, `插话未被引擎受理（${reason}），已自动降级为排队发送`);
						return;
					}
					if (isForeground()) {
						this.emitNotice(
							"warning",
							`插话未被引擎受理，请稍后重发：${reason}`,
							`Steer message rejected by engine: ${reason}`,
						);
					}
				},
				// Engine permission request (Claude Code `can_use_tool`) -> reuse the same
				// tool_approval_* messages the pi engine already drives the approval dialog with.
				// NOTE: 挂起的审批现在会写进 snapshot.pendingApproval/pendingApprovals，
				// 所以随后任何一次 snapshot 都不会再把弹窗抹掉（旧实现不写快照，才会被抹）。
				// An engine prompt has no durable rule store behind it, so the answer is always
				// one-shot: "always allow for this conversation" would be a lie (scopeless).
				supportsApproval: true,
				onApprovalRequest: (requestId, toolName, params, options) => {
					this.requestApproval(requestId, toolName, params, turnDriver, {
						idPrefix: "ua-",
						conversationId: conv.id,
						conversationTitle: conv.title,
						suggestions: options?.suggestions,
						disableEdit: options?.disableEdit,
					});
				},
				supportsQuestion: true,
				onQuestionRequest: (requestId, questions) => {
					this.requestQuestion(requestId, questions, turnDriver, {
						idPrefix: "uq-",
						conversationId: conv.id,
						conversationTitle: conv.title,
					});
				},
				onAskUserQuestions: (questions, signal) => {
					return new Promise((resolve) => {
						const reqId = `aq-${Date.now()}-${randomUUID().slice(0, 6)}`;
						let settled = false;
						const finish = (value: QuestionResult) => {
							if (settled) return;
							settled = true;
							signal.removeEventListener("abort", onAbort);
							resolve(value);
						};
						const onAbort = () => {
							const id = `uq-${reqId}`;
							if (this.pendingQuestions.delete(id)) {
								this.send({ type: "question_retracted", id });
								this.notifyPeerViewers?.(this.cwd, conv.id);
							}
							finish(null);
						};
						if (signal.aborted) {
							finish(null);
							return;
						}
						signal.addEventListener("abort", onAbort, { once: true });
						// 复用通用 pendingQuestions / question_pending / resolveQuestion 链路
						const bridgeDriver = {
							respondQuestion: async (_requestId: string, answers: QuestionAnswer[], cancelled?: boolean) => {
								finish(cancelled ? null : answers);
								return true;
							},
						} as unknown as BaseAgentDriver;
						this.requestQuestion(reqId, questions, bridgeDriver, {
							idPrefix: "uq-",
							conversationId: conv.id,
							conversationTitle: conv.title,
						});
					});
				},
			};

			try {
				// 发请求前唯一强对齐门禁：无论前台复用还是 isBgStart 独立 driver，均确保底层模型与思考强度与本轮一致
				if (turn.model && turnDriver.setModel) {
					// 失败不能静默吞掉：驱动会继续用旧模型跑完本轮，用户必须知道模型没切过去（E-01）
					try {
						await turnDriver.setModel(turn.model);
					} catch (err: unknown) {
						const msg = err instanceof Error ? err.message : String(err);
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
				if (turn.thinking && typeof turnDriver.setThinkingLevel === "function") {
					turnDriver.setThinkingLevel(turn.thinking);
				}
				if (isBgStart) {
					restoreConversationPermissionMode(this.permModeCtx(turnDriver), conv);
				}
				// Must return: async sink methods (onApprovalRequest wiring, future ones) rely on
				// the value/promise; the original form swallowed it, so callers waited forever.
				const guardedSink = this.guardSink(sink, isCurrent);
				await turnDriver.sendPrompt(
					effectiveRebuiltContext
						? `${effectiveRebuiltContext}\n\n[Current User Message (edited & resent — respond directly to this message)]\n${finalPrompt}`
						: finalPrompt,
					effectiveAttachments,
					guardedSink,
				);
			} catch (err: unknown) {
				if (!isCurrent()) return;
				const msg = err instanceof Error ? err.message : String(err);
				if (isForeground()) {
					this.emitNotice("error", `驱动执行异常: ${msg}`, `Driver execution error: ${msg}`);
				}
				this.finalizeTurn(undefined, turn, { errorMessage: `驱动执行异常: ${msg}`, stopReason: "error" });
			}
		} catch (err) {
			if (!isCurrent()) return;
			const msg = err instanceof Error ? err.message : String(err);
			this.finalizeTurn(undefined, turn, { errorMessage: msg, stopReason: "error" });
			if (isForeground()) {
				this.emitNotice("error", msg, msg);
			}
		}
	}

	private updateStreamingContent(): void {
		if (!this.streamingMessage) return;
		const content: UiContentBlock[] = [];
		if (this.streamingThinking) {
			content.push({ type: "thinking", thinking: this.streamingThinking });
		}
		if (this.streamingText) {
			content.push({ type: "text", text: this.streamingText });
		}
		for (const b of this.streamingMessage.content) {
			if (b.type === "toolCall") {
				content.push(b);
			}
		}
		this.streamingMessage.content = content;
	}

	private emitDelta(assistantMessageEvent: { type: string; delta?: string }): void {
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
		this.send(deltaMsg);
		this.broadcastPeerDelta?.(this.cwd, targetConvId, deltaMsg);
	}

	private emitPeerDeltaForTurn(
		turn: NonNullable<UniversalSession["turn"]>,
		convId: string,
		assistantMessageEvent: { type: string; delta?: string },
	): void {
		if (!turn.streamingMessage) return;
		this.broadcastPeerDelta?.(turn.cwd, convId, {
			type: "message_delta",
			conversationId: convId,
			seq: ++this.deltaSeq,
			messageId: turn.streamingMessage.id,
			usage: null,
			assistantMessageEvent,
		});
	}

	/**
	 * 锁定本轮首个模型响应到达时间（首段 thinking/text delta 或首个 tool_call 均计入 TTFT）
	 */
	private markFirstToken(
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

	/**
	 * 记录流式 delta 到达时的首字时间戳与当前纯生成段时长（扣除工具等待与中间网络排队）
	 */
	private recordStreamDeltaTiming(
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
	private pauseStreamGenTiming(turn: NonNullable<UniversalSession["turn"]>, conv: UniversalConversation): void {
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

	/**
	 * 流式期间从 Antigravity transcript.jsonl 同步当前回合最近一次模型请求的 token 用量，
	 * 使每次上游请求完成后立即刷新实时缓存命中率。
	 */
	private cbLastBiliPrefetchAt = new WeakMap<object, number>();

	private refreshLiveRequestUsage(
		turn: NonNullable<UniversalSession["turn"]>,
		conv: UniversalConversation,
		force = false,
	): boolean {
		const convEngine = conv.engine || this.engine || this.driver.id;
		const isAgy = convEngine === "agy" || convEngine === "agy-acp" || convEngine === "agy-quick";
		const isCb = convEngine === "codebuddy-acp";
		const isClaudeBili = (convEngine === "claude-code" || convEngine === "claude") && isBillionContextEnabled();
		if (!conv.turnTiming || (!isAgy && !isCb && !isClaudeBili)) return false;
		const sessionId = turn.driverSessionId ?? conv.driverSessionId;
		if (!sessionId) return false;
		const now = Date.now();
		if (!force && typeof turn.lastUsageCheckAt === "number" && now - turn.lastUsageCheckAt < 200) {
			return false;
		}
		turn.lastUsageCheckAt = now;
		let live: {
			latest: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
			turnOutputTokens: number;
			turnUsage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
			stepUsages: Array<{
				label: string;
				source?: "bili";
				inputTokens: number;
				outputTokens: number;
				cacheReadTokens: number;
				cacheWriteTokens: number;
			}>;
		} | null = null;
		if (isCb || isClaudeBili) {
			const userMsg = turn.userMessageId ? conv.messages.find((m) => m.id === turn.userMessageId) : null;
			const turnStartMs = typeof userMsg?.timestamp === "number" ? userMsg.timestamp : null;
			if (turnStartMs === null) return false;
			// 流式期间节流预取 bili 样本，拉取完成后立即刷新实时分步与 tokensPerSec
			const lastPrefetch = this.cbLastBiliPrefetchAt.get(turn) ?? 0;
			if (now - lastPrefetch >= 800) {
				this.cbLastBiliPrefetchAt.set(turn, now);
				void prefetchBiliCacheSamples(sessionId, true)
					.then(() => {
						if (this.disposed || !this.isConvStreamingLocal(conv.id)) return;
						if (this.refreshLiveRequestUsage(turn, conv, true)) {
							if (this.activeConvId === conv.id) this.scheduleThrottledSnapshot();
							else this.notifyPeerViewers?.(turn.cwd, conv.id);
						}
					})
					.catch(() => {});
			}
			live = findCodebuddyTurnUsage(sessionId, turnStartMs);
		} else {
			live = findAgyTurnLiveUsage(sessionId);
		}
		if (!live) return false;
		const stepUsage = live.latest;
		const nextUsage = {
			inputTokens: stepUsage.inputTokens ?? 0,
			outputTokens: stepUsage.outputTokens ?? 0,
			cacheReadTokens: stepUsage.cacheReadTokens ?? 0,
			cacheWriteTokens: stepUsage.cacheWriteTokens ?? 0,
		};
		const nextTurnUsage = {
			inputTokens: live.turnUsage.inputTokens ?? 0,
			outputTokens: live.turnUsage.outputTokens ?? 0,
			cacheReadTokens: live.turnUsage.cacheReadTokens ?? 0,
			cacheWriteTokens: live.turnUsage.cacheWriteTokens ?? 0,
		};
		const prev = conv.turnTiming.lastRequestUsage;
		const prevTurn = conv.turnTiming.turnUsage;
		const prevSteps = conv.turnTiming.stepUsages;
		const nextSteps = live.stepUsages;
		const stepsChanged =
			!prevSteps ||
			prevSteps.length !== nextSteps.length ||
			prevSteps.some(
				(s, idx) =>
					s.label !== nextSteps[idx]?.label ||
					s.source !== nextSteps[idx]?.source ||
					s.inputTokens !== nextSteps[idx]?.inputTokens ||
					s.outputTokens !== nextSteps[idx]?.outputTokens ||
					s.cacheReadTokens !== nextSteps[idx]?.cacheReadTokens ||
					s.cacheWriteTokens !== nextSteps[idx]?.cacheWriteTokens,
			);
		const usageChanged =
			!prev ||
			prev.inputTokens !== nextUsage.inputTokens ||
			prev.outputTokens !== nextUsage.outputTokens ||
			prev.cacheReadTokens !== nextUsage.cacheReadTokens ||
			prev.cacheWriteTokens !== nextUsage.cacheWriteTokens ||
			!prevTurn ||
			prevTurn.inputTokens !== nextTurnUsage.inputTokens ||
			prevTurn.outputTokens !== nextTurnUsage.outputTokens ||
			prevTurn.cacheReadTokens !== nextTurnUsage.cacheReadTokens ||
			prevTurn.cacheWriteTokens !== nextTurnUsage.cacheWriteTokens ||
			stepsChanged;
		if (isCb || isClaudeBili) {
			const nextCtx =
				nextUsage.inputTokens + nextUsage.cacheReadTokens + nextUsage.cacheWriteTokens + nextUsage.outputTokens;
			if (nextCtx > 0 && conv.stats?.contextUsage?.tokens !== nextCtx) {
				this.applyContextUsageUpdate(conv, { contextTokens: nextCtx });
			}
		}
		let speedChanged = false;
		if (live.turnOutputTokens > 0 && turn.activeGenMs >= 100) {
			const nextTps = Number(((live.turnOutputTokens * 1000) / turn.activeGenMs).toFixed(1));
			if (conv.turnTiming.outputTokens !== live.turnOutputTokens || conv.turnTiming.tokensPerSec !== nextTps) {
				conv.turnTiming.outputTokens = live.turnOutputTokens;
				conv.turnTiming.tokensPerSec = nextTps;
				speedChanged = true;
			}
		}
		if (!usageChanged && !speedChanged) {
			return false;
		}
		conv.turnTiming.lastRequestUsage = nextUsage;
		conv.turnTiming.turnUsage = nextTurnUsage;
		conv.turnTiming.stepUsages = nextSteps;
		return true;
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
	private isConvStreaming(convId: string): boolean {
		return this.isConvStreamingLocal(convId) || Boolean(this.findStreamingPeer?.(this.cwd, convId));
	}

	/** 为 driver 实例绑定会话级事件监听（如 ACP session_info_update 异步标题回写） */
	private bindDriverListeners(driver: BaseAgentDriver): void {
		driver.onSessionTitleUpdate?.((sessionId, title) => {
			this.handleDriverSessionTitleUpdate(sessionId, title);
		});
	}

	/** 接收底层引擎异步推送的会话标题，回写未手动改名的 uconv-* 会话 */
	private handleDriverSessionTitleUpdate(driverSessionId: string, rawTitle: string): void {
		if (this.disposed) return;
		const sid = driverSessionId.trim();
		const title = rawTitle.trim();
		if (!sid || !title) return;

		let target: UniversalConversation | undefined;
		if (this.activeConv && this.activeConv.driverSessionId === sid && !this.activeConv.isSubagent) {
			target = this.activeConv;
		} else {
			for (const conv of this.conversations.values()) {
				if (conv.driverSessionId === sid && !conv.isSubagent) {
					target = conv;
					break;
				}
			}
		}
		if (!target || target.titleManual || target.title === title) return;
		if (!target.id.startsWith("uconv-")) return;

		target.title = title;
		const saveCwd = target.cwd || this.cwd;
		if (!target.isEphemeral) {
			void this.store.saveConversation(saveCwd, target);
		}
		if (this.stateStore) {
			this.stateStore.saveSessionTitle(saveCwd, target.id, title);
		}
		if (target.id === this.activeConvId) {
			this.flushSnapshot();
		}
		void this.refreshSessions();
	}

	/** 创建并初始化指定工作区的新 driver 实例（继承权限模式、模型与思考等级） */
	private createPreparedDriver(cwd: string): BaseAgentDriver {
		if (!this.driverFactory) {
			throw new Error("driverFactory is not configured");
		}
		const nextDriver = this.driverFactory(cwd);
		this.bindDriverListeners(nextDriver);
		restoreConversationPermissionMode(this.permModeCtx(nextDriver), this.activeConv);
		if (this.currentModel) {
			void Promise.resolve(nextDriver.setModel?.(this.currentModel)).catch(() => {});
		}
		if (typeof nextDriver.setThinkingLevel === "function") {
			nextDriver.setThinkingLevel(this.thinkingLevel);
		}
		return nextDriver;
	}

	/** 计算 `(cwd, model)` 对应的常驻 driver 槽位键；`agy-acp`/`agy` 额外区分官方与 Magpie 路线。 */
	private resolveDriverSlotKey(cwd: string, modelId?: string): string {
		const cwdKey = normalizePathKey(cwd);
		const isAgy =
			this.engine === "agy-acp" || this.engine === "agy" || this.driver.id === "agy-acp" || this.driver.id === "agy";
		const routeKey = isAgy ? resolveAgyGeminiRoute(stripAgyEnginePrefix(modelId ?? this.currentModel)).routeKey : "";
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
	private switchDriverSlot(targetCwd: string, targetModel?: string, targetConv?: UniversalConversation): void {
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
					this.driver = pooled;
					this.bindDriverListeners(pooled);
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
			this.driver = reused;
			const conv = targetConv ?? this.activeConv;
			restoreConversationPermissionMode(this.permModeCtx(reused), conv);
			const syncModel = targetModel || this.currentModel;
			if (syncModel) {
				void Promise.resolve(reused.setModel?.(syncModel)).catch(() => {});
			}
			if (typeof reused.setThinkingLevel === "function") {
				reused.setThinkingLevel(this.thinkingLevel);
			}
			// 同标签页跨路线或跨目录切回已保活进程时，令当前会话重走 session/resume 同步磁盘最新历史
			if (canReuseCached && conv?.driverSessionId) {
				reused.invalidateSession?.(conv.driverSessionId);
			}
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
	}

	/** 将当前前台流式轮次挂入后台继续运行，按需为新工作区准备独立 driver */
	private detachForegroundTurnToBg(nextCwd: string, createNextDriver = true): boolean {
		if (!this.isStreaming || !this.turn || !this.driverFactory) return false;
		this.clearSnapshotTimer();
		this.bgTurns.set(this.turn.conv.id, this.turn);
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
	private attachBgTurnToForeground(
		convId: string,
		disposeCurrentDriver = true,
	): NonNullable<UniversalSession["turn"]> | null {
		const bgTurn = this.bgTurns.get(convId) ?? null;
		if (!bgTurn) return null;
		this.bgTurns.delete(convId);
		const hadNoTurnUsingDriver = !this.turn && !Array.from(this.bgTurns.values()).some((t) => t.driver === this.driver);
		if (disposeCurrentDriver && hadNoTurnUsingDriver && this.driver !== bgTurn.driver) {
			try {
				void this.driver.dispose();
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

	private finalizeTurn(
		meta?: AgentTurnMeta,
		targetTurn?: NonNullable<UniversalSession["turn"]>,
		opts?: { errorMessage?: string; stopReason?: string; aborted?: boolean },
	): void {
		const turn = targetTurn ?? this.turn;
		if (!turn) return;
		const isFg = this.turn === turn;
		if (isFg) {
			this.clearSnapshotTimer();
			this.turn = null;
			this.turnConvId = null;
		} else {
			if (this.bgTurns.get(turn.conv.id) === turn) {
				this.bgTurns.delete(turn.conv.id);
			}
		}
		// 正常结束时，steeringQueue 中所有尚未收到 user_message_chunk 落气泡的条目（含已提交但刚好撞上本轮结束未被消费的插话）
		// 一律按原序转入 followUp 队列自动续跑，避免静默丢失；停止或异常结束时，已提交条目落为孤儿 user 气泡，不自动重跑。
		const pendingUncommittedSteers = !opts?.aborted
			? opts?.errorMessage
				? turn.steeringQueue.filter((item) => !item.committed)
				: [...turn.steeringQueue]
			: [];
		// 停止或异常结束时，保留已提交但尚未收到 user_message_chunk 落气泡的插话，避免静默丢失
		const orphanCommittedSteers =
			opts?.aborted || opts?.errorMessage ? turn.steeringQueue.filter((item) => item.committed) : [];
		this.clearTurnSteeringTimers(turn);
		turn.steeringQueue = [];
		const conv = turn.conv;
		this.cancelPendingQuestions(opts?.aborted ? "aborted" : "turn_finished", conv.id);
		const turnDriver = turn.driver;
		const turnModel = meta?.model ?? turn.model ?? this.currentModel;
		if (meta?.model && turn.model && meta.model !== turn.model) {
			console.warn(`[universal-session] 模型执行偏移 conv=${conv.id} expected=${turn.model} actual=${meta.model}`);
		}
		const turnWin =
			meta?.contextWindow ??
			meta?.usage?.contextWindow ??
			turn.contextWindow ??
			this.resolveCurrentModelContextWindow();
		const streamMsg = turn.streamingMessage;

		if (streamMsg) {
			// 记录本轮助手回复实际总耗时（毫秒）、TTFT 与纯活跃生成速率（OTPS），供前端持久化展示
			const nowTs = Date.now();
			if (turn.segStartAt != null) {
				turn.activeGenMs += Math.max(0, nowTs - turn.segStartAt);
				turn.segStartAt = null;
				turn.segLastAt = null;
			}
			const startTs = conv.turnTiming?.startedAt ?? streamMsg.timestamp ?? nowTs;
			if (typeof streamMsg.durationMs !== "number") {
				streamMsg.durationMs = Math.max(0, nowTs - startTs);
			}
			const firstTokenAt = conv.turnTiming?.firstTokenAt ?? turn.firstTokenAt ?? streamMsg.firstTokenAt ?? null;
			if (firstTokenAt) {
				streamMsg.ttftMs = Math.max(0, firstTokenAt - startTs);
				const genDurationMs = turn.activeGenMs > 0 ? turn.activeGenMs : Math.max(0, nowTs - firstTokenAt);
				if (genDurationMs > 0) {
					streamMsg.genDurationMs = genDurationMs;
				}
			}
			if (meta?.usage) {
				const u = meta.usage;
				const turnCostUSD = meta.costUSD ?? u.costUSD;
				const outTok = u.outputTokens ?? 0;
				streamMsg.usage = {
					inputTokens: u.inputTokens ?? 0,
					outputTokens: outTok,
					cacheReadTokens: u.cacheReadTokens ?? 0,
					cacheWriteTokens: u.cacheWriteTokens ?? 0,
					...(typeof turnCostUSD === "number" ? { costUSD: turnCostUSD } : {}),
				};
				const genMs = streamMsg.genDurationMs ?? 0;
				// 仅当活跃流式跨度可靠（>=250ms 且有增量跨度）时计算 tok/s，避免单包短回复被伪流钳出几百 tok/s 的假值
				if (outTok > 0 && genMs >= 250 && (turn.streamChunkCount >= 2 || genMs >= 500)) {
					streamMsg.tokensPerSec = Number((outTok / (genMs / 1000)).toFixed(1));
				} else {
					delete streamMsg.tokensPerSec;
				}
				if (conv.turnTiming) {
					conv.turnTiming.outputTokens = outTok;
					conv.turnTiming.inToolWait = false;
					if (typeof streamMsg.ttftMs === "number") conv.turnTiming.ttftMs = streamMsg.ttftMs;
					if (genMs > 0) {
						conv.turnTiming.genDurationMs = genMs;
						conv.turnTiming.activeGenMs = genMs;
					}
					if (typeof streamMsg.tokensPerSec === "number") conv.turnTiming.tokensPerSec = streamMsg.tokensPerSec;
					else delete conv.turnTiming.tokensPerSec;
				}
				// 以本轮实际执行模型为准，避免 streamMsg.model 残留旧值而 conv.lastModel 被覆盖造成分裂
				streamMsg.model = formatMessageModelForEngine(turnModel || streamMsg.model, this.engine);
			} else if (conv.turnTiming) {
				conv.turnTiming.inToolWait = false;
				if (typeof streamMsg.ttftMs === "number") conv.turnTiming.ttftMs = streamMsg.ttftMs;
				if (typeof streamMsg.genDurationMs === "number") {
					conv.turnTiming.genDurationMs = streamMsg.genDurationMs;
					conv.turnTiming.activeGenMs = streamMsg.genDurationMs;
				}
			}
			if (conv.turnTiming) {
				this.refreshLiveRequestUsage(turn, conv, true);
				if (Array.isArray(conv.turnTiming.stepUsages) && conv.turnTiming.stepUsages.length > 0) {
					streamMsg.stepUsages = conv.turnTiming.stepUsages;
				}
				if (conv.turnTiming.turnUsage) {
					const tu = conv.turnTiming.turnUsage;
					const totalTuIn = (tu.inputTokens ?? 0) + (tu.cacheReadTokens ?? 0) + (tu.cacheWriteTokens ?? 0);
					if (totalTuIn > 0) {
						streamMsg.usage = {
							inputTokens: tu.inputTokens ?? 0,
							outputTokens: tu.outputTokens ?? 0,
							cacheReadTokens: tu.cacheReadTokens ?? 0,
							cacheWriteTokens: tu.cacheWriteTokens ?? 0,
							...(streamMsg.usage?.costUSD !== undefined ? { costUSD: streamMsg.usage.costUSD } : {}),
						};
						const genMs = streamMsg.genDurationMs ?? 0;
						const outTok = tu.outputTokens ?? 0;
						if (outTok > 0 && genMs >= 250 && (turn.streamChunkCount >= 2 || genMs >= 500)) {
							streamMsg.tokensPerSec = Number((outTok / (genMs / 1000)).toFixed(1));
							conv.turnTiming.tokensPerSec = streamMsg.tokensPerSec;
						}
					}
				}
				if (!conv.turnTiming.lastRequestUsage && meta?.usage) {
					const u = meta.usage;
					const totalIn = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
					if (totalIn > 0) {
						conv.turnTiming.lastRequestUsage = {
							inputTokens: u.inputTokens ?? 0,
							outputTokens: u.outputTokens ?? 0,
							cacheReadTokens: u.cacheReadTokens ?? 0,
							cacheWriteTokens: u.cacheWriteTokens ?? 0,
						};
					}
				}
			}
			let skipEmptyPlaceholder = false;
			if (opts?.aborted) {
				streamMsg.stopReason = opts.stopReason ?? "aborted";
			} else if (opts?.errorMessage) {
				streamMsg.stopReason = opts.stopReason ?? "error";
				streamMsg.errorMessage = opts.errorMessage;
			} else {
				// 兜底检测“0 实质内容异常结束”（例如上游首字节超时断连但底层驱动未抛错），持久化可见错误提示与重试入口；
				// 若本轮前段（steer 落位前）已有实质回复，只是末尾落位用户插话后正常结束，则跳过空占位不误报零输出
				const hasSubstantive =
					turn.pendingToolResults.length > 0 ||
					streamMsg.content.some((b) => {
						if (!b || typeof b !== "object") return false;
						if (b.type === "text") return typeof b.text === "string" && b.text.trim().length > 0;
						if (b.type === "thinking") return typeof b.thinking === "string" && b.thinking.trim().length > 0;
						return true;
					});
				if (!hasSubstantive) {
					if (turn.hadPriorSegmentOutput) {
						skipEmptyPlaceholder = true;
					} else {
						const durSec = Math.max(1, Math.round((streamMsg.durationMs ?? 0) / 1000));
						const reason = meta?.stopReason && meta.stopReason !== "end_turn" ? meta.stopReason : "";
						const errZh = reason
							? `本轮异常结束（${reason}，耗时 ${durSec}s），未收到模型任何输出，请点击重试或切换模型`
							: `本轮未收到模型任何输出（可能因上游超时、连接中断或空响应，耗时 ${durSec}s），请点击重试或切换模型`;
						const errEn = reason
							? `Turn ended abnormally (${reason}, ${durSec}s) with no model output. Please retry or switch models.`
							: `No model output received (upstream timeout, dropped connection, or empty response after ${durSec}s). Please retry or switch models.`;
						streamMsg.stopReason = "error";
						streamMsg.errorMessage = errZh;
						if (isFg) {
							this.emitNotice("error", errZh, errEn);
						}
					}
				}
			}
			if (!skipEmptyPlaceholder) {
				reconcileHangingToolCallsOnTurnEnd(streamMsg, turn.pendingToolResults, {
					aborted: opts?.aborted,
					errorMessage: opts?.errorMessage,
				});
				conv.messages.push(streamMsg);
			}
			turn.streamingMessage = null;
			if (isFg) this.streamingMessage = null;
		}

		if (turn.pendingToolResults && turn.pendingToolResults.length > 0) {
			conv.messages.push(...turn.pendingToolResults);
			turn.pendingToolResults = [];
			if (isFg) this.pendingToolResults = [];
		}

		if (!conv.stats) {
			conv.stats = {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: turnWin, percent: null },
			};
		}

		if (meta?.usage) {
			const nu = normalizeTurnUsage({
				...meta.usage,
				contextTokens: meta.contextTokens ?? meta.usage.contextTokens,
				costUSD: meta.costUSD ?? meta.usage.costUSD,
			});
			if (nu) {
				conv.stats.tokens.input += nu.input;
				conv.stats.tokens.output += nu.output;
				conv.stats.tokens.cacheRead += nu.cachedRead;
				conv.stats.tokens.cacheWrite += nu.cacheWrite;
				conv.stats.tokens.total =
					conv.stats.tokens.input +
					conv.stats.tokens.output +
					conv.stats.tokens.cacheRead +
					conv.stats.tokens.cacheWrite;
				conv.stats.cost += nu.costUSD ?? 0;
				conv.stats.contextUsage = computeNormalizedContextUsage(nu.contextUsed, turnWin);
			}
		}

		// 使用本轮锁定的 driverSessionId（或回调显式返回的 sessionId），禁止读取可能已被 switchConversation 切换掉的全局 activeSessionId
		const turnSid = meta?.sessionId || turn.driverSessionId;
		if (turnSid && conv.driverSessionId !== turnSid) {
			this.setDriverSessionId(conv, turnSid);
		}
		if (isFg && turnDriver.consumeSlashCommandsChanged?.()) void this.pushSlashCommands();

		finishTurnTiming(conv);
		// 本轮结束时同步刷新一次后台任务列表，确保已完成的 agy 后台任务自动从输入框上方状态条消失
		this.bg.push();
		// 本轮结束时，若进度看板已全部完成，或跨轮未被更新且无运行中后台任务，自动关闭看板
		const currentPlan = this.convPlans.get(conv.id);
		if (currentPlan) {
			const allDone = currentPlan.steps.length > 0 && currentPlan.steps.every((s) => s.status === "done");
			const staleAcrossTurn = !turn.planTouched && !this.hasRunningBgTaskForConv(conv);
			if (allDone || staleAcrossTurn) {
				this.clearPlanClearTimer(conv.id);
				this.convPlans.delete(conv.id);
				this.emitPlanUpdated(conv.id, null, turn.cwd);
			}
		}
		const convEngine = conv.engine || this.engine || turnDriver.id;
		const applyStatsTokenDelta = (
			billed: { input: number; output: number; cacheRead: number; cacheWrite: number },
			next: { input: number; output: number; cacheRead: number; cacheWrite: number },
		) => {
			applyTokenBillingDelta(conv.stats?.tokens, billed, next);
		};
		// 锁定本轮收尾时算出的 agySyncedStep 作为异步补刷上界，防止 350ms 内新触发的后台唤醒步被误并入旧消息 stepUsages
		const turnMaxStepRef = { value: -1 };
		if ((convEngine === "agy" || convEngine === "agy-acp" || convEngine === "agy-quick") && streamMsg) {
			// 汇总步骤明细中由 bili 代理内部循环产生的额外 token（agy 的 meta.usage 不含被覆盖的中间轮次）
			const sumBiliStepTokens = (
				steps?: Array<{
					source?: string;
					inputTokens?: number;
					outputTokens?: number;
					cacheReadTokens?: number;
					cacheWriteTokens?: number;
				}>,
			) => {
				let input = 0;
				let output = 0;
				let cacheRead = 0;
				let cacheWrite = 0;
				if (Array.isArray(steps)) {
					for (const s of steps) {
						if (s.source !== "bili") continue;
						input += s.inputTokens ?? 0;
						output += s.outputTokens ?? 0;
						cacheRead += s.cacheReadTokens ?? 0;
						cacheWrite += s.cacheWriteTokens ?? 0;
					}
				}
				return { input, output, cacheRead, cacheWrite };
			};
			const billedBili = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			const applyBiliStatsDelta = (next: { input: number; output: number; cacheRead: number; cacheWrite: number }) => {
				applyStatsTokenDelta(billedBili, next);
			};
			// 同步阶段若已合并进 bili 多轮子请求，先将差值计入会累计统计（后续 350ms 补刷按差值防重）
			applyBiliStatsDelta(sumBiliStepTokens(streamMsg.stepUsages));
			this.reconcileAgyStatsFromMessages(conv);

			const sid = turnSid || conv.driverSessionId;
			const curSteps = streamMsg.stepUsages?.length ?? 0;
			const curLabels = (streamMsg.stepUsages ?? []).map((s) => s.label);
			if (sid) {
				const finalizedMsgId = streamMsg.id;
				const turnCwd = turn.cwd;
				// 短退避补读（350ms / 1000ms / 2500ms）：等待 transcript 落盘与 bili 样本刷新，避免单步回复收尾竞态导致当轮缓存率缺失
				const retryDelays = [350, 1000, 2500];
				const scheduleRefresh = (attempt: number) => {
					setTimeout(() => {
						void (async () => {
							if (this.disposed || this.isConvStreaming(conv.id)) return;
							const liveOpts = turnMaxStepRef.value >= 0 ? { maxStepIndex: turnMaxStepRef.value } : undefined;
							// 带本轮 transcript 探针预取 bili 样本：agy-quick 经 magpie 转发时可按样本签名反查真实 bili 会话
							await prefetchAgyBiliSamples(sid, true, liveOpts);
							if (this.disposed || this.isConvStreaming(conv.id)) return;
							if (!matchesTurnReceipt({ sessionId: sid }, { sessionId: conv.driverSessionId })) return;
							const targetIdx = conv.messages.findIndex((m) => m.id === finalizedMsgId);
							if (targetIdx < 0) return;
							// 等待期间若已出现新 user 或独立 agy-wakeup-* 消息，跳过回写防止串台
							for (let i = targetIdx + 1; i < conv.messages.length; i++) {
								const after = conv.messages[i];
								if (after?.role === "user" || (after?.role === "assistant" && after.id.startsWith("agy-wakeup-"))) {
									return;
								}
							}
							const live = findAgyTurnLiveUsage(sid, liveOpts);
							const labelsChanged =
								Boolean(live) &&
								live!.stepUsages.length === curSteps &&
								live!.stepUsages.some((s, i) => s.label !== curLabels[i]);
							if (!live || (live.stepUsages.length <= curSteps && !labelsChanged)) {
								if (attempt + 1 < retryDelays.length) {
									scheduleRefresh(attempt + 1);
								}
								return;
							}
							const targetMsg = conv.messages[targetIdx];
							if (targetMsg) {
								targetMsg.stepUsages = live.stepUsages;
								targetMsg.usage = {
									inputTokens: live.turnUsage.inputTokens ?? 0,
									outputTokens: live.turnUsage.outputTokens ?? 0,
									cacheReadTokens: live.turnUsage.cacheReadTokens ?? 0,
									cacheWriteTokens: live.turnUsage.cacheWriteTokens ?? 0,
									...(targetMsg.usage?.costUSD !== undefined ? { costUSD: targetMsg.usage.costUSD } : {}),
								};
								const genMs = targetMsg.genDurationMs ?? 0;
								if (live.turnOutputTokens > 0 && genMs >= 250) {
									targetMsg.tokensPerSec = Number((live.turnOutputTokens / (genMs / 1000)).toFixed(1));
								}
							}
							applyBiliStatsDelta(sumBiliStepTokens(live.stepUsages));
							this.reconcileAgyStatsFromMessages(conv);
							if (conv.turnTiming && !this.isConvStreaming(conv.id)) {
								conv.turnTiming.stepUsages = live.stepUsages;
								conv.turnTiming.lastRequestUsage = {
									inputTokens: live.latest.inputTokens ?? 0,
									outputTokens: live.latest.outputTokens ?? 0,
									cacheReadTokens: live.latest.cacheReadTokens ?? 0,
									cacheWriteTokens: live.latest.cacheWriteTokens ?? 0,
								};
								conv.turnTiming.turnUsage = {
									inputTokens: live.turnUsage.inputTokens ?? 0,
									outputTokens: live.turnUsage.outputTokens ?? 0,
									cacheReadTokens: live.turnUsage.cacheReadTokens ?? 0,
									cacheWriteTokens: live.turnUsage.cacheWriteTokens ?? 0,
								};
							}
							if (!conv.isEphemeral) this.store.saveConversation(turnCwd, conv);
							if (this.activeConvId === conv.id) this.flushSnapshot(true);
							this.notifyPeerViewers?.(turnCwd, conv.id, { conv });
						})().catch(() => {});
					}, retryDelays[attempt]);
				};
				scheduleRefresh(0);
			}
		}
		if (
			(convEngine === "codebuddy-acp" ||
				((convEngine === "claude-code" || convEngine === "claude") && isBillionContextEnabled())) &&
			streamMsg
		) {
			// cb 与启用 bili 的 claude/claude-code 的 ACP 只上报回合聚合 usage，改用 bili samples 重建逐次调用与代理内部重发
			const sid = turnSid || conv.driverSessionId;
			const userMsg = turn.userMessageId ? conv.messages.find((m) => m.id === turn.userMessageId) : null;
			const turnStartMs = typeof userMsg?.timestamp === "number" ? userMsg.timestamp : null;
			if (sid && turnStartMs !== null) {
				const finalizedMsgId = streamMsg.id;
				const cbCurSteps = streamMsg.stepUsages?.length ?? 0;
				const cbCurOut = streamMsg.usage?.outputTokens ?? 0;
				const billedCb = {
					input: streamMsg.usage?.inputTokens ?? 0,
					output: cbCurOut,
					cacheRead: streamMsg.usage?.cacheReadTokens ?? 0,
					cacheWrite: streamMsg.usage?.cacheWriteTokens ?? 0,
				};
				const retryDelays = [350, 1000, 2500];
				const scheduleCbRefresh = (attempt: number) => {
					setTimeout(() => {
						void (async () => {
							if (this.disposed || this.isConvStreaming(conv.id)) return;
							await prefetchBiliCacheSamples(sid, true);
							if (this.disposed || this.isConvStreaming(conv.id)) return;
							if (!matchesTurnReceipt({ sessionId: sid }, { sessionId: conv.driverSessionId })) return;
							const targetIdx = conv.messages.findIndex((m) => m.id === finalizedMsgId);
							if (targetIdx < 0) return;
							// 用下一条 user 消息时间戳作为本轮样本上界，防止把后续轮次并入本轮；
							// 不能因用户已发新消息就跳过回写——历史轮同样需要在点开时展示逐步缓存明细。
							let endMs: number | undefined;
							for (let i = targetIdx + 1; i < conv.messages.length; i++) {
								const ts = conv.messages[i]?.timestamp;
								if (conv.messages[i]?.role === "user" && typeof ts === "number") {
									endMs = ts;
									break;
								}
							}
							const live = findCodebuddyTurnUsage(sid, turnStartMs, endMs);
							if (
								!live ||
								live.stepUsages.length < cbCurSteps ||
								(live.stepUsages.length === cbCurSteps && live.turnOutputTokens <= cbCurOut)
							) {
								if (attempt + 1 < retryDelays.length) scheduleCbRefresh(attempt + 1);
								return;
							}
							const targetMsg = conv.messages[targetIdx];
							if (targetMsg) {
								targetMsg.stepUsages = live.stepUsages;
								targetMsg.usage = {
									...live.turnUsage,
									...(targetMsg.usage?.costUSD !== undefined ? { costUSD: targetMsg.usage.costUSD } : {}),
								};
								const genMs = targetMsg.genDurationMs ?? 0;
								if (live.turnOutputTokens > 0 && genMs >= 250) {
									targetMsg.tokensPerSec = Number((live.turnOutputTokens / (genMs / 1000)).toFixed(1));
								}
							}
							applyStatsTokenDelta(billedCb, {
								input: live.turnUsage.inputTokens ?? 0,
								output: live.turnUsage.outputTokens ?? 0,
								cacheRead: live.turnUsage.cacheReadTokens ?? 0,
								cacheWrite: live.turnUsage.cacheWriteTokens ?? 0,
							});
							// 若本轮仍是最新轮，同步用最后一次真实请求的上下文占用刷新 contextUsage，避免首轮展示旧值或估算偏差
							if (endMs === undefined) {
								const latestPrompt =
									(live.latest.inputTokens ?? 0) +
									(live.latest.cacheReadTokens ?? 0) +
									(live.latest.cacheWriteTokens ?? 0);
								if (latestPrompt > 0) {
									this.applyContextUsageUpdate(conv, {
										contextTokens: latestPrompt + (live.latest.outputTokens ?? 0),
									});
								}
							}
							// 仅当本轮仍是最新轮时更新 turnTiming，避免污染新一轮的实时指标
							if (endMs === undefined && conv.turnTiming && !this.isConvStreaming(conv.id)) {
								conv.turnTiming.stepUsages = live.stepUsages;
								conv.turnTiming.lastRequestUsage = live.latest;
								conv.turnTiming.turnUsage = live.turnUsage;
								if (live.turnOutputTokens > 0) conv.turnTiming.outputTokens = live.turnOutputTokens;
								if (typeof targetMsg?.tokensPerSec === "number") {
									conv.turnTiming.tokensPerSec = targetMsg.tokensPerSec;
								}
							}
							if (!conv.isEphemeral) this.store.saveConversation(turn.cwd, conv);
							if (this.activeConvId === conv.id) this.flushSnapshot(true);
							this.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
						})().catch(() => {});
					}, retryDelays[attempt]);
				};
				scheduleCbRefresh(0);
			}
		}
		if (turn.turnDiffCapture) {
			const diffCapture = turn.turnDiffCapture;
			const userMessageId = turn.userMessageId;
			const anchorUserMessageId = turn.turnDiffAnchorUserMessageId ?? userMessageId;
			const userPreview = turn.userPreview;
			turn.turnDiffCapture = null;
			void finalizeTurnDiff(diffCapture, { userMessageId, anchorUserMessageId, userPreview })
				.then((finalizedDiff) => {
					if (this.disposed) return;
					const nextList = upsertTurnDiff(conv.turnDiffs, finalizedDiff, diffCapture.turnId);
					if (nextList === conv.turnDiffs) return;
					conv.turnDiffs = nextList;
					if (!conv.isEphemeral) {
						this.store.saveConversation(turn.cwd, conv);
					}
					if (this.activeConvId === conv.id) {
						this.flushSnapshot();
					}
					this.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
				})
				.catch(() => {});
		}
		const finalText = turn.streamingText;
		turn.streamingThinking = "";
		turn.streamingText = "";
		if (isFg) {
			this.isStreaming = false;
			this.streamingThinking = "";
			this.streamingText = "";
		}
		conv.updatedAt = Date.now();
		conv.lastModel = turnModel;
		conv.lastThinking = turn.thinking;
		const turnPermMode = turnDriver.currentPermissionMode?.();
		if (turnPermMode) conv.lastPermissionMode = turnPermMode;
		const isAgyEngine = turnDriver.id === "agy" || turnDriver.id === "agy-acp";
		if (isAgyEngine && conv.driverSessionId && !conv.isEphemeral) {
			const prevSyncedStep = typeof conv.agySyncedStep === "number" ? conv.agySyncedStep : -1;
			conv.agySyncedStep = findAgyTurnWatermark(conv.driverSessionId, {
				lastAssistantText: finalText,
				lastStepUsage: this.extractLastStreamingAssistantStepUsage?.(conv),
				minStepIndex: prevSyncedStep,
			});
			// 仅当水位线确实向前推进（transcript 已落盘本轮步骤）时才锁定上界；
			// 若 transcript 尚滞后导致水位停留在旧值，保持 -1 避免 350/1000/2500ms 补刷被旧水位截断。
			if (conv.agySyncedStep > prevSyncedStep) {
				turnMaxStepRef.value = conv.agySyncedStep;
			}
		}
		// 新回合已用新尾部覆盖 transcript：解除回滚期的一次性同步抑制，恢复正常后台同步
		this.agyRollbackSyncSuppressed.delete(conv.id);
		if (!conv.isEphemeral) {
			// 收尾是同步契约（sink 的 onTurnComplete 不 await）：排队落盘，顺序由 store 写链保证。
			this.store.queueWrite(turn.cwd, conv);
		}
		if (!isFg) {
			// 后台轮次虽已切走，仍需监听其 transcript.jsonl 以捕获后台任务完成后的自动唤醒回复
			if (isAgyEngine && conv.driverSessionId && !conv.isEphemeral && !this.disposed) {
				this.watchAgyTranscript(conv, turn.cwd);
				const postTimer = setTimeout(() => this.syncAgyWakeupForConv(conv, turn.cwd), 300);
				postTimer.unref?.();
			}
			// 若后台轮次结束时用户正好停留在同工作区的该会话视图上，立即同步内存副本与前端快照
			if (!this.disposed && normalizePathKey(turn.cwd) === normalizePathKey(this.cwd)) {
				this.conversations.set(conv.id, conv);
				if (this.activeConvId === conv.id) {
					this.flushSnapshot(true);
				}
			}
			// 跨工作区后台轮次结束时也必须刷新会话列表与引擎运行态上报，避免漏报 finished
			if (!this.disposed) {
				void this.refreshSessions();
			}
			this.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });
			// 后台轮次已落盘完成，释放不再使用的后台 driver 进程
			try {
				void turnDriver.dispose();
			} catch {}
		} else {
			if (isAgyEngine && conv.driverSessionId && !conv.isEphemeral && !this.disposed) {
				this.watchAgyTranscript(conv, turn.cwd);
				const postTimer = setTimeout(() => this.syncAgyWakeupForConv(conv, turn.cwd), 300);
				postTimer.unref?.();
			}
			if (finalText && finalText.includes("[[")) {
				this.markerOrigins.set(conv.id, turn);
				// 只增不减会逐会话累积并吊住整份 conv/turn 对象：超限按插入序汰最老
				capEntries(this.markerOrigins, MAX_MARKER_ORIGINS);
				void this.markerSvc.handleAssistantText(conv.id, finalText);
			}
			// 若流式期间用户曾切走并在浏览其他会话，后台完成后静默把底层 driver/model 同步到当前查看会话
			if (this.activeConvId && this.activeConvId !== conv.id && !this.disposed) {
				const viewed = this.activeConv;
				if (this.pendingResumeConvId === viewed.id) {
					this.pendingResumeConvId = null;
					// 用户正停留在仍在后台运行的会话上：前台轮次结束后把它接回前台，避免 activeConvId 指向后台会话但 isStreaming=false
					if (this.bgTurns.has(viewed.id) && this.driverFactory) {
						this.attachBgTurnToForeground(viewed.id);
					} else if (viewed.driverSessionId) {
						void this.driver.resumeSession(viewed.driverSessionId).catch(() => {});
						if (isAgyEngine && !viewed.isEphemeral) {
							this.syncAgyWakeupForConv(viewed, this.cwd);
							this.watchAgyTranscript(viewed, this.cwd);
						}
					}
				}
				if (this.pendingModelRestoreConvId === viewed.id) {
					this.pendingModelRestoreConvId = null;
					void this.restoreConversationModel(viewed, { flushAfter: true }).catch(() => {});
				}
			}
		}
		if (orphanCommittedSteers.length > 0) {
			const fallbackTs = Date.now();
			for (const item of orphanCommittedSteers) {
				const content: UiMessage["content"] = [];
				if (item.text) {
					content.push({ type: "text", text: item.text });
				}
				if (Array.isArray(item.attachments)) {
					for (const att of item.attachments) {
						if (att.imageData) {
							content.push({ type: "image", data: att.imageData, mimeType: att.mimeType || "image/png" });
						}
					}
				}
				if (content.length === 0) {
					content.push({ type: "text", text: "" });
				}
				conv.messages.push({
					id: `u-${fallbackTs}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content,
					timestamp: item.createdAt || fallbackTs,
				});
			}
		}
		if (pendingUncommittedSteers.length > 0 && !this.disposed) {
			const converted = pendingUncommittedSteers.map((item) =>
				createQueuedEntry(item.text, { id: item.id, attachments: item.attachments, createdAt: item.createdAt }),
			);
			this.unshiftFollowUpQueue(conv.id, converted);
		}
		if (isFg) {
			this.flushSnapshot();
			void this.refreshSessions();
			this.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });
		} else if (pendingUncommittedSteers.length > 0 && !this.disposed) {
			if (this.activeConvId === conv.id && normalizePathKey(turn.cwd) === normalizePathKey(this.cwd)) {
				this.flushSnapshot();
			}
			void this.refreshSessions();
			this.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });
		}

		if (!this.disposed && !opts?.aborted && !this.switchingProject && !this.abortPromise) {
			const dispatchNextFollowUp = () => {
				if (this.disposed || this.switchingProject || this.abortPromise || this.isConvStreaming(conv.id)) return;
				const next = this.shiftFollowUpQueue(conv.id);
				if (!next) return;
				const shouldRunBg = this.activeConvId !== conv.id || normalizePathKey(turn.cwd) !== normalizePathKey(this.cwd);
				if (!shouldRunBg) {
					this.flushSnapshot(true);
				} else {
					this.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
				}
				void this.prompt(next.text, next.attachments, undefined, conv, "", {
					background: shouldRunBg,
					cwd: turn.cwd,
					requeueEntry: next,
				});
			};
			// 若队首是刚发不久、尚未过缓冲窗的 !committed 插话，保留剩余缓冲时间供用户撤回/删除；
			// 已 committed 的插话或原本就在 followUpQueue 中的排队消息仍立即续跑。
			const firstPending = pendingUncommittedSteers[0];
			const steerDelayMs = Math.round(
				normalizeAgySteerDelaySec(this.stateStore?.getSettingsSnapshot(this.clientId)?.agySteerDelaySec) * 1000,
			);
			const remainingGraceMs =
				firstPending && !firstPending.committed && steerDelayMs > 0
					? Math.max(0, (firstPending.createdAt ?? Date.now()) + steerDelayMs - Date.now())
					: 0;
			if (remainingGraceMs > 0) {
				if (isFg) this.flushSnapshot(true);
				this.clearDeferredFollowUpTimer(conv.id);
				const timer = setTimeout(() => {
					this.deferredFollowUpTimers.delete(conv.id);
					dispatchNextFollowUp();
				}, remainingGraceMs);
				timer.unref?.();
				this.deferredFollowUpTimers.set(conv.id, timer);
			} else {
				dispatchNextFollowUp();
			}
		}
	}

	private clearTurnSteeringTimers(turn: NonNullable<UniversalSession["turn"]> | null | undefined): void {
		if (!turn) return;
		for (const item of turn.steeringQueue) {
			if (item.timer) {
				clearTimeout(item.timer);
				item.timer = null;
			}
		}
	}

	/** 1.5s 缓冲窗到期后，正式将 steer 消息通过 SendUserCascadeMessage 注入底层引擎 */
	private async commitSteerItem(turn: NonNullable<UniversalSession["turn"]>, itemId: string): Promise<void> {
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
			res = await turn.driver.steerTurn(sessionId, item.text, item.attachments);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.fallbackSteerToFollowUp(turn, item.id, `插队发送异常（${msg}），已自动降级为排队发送`);
			return;
		}
		if (!res.ok) {
			this.fallbackSteerToFollowUp(turn, item.id, `插队发送失败（${res.reason || "未知原因"}），已自动降级为排队发送`);
		}
	}

	private fallbackSteerToFollowUp(turn: NonNullable<UniversalSession["turn"]>, itemId: string, noticeZh: string): void {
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
	private handleUserMessageChunk(turn: NonNullable<UniversalSession["turn"]>, chunkText: string): void {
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
				(convEngine === "agy" || convEngine === "agy-acp" || convEngine === "agy-quick") && sid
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
		} else if (!matchedSteer) {
			// 若未匹配到新 steer 且上一条刚插入过 user 消息（多 chunk 拆分回流），避免重复插入空助手气泡与重复 user 消息
			const lastMsg = conv.messages.at(-1);
			if (lastMsg?.role === "user") {
				const firstText = lastMsg.content.find((b) => b.type === "text");
				if (firstText && "text" in firstText && typeof firstText.text === "string") {
					firstText.text += chunkText;
					// 仅当会话未记录 engine，或在同属编码模式 agy / agy-acp 之间时更新归属
					if (
						!conv.engine ||
						((this.engine === "agy" || this.engine === "agy-acp") &&
							(conv.engine === "agy" || conv.engine === "agy-acp"))
					) {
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
			model: turn.model,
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

	private permModeCtx(driver = this.driver) {
		return { engine: this.engine, clientId: this.clientId, driver, stateStore: this.stateStore };
	}

	private enginePlanMode(): boolean {
		return this.driver.currentPermissionMode?.() === ENGINE_PLAN_MODE;
	}

	/**
	 * `/plan` → 引擎官方 plan 模式（ACP `session/set_mode`），而不是 pi-web-ui 应用层的只读工具闸门。
	 * 应用层闸门只在 pi 引擎存在；在这里必须落到引擎侧，否则 `/plan` 会静默空转（用户以为切了）。
	 */
	async setEnginePlanMode(enabled: boolean): Promise<void> {
		const conv = this.activeConv;
		const res = toggleEnginePlanMode(
			this.permModeCtx(),
			enabled,
			conv,
			Boolean(conv && this.isConvStreaming(conv.id)),
			this.planModePrevByConv,
		);
		if (res.reason === "unsupported") {
			return this.emitNotice(
				"warning",
				`${this.driver.name} 引擎没有计划模式（权限模式清单里没有 plan），/plan 未生效`,
				`${this.driver.name} has no plan mode (no "plan" permission mode); /plan had no effect`,
			);
		}
		if (res.reason === "already-on") return this.emitNotice("info", "当前已在计划模式", "Already in plan mode");
		if (res.reason === "already-off") return this.emitNotice("info", "当前不在计划模式", "Not in plan mode");
		if (!res.ok || !res.mode)
			return this.emitNotice(
				"warning",
				"计划模式切换失败，权限模式未改",
				"Plan mode toggle failed; permission mode unchanged",
			);
		if (res.persistConv && conv) this.store.queueWrite(this.cwd, conv);
		this.pushClaudePermission();
		if (res.mode === ENGINE_PLAN_MODE) {
			this.emitNotice(
				"info",
				"📋 已进入计划模式：由引擎按只读规划执行，实施前需你放行",
				"📋 Plan mode on: the engine plans read-only until you approve",
			);
			return;
		}
		this.emitNotice(
			"info",
			`已退出计划模式，权限模式恢复为「${res.mode}」`,
			`Plan mode off; permission mode restored to "${res.mode}"`,
		);
	}

	/** UI setting: engine permission mode (blank new chat updates per-engine default; history conv only updates itself). */
	async setClaudePermissionMode(mode: string): Promise<void> {
		if (!this.driver.permissionModeOptions?.()?.length) return;
		const conv = this.activeConv;
		const res = applyUserPermissionMode(this.permModeCtx(), mode, conv, Boolean(conv && this.isConvStreaming(conv.id)));
		if (!res.ok)
			return this.emitNotice(
				"warning",
				`未知权限模式「${mode}」，默认未改`,
				`Unknown permission mode "${mode}"; setting unchanged`,
			);
		if (res.persistConv && conv) this.store.queueWrite(this.cwd, conv);
		this.pushClaudePermission();
	}

	pushClaudePermission(): void {
		const options = this.driver.permissionModeOptions?.();
		if (!options || options.length === 0) return;
		this.send({ type: "claude_permission", modes: options, current: this.driver.currentPermissionMode?.() ?? "" });
	}

	/** Approval reply routed here from dispatch (`tool_approval_response`). */
	/**
	 * Wrap a sink so late callbacks from a superseded turn are dropped.
	 *
	 * Only *functions* are wrapped: plain data such as `supportsApproval` must pass through
	 * unchanged, otherwise `sink.supportsApproval === true` reads as a function and the
	 * driver concludes there is no approval channel. The wrapper also has to return the
	 * call's value, or async sink methods never resolve.
	 */
	private guardSink(sink: AgentEventSink, isCurrent: () => boolean): AgentEventSink {
		return new Proxy(sink, {
			get: (target, key: keyof AgentEventSink) => {
				const value = target[key];
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (!isCurrent()) return undefined;
					return (value as (...args: unknown[]) => unknown).apply(target, args);
				};
			},
		});
	}

	/**
	 * Ask the UI to approve one engine tool call. Shared by the session driver and its
	 * subagents: subagent prompts are surfaced in the parent conversation so a human can
	 * answer them, and they keep the same safety rails (deny when nobody is attached,
	 * watchdog for unattended clients).
	 */
	private requestApproval(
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
		const id = `${opts?.idPrefix ?? ""}${requestId}`;
		const convId = opts?.conversationId ?? this.turnConvId ?? this.activeConvId;
		const approval: UiToolApproval = {
			id,
			toolCallId: `tc-${requestId}`,
			toolName,
			params,
			reason: opts?.reason ?? "",
			reasonEn: opts?.reasonEn ?? "",
			scopeless: true,
			...(opts?.disableEdit ? { disableEdit: true } : {}),
			...(convId ? { conversationId: convId } : {}),
			...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
			...(opts?.suggestions ? { suggestions: opts.suggestions } : {}),
		} as UiToolApproval;
		this.approvalCoordinator.enqueue({
			id,
			requestId,
			toolName,
			approval,
			meta: driver,
			onRespond: (decision, editedParams, reason) => {
				void (driver ?? this.driver).respondApproval(requestId, decision, editedParams, reason);
			},
		});
	}

	resolveToolApproval(
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
		_scope?: unknown,
	): boolean {
		return this.approvalCoordinator.resolve(id, decision, editedParams, reason);
	}

	/** Deny every outstanding approval (turn aborted/ended) so the engine never hangs. */
	private denyPendingApprovals(reason: string, convId?: string): void {
		this.approvalCoordinator.denyAll(reason, convId);
	}

	/** 当前会话挂起的首个审批（快照恢复用：前端 approvals 会在每次 snapshot 时被覆盖） */
	private getPendingApprovalForConv(convId: string): UiToolApproval | null {
		return this.approvalCoordinator.getFirstForConv(convId);
	}

	/** 当前会话所有挂起审批（多端同步与断线重连恢复） */
	private getPendingApprovalsForConv(convId: string): UiToolApproval[] {
		return this.approvalCoordinator.getAllForConv(convId);
	}

	/** 获取指定会话当前挂起的首个交互式问卷（用于快照恢复与多端同步） */
	private getPendingQuestionForConv(convId: string): UiPendingQuestion | null {
		for (const entry of this.pendingQuestions.values()) {
			if (!entry.pending.conversationId || entry.pending.conversationId === convId) {
				return entry.pending;
			}
		}
		return null;
	}

	/** 接收驱动发起的交互式提问（如 ACP elicitation/create），推送原生问卷弹窗至前端与协同端 */
	private requestQuestion(
		requestId: string,
		questions: UiQuestion[],
		driver: BaseAgentDriver,
		opts?: { idPrefix?: string; conversationId?: string; conversationTitle?: string },
	): void {
		const id = `${opts?.idPrefix ?? ""}${requestId}`;
		const convId = opts?.conversationId ?? this.turnConvId ?? this.activeConvId;
		if (this.sinks.size === 0) {
			void driver.respondQuestion(requestId, [], true, "no attached client");
			return;
		}
		const pending: UiPendingQuestion = {
			id,
			questions,
			...(convId ? { conversationId: convId } : {}),
			...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
		};
		this.pendingQuestions.set(id, { requestId, driver, pending });
		this.send({
			type: "question_pending",
			id,
			questions,
			...(convId ? { conversationId: convId } : {}),
			...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
		});
		if (convId) {
			this.notifyPeerViewers?.(this.cwd, convId);
		}
	}

	/** 处理前端提交或取消的问卷应答，并支持跨端委托给正在运行该会话的宿主端 */
	resolveQuestion(id: string, answers: QuestionAnswer[], cancelled?: boolean, cancelReason?: string): boolean {
		const entry = this.pendingQuestions.get(id);
		if (!entry) {
			const peerOwner = this.findStreamingPeer?.(this.cwd, this.activeConvId);
			if (peerOwner && peerOwner !== this) {
				return peerOwner.resolveQuestion(id, answers, cancelled, cancelReason);
			}
			return false;
		}
		this.pendingQuestions.delete(id);
		void (entry.driver ?? this.driver).respondQuestion(entry.requestId, answers, cancelled, cancelReason);
		this.send({ type: "question_retracted", id });
		if (entry.pending.conversationId) {
			this.notifyPeerViewers?.(this.cwd, entry.pending.conversationId);
		}
		return true;
	}

	/** 回合结束或中止时自动撤回未回答的问卷，避免驱动或前端弹窗悬空 */
	private cancelPendingQuestions(reason: string, convId?: string): void {
		if (this.pendingQuestions.size === 0) return;
		const notifiedConvs = new Set<string>();
		for (const [id, entry] of [...this.pendingQuestions.entries()]) {
			if (convId && entry.pending.conversationId && entry.pending.conversationId !== convId) continue;
			this.pendingQuestions.delete(id);
			void (entry.driver ?? this.driver).respondQuestion(entry.requestId, [], true, reason);
			this.send({ type: "question_retracted", id });
			if (entry.pending.conversationId) notifiedConvs.add(entry.pending.conversationId);
		}
		for (const cid of notifiedConvs) {
			this.notifyPeerViewers?.(this.cwd, cid);
		}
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
		const steerSettingOn = this.stateStore?.getSettingsSnapshot(this.clientId)?.agySteerOnSend ?? true;
		const steerAsQueueByCapability = driver?.capabilities?.steerAsQueue === true;
		const forceFollowUp =
			queue === true ||
			((this.engine === "agy-acp" || this.engine === "agy-quick") && !steerSettingOn) ||
			steerAsQueueByCapability;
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
			const delayMs = Math.round(
				normalizeAgySteerDelaySec(this.stateStore?.getSettingsSnapshot(this.clientId)?.agySteerDelaySec) * 1000,
			);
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
		this.activeConvId = newConv.id;
		this.pruneUnstartedDrafts(newConv.id);
		if (this.isStreaming && this.turnConvId && this.turnConvId !== newConv.id) {
			this.pendingResumeConvId = newConv.id;
			// 后台流式期间新建空白对话，等后台结束后再将共享 driver/currentModel 还原到项目默认模型
			this.pendingModelRestoreConvId = newConv.id;
		} else {
			this.pendingModelRestoreConvId = null;
			if (restoreConversationPermissionMode(this.permModeCtx(), newConv)) this.pushClaudePermission();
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
		// 切换会话前立即取消旧会话尚未发出的防抖快照，避免旧会话在途增量或全量包抢占通道
		this.snapshotScheduler.cancel();
		let conv = this.conversations.get(id);
		if (!(this.turnConvId === id && this.isStreaming)) {
			// 单会话切换直接按 id 加载，不再先全目录扫 listConversations；原生 agy-* 会在下方 syncAgyWakeupForConv 精准同步
			const fresh = this.store.loadConversation(this.cwd, id);
			if (fresh && (!conv || fresh.updatedAt > conv.updatedAt)) {
				// 从磁盘重载会话时，保留内存中已有但尚未过期的 turnTiming（防止刷丢完成时间/速率）
				if (conv?.turnTiming && !fresh.turnTiming && fresh.messages.length === conv.messages.length) {
					fresh.turnTiming = conv.turnTiming;
				}
				conv = fresh;
				this.conversations.set(conv.id, conv);
			}
		}
		if (!conv) {
			conv = this.store.loadConversation(this.cwd, id) ?? undefined;
			if (conv) this.conversations.set(conv.id, conv);
		}
		if (!conv && typeof this.stateStore?.getRecentProjects === "function") {
			const projects = await this.stateStore.getRecentProjects(this.clientId);
			const candidateProjects: string[] = [];
			for (const proj of projects) {
				const p = typeof proj === "string" ? proj : proj?.path;
				if (!p || p === this.cwd) continue;
				candidateProjects.push(p);
			}
			// 第一遍：O(1) 按文件直接探测目标会话，避免把无关项目全目录 listConversations 扫一遍
			for (const p of candidateProjects) {
				const found = this.store.loadConversation(p, id);
				if (found) {
					await this.setCwd(p, { targetConv: found, deferSnapshot: true });
					conv = this.conversations.get(id) ?? found;
					this.conversations.set(conv.id, conv);
					break;
				}
			}
			// 原生 agy-* 会话若未在磁盘命中，直接从 agy 索引精准反查所属工作区，避免盲扫其他项目
			if (!conv && id.startsWith("agy-")) {
				const workspaces = findAgyConversationWorkspaces(id.slice(4));
				for (const ws of workspaces) {
					if (!ws || ws === this.cwd || !existsSync(ws)) continue;
					let found = this.store.loadConversation(ws, id);
					if (!found) {
						this.store.listConversationSummaries(ws);
						found = this.store.loadConversation(ws, id);
					}
					if (found) {
						await this.setCwd(ws, { targetConv: found, deferSnapshot: true });
						conv = this.conversations.get(id) ?? found;
						this.conversations.set(conv.id, conv);
						break;
					}
				}
			}
			// 兜底：若目标会话尚未从外部 CLI 落盘到磁盘，再回退逐项目触发列表同步
			if (!conv) {
				for (const p of candidateProjects) {
					this.store.listConversationSummaries(p);
					const found = this.store.loadConversation(p, id);
					if (found) {
						await this.setCwd(p, { targetConv: found, deferSnapshot: true });
						conv = this.conversations.get(id) ?? found;
						this.conversations.set(conv.id, conv);
						break;
					}
				}
			}
		} else if (!conv && id.startsWith("agy-")) {
			// 无 recentProjects 时，直接从 agy 索引反查工作区路径并同步切换
			const workspaces = findAgyConversationWorkspaces(id.slice(4));
			for (const ws of workspaces) {
				if (!ws || ws === this.cwd || !existsSync(ws)) continue;
				let found = this.store.loadConversation(ws, id);
				if (!found) {
					this.store.listConversationSummaries(ws);
					found = this.store.loadConversation(ws, id);
				}
				if (found) {
					await this.setCwd(ws, { targetConv: found, deferSnapshot: true });
					conv = this.conversations.get(id) ?? found;
					this.conversations.set(conv.id, conv);
					break;
				}
			}
		}
		if (conv) {
			this.activeConvId = conv.id;
			this.pruneUnstartedDrafts(conv.id);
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
				if (conv.driverSessionId) {
					await this.driver.resumeSession(conv.driverSessionId).catch(() => {});
					if ((this.driver.id === "agy" || this.driver.id === "agy-acp") && !conv.isEphemeral && !this.disposed) {
						this.watchAgyTranscript(conv, this.cwd);
					}
				}
				// 切回历史会话时恢复该会话上次使用的模型，避免沿用全局模型导致上游 Prompt Cache 失效
				await this.restoreConversationModel(conv);
			}
			this.rememberEngineSession(conv);
		} else {
			this.emitNotice(
				"warning",
				"未能找到目标会话，已保持在当前对话",
				"Target conversation not found, staying on current conversation",
			);
		}
		this.flushSnapshot(true);
		// 切换会话后同步推送后台任务列表，避免上一个会话的 agy 只读任务残留到新会话视图
		this.bg.push();
		// 先让首屏快照发出，再在下一事件循环刷新侧边栏与按文件指纹校验 agy transcript，避免跨项目/冷目录全量扫描堵住首屏
		const switchGen = this.projectGeneration;
		const switchCwd = this.cwd;
		const shouldAsyncAgySync = Boolean(
			conv &&
			conv.driverSessionId &&
			(this.driver.id === "agy" || this.driver.id === "agy-acp") &&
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
				this.activeConvId = draft.id;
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
			? this.store.loadConversation(resolvedCwd, targetConvId, { allowSiblingEngines: true })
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
			this.activeConvId = fresh.id;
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
					if ((this.driver.id === "agy" || this.driver.id === "agy-acp") && !fresh.isEphemeral && !this.disposed) {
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

	private async restoreConversationModel(
		conv: UniversalConversation,
		opts?: { silent?: boolean; flushAfter?: boolean },
	): Promise<void> {
		if (!conv) return;
		if (restoreConversationPermissionMode(this.permModeCtx(), conv)) this.pushClaudePermission();
		const restoreThinkingForConv = (stateChangedSoFar: boolean): void => {
			// 思考强度跟会话走：优先该会话上一次实际使用的档位（用户手动改过就以改后的为准），
			// 老会话没记录时回落全局记忆（按模型 → 全局默认），最后统一 clamp 到当前模型支持的档位。
			const desiredThinking =
				conv.lastThinking ??
				(this.currentModel ? getModelThinkingLevelFromSettings(this.currentModel, this.agentDir) : undefined) ??
				this.thinkingLevel;
			const supportedThinking = this.getAvailableThinkingLevels(this.currentModel);
			const nextThinking =
				supportedThinking.length > 0
					? clampThinkingLevelToAvailable(desiredThinking, supportedThinking)
					: desiredThinking;
			let changed = stateChangedSoFar;
			if (nextThinking !== this.thinkingLevel) {
				this.applyCurrentThinking(nextThinking);
				changed = true;
			}
			if (changed && opts?.flushAfter && !this.switchingProject && !this.disposed && this.activeConvId === conv.id) {
				this.flushSnapshot();
			}
		};
		const rawConvModel = this.resolveConversationModelId(conv);
		const rawTarget =
			rawConvModel || (conv.messages.length === 0 ? this.resolveNewChatModel() : this.resolveProjectDefaultModel());
		if (!rawTarget) {
			restoreThinkingForConv(false);
			return;
		}
		const targetModel = this.normalizeModelForCurrentDriver(rawTarget);
		if (!targetModel) {
			restoreThinkingForConv(false);
			return;
		}
		// 仅当已拉取过完整动态模型列表且目标是会话历史模型时才按 modelsMap 过滤；静态种子列表可能缺少新模型，禁止在 listModels 完成前静默丢弃
		if (
			rawConvModel &&
			this.dynamicModelsLoaded &&
			this.modelsMap &&
			this.modelsMap.size > 0 &&
			!this.modelsMap.has(targetModel)
		) {
			restoreThinkingForConv(false);
			return;
		}
		const prevModel = this.currentModel;
		const prevAnnounced = this.lastAnnouncedModel ?? prevModel;
		let stateChanged = false;
		if (prevModel !== targetModel) {
			await this.applyCurrentModel(targetModel);
			stateChanged = true;
		}
		restoreThinkingForConv(stateChanged);
		if (!opts?.silent) {
			this.lastAnnouncedModel = targetModel;
			if (prevAnnounced !== targetModel) {
				const info = this.resolveCurrentModelInfo();
				this.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
			}
		}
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

	async renameConversation(id: string, name: string): Promise<void> {
		const trimmed = (name ?? "").trim();
		if (!trimmed) return;
		const conv = this.conversations.get(id);
		if (conv) {
			conv.title = trimmed;
			conv.titleManual = true;
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				await this.store.saveConversation(this.cwd, conv);
			}
			if (this.stateStore) {
				this.stateStore.saveSessionTitle(this.cwd, id, trimmed);
			}
			this.flushSnapshot();
			void this.refreshSessions();
		}
	}

	async renameSession(path: string, name: string): Promise<void> {
		const trimmed = (name ?? "").trim();
		if (!trimmed) return;
		const id = path.trim() || this.activeConvId;
		const conv = this.conversations.get(id) ?? (this.activeConvId === id ? this.activeConv : null);
		if (conv) {
			conv.title = trimmed;
			conv.titleManual = true;
			conv.updatedAt = Date.now();
			if (!conv.isEphemeral) {
				await this.store.saveConversation(this.cwd, conv);
			}
			if (this.stateStore) {
				this.stateStore.saveSessionTitle(this.cwd, id, trimmed);
			}
			this.flushSnapshot();
			void this.refreshSessions();
			return;
		}
		const saveCwd = (await this.resolveConversationCwd(id)) ?? this.cwd;
		this.store.renameConversation(saveCwd, id, trimmed);
		if (this.stateStore) {
			this.stateStore.saveSessionTitle(saveCwd, id, trimmed);
		}
		this.flushSnapshot();
		void this.refreshSessions();
	}

	/** 查找指定会话 ID 所属的工作目录（优先前端提示目录与当前 cwd，其次遍历最近项目及 agy 全局工作区索引） */
	private async resolveConversationCwd(id: string, cwdHint?: string): Promise<string | null> {
		const trimmedHint = cwdHint?.trim();
		if (trimmedHint && this.store.loadConversation(trimmedHint, id)) {
			return trimmedHint;
		}
		if (this.store.loadConversation(this.cwd, id)) return this.cwd;
		if (typeof this.stateStore?.getRecentProjects === "function") {
			const projects = await this.stateStore.getRecentProjects(this.clientId);
			for (const p of projects) {
				if (p?.path && this.store.loadConversation(p.path, id)) {
					return p.path;
				}
			}
		}
		// 原生 agy-* 会话可能尚未在本地 universal-sessions 落盘，从全局索引反查所属工作区
		if (id.startsWith("agy-")) {
			const workspaces = findAgyConversationWorkspaces(id.slice(4));
			for (const ws of workspaces) {
				if (!ws || !existsSync(ws)) continue;
				if (this.store.loadConversation(ws, id)) return ws;
				this.store.listConversationSummaries(ws);
				if (this.store.loadConversation(ws, id)) return ws;
				return ws;
			}
		}
		// 若调用方明确传入了有效目录（例如跨项目列表项自带的 cwd，或尚未落盘的原生会话），直接以该目录为准
		if (trimmedHint && existsSync(trimmedHint)) {
			return trimmedHint;
		}
		return null;
	}

	async deleteSession(path: string, cwdHint?: string): Promise<void> {
		const targetId = path.trim() || this.activeConvId;
		const targetCwd = await this.resolveConversationCwd(targetId, cwdHint);
		if (!targetCwd) {
			this.emitNotice(
				"warning",
				"未找到该对话所属的项目目录，无法删除",
				"Could not locate the project directory for this conversation; delete aborted",
			);
			return;
		}
		await this.store.deleteConversation(targetCwd, targetId);
		this.planModePrevByConv.delete(targetId);
		this.stateStore?.deleteSessionTitle(targetCwd, targetId);
		if (this.conversations.has(targetId)) {
			await this.dismissConversation(targetId, true, true);
		} else {
			void this.refreshSessions();
			if (normalizePathKey(targetCwd) !== normalizePathKey(this.cwd)) {
				this.sendSessionList(targetCwd, this.sessionConversations(targetCwd).list);
			}
			this.flushSnapshot();
		}
	}

	async dismissConversation(id: string, withFinishedSubagents = false, force = false): Promise<void> {
		const conv = this.conversations.get(id);
		if (!conv) return;

		if (withFinishedSubagents) {
			const kids = Array.from(this.conversations.values()).filter(
				(c) => c.isSubagent && c.subagentParentId === id && !c.subagentStreaming,
			);
			for (const kid of kids) {
				await this.dismissConversation(kid.id, false, force);
			}
		}

		if (conv.isSubagent && conv.subagentStreaming) {
			await this.stopSubagent(id);
		}

		this.stopAgyWatcher(id);
		this.agyRollbackSyncSuppressed.delete(id);
		this.conversations.delete(id);
		this.sessionDrafts.delete(id);
		this.markerOrigins.delete(id);

		if (this.activeConvId === id) {
			const nonSubagents = Array.from(this.conversations.values()).filter((c) => !c.isSubagent);
			if (nonSubagents.length > 0) {
				this.activeConvId = nonSubagents[0].id;
			} else {
				const anyRemaining = Array.from(this.conversations.values());
				if (anyRemaining.length > 0) {
					this.activeConvId = anyRemaining[0].id;
				} else {
					await this.newChat();
					return;
				}
			}
		}
		this.flushSnapshot();
		void this.refreshSessions();
	}

	async dismissFinishedSubagents(parentId?: string): Promise<void> {
		const targets = Array.from(this.conversations.values()).filter(
			(c) => c.isSubagent && !c.subagentStreaming && (!parentId || c.subagentParentId === parentId),
		);
		for (const t of targets) {
			await this.dismissConversation(t.id, false, true);
		}
	}

	async pinSession(path: string, pinned: boolean): Promise<void> {
		const targetId = path.trim() || this.activeConvId;
		await this.setConversationPinned(targetId, pinned);
	}

	async setConversationPinned(id: string, pinned: boolean): Promise<void> {
		const conv = this.conversations.get(id);
		if (conv) {
			conv.pinned = pinned;
			if (!conv.isEphemeral) {
				await this.store.pinConversation(this.cwd, id, pinned);
			}
			if (this.stateStore) {
				this.stateStore.setSessionPinned(this.cwd, id, pinned);
			}
			this.flushSnapshot();
			void this.refreshSessions();
		}
	}

	saveDraft(sessionId: string, text: string, ts: number): void {
		this.sessionDrafts.save(sessionId, text, ts);
	}

	/**
	 * 计算回退/编辑消息时应一并截断紧邻前置 file 自定义消息卡片的起始索引
	 */
	private computeCutIndexForMessage(conv: UniversalConversation, idx: number): number {
		let cutIdx = idx;
		while (
			cutIdx > 0 &&
			conv.messages[cutIdx - 1]?.role === "custom" &&
			(conv.messages[cutIdx - 1] as { customType?: string })?.customType === "file"
		) {
			cutIdx--;
		}
		return cutIdx;
	}

	/**
	 * 在本地截断消息前，按需同步执行底层驱动的原生回滚（若回滚到无任何前置 user 消息，则清空 driverSessionId）
	 */
	private async applyNativeRollbackBeforeCut(
		conv: UniversalConversation,
		idx: number,
		cutIdx: number,
	): Promise<boolean> {
		const targetMsg = conv.messages[idx];
		let revertIdx = idx;
		let inclusive = false;
		if (targetMsg?.role !== "user") {
			// 点击非 user 消息（如 assistant 回复）回退时，定位其之前最近一条 user 消息并保留该轮用户输入
			revertIdx = -1;
			for (let i = cutIdx - 1; i >= 0; i--) {
				if (conv.messages[i]?.role === "user") {
					revertIdx = i;
					inclusive = true;
					break;
				}
			}
		}

		// 若回滚到第 0 条 user 消息或保留区间已无 user 消息，则直接重置底层会话绑定
		if (revertIdx < 0) {
			this.setDriverSessionId(conv, undefined);
			return true;
		}
		let userTurnIndex = 0;
		for (let i = 0; i < revertIdx; i++) {
			if (conv.messages[i]?.role === "user") {
				userTurnIndex++;
			}
		}
		if (!inclusive && userTurnIndex === 0) {
			this.setDriverSessionId(conv, undefined);
			return true;
		}

		if (typeof this.driver.revertToTurn !== "function") {
			this.emitNotice(
				"error",
				"原生回滚失败：当前驱动不支持原生回滚",
				"Native rollback failed: current driver does not support native rollback",
			);
			this.flushSnapshot(true);
			return false;
		}
		if (!conv.driverSessionId) {
			this.emitNotice(
				"error",
				"原生回滚失败：当前会话缺少底层 sessionId",
				"Native rollback failed: missing driver sessionId",
			);
			this.flushSnapshot(true);
			return false;
		}

		const revertTarget = conv.messages[revertIdx];
		let targetMsgText = "";
		if (Array.isArray(revertTarget?.content)) {
			targetMsgText = revertTarget.content
				.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
				.map((b) => b.text)
				.join("\n")
				.trim();
		}
		const reverted = await this.driver
			.revertToTurn(conv.driverSessionId, {
				messageId: revertTarget?.id || "",
				userTurnIndex,
				messageTimestamp: typeof revertTarget?.timestamp === "number" ? revertTarget.timestamp : undefined,
				messageText: targetMsgText || undefined,
				inclusive,
			})
			.catch((err: unknown): { ok: boolean; reason?: string; mutated?: boolean } => ({
				ok: false,
				reason: err instanceof Error ? err.message : String(err),
			}));
		if (!reverted.ok) {
			const reason = reverted.reason || "未知错误";
			// mutated=true：底层持久化历史已经回滚/裁剪，只是游标刷新或进程重置失败。
			// 此时必须解绑旧会话并继续截断本地消息，否则界面与底层状态会彻底分裂。
			if (reverted.mutated) {
				this.setDriverSessionId(conv, undefined);
				conv.agySyncedStep = -1;
				this.emitNotice(
					"warning",
					`底层历史已回退，但会话状态刷新失败（${reason}），下一轮将自动重建上下文`,
					`Underlying history was reverted, but session cursor refresh failed (${reason}); context will be rebuilt on the next turn`,
				);
				return true;
			}
			this.emitNotice("error", `原生回滚失败：${reason}`, `Native rollback failed: ${reason}`);
			this.flushSnapshot(true);
			return false;
		}
		// 回滚成功后重置 transcript 水位，避免后续同步被旧的高水位遮蔽
		conv.agySyncedStep = -1;
		// 底层 transcript 已裁剪：同步刷新指纹，并在该会话下一轮收尾前抑制后台同步，
		// 避免回滚后、新回合覆盖 transcript 前把旧尾部重新拉回（P2-3）
		if ((this.driver.id === "agy" || this.driver.id === "agy-acp") && conv.driverSessionId) {
			const fp = getAgyTranscriptFingerprint(conv.driverSessionId);
			if (fp) conv.agyTranscriptFingerprint = fp.fingerprint;
			this.agyRollbackSyncSuppressed.add(conv.id);
		}
		return true;
	}

	async rollbackSession(messageId: string, conversationId?: string, _restoreWorkspace?: boolean): Promise<void> {
		let targetConv = conversationId
			? (this.conversations.get(conversationId) ?? this.store.loadConversation(this.cwd, conversationId) ?? undefined)
			: undefined;
		if (!targetConv) {
			targetConv = this.activeConv;
		}

		if (
			targetConv.id === this.activeConvId &&
			(this.isConvStreamingLocal(targetConv.id) || Boolean(this.findStreamingPeer?.(this.cwd, targetConv.id)))
		) {
			await this.abort();
			targetConv = this.activeConv;
		}

		const idx = targetConv.messages.findIndex((m) => m.id === messageId);
		if (idx < 0) {
			this.emitNotice("error", "找不到指定的回滚目标消息", "Rollback target message not found");
			this.flushSnapshot(true);
			return;
		}

		const cutIdx = this.computeCutIndexForMessage(targetConv, idx);
		const discardedCompaction = targetConv.messages.slice(cutIdx).some((m) => m.role === "compactionSummary");
		const nativeRollbackEnabled = typeof this.driver.revertToTurn === "function";
		if (nativeRollbackEnabled && targetConv.driverSessionId) {
			const ok = await this.applyNativeRollbackBeforeCut(targetConv, idx, cutIdx);
			if (!ok) return;
		} else if (targetConv.driverSessionId) {
			// 未开启原生回滚时解绑旧底层会话，防止已回退的上下文继续残留给下一轮
			this.setDriverSessionId(targetConv, undefined);
		}

		targetConv.messages = targetConv.messages.slice(0, cutIdx);
		// 截断后若已无底层会话绑定（非原生回滚解绑、mutated 解绑等），且仍有保留历史，下一轮需重建上下文再发送
		if (!targetConv.driverSessionId && targetConv.messages.length > 0) {
			targetConv.pendingContextRebuild = true;
		}
		this.recalculateStatsFromMessages(targetConv);
		delete targetConv.turnTiming;
		targetConv.updatedAt = Date.now();
		this.clearFollowUpQueue(targetConv.id);
		if (!targetConv.isEphemeral) {
			await this.store.saveConversation(this.cwd, targetConv);
		}
		this.flushSnapshot(true);
		void this.refreshSessions();
		this.emitNotice(
			"info",
			discardedCompaction ? "已回滚到指定历史位置，之后的压缩记录与后续对话已移除" : "已回滚到指定历史位置",
			discardedCompaction ? "Rolled back to message; later compactions and history removed" : "Rolled back to message",
		);
	}

	async persistConversation(id: string): Promise<void> {
		const conv = this.conversations.get(id) ?? (this.activeConvId === id ? this.activeConv : null);
		if (!conv) {
			this.emitNotice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
			return;
		}
		if (!conv.isEphemeral) {
			this.emitNotice(
				"info",
				`对话「${conv.title}」已是持久化对话，无需固化`,
				`Conversation "${conv.title}" is already persistent`,
			);
			return;
		}
		conv.isEphemeral = false;
		conv.updatedAt = Date.now();
		await this.store.saveConversation(this.cwd, conv);
		this.flushSnapshot(true);
		void this.refreshSessions();
		this.emitNotice(
			"info",
			`临时对话「${conv.title}」已转为正式对话`,
			`Ephemeral conversation "${conv.title}" persisted`,
		);
	}

	async forkSession(messageId: string, position: "before" | "at" = "before", targetConvId?: string): Promise<void> {
		let targetConv = targetConvId
			? (this.conversations.get(targetConvId) ?? this.store.loadConversation(this.cwd, targetConvId) ?? undefined)
			: undefined;
		if (!targetConv) {
			targetConv = this.activeConv;
		}

		const idx = targetConv.messages.findIndex((m) => m.id === messageId);
		if (idx < 0) {
			this.emitNotice("error", "找不到指定的消息节点（可能不在当前分支）", "Message node to fork from not found");
			this.flushSnapshot();
			return;
		}

		const count = position === "at" ? idx + 1 : idx;
		const forkedMessages = structuredClone(targetConv.messages.slice(0, count));
		const forkedConv = this.createEmptyConversation(`${targetConv.title} (分支)`, Boolean(targetConv.isEphemeral));
		forkedConv.parentSessionPath = targetConv.id;
		forkedConv.messages = forkedMessages;
		// 继承分叉点会话的模型/思考档位/权限模式，避免新分支回落到全局默认而行为突变（P3-5）
		if (targetConv.lastModel) forkedConv.lastModel = targetConv.lastModel;
		if (targetConv.lastThinking) forkedConv.lastThinking = targetConv.lastThinking;
		if (targetConv.lastPermissionMode) forkedConv.lastPermissionMode = targetConv.lastPermissionMode;
		this.recalculateStatsFromMessages(forkedConv);
		if (forkedMessages.length > 0) {
			forkedConv.updatedAt = Date.now();
		}

		const isTailFork = count === targetConv.messages.length;
		if (isTailFork && targetConv.driverSessionId && typeof this.driver.forkSession === "function") {
			try {
				const forkedSid = await this.driver.forkSession(targetConv.driverSessionId);
				if (forkedSid) {
					this.setDriverSessionId(forkedConv, forkedSid);
				}
			} catch {}
		}
		if (!forkedConv.driverSessionId && forkedMessages.length > 0) {
			forkedConv.pendingContextRebuild = true;
		}

		this.conversations.set(forkedConv.id, forkedConv);
		if (!forkedConv.isEphemeral) {
			await this.store.saveConversation(this.cwd, forkedConv);
		}
		this.activeConvId = forkedConv.id;
		this.flushSnapshot(true);
		void this.refreshSessions();
		this.emitNotice("info", "已从指定消息分叉新会话", "Forked new session from message");
	}

	async revertTurnFiles(turnId: string, paths?: string[], conversationId?: string): Promise<void> {
		if (this.isStreaming) {
			this.emitNotice(
				"warning",
				"当前轮次正在生成中，请等待完成或停止后再回滚文件",
				"Generation in progress, wait or abort before reverting files",
			);
			return;
		}
		const conv = (conversationId ? this.conversations.get(conversationId) : null) ?? this.activeConv;
		const target = conv?.turnDiffs?.find((d) => d.turnId === turnId);
		if (!conv || !target) {
			this.emitNotice("warning", "找不到该轮次的改动快照", "Turn diff snapshot not found");
			return;
		}
		const { revertedCount, errors } = await revertTurnFilesSnapshot(target, paths);
		if (revertedCount > 0 && !conv.isEphemeral) {
			this.store.saveConversation(this.cwd, conv);
		}
		this.flushSnapshot(true);
		if (errors.length > 0) {
			this.emitNotice(
				"warning",
				`已回滚 ${revertedCount} 个文件，部分失败：${errors[0]}`,
				`Reverted ${revertedCount} files with errors: ${errors[0]}`,
			);
		} else if (revertedCount > 0) {
			this.emitNotice("info", `已回滚 ${revertedCount} 个文件至该轮修改前状态`, `Reverted ${revertedCount} file(s)`);
		} else {
			this.emitNotice("info", "所选文件已处于回滚状态或无需还原", "Selected files already reverted");
		}
	}

	async editMessage(
		messageId: string,
		text: string,
		attachments?: PromptAttachment[],
		clientTurnId?: string,
	): Promise<void> {
		const trimmed = text.trim();
		const hasAttachments = Boolean(attachments && attachments.length > 0);
		if (!trimmed && !hasAttachments) {
			this.emitNotice("warning", "编辑内容为空，已取消", "Edited content is empty — cancelled");
			if (clientTurnId)
				this.send({
					type: "prompt_rejected",
					conversationId: this.activeConv.id,
					clientTurnId,
					text: trimmed,
				});
			this.flushSnapshot(true);
			return;
		}

		// 与 rollbackSession / pi 引擎对齐：仅当目标会话自身正在流式生成时先中止当前轮次再回滚编辑，不误杀其他后台/同工作区会话
		if (
			this.isConvStreamingLocal(this.activeConv.id) ||
			Boolean(this.findStreamingPeer?.(this.cwd, this.activeConv.id))
		) {
			await this.abort();
		}

		const conv = this.activeConv;
		const idx = conv.messages.findIndex((m) => m.id === messageId);
		if (idx < 0) {
			this.emitNotice("warning", "找不到要编辑的消息", "Message to edit not found");
			if (clientTurnId)
				this.send({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: trimmed,
				});
			this.flushSnapshot(true);
			return;
		}

		const cutIdx = this.computeCutIndexForMessage(conv, idx);
		const discardedCompaction = conv.messages.slice(cutIdx).some((m) => m.role === "compactionSummary");

		// 驱动支持原生回滚（如 agy）时默认直接走原生回滚（编辑第 0 条无前置上下文除外），不兼容或失败直接报错不降级
		const nativeRollbackEnabled = typeof this.driver.revertToTurn === "function";
		let userTurnIndex = 0;
		for (let i = 0; i < idx; i++) {
			if (conv.messages[i]?.role === "user") {
				userTurnIndex++;
			}
		}
		if (nativeRollbackEnabled && userTurnIndex > 0) {
			const ok = await this.applyNativeRollbackBeforeCut(conv, idx, cutIdx);
			if (!ok) {
				if (clientTurnId)
					this.send({
						type: "prompt_rejected",
						conversationId: conv.id,
						clientTurnId,
						text: trimmed,
					});
				return;
			}
			conv.messages.splice(cutIdx);
			this.recalculateStatsFromMessages(conv);
			delete conv.turnTiming;
			conv.updatedAt = Date.now();
			this.clearFollowUpQueue(conv.id);
			// mutated 解绑（或回退到第 0 条）后已无底层会话：紧随其后的 prompt 必须重建历史上下文
			if (!conv.driverSessionId && conv.messages.length > 0) {
				conv.pendingContextRebuild = true;
			}
			if (!conv.isEphemeral) {
				// 会话文件是真值存储：等真正落盘再发新消息，避免 prompt 与回滚写入竞争
				await this.store.saveConversation(this.cwd, conv);
			}
			void this.refreshSessions();
			if (discardedCompaction) {
				this.emitNotice(
					"info",
					"已回退至该消息重新提问，之后的压缩记录与后续对话已移除",
					"Re-asked from this message; later compactions and history removed",
				);
			}
			// 回滚与落盘已完成：重发提问异步启动，不阻塞工作区命令队列（避免整轮生成超过 60s 触发 edit_message 超时）
			void this.prompt(text, attachments, undefined, conv, "", { clientTurnId }).catch((err) => {
				if (clientTurnId)
					this.send({
						type: "prompt_rejected",
						conversationId: conv.id,
						clientTurnId,
						text: trimmed,
					});
				this.emitNotice(
					"error",
					`编辑重问失败：${(err as Error).message}`,
					`Edit-and-reask failed: ${(err as Error).message}`,
				);
			});
			return;
		}

		conv.messages.splice(cutIdx);
		this.recalculateStatsFromMessages(conv);
		delete conv.turnTiming;
		this.setDriverSessionId(conv, undefined);
		conv.pendingContextRebuild = false;
		const context = buildRebuiltContext(conv.messages);
		conv.updatedAt = Date.now();
		this.clearFollowUpQueue(conv.id);
		if (!conv.isEphemeral) {
			await this.store.saveConversation(this.cwd, conv);
		}
		void this.refreshSessions();
		if (discardedCompaction) {
			this.emitNotice(
				"info",
				"已回退至该消息重新提问，之后的压缩记录与后续对话已移除",
				"Re-asked from this message; later compactions and history removed",
			);
		}

		const header =
			"[Previous conversation context (background continuity only — do NOT reply acknowledging context sync; answer the Current User Message below directly)]";
		// 回滚与落盘已完成：重发提问异步启动，不阻塞工作区命令队列（避免整轮生成超过 60s 触发 edit_message 超时）
		void this.prompt(text, attachments, undefined, conv, context ? `${header}\n${context}` : "", {
			clientTurnId,
		}).catch((err) => {
			if (clientTurnId)
				this.send({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: trimmed,
				});
			this.emitNotice(
				"error",
				`编辑重问失败：${(err as Error).message}`,
				`Edit-and-reask failed: ${(err as Error).message}`,
			);
		});
	}

	private sessionConversations(targetCwd: string): { list: UniversalConversation[]; activeConvUpdated: boolean } {
		const isCurrentCwd = normalizePathKey(targetCwd) === normalizePathKey(this.cwd);
		const memoryConvs = isCurrentCwd ? Array.from(this.conversations.values()) : [];
		const diskConvs = this.store.listConversationSummaries(targetCwd);
		const convMap = new Map<string, UniversalConversation>();
		for (const c of diskConvs) {
			convMap.set(c.id, c);
		}
		let activeConvUpdated = false;
		for (const c of memoryConvs) {
			// 尚未开始对话的空白新建草稿不列入会话目录，首次发送消息后再正式落盘展示
			if (this.unpersistedConvIds.has(c.id) && c.messages.length === 0 && !this.isConvStreaming(c.id)) {
				continue;
			}
			const disk = convMap.get(c.id);
			if (!c.isEphemeral && disk && disk.updatedAt > c.updatedAt && !this.isConvStreamingLocal(c.id)) {
				// 摘要列表里没有 messages：真要替换内存态时按 id 读回完整会话，避免把已打开会话的消息抹掉
				const full = this.store.loadConversation(targetCwd, c.id) ?? disk;
				if (c.turnTiming && !full.turnTiming && full.messages.length === c.messages.length) {
					full.turnTiming = c.turnTiming;
				}
				if (full.driverSessionId) {
					this.driver.invalidateSession?.(full.driverSessionId);
				}
				this.conversations.set(c.id, full);
				if (c.id === this.activeConvId) activeConvUpdated = true;
				continue;
			}
			convMap.set(c.id, c);
		}
		if (isCurrentCwd) {
			for (const bgTurn of this.bgTurns.values()) {
				if (normalizePathKey(bgTurn.cwd) === normalizePathKey(targetCwd)) {
					convMap.set(bgTurn.conv.id, bgTurn.conv);
				}
			}
		}
		for (const c of convMap.values()) {
			const savedTitle = this.stateStore?.getSessionTitle(targetCwd, c.id);
			if (savedTitle && !isDefaultTitle(savedTitle)) {
				c.title = savedTitle;
			}
		}
		return {
			list: Array.from(convMap.values()).sort((a, b) => b.updatedAt - a.updatedAt),
			activeConvUpdated,
		};
	}

	async refreshSessions(_opts?: { force?: boolean }): Promise<void> {
		const { list: allList, activeConvUpdated } = this.sessionConversations(this.cwd);
		// 动态兜底：若子代理记录的 subagentParentId 是 agy-<uuid>，而当前已有对应 driverSessionId=<uuid> 的会话（如 uconv-*），则映射至真实父会话 id
		const driverToConvId = new Map<string, string>();
		for (const c of allList) {
			if (c.driverSessionId && !c.isSubagent) {
				driverToConvId.set(c.driverSessionId, c.id);
			}
		}
		const resolveParentId = (rawParentId?: string): string | undefined => {
			if (!rawParentId) return undefined;
			const stripped = rawParentId.startsWith("agy-") ? rawParentId.slice(4) : rawParentId;
			return driverToConvId.get(stripped) ?? rawParentId;
		};
		// ConversationSummary 是单源协议；会话身份（sessionId=会话 id）必须带上，
		// 否则客户端无法把「运行中对话」和「历史会话」认成同一条，左栏会重复一遍。
		// rowKind：universal 底座的会话全部已落盘（sessions 里都有一条），所以只有需要自占一行的
		// （流式 / 活跃子代理 / 固定 / 临时 / 有活跃子代理的父节点）标 open，其余交给历史行代表。
		// 已结束的历史子代理已通过 sendSessionList 挂载到父历史行的 subagents 字段，不再强行把父节点拖成 open。
		const isSubagentOpen = (c: UniversalConversation): boolean => {
			if (!c.isSubagent) return false;
			if (this.isConvStreaming(c.id) || c.subagentStreaming) return true;
			if (this.getFollowUpQueue(c.id).length > 0) return true;
			if (c.pinned || c.isEphemeral || c.id === this.activeConvId) return true;
			return false;
		};
		const subagentParentIds = new Set(
			allList
				.filter((c) => isSubagentOpen(c))
				.map((c) => resolveParentId(c.subagentParentId))
				.filter((id): id is string => Boolean(id)),
		);
		const openParentIds = new Set<string>();
		for (const c of allList) {
			if (c.isSubagent) continue;
			const streaming = Boolean(this.isConvStreaming(c.id) || c.subagentStreaming);
			const completionPending = this.getFollowUpQueue(c.id).length > 0;
			if (streaming || completionPending || c.pinned || c.isEphemeral || subagentParentIds.has(c.id)) {
				openParentIds.add(c.id);
			}
		}
		const convs: ConversationSummary[] = allList
			.filter((c) => {
				if (!c.isSubagent) return true;
				if (isSubagentOpen(c)) return true;
				// 父会话本身仍处于 open（如流式/固定/有其他活跃子代理）时，保留其已结束子代理以便同树展示；
				// 父会话已退回历史行时，整棵子树交由 sessions.subagents 展示。
				const pid = resolveParentId(c.subagentParentId);
				return Boolean(pid && openParentIds.has(pid));
			})
			.map((c) => {
				const resolvedParentId = resolveParentId(c.subagentParentId);
				const streaming = Boolean(this.isConvStreaming(c.id) || c.subagentStreaming);
				// 排队续跑（followUp）还没开跑时也必须算「未完成」：否则客户端会把上一轮结束当成
				// 真正完成（提前响铃 / 标未读），而续跑轮结束时又没有任何状态边沿。
				const completionPending = this.getFollowUpQueue(c.id).length > 0;
				return {
					id: c.id,
					title: c.title,
					cwd: this.cwd,
					messageCount: c.messageCount ?? c.messages.length,
					isStreaming: streaming,
					completionPending,
					isSubagent: Boolean(c.isSubagent),
					pinned: Boolean(c.pinned),
					sessionId: c.id,
					createdAt: c.createdAt,
					modified: c.updatedAt,
					rowKind: conversationRowKind({
						isStreaming: streaming,
						completionPending,
						isSubagent: c.isSubagent,
						parentId: resolvedParentId,
						pinned: c.pinned,
						isEphemeral: c.isEphemeral,
						hasHistoryRow: true,
						forceOpen: subagentParentIds.has(c.id),
					}),
					...(c.isEphemeral ? { isEphemeral: true as const } : {}),
					...(resolvedParentId ? { parentId: resolvedParentId } : {}),
					...(c.subagentType ? { agentPreset: c.subagentType } : {}),
					...(c.subagentError ? { error: c.subagentError } : {}),
				};
			});

		// 补充其他目录正在后台运行的任务（本连接 bgTurns + 同引擎其他连接运行中任务），
		// 切到别的目录后左栏仍能在原项目下显示运行中徽章和旋转图标。
		const curCwdKey = normalizePathKey(this.cwd);
		const includedIds = new Set(convs.map((c) => c.id));
		const localExternalRunning = this.listLocalStreamingTurns();
		const peerExternalRunning = this.listPeerStreamingTurns?.() ?? [];
		// 跨目录子代理必须连父会话一起下发：只带 isSubagent 不带 parentId 时，
		// 客户端拿不到父行，只能把它当根行平铺到项目最上面（切目录后就不折叠了）。
		const crossCwdLists = new Map<string, UniversalConversation[]>();
		const listConvsOfCwd = (cwd: string): UniversalConversation[] => {
			const key = normalizePathKey(cwd);
			const cached = crossCwdLists.get(key);
			if (cached) return cached;
			let list: UniversalConversation[] = [];
			try {
				list = this.store.listConversationSummaries(cwd);
			} catch {
				list = [];
			}
			crossCwdLists.set(key, list);
			return list;
		};
		/**
		 * 按 id / driverSessionId 在指定目录里找会话：先 O(1) 直读文件，未命中再退回整目录列表。
		 * 父 id 可能是 `agy-<uuid>`，此时真实父会话是 `uconv-*`（driverSessionId 对应），需要两条都试。
		 */
		const findConvInCwd = (cwd: string, rawId: string): UniversalConversation | undefined => {
			const direct = this.store.loadConversation(cwd, rawId);
			if (direct) return direct;
			const driverId = rawId.startsWith("agy-") ? rawId.slice(4) : rawId;
			return listConvsOfCwd(cwd).find(
				(c) => c.id === rawId || (Boolean(c.driverSessionId) && c.driverSessionId === driverId),
			);
		};
		/** 父会话可能不在子代理自己的 cwd（子代理允许指定 cwd）：再试当前 cwd，最后按 agy 索引反查工作区 */
		const findParentConv = (
			subCwd: string,
			rawParentId: string,
		): { conv: UniversalConversation; cwd: string } | undefined => {
			const direct = findConvInCwd(subCwd, rawParentId);
			if (direct) return { conv: direct, cwd: subCwd };
			if (normalizePathKey(subCwd) !== curCwdKey) {
				const here = findConvInCwd(this.cwd, rawParentId);
				if (here) return { conv: here, cwd: this.cwd };
			}
			if (!rawParentId.startsWith("agy-")) return undefined;
			for (const ws of findAgyConversationWorkspaces(rawParentId.slice(4))) {
				if (!ws || !existsSync(ws) || normalizePathKey(ws) === normalizePathKey(subCwd)) continue;
				const found = findConvInCwd(ws, rawParentId);
				if (found) return { conv: found, cwd: ws };
			}
			return undefined;
		};
		const pushCrossCwdConv = (conv: UniversalConversation, cwd: string, streaming: boolean): void => {
			const savedTitle = this.stateStore?.getSessionTitle(cwd, conv.id);
			const title = savedTitle && !isDefaultTitle(savedTitle) ? savedTitle : conv.title;
			convs.push({
				id: conv.id,
				title,
				cwd,
				messageCount: conv.messages.length,
				isStreaming: streaming,
				completionPending: this.getFollowUpQueue(conv.id).length > 0,
				isSubagent: Boolean(conv.isSubagent),
				pinned: Boolean(conv.pinned),
				sessionId: conv.id,
				modified: conv.updatedAt,
				// 与同 cwd 分支一致：父节点因为有子代理而强制自占一行（forceOpen）
				rowKind: conversationRowKind({ forceOpen: true }),
				...(conv.isEphemeral ? { isEphemeral: true as const } : {}),
				...(conv.subagentType ? { agentPreset: conv.subagentType } : {}),
				...(conv.subagentError ? { error: conv.subagentError } : {}),
			});
		};
		const pushExternalRunning = (items: Array<{ cwd: string; conv: UniversalConversation }>): void => {
			for (const item of items) {
				if (!item?.conv?.id || !item.cwd) continue;
				if (normalizePathKey(item.cwd) === curCwdKey) continue;
				if (includedIds.has(item.conv.id)) continue;
				let parentId: string | undefined;
				if (item.conv.isSubagent) {
					const rawParentId = (item.conv.subagentParentId ?? "").trim();
					// 父会话定位不到（父文件被删/索引失效）→ 宁可不出这一行，也不留一条飘在项目顶部的孤儿行
					const parent = rawParentId ? findParentConv(item.cwd, rawParentId) : undefined;
					if (!parent) continue;
					if (!includedIds.has(parent.conv.id)) {
						includedIds.add(parent.conv.id);
						// 父会话行按它自己的 cwd 下发：客户端按父会话的项目分组，子代理会跟着挂过去
						pushCrossCwdConv(parent.conv, parent.cwd, this.isConvStreamingLocal(parent.conv.id));
					}
					parentId = parent.conv.id;
				}
				includedIds.add(item.conv.id);
				const savedTitle = this.stateStore?.getSessionTitle(item.cwd, item.conv.id);
				const title = savedTitle && !isDefaultTitle(savedTitle) ? savedTitle : item.conv.title;
				convs.push({
					id: item.conv.id,
					title,
					cwd: item.cwd,
					messageCount: item.conv.messages.length,
					isStreaming: true,
					isSubagent: Boolean(item.conv.isSubagent),
					pinned: Boolean(item.conv.pinned),
					sessionId: item.conv.id,
					modified: item.conv.updatedAt,
					rowKind: "open",
					...(parentId ? { parentId } : {}),
					...(item.conv.isEphemeral ? { isEphemeral: true as const } : {}),
					...(item.conv.subagentType ? { agentPreset: item.conv.subagentType } : {}),
					...(item.conv.subagentError ? { error: item.conv.subagentError } : {}),
				});
			}
		};
		pushExternalRunning(localExternalRunning);
		// 直报纯本地会话列表（含本会话跨工作区 bgTurn，不含对端聚合），供服务端全局运行态注册表使用
		this.onLocalConversations?.(convs.slice());
		pushExternalRunning(peerExternalRunning);

		this.send({ type: "conversations", conversations: convs, activeId: this.activeConvId });

		this.sendSessionList(this.cwd, allList);
		if (activeConvUpdated) {
			this.flushSnapshot(true);
		}
	}

	/**
	 * 接收同工作目录下其他客户端的对话落盘变更通知：
	 * - 不抢切当前正在查看的对话；
	 * - 若正好停留在同一对话且未在流式生成，立即重载并推送快照；
	 * - 始终同步刷新内存副本与左侧会话列表。
	 */
	syncExternalConversation(cwd: string, convId: string, kind: "updated" | "deleted"): void {
		if (this.disposed || !convId) return;
		if (this.isConvStreamingLocal(convId)) {
			// 本端正在对该对话流式输出，不覆盖本端进行中的消息
			return;
		}
		if (kind === "deleted") {
			const existed = this.conversations.has(convId);
			if (existed) {
				if (this.activeConvId === convId) {
					void this.dismissConversation(convId, false, true);
					return;
				}
				this.conversations.delete(convId);
				this.sessionDrafts.delete(convId);
			}
			if (this.sinks.size > 0) {
				void this.refreshSessions();
			}
			return;
		}
		const fresh = this.store.loadConversation(cwd, convId);
		if (fresh) {
			if (fresh.driverSessionId) {
				// 另一端已修改该会话并落盘，清除本端 driver 的 loadedSessions 缓存，确保下次本端发消息时重新 session/resume 加载最新历史
				this.driver.invalidateSession?.(fresh.driverSessionId);
			}
			const existing = this.conversations.get(convId);
			const changed =
				!existing ||
				fresh.updatedAt >= existing.updatedAt ||
				fresh.messages.length !== existing.messages.length ||
				fresh.title !== existing.title ||
				Boolean(fresh.pinned) !== Boolean(existing.pinned);
			if (changed) {
				if (existing?.turnTiming && !fresh.turnTiming && fresh.messages.length === existing.messages.length) {
					fresh.turnTiming = existing.turnTiming;
				}
				const prevDriverSid = existing?.driverSessionId;
				this.conversations.set(convId, fresh);
				if (this.activeConvId === convId) {
					if (
						!this.isStreaming &&
						!this.findStreamingPeer?.(cwd, convId) &&
						fresh.driverSessionId &&
						fresh.driverSessionId !== prevDriverSid
					) {
						void this.driver.resumeSession(fresh.driverSessionId).catch(() => {});
					}
					if (this.sinks.size > 0) {
						this.flushSnapshot(true);
					}
				}
			}
		}
		if (this.sinks.size > 0) {
			void this.refreshSessions();
		}
	}

	private readonly sessionListLimits = new Map<string, number>();
	setSessionListLimit(cwd: string, limit?: number): number {
		const key = normalizePathKey(cwd);
		if (typeof limit === "number" && Number.isFinite(limit))
			this.sessionListLimits.set(key, Math.max(20, Math.min(5000, Math.floor(limit))));
		return this.sessionListLimits.get(key) ?? 200;
	}

	async pushSessionsForCwd(targetCwd: string, _opts?: { force?: boolean }): Promise<void> {
		try {
			this.sendSessionList(targetCwd, this.sessionConversations(targetCwd).list);
		} catch {
			this.emitNotice(
				"error",
				"无法读取项目历史会话，请检查目录权限后重试。",
				"Could not read project sessions. Check directory permissions and retry.",
			);
		}
	}

	private sendSessionList(targetCwd: string, allList: UniversalConversation[]) {
		// 将子代理按父会话 id 分组（兼容 subagentParentId 为 agy-<uuid> 而父会话为 uconv-* 的映射），
		// 仅挂载到当前页父会话的 subagents 字段，不占 sessions 分页名额与 total 计数。
		const driverToConvId = new Map<string, string>();
		for (const c of allList) {
			if (c.driverSessionId && !c.isSubagent) {
				driverToConvId.set(c.driverSessionId, c.id);
			}
		}
		const resolveParentId = (rawParentId?: string): string | undefined => {
			if (!rawParentId) return undefined;
			const stripped = rawParentId.startsWith("agy-") ? rawParentId.slice(4) : rawParentId;
			return driverToConvId.get(stripped) ?? rawParentId;
		};
		const subagentsByParent = new Map<
			string,
			Array<{ id: string; title: string; modified: number; agentPreset?: string; error?: string }>
		>();
		for (const c of allList) {
			if (!c.isSubagent) continue;
			const parentId = resolveParentId(c.subagentParentId);
			if (!parentId) continue;
			const arr = subagentsByParent.get(parentId) ?? [];
			arr.push({
				id: c.id,
				title: c.title,
				modified: c.updatedAt,
				...(c.subagentType ? { agentPreset: c.subagentType } : {}),
				...(c.subagentError ? { error: c.subagentError } : {}),
			});
			subagentsByParent.set(parentId, arr);
		}

		const sessionSummaries: SessionSummary[] = allList
			.filter((c) => !c.isSubagent)
			.map((c) => {
				const firstUser = c.messages.find((m) => m.role === "user");
				const firstText = firstUser?.content.find((b) => b.type === "text");
				const firstMsg =
					c.firstUserText ??
					(firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
						? (firstText as UiTextBlock).text
						: c.title);
				const displayName = this.resolveSessionDisplayName(c, firstMsg);
				const kids = subagentsByParent.get(c.id);
				return {
					path: c.id,
					sessionId: c.id,
					// Ids carry no project slug; without cwd the left panel attaches them to every project.
					cwd: targetCwd,
					name: c.title,
					displayName,
					firstMessage: firstMsg,
					messageCount: c.messageCount ?? c.messages.length,
					modified: c.updatedAt,
					source: "web" as const,
					pinned: Boolean(c.pinned),
					...(c.parentSessionPath ? { parentSessionPath: c.parentSessionPath } : {}),
					...(kids && kids.length > 0 ? { subagents: kids } : {}),
				};
			});
		const limit = this.setSessionListLimit(targetCwd);
		this.send({
			type: "sessions",
			sessions: sessionSummaries.slice(0, limit),
			cwd: targetCwd,
			hasMore: sessionSummaries.length > limit,
			// 这里已经是全量列表，总数无需额外扫描
			total: sessionSummaries.length,
		});
	}

	resolveSessionDisplayName(conv: UniversalConversation, firstMsg: string): string {
		if (conv.title && !isDefaultTitle(conv.title)) {
			return conv.title;
		}
		if (firstMsg && !isDefaultTitle(firstMsg)) {
			const t = firstMsg.trim().replace(/\s+/g, " ");
			return t.length > 30 ? `${t.slice(0, 30)}…` : t;
		}
		return conv.title || (this.lang === "zh" ? "新对话" : "New chat");
	}

	async pushProjects(): Promise<void> {
		if (typeof this.stateStore?.getRecentProjects !== "function") return;
		const projects = await this.stateStore.getRecentProjects(this.clientId);
		const removedKeys =
			typeof this.stateStore.getRemovedProjects === "function"
				? buildRemovedProjectKeys(this.stateStore.getRemovedProjects(this.clientId))
				: undefined;
		const filtered = removedKeys ? projects.filter((p) => !removedKeys.has(normalizePathKey(p.path))) : projects;
		this.send({ type: "projects", projects: filtered });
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
			removedAnyConv = true;
		}
		if (removedAnyConv) {
			if (!this.conversations.has(this.activeConvId)) {
				const fallback =
					Array.from(this.conversations.values()).find((c) => !c.isSubagent) ??
					Array.from(this.conversations.values())[0];
				if (fallback) this.activeConvId = fallback.id;
			}
			this.flushSnapshot();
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
				return;
			}
		}
		await this.pushProjects();
	}

	async searchSessions(query: string, reqId: number): Promise<void> {
		const q = query.trim().toLowerCase();
		if (!q) {
			emitSessionSearchResults((m) => this.send(m), reqId, query, true, []);
			return;
		}
		try {
			const memoryConvs = Array.from(this.conversations.values());
			const diskConvs = this.store.listConversations(this.cwd);
			const convMap = new Map<string, UniversalConversation>();
			for (const c of diskConvs) {
				convMap.set(c.id, c);
			}
			for (const c of memoryConvs) {
				convMap.set(c.id, c);
			}

			const results: SessionSearchResult[] = [];
			for (const conv of convMap.values()) {
				const titleMatches = conv.title.toLowerCase().includes(q);
				const anchors: { role: string; timestamp: number }[] = [];
				let anyMessageMatches = false;

				for (const m of conv.messages) {
					let msgText = "";
					for (const b of m.content) {
						if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
							msgText += (b as UiTextBlock).text + "\n";
						}
					}
					if (msgText.toLowerCase().includes(q)) {
						anyMessageMatches = true;
						anchors.push({
							role: m.role,
							timestamp: m.timestamp ?? conv.updatedAt,
						});
					}
				}

				if (titleMatches || anyMessageMatches) {
					const firstUser = conv.messages.find((m) => m.role === "user");
					const firstText = firstUser?.content.find((b) => b.type === "text");
					const firstMsg =
						firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
							? (firstText as UiTextBlock).text
							: conv.title;

					results.push({
						path: conv.id,
						sessionId: conv.id,
						name: conv.title,
						displayName: this.resolveSessionDisplayName(conv, firstMsg),
						firstMessage: firstMsg,
						messageCount: conv.messages.length,
						modified: conv.updatedAt,
						source: "web",
						anchors: anchors.slice(0, 10),
					});
				}
			}

			const payload: ServerMessage = {
				type: "session_search_results",
				reqId,
				query,
				ok: true,
				results: finalizeSessionSearchResults(results),
			};
			(payload as Record<string, unknown>).hits = payload.results;
			this.send(payload);
		} catch {
			emitSessionSearchResults((m) => this.send(m), reqId, query, false, []);
		}
	}

	async listFiles(path?: string): Promise<void> {
		await this.files.listFiles(path);
	}

	async searchFiles(query: string, reqId: number, scope?: string): Promise<void> {
		await this.files.searchFiles(query, reqId, scope);
	}

	async readFile(path: string): Promise<void> {
		await this.files.readFile(path);
	}

	async writeFile(path: string, text: string): Promise<void> {
		await this.files.writeFile(path, text);
	}

	async uploadFile(dirPath: string, name: string, data: string, uploadId?: string): Promise<void> {
		await this.files.uploadFile(dirPath, name, data, uploadId);
	}

	async createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void> {
		await this.files.createEntry(dir, name, kind);
	}

	async renameEntry(path: string, newName: string): Promise<void> {
		await this.files.renameEntry(path, newName);
	}

	async deleteEntry(path: string): Promise<void> {
		await this.files.deleteEntry(path);
	}

	async copyEntry(src: string, destDir: string, move?: boolean): Promise<void> {
		await this.files.copyEntry(src, destDir, move);
	}

	async revealEntry(path: string): Promise<void> {
		await this.files.revealEntry(path);
	}

	async openDefaultEntry(path: string): Promise<void> {
		await this.files.openDefaultEntry(path);
	}

	async openPath(path: string): Promise<void> {
		await this.files.openPath(path);
	}

	async scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void> {
		await this.files.scmQuery(kind, reqId, opts);
	}

	getTerminalManager(): TerminalManagerLike {
		return this.terminals;
	}

	getUserTerminalManager(): TerminalManagerLike {
		return this.terminals;
	}

	findTerminalManager(
		terminalId: string,
		_conversationId?: string,
		ownerKind?: "client" | "conversation",
	): TerminalManagerLike | undefined {
		if (ownerKind === "conversation") return undefined;
		return this.terminals.has(terminalId) ? this.terminals : undefined;
	}

	getTerminalCwd(): string {
		return this.cwd;
	}

	async killBackgroundServer(port?: number, taskId?: string): Promise<boolean> {
		return this.bg.killBackgroundServer(port, taskId);
	}

	async killAllBackgroundServers(): Promise<string[]> {
		return this.bg.killAllBackgroundServers();
	}

	async listBgServers(): Promise<void> {
		await this.bg.listBgServers();
	}

	/** 仅向本客户端推送最新后台任务列表（不反向触发兄弟引擎，避免循环推送） */
	refreshBgTasks(): void {
		this.bg.push();
	}

	private pushLocalBgTasksChanged(): void {
		this.bg.push();
		this.onBgTasksChanged?.();
	}

	/**
	 * 保证每个会话只有一个 agy 后台任务轮询器（2.5s）。
	 * 以前每次 run_command 都新起一个 setInterval，长会话里几十个轮询并行、各自全量读 transcript，
	 * 会把主线程 CPU 吃满并阻塞事件循环；现在重复调用只续期已有轮询。
	 */
	private ensureAgyBgPoll(): void {
		if (this.disposed) return;
		if (this.agyBgPollTimer) {
			// 已有轮询：重置计数，避免新一轮任务被上一轮「无后台任务」判定提前停掉
			this.agyBgPollTicks = 0;
			return;
		}
		// 轮询仅统计本客户端本地任务，避免跨引擎/跨客户端的既有后台任务导致同步命令空转 5 分钟
		const initialCount = this.collectLocalAgyBgTasks().length;
		this.agyBgPollLastCount = initialCount;
		this.agyBgPollSeenActive = initialCount > 0;
		this.agyBgPollTicks = 0;
		const timer = setInterval(() => {
			this.agyBgPollTicks++;
			if (this.disposed || this.agyBgPollTicks > 120) {
				this.stopAgyBgPoll();
				return;
			}
			const curCount = this.collectLocalAgyBgTasks().length;
			if (curCount > 0) this.agyBgPollSeenActive = true;
			if (curCount !== this.agyBgPollLastCount) {
				this.agyBgPollLastCount = curCount;
				this.pushLocalBgTasksChanged();
			}
			// 任务曾经出现且现已全部结束，或启动 15s 后仍无后台任务（说明是同步命令），停止轮询
			if ((this.agyBgPollSeenActive && curCount === 0) || (!this.agyBgPollSeenActive && this.agyBgPollTicks >= 6)) {
				this.stopAgyBgPoll();
			}
		}, 2500);
		timer.unref?.();
		this.agyBgPollTimer = timer;
	}

	private stopAgyBgPoll(): void {
		if (this.agyBgPollTimer) clearInterval(this.agyBgPollTimer);
		this.agyBgPollTimer = null;
		this.agyBgPollTicks = 0;
		this.agyBgPollSeenActive = false;
		this.agyBgPollLastCount = 0;
	}

	/**
	 * 汇总本 UniversalSession 内的 agy 后台任务（内存实时态 + 活跃/当前会话 transcript 兜底）
	 */
	public collectLocalAgyBgTasks(): BgServer[] {
		const merged = new Map<string, BgServer>(this.agyBgTasks);
		const conv = this.activeConvId ? this.conversations.get(this.activeConvId) : undefined;
		const sid = conv?.driverSessionId || this.turn?.driverSessionId;
		const now = Date.now();
		// 无日志更新的静默兜底清理阈值（10 分钟），避免远程同步/编译等长静默任务被 60 秒误删
		const AGY_BG_STALE_MS = 10 * 60_000;
		const doneRe =
			/Task id \\?"([^"\\]+)\\?"\s+(?:finished|was cancel(?:l)?ed|cancel(?:l)?ed|failed|timed out|terminated|stopped|exited)|Task \\?"([^"\\]+)\\?"\s+(?:cancel(?:l)?ed|killed|stopped|terminated|finished)/gi;
		const transcriptBase = join(homedir(), ".gemini", "antigravity-cli", "brain");

		// 核验并清理跨会话的 agyBgTasks 残留（防止切走后原会话任务静默结束但内存未移除）
		const otherTailCache = new Map<string, string>();
		for (const [tid, item] of this.agyBgTasks.entries()) {
			const slashIdx = tid.indexOf("/task-");
			const taskSid = slashIdx > 0 ? tid.slice(0, slashIdx) : "";
			if (!taskSid || taskSid === sid) continue;
			const otherTranscript = join(transcriptBase, taskSid, ".system_generated", "logs", "transcript.jsonl");
			let tail = otherTailCache.get(taskSid);
			if (tail === undefined) {
				// 只读尾部窗口 + 指纹缓存，避免每个轮询 tick 把其他会话的整份 transcript 重读一遍。
				// 窗口按字节给到 512KB：旧实现是 128K 字符，中文/emoji 密集时字节数可达 4 倍，
				// 保持同等级覆盖，避免把较早的后台任务起始行挤出窗口导致底栏漏报。
				tail = readTranscriptTailCached(otherTranscript, 512 * 1024);
				otherTailCache.set(taskSid, tail);
			}
			let isDone = false;
			if (tail) {
				let isOneShotTimer = this.agyOneShotTimers.has(tid);
				for (const line of tail.split("\n")) {
					if (!line || line.includes('"type":"PLANNER_RESPONSE"') || line.includes('"type":"USER_INPUT"')) continue;
					if (line.includes(tid) && isAgyOneShotTimerText(line)) {
						isOneShotTimer = true;
						this.agyOneShotTimers.add(tid);
					}
					if (
						line.includes("stopped due to server restart") ||
						line.includes("stopped due to user force cancellation")
					) {
						const cm = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
						const stoppedAt = cm?.[1] ? Date.parse(cm[1]) || 0 : 0;
						// server restart 保留原有的 2s 容差；force cancellation 用严格比较，避免误清通知之后新建的任务
						const threshold = line.includes("stopped due to user force cancellation") ? item.since : item.since - 2000;
						if (stoppedAt >= threshold) {
							isDone = true;
							break;
						}
					}
					if (isOneShotTimer && line.includes("sender=") && extractAgyWakeupSenderIds(line).includes(tid)) {
						isDone = true;
						break;
					}
					doneRe.lastIndex = 0;
					let fm: RegExpExecArray | null;
					while ((fm = doneRe.exec(line)) !== null) {
						if ((fm[1] || fm[2]) === tid) {
							isDone = true;
							break;
						}
					}
					if (isDone) break;
				}
			}
			if (!isDone) {
				const originStreaming = Boolean(
					item.origin &&
					(this.isConvStreamingLocal(item.origin) || Boolean(this.findStreamingPeer?.(this.cwd, item.origin))),
				);
				if (!originStreaming) {
					const probePath = item.logPath && existsSync(item.logPath) ? item.logPath : otherTranscript;
					try {
						if (now - statSync(probePath).mtimeMs > AGY_BG_STALE_MS) isDone = true;
					} catch {
						isDone = true;
					}
				}
			}
			if (isDone) {
				this.agyBgTasks.delete(tid);
				this.agyOneShotTimers.delete(tid);
				merged.delete(tid);
			}
		}

		// 扫描当前会话及本客户端内仍在流式运行的所有会话 transcript，防止切走后漏报
		const targetConvs = new Map<string, UniversalConversation>();
		if (conv && sid) targetConvs.set(sid, conv);
		for (const c of this.conversations.values()) {
			if (!c.driverSessionId) continue;
			if (c.id === this.activeConvId || this.isConvStreamingLocal(c.id)) {
				targetConvs.set(c.driverSessionId, c);
			}
		}

		for (const [targetSid, targetConv] of targetConvs.entries()) {
			const isConvStreaming = Boolean(
				this.isConvStreamingLocal(targetConv.id) || Boolean(this.findStreamingPeer?.(this.cwd, targetConv.id)),
			);
			const transcriptPath = join(transcriptBase, targetSid, ".system_generated", "logs", "transcript.jsonl");
			if (!existsSync(transcriptPath)) continue;
			try {
				// 窗口按字节给到 1MB（旧实现 256K 字符，UTF-8 下最大约 4 倍字节）
				const tail = readTranscriptTailCached(transcriptPath, 1024 * 1024);
				const started = new Map<string, BgServer>();
				const finished = new Set<string>();
				const oneShotTimers = new Set<string>(this.agyOneShotTimers);
				let lastRunCmd: { command?: string; summary?: string } | null = null;
				for (const line of tail.split("\n")) {
					if (!line) continue;
					// 从模型工具调用行提取最近一次 run_command 参数，供后续转后台任务行回填 command
					if (line.includes('"CommandLine"') && line.includes('"run_command"')) {
						const cmdM = /"CommandLine"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
						const sumM = /"toolSummary"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line);
						try {
							lastRunCmd = {
								command: cmdM?.[1] ? JSON.parse(`"${cmdM[1]}"`) : undefined,
								summary: sumM?.[1] ? JSON.parse(`"${sumM[1]}"`) : undefined,
							};
						} catch {
							lastRunCmd = null;
						}
					}
					// 跳过模型回复，避免把对话中提到的日志片段/示例文案误识别为后台任务
					if (line.includes('"type":"PLANNER_RESPONSE"')) continue;
					// 服务重启或用户强制中断会一次性终止所有后台任务（系统通知写入 transcript），需在跳过 USER_INPUT 前清理历史任务
					if (
						line.includes("All your subagents and background tasks have been stopped due to server restart") ||
						line.includes("All your subagents and background tasks have been stopped due to user force cancellation")
					) {
						for (const tid of started.keys()) finished.add(tid);
						started.clear();
						const cm = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
						const stoppedAt = cm?.[1] ? Date.parse(cm[1]) || 0 : 0;
						for (const [tid, item] of merged.entries()) {
							if (
								(tid.startsWith(`${targetSid}/task-`) || item.origin === targetConv.id) &&
								(!stoppedAt || item.since <= stoppedAt)
							) {
								finished.add(tid);
							}
						}
						continue;
					}
					if (line.includes('"type":"USER_INPUT"')) continue;
					// 匹配所有终态：finished / was canceled / cancelled / failed / killed / terminated 等
					doneRe.lastIndex = 0;
					let fm: RegExpExecArray | null;
					while ((fm = doneRe.exec(line)) !== null) {
						const fid = fm[1] || fm[2];
						if (fid && fid.startsWith(`${targetSid}/task-`)) finished.add(fid);
					}
					if (line.includes("sender=")) {
						for (const senderTid of extractAgyWakeupSenderIds(line)) {
							if (senderTid.startsWith(`${targetSid}/task-`) && oneShotTimers.has(senderTid)) {
								finished.add(senderTid);
							}
						}
					}
					if (line.includes("Tool is running as a background task with task id:")) {
						const sm = /Tool is running as a background task with task id:\s*([^\s\\r\\n"]+)/i.exec(line);
						const tid = sm?.[1]?.replace(/[.,;\\]+$/, "");
						if (tid && tid.startsWith(`${targetSid}/task-`)) {
							if (isAgyOneShotTimerText(line)) {
								oneShotTimers.add(tid);
								this.agyOneShotTimers.add(tid);
							}
							const descM = /Task Description:\s*([^\\r\\n"]+)/i.exec(line);
							const logM = /Task logs are available at:\s*(?:file:\/\/)?([^\s\\r\\n"]+)/i.exec(line);
							const createdM = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
							const since = createdM?.[1] ? Date.parse(createdM[1]) || Date.now() : Date.now();
							started.set(tid, {
								taskId: tid,
								kind: "job",
								name: descM?.[1]?.trim() || lastRunCmd?.summary || tid.split("/").pop() || tid,
								command: lastRunCmd?.command,
								since,
								status: "agy-readonly",
								origin: targetConv.id,
								originTitle: targetConv.title || undefined,
								originCwd: this.cwd,
								logPath: logM?.[1]?.replace(/[\\]+$/, ""),
							});
						}
					}
				}
				for (const fid of finished) {
					started.delete(fid);
					merged.delete(fid);
					this.agyBgTasks.delete(fid);
					this.agyOneShotTimers.delete(fid);
				}
				for (const [tid, item] of started) {
					// 非流式运行中的历史会话：若任务日志不存在或超过 10 分钟无更新，视为已结束，同步清理内存态与返回列表
					if (!isConvStreaming) {
						const probePath = item.logPath && existsSync(item.logPath) ? item.logPath : transcriptPath;
						try {
							const mtime = statSync(probePath).mtimeMs;
							if (now - mtime > AGY_BG_STALE_MS) {
								merged.delete(tid);
								this.agyBgTasks.delete(tid);
								this.agyOneShotTimers.delete(tid);
								continue;
							}
						} catch {
							merged.delete(tid);
							this.agyBgTasks.delete(tid);
							this.agyOneShotTimers.delete(tid);
							continue;
						}
					}
					if (!merged.has(tid)) merged.set(tid, item);
				}
			} catch {
				// 读取失败时忽略，回退内存态
			}
		}
		const originEngine = isEngineId(this.engine) ? this.engine : undefined;
		for (const [tid, item] of merged.entries()) {
			const originConv = item.origin ? this.conversations.get(item.origin) : undefined;
			merged.set(tid, {
				...item,
				originTitle: item.originTitle || originConv?.title || undefined,
				originCwd: item.originCwd || this.cwd,
				...(originEngine ? { originEngine: item.originEngine || originEngine } : {}),
			});
		}
		return [...merged.values()];
	}

	/** 聚合本会话、同引擎其他客户端及同底层 CLI 引擎实例的 agy 后台任务 */
	private collectAgyBgTasks(): BgServer[] {
		const combined = new Map<string, BgServer>();
		for (const item of this.collectLocalAgyBgTasks()) {
			const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
			combined.set(key, item);
		}
		for (const item of this.listPeerBgTasks?.() ?? []) {
			const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
			if (!combined.has(key)) combined.set(key, item);
		}
		for (const item of this.listSiblingEngineBgTasks?.() ?? []) {
			const key = item.taskId || `${item.origin ?? ""}:${item.name ?? ""}:${item.since}`;
			if (!combined.has(key)) combined.set(key, item);
		}
		return [...combined.values()];
	}

	private clearPlanClearTimer(convId: string): void {
		const timer = this.convPlanClearTimers.get(convId);
		if (timer) {
			clearTimeout(timer);
			this.convPlanClearTimers.delete(convId);
		}
	}

	private emitPlanUpdated(convId: string, plan: PlanState | null, cwd?: string): void {
		const msg: ServerMessage = { type: "plan_updated", conversationId: convId, plan };
		if (convId === this.activeConvId) {
			this.send(msg);
		}
		this.broadcastPeerDelta?.(cwd || this.cwd, convId, msg);
	}

	private applyPlanStepsToBoard(convId: string, turn: { planTouched?: boolean; cwd: string }, steps: PlanStep[]): void {
		if (steps.length === 0) return;
		const active = steps.find((s) => s.status === "in_progress");
		const plan: PlanState = {
			steps,
			activeStepId: active?.id ?? null,
			updatedAt: Date.now(),
		};
		turn.planTouched = true;
		this.clearPlanClearTimer(convId);
		this.convPlans.set(convId, plan);
		this.emitPlanUpdated(convId, plan, turn.cwd);
		// 全部步骤已完成时，延迟 1.5s 自动收起清空，避免后续还有后台任务时一直挂在输入框上方
		if (steps.every((s) => s.status === "done")) {
			this.scheduleAutoClearPlan(convId, turn.cwd);
		}
	}

	private scheduleAutoClearPlan(convId: string, cwd?: string): void {
		this.clearPlanClearTimer(convId);
		const timer = setTimeout(() => {
			this.convPlanClearTimers.delete(convId);
			if (this.disposed) return;
			const cur = this.convPlans.get(convId);
			if (cur && cur.steps.length > 0 && cur.steps.every((s) => s.status === "done")) {
				this.convPlans.delete(convId);
				this.emitPlanUpdated(convId, null, cwd);
			}
		}, 1500);
		timer.unref?.();
		this.convPlanClearTimers.set(convId, timer);
	}

	private hasRunningBgTaskForConv(conv: UniversalConversation): boolean {
		for (const [taskId, item] of this.agyBgTasks.entries()) {
			if (item.origin === conv.id) return true;
			if (conv.driverSessionId && taskId.startsWith(`${conv.driverSessionId}/task-`)) return true;
		}
		return false;
	}

	updatePlan(steps: PlanStep[], activeStepId?: string | null, conversationId?: string): void {
		const targetConvId = conversationId || this.activeConvId;
		if (!targetConvId) return;
		this.clearPlanClearTimer(targetConvId);
		if (!Array.isArray(steps) || steps.length === 0) {
			this.convPlans.delete(targetConvId);
			this.emitPlanUpdated(targetConvId, null);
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
		this.convPlans.set(targetConvId, plan);
		this.emitPlanUpdated(targetConvId, plan);
		if (steps.every((s) => s.status === "done")) {
			this.scheduleAutoClearPlan(targetConvId);
		}
	}

	updatePlanStep(stepId: string, patch: Partial<PlanStep>, conversationId?: string): void {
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
		this.updatePlan(nextSteps, nextActiveId, targetConvId);
	}

	setBackgroundKeep(port: number, keep: boolean): boolean {
		return this.bg.setBackgroundKeep(port, keep);
	}

	async cleanBackgroundLeftovers(minutesOverride?: number): Promise<number[]> {
		return this.bg.cleanBackgroundLeftovers(minutesOverride);
	}

	async listModels(): Promise<void> {
		if (this.driver.listModels) {
			const hadModels = this.modelsMap.size > 0;
			const models = filterEnabledModels(await this.driver.listModels(), this.agentDir);
			const modelInfos: ModelInfo[] = models.map((m) => {
				const hasSlash = m.id.includes("/");
				const provider = hasSlash ? m.id.split("/")[0] : this.driver.id;
				const bareId = hasSlash ? m.id.slice(m.id.indexOf("/") + 1) : m.id;
				const canonicalId = hasSlash ? m.id : `${this.driver.id}/${m.id}`;
				const entry = {
					id: bareId,
					name: m.name,
					provider,
					vision: true,
					credits: m.credits,
				};
				this.modelsMap.set(canonicalId, entry);
				this.modelsMap.set(bareId, entry);
				return {
					id: canonicalId,
					name: m.name,
					provider,
					reasoning: true,
					vision: true,
					credits: m.credits,
				};
			});
			if (models.length > 0) {
				this.dynamicModelsLoaded = true;
			}
			this.send({
				type: "models",
				models: modelInfos,
			});
			if (!hadModels && this.modelsMap.size > 0) {
				this.pushSettings();
			}
			this.flushSnapshot();
		}
	}

	async setModel(modelId: string, opts?: { silent?: boolean }): Promise<void> {
		if (this.driver.id === "claude-code") modelId = normalizeClaudeModelId(modelId);
		const slash = modelId.indexOf("/");
		if (slash > 0) assertProviderEnabled(modelId.slice(0, slash), this.agentDir);
		this.pendingModelRestoreConvId = null;
		this.currentModel = modelId;
		if (this.stateStore && !opts?.silent) {
			this.stateStore.saveProjectModel(this.clientId, this.cwd, modelId, this.engine);
			// 仅在用户主动操作且当前处于尚未发消息的新建空白会话时，才更新「上次新建会话模型」
			if (!this.activeConv || (this.activeConv.messages.length === 0 && !this.isConvStreaming(this.activeConv.id))) {
				this.stateStore.saveNewChatModel(modelId, this.engine);
			}
		}
		if (this.driver.setModel) {
			await this.driver.setModel(modelId);
		}
		const remembered = getModelThinkingLevelFromSettings(modelId, this.agentDir);
		if (remembered) {
			this.thinkingLevel = remembered;
		}
		if (typeof this.driver.getSupportedThinkingLevels === "function") {
			const supported = this.driver.getSupportedThinkingLevels(modelId);
			if (supported.length > 0 && !supported.includes(this.thinkingLevel)) {
				const clamped = clampThinkingLevelToSupported(supported, this.thinkingLevel);
				this.thinkingLevel = clamped;
			}
		}
		this.applyCurrentThinking(this.thinkingLevel);
		if (!opts?.silent) {
			// 手动切换模型（及随之调整的思考强度）即成为当前会话的新基线，避免未发完一轮就切走/刷新时被旧值盖回
			const conv = this.activeConv;
			if (conv) {
				conv.lastModel = modelId;
				conv.lastThinking = this.thinkingLevel;
				if (!conv.isEphemeral && !this.unpersistedConvIds.has(conv.id)) {
					conv.updatedAt = Date.now();
					this.store.queueWrite(this.cwd, conv);
				}
			}
			this.lastAnnouncedModel = modelId;
			const info = this.resolveCurrentModelInfo();
			this.emitNotice("info", `已切换到模型：${info.name}`, `Switched to model: ${info.name}`);
		}
		this.flushSnapshot();
	}

	async setDefaultModel(modelId: string): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveDefaultModel(modelId, this.engine);
		}
		this.send({ type: "default_model", modelId });
		this.emitNotice(
			"info",
			`🌍 已设全局默认模型 ${modelId}（新项目自动使用，项目记忆优先）`,
			`🌍 Global default model set to ${modelId}`,
		);
		this.flushSnapshot();
	}

	clearDefaultModel(): void {
		if (this.stateStore) {
			this.stateStore.saveDefaultModel("", this.engine);
		}
		this.send({ type: "default_model", modelId: null });
		this.emitNotice("info", "🌍 已清除全局默认模型", "🌍 Global default model cleared");
		this.flushSnapshot();
	}

	private getAvailableThinkingLevels(modelId = this.currentModel): string[] {
		const driverSupported =
			typeof this.driver.getSupportedThinkingLevels === "function"
				? this.driver.getSupportedThinkingLevels(modelId)
				: ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
		return resolveCatalogThinkingLevels(modelId, driverSupported, this.agentDir);
	}

	setThinking(level: string): void {
		const supported = this.getAvailableThinkingLevels(this.currentModel);
		const next = supported.length > 0 ? clampThinkingLevelToAvailable(level, supported) : level;
		this.thinkingLevel = next;
		if (typeof this.driver.setThinkingLevel === "function") {
			this.driver.setThinkingLevel(next);
		}
		if (this.currentModel) {
			const warnSaveFailed = (err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				this.emitNotice(
					"warning",
					`思考档位已生效，但写入 settings.json 失败：${msg}`,
					`Thinking level applied, but saving settings.json failed: ${msg}`,
				);
			};
			try {
				void saveModelThinkingLevelToSettings(this.currentModel, next, this.agentDir).catch(warnSaveFailed);
			} catch (err) {
				// 同步校验失败（settings.json 损坏）：仍按旧行为只告警，不影响已生效的档位
				warnSaveFailed(err);
			}
		}
		// 手动改档位就是这条会话的新基线：不写回去的话，切走再切回会被旧的 lastThinking 盖掉
		const conv = this.activeConv;
		if (conv) {
			conv.lastThinking = next;
			if (!conv.isEphemeral && !this.unpersistedConvIds.has(conv.id)) {
				conv.updatedAt = Date.now();
				this.store.queueWrite(this.cwd, conv);
			}
		}
		this.flushSnapshot();
	}

	/**
	 * 新建会话应使用的思考强度：按模型的全局记忆优先，其次全局默认档位。
	 * 刻意不读会话自己的 lastThinking——新建会话继承上一条会话的档位，会让思考强度随工作目录/会话漂移。
	 */
	private applyNewChatThinkingLevel(): void {
		const remembered = this.currentModel
			? getModelThinkingLevelFromSettings(this.currentModel, this.agentDir)
			: undefined;
		if (!remembered) return;
		const supported = this.getAvailableThinkingLevels(this.currentModel);
		const next = supported.length > 0 ? clampThinkingLevelToAvailable(remembered, supported) : remembered;
		if (next === this.thinkingLevel) return;
		this.thinkingLevel = next;
		if (typeof this.driver.setThinkingLevel === "function") this.driver.setThinkingLevel(next);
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
				this.activeConvId = opts.targetConv.id;
			} else if (forNewChat) {
				// 跨目录新建会话：跳过恢复目标目录历史会话，直接准备空白草稿等待 newChat 收尾推快照
				const initialConv = this.createEmptyConversation("新对话");
				this.activeConvId = initialConv.id;
				this.conversations.set(initialConv.id, initialConv);
				this.unpersistedConvIds.add(initialConv.id);
			} else {
				const existing = this.store.listConversations(this.cwd);
				if (existing.length > 0) {
					for (const conv of existing) {
						this.conversations.set(conv.id, conv);
					}
					this.activeConvId = existing[0].id;
				} else if (!resumedBgTurn) {
					const initialConv = this.createEmptyConversation("新对话");
					this.activeConvId = initialConv.id;
					this.conversations.set(initialConv.id, initialConv);
					this.unpersistedConvIds.add(initialConv.id);
				}
			}
			if (resumedBgTurn) {
				this.conversations.set(resumedBgTurn.conv.id, resumedBgTurn.conv);
				this.activeConvId = resumedBgTurn.conv.id;
			}

			if (typeof this.stateStore?.remember === "function") {
				this.stateStore.remember(this.clientId, path, { promote: false });
			}
			this.rememberEngineSession();
			void this.pushProjects();
			void this.listCommands();
			// git worktree 探测异步执行，不阻塞首屏聊天画面上屏
			void this.refreshWorktreeInfo().catch(() => {});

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
			if (
				(this.driver.id === "agy" || this.driver.id === "agy-acp") &&
				activeSnapshotConv?.driverSessionId &&
				!activeSnapshotConv.isEphemeral &&
				!this.disposed
			) {
				this.watchAgyTranscript(activeSnapshotConv, this.cwd);
			}
			this.flushSnapshot(true);
			// 首屏推完后再异步刷新侧边栏与校验 transcript 增量，消除切项目白卡
			const targetConvId = activeSnapshotConv?.id ?? "";
			const targetCwd = this.cwd;
			setImmediate(() => {
				if (this.disposed || this.projectGeneration !== currentGen) return;
				if (
					(this.driver.id === "agy" || this.driver.id === "agy-acp") &&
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
		}
	}

	async setWorkspaceRoots(roots?: string[]): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveWorkspaceRoots(this.clientId, this.cwd, roots ?? []);
		}
		this.flushSnapshot();
	}

	async refreshWorktreeInfo(): Promise<void> {
		await refreshHostWorktreeInfo(this.workspaceSandboxHost);
	}

	getTerminalTools(): ToolDefinition[] {
		return makePersistentTerminalTools(this.terminals, this.cwd, () => this.lang as ServerLang);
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

	async createSandbox(opts: { name?: string; sourcePath?: string; ephemeral?: boolean }): Promise<void> {
		await createWorkspaceSandbox(
			this.workspaceSandboxHost,
			opts,
			`引擎 ${this.engine} 不支持受管沙盒执行，请使用 pi。 Engine "${this.engine}" does not support managed sandbox execution; use pi.`,
		);
	}

	async resetSandbox(path?: string): Promise<void> {
		await resetWorkspaceSandbox(this.workspaceSandboxHost, path);
	}

	async persistSandbox(path?: string): Promise<void> {
		await persistWorkspaceSandbox(this.workspaceSandboxHost, path);
	}

	async promoteSandbox(targetPath: string, path?: string, switchToTarget = true): Promise<void> {
		await promoteWorkspaceSandbox(this.workspaceSandboxHost, targetPath, path, switchToTarget);
	}

	async diffSandbox(path?: string, requestId?: string): Promise<void> {
		await diffWorkspaceSandbox(this.workspaceSandboxHost, path, requestId);
	}

	async applySandboxToSource(path: string | undefined, expectedRevision: string): Promise<void> {
		await applyWorkspaceSandboxToSource(this.workspaceSandboxHost, path, expectedRevision);
	}

	async destroySandbox(path: string): Promise<void> {
		await destroyWorkspaceSandbox(this.workspaceSandboxHost, path);
	}

	async switchWorktree(targetPath: string): Promise<void> {
		await switchHostWorktree(this.workspaceSandboxHost, targetPath);
	}

	async removeWorktree(targetPath: string, force = false): Promise<void> {
		await removeHostWorktree(this.workspaceSandboxHost, targetPath, force);
	}

	async completePath(path: string): Promise<void> {
		await this.files.completePath(path);
	}

	async makeDir(path: string): Promise<void> {
		await this.files.makeDir(path);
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
		if (this.driver.id.startsWith("agy")) {
			for (const agySk of discoverAgySkills({ cwd: this.cwd })) {
				if (!out.some((s) => s.name.toLowerCase() === agySk.name.toLowerCase())) {
					out.push({
						name: agySk.name,
						description: agySk.description,
						filePath: agySk.filePath,
						dirPath: agySk.dirPath,
						source: "custom",
						scope: agySk.scope === "project" ? "project" : "global",
					});
				}
			}
		}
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
			if (driver.getSessionId?.() !== targetDriverSessionId && typeof driver.resumeSession === "function") {
				await driver.resumeSession(targetDriverSessionId).catch(() => {});
				if (!isTargetStillBound()) return;
			}
			this.emitNotice("info", "正在压缩上下文，请稍候…", "Compacting conversation context...");
			try {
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
					this.emitNotice(
						"info",
						`上下文压缩完成${res.summary ? `：${res.summary}` : ""}`,
						`Context compacted${res.summary ? `: ${res.summary}` : ""}`,
					);
				} else {
					console.warn(`[compactActiveConversation] failed: ${res?.error || "unknown"}`);
					this.emitNotice(
						"warning",
						res?.error || "当前会话暂无法压缩",
						res?.error || "Unable to compact current session",
					);
				}
			} catch (err) {
				console.warn(`[compactActiveConversation] error:`, err);
				this.emitNotice(
					"error",
					`压缩失败：${err instanceof Error ? err.message : String(err)}`,
					`Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return;
		}
		// Compaction must happen inside the engine's own context; trimming UI messages would only hide
		// history while the CLI session keeps the full context.
		if (this.driver.handlesNativeSlashCommand?.("compact")) {
			await this.prompt(`/compact ${instructions ?? ""}`.trim());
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

	async listCommands(): Promise<void> {
		const { commands, path, warning, warningEn } = await loadCommands(this.cwd);
		if (warning) {
			this.send({ type: "notice", level: "warning", text: warning, textEn: warningEn });
		}
		this.send({ type: "commands", commands, path });
	}

	async saveCommands(commands: CommandDef[]): Promise<void> {
		const { path, error, errorEn } = await saveCommandsFile(this.cwd, commands);
		if (error) {
			this.send({ type: "notice", level: "error", text: error, textEn: errorEn });
			return;
		}
		this.send({ type: "commands", commands, path });
		this.send({ type: "notice", level: "info", text: `命令已保存：${path}`, textEn: `Command saved: ${path}` });
	}

	/**
	 * 从当前会话已加载的 modelsMap 提取去重后的 { provider, id, label } 列表，供随手问与思考翻译模型兜底展示
	 */
	private getKnownSubagentModels(): Array<{ provider: string; id: string; label: string }> {
		const disabled = getDisabledProviderIds(this.agentDir);
		const seen = new Map<string, { provider: string; id: string; label: string }>();
		for (const entry of this.modelsMap.values()) {
			if (!entry?.id || !entry?.provider || disabled.has(entry.provider)) continue;
			const key = `${entry.provider}/${entry.id}`;
			if (!seen.has(key)) {
				seen.set(key, {
					provider: entry.provider,
					id: entry.id,
					label: entry.name || entry.id,
				});
			}
		}
		return [...seen.values()];
	}

	refreshSettings(): void {
		this.pushSettings();
	}

	pushSettings(): void {
		const s = this.stateStore?.getSettings(this.clientId);
		const piDiskSkills = this.skillsCacheLoaded
			? this.skillsCache.filter((sk) => !sk.filePath?.includes("/.gemini/"))
			: discoverDiskSkills({ cwd: this.cwd, agentDir: this.agentDir });
		if (!this.skillsCacheLoaded) {
			void this.collectUniversalSkills().then(() => {
				if (!this.disposed) this.pushSettings();
			});
		}
		const settings: UiSettingsState = {
			...normalizeQuickAskSettings(s ?? {}),
			...normalizeBotDraftSettings(s ?? {}),
			steeringMode: s?.steeringMode ?? "all",
			followUpMode: s?.followUpMode ?? "all",
			promptMode: s?.promptMode ?? "append",
			customSystemPrompt: s?.customSystemPrompt ?? "",
			disabledSkills: s?.disabledSkills ?? [],
			disabledExtensions: s?.disabledExtensions ?? [],
			disabledAgentTools: [],
			toolOnDemandTools: [],
			disabledPluginTools: [],
			nativeCliInheritModel: { ...s?.nativeCliInheritModel },
			terminalToolsEnabled: s?.terminalToolsEnabled ?? true,
			terminalBash: s?.terminalBash ?? true,
			terminalBashIdleMs: s?.terminalBashIdleMs ?? 3000,
			terminalBashMaxForegroundMs: s?.terminalBashMaxForegroundMs ?? 15000,
			toolWatchdogTimeoutMs: s?.toolWatchdogTimeoutMs ?? 1200000,
			readDirEnabled: true,
			bgAutoCleanupMin: s?.bgAutoCleanupMin ?? 0,
			engineIdleTimeoutMin: s?.engineIdleTimeoutMin ?? 120,
			engineKeepCount: s?.engineKeepCount ?? 0,
			agyMagpieDualRoute: s?.agyMagpieDualRoute === true,
			agyMagpieGatewayUrl: s?.agyMagpieGatewayUrl ?? "http://127.0.0.1:3425",
			toolLazyLoading: false,
			codemodeMode: "on",
			codemodeInlineBudget: 3000,
			retryMaxAttempts: 0,
			softCapTokens: 0,
			softCapByModel: {},
			autoCompactionInstructions: "",
			questionnaireEnabled: false,
			toolApprovalEnabled: true,
			approvalPolicy: { allowAll: false, categories: [] },
			approvalRules: [],
			goalModeEnabled: false,
			parallelReminderEnabled: false,
			autoResumeOnRestart: s?.autoResumeOnRestart ?? true,
			thinkingWrap: s?.thinkingWrap ?? false,
			toolAutoCollapse: s?.toolAutoCollapse ?? true,
			toolsWrap: s?.toolsWrap ?? false,
			mergeWorkCluster: s?.mergeWorkCluster ?? true,
			billionContextEnabled: Boolean(s?.billionContextEnabled),
			agyNativeRollback: true,
			agySteerOnSend: s?.agySteerOnSend ?? true,
			agySteerDelaySec: normalizeAgySteerDelaySec(s?.agySteerDelaySec),
			toolImagesEnabled: s?.toolImagesEnabled ?? true,
			keepRecentMessages: s?.keepRecentMessages ?? 0,
			showForkedParentSessions: true,
			retainFinishedConversations: false,
			archivedSessions: Array.isArray(s?.archivedSessions) ? [...s.archivedSessions] : [],
			hiddenEngines: Array.isArray(s?.hiddenEngines) ? [...s.hiddenEngines] : ["agy"],
			defaultEngine: s?.defaultEngine,
			openRecentSessionOnProjectSwitch: true,
			skillsFullText: [],
			skillsCatalogMaxDesc: 250,
			skillsCatalogShowLocation: false,
			skillsCatalogBudget: 20000,
			skillsMaxFileBytes: 8192,
			skillsFullTextMaxBytes: 32768,
			chatUploadMaxMb: s?.chatUploadMaxMb ?? 20,
			workspaceUploadMaxMb: s?.workspaceUploadMaxMb ?? 100,
			folderUploadMaxMb: s?.folderUploadMaxMb ?? 32,
			visionBridgeEnabled: false,
			visionBridgeModel: null,
			visionBridgePromptMode: "append",
			visionBridgePrompt: "",
			scmCommitMsgPromptMode: "append",
			scmCommitMsgPrompt: "",
			planModePromptMode: "append",
			planModePrompt: "",
			planModeDefaultPrompt: "",
			reviewPrompt: "",
			reviewDisabledSkills: [],
			disabledPlugins: s?.disabledPlugins ?? [],
			uiLayout: normalizeUiLayout(s?.uiLayout),
			promptTemplate: s?.promptTemplate ?? "",
			promptOverrides: s?.promptOverrides ?? {},
			promptDisabled: [...(s?.promptDisabled ?? [])],
			toolPromptOverrides: {},
			effectiveSystemPrompt: "",
			promptSourceDefaults: {},
			toolsSchema: "",
			visionBridgeDefaultPrompt: "",
			scmCommitMsgDefaultPrompt: "",
			visionModels: [],
			skills: buildUniversalUiSkills({
				piSkills: piDiskSkills,
				disabledSkills: s?.disabledSkills,
				cwd: this.cwd,
			}),
			agySkillsPath: getAgySkillsDir(),
			reviewSkills: [],
			extensions: [],
			presets: (this.stateStore?.getPresets(this.clientId) ?? []).map(settingsPresetToUi),
			disabledMarkers: [...this.markerSvc.current.disabledMarkers],
			markers: this.markerSvc.listForUi(),
			subagentTemplates: this.subagentTemplates.list(),
			subagentDefaultTemplates: DEFAULT_TEMPLATES.map((t) => t.name),
			subagentDefaultModel: null,
			subagentModels: this.getKnownSubagentModels(),
			quickPhrases: s?.quickPhrases ?? [],
			quickPhrasesEnabled: s?.quickPhrasesEnabled ?? true,
			minimalNewChat: s?.minimalNewChat ?? false,
			preserveDraftAcrossConversations: s?.preserveDraftAcrossConversations ?? true,
			quickPhrasesSeeded: this.stateStore?.getQuickPhrasesSeeded() ?? true,
			...(() => {
				const mcp = listAllEnginesMcpServers({
					agentDir: this.agentDir,
					cwd: this.cwd,
					dataDir: this.stateStore?.dataDir,
				});
				return {
					mcpServers: mcp.servers,
					mcpGlobalConfigPath: mcp.globalPath,
					mcpProjectConfigPath: mcp.projectPath,
					agyMcpConfigPath: mcp.agyConfigPath,
				};
			})(),
		};
		this.send({ type: "settings_state", settings });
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

	async saveMcpServer(server: UiMcpServer, prevName?: string, prevScope?: McpScope): Promise<void> {
		await executeSessionMcpMutation({ ...this.mcpOpts(), action: { type: "save", server, prevName, prevScope } });
	}

	async deleteMcpServer(name: string, scope: McpScope, engine?: McpEngineId): Promise<void> {
		await executeSessionMcpMutation({ ...this.mcpOpts(), action: { type: "delete", name, scope, engine } });
	}

	async toggleMcpServer(name: string, scope: McpScope, enabled: boolean, engine?: McpEngineId): Promise<void> {
		await executeSessionMcpMutation({
			...this.mcpOpts(),
			action: { type: "toggle", name, scope, enabled, engine },
		});
	}

	async reloadMcp(engine?: McpEngineId): Promise<void> {
		await executeSessionMcpMutation({ ...this.mcpOpts(), action: { type: "reload", engine } });
	}

	async setSettings(partial: Record<string, unknown>): Promise<void> {
		if (this.stateStore) {
			this.stateStore.saveSettings(this.clientId, partial as Partial<ClientSettings>);
		}
		if (partial.billionContextEnabled !== undefined) {
			void syncBillionContextProxyState(Boolean(partial.billionContextEnabled)).catch(() => {});
		}
		this.pushSettings();
	}

	async reloadExtensions(): Promise<void> {}

	async checkUpdate(): Promise<void> {}

	async checkUpdatesAll(): Promise<void> {}

	resolveDialog(id: number, value: string | boolean | null): void {
		this.webUi.resolveDialog(id, value);
	}

	handleTuiOverlayInput(id: number, data: string): void {
		this.webUi.handleTuiOverlayInput(id, data);
	}

	handleTuiOverlayResize(id: number, cols: number, rows: number): void {
		this.webUi.handleTuiOverlayResize(id, cols, rows);
	}

	handleTuiOverlayCancel(id: number): void {
		this.webUi.handleTuiOverlayCancel(id);
	}

	installPiAgent(): Promise<void> {
		return Promise.resolve();
	}

	setProviderApiKey(provider: string, apiKey: string): Promise<void> {
		return this.modelAdmin.setProviderApiKey(provider, apiKey);
	}

	clearProviderApiKey(provider: string): Promise<void> {
		return this.modelAdmin.clearProviderApiKey(provider);
	}

	startProviderOAuth(provider: string): void {
		this.modelAdmin.startProviderOAuth(provider);
	}

	replyProviderOAuth(flowId: string, promptId: string, value: string): void {
		this.modelAdmin.replyProviderOAuth(flowId, promptId, value);
	}

	cancelProviderOAuth(flowId: string): void {
		this.modelAdmin.cancelProviderOAuth(flowId);
	}

	listProviderOAuthFlows(): void {
		this.modelAdmin.listProviderOAuthFlows();
	}

	logoutProviderOAuth(provider: string): Promise<void> {
		return this.modelAdmin.logoutProviderOAuth(provider);
	}

	listModelsConfig(): Promise<void> {
		return this.modelAdmin.listModelsConfig();
	}

	reloadModelsConfig(): Promise<void> {
		return this.modelAdmin.reloadModelsConfig();
	}

	saveModelConfig(providerId: string, config: unknown): Promise<void> {
		return this.modelAdmin.saveModelConfig(providerId, config as any);
	}

	setModelProviderEnabled(providerId: string, enabled: boolean): Promise<void> {
		return this.modelAdmin.setProviderEnabled(providerId, enabled);
	}

	deleteModelConfig(providerId: string): Promise<void> {
		return this.modelAdmin.deleteModelConfig(providerId);
	}

	listProviders(): Promise<void> {
		return this.modelAdmin.listProviders();
	}

	listProviderKeys(): void {
		this.modelAdmin.listProviderKeys();
	}

	addProviderKey(provider: string, apiKey: string, name?: string): Promise<void> {
		return this.modelAdmin.addProviderKey(provider, apiKey, name);
	}

	async activateProviderKey(provider: string, keyName: string): Promise<void> {
		await this.modelAdmin.activateProviderKey(provider, keyName);
	}

	removeProviderKey(provider: string, keyName: string): Promise<void> {
		return this.modelAdmin.removeProviderKey(provider, keyName);
	}

	fetchModelsList(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void> {
		return this.modelAdmin.fetchModelsList(reqId, baseUrl, apiKey, authHeader, api, () => this.getLang(), providerId);
	}

	testModelConnection(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void> {
		return this.modelAdmin.testConnection(reqId, baseUrl, apiKey, authHeader, api, () => this.getLang(), providerId);
	}

	refreshProviderModels(providerId: string, reqId: number): Promise<void> {
		return this.modelAdmin.refreshProviderModels(providerId, reqId, () => this.getLang());
	}

	refreshBuiltinModels(reqId: number): Promise<void> {
		return this.modelAdmin.refreshBuiltinModels(reqId);
	}

	appendBuiltinModel(providerId: string, model: UiModelConfigEntry, reqId: number): Promise<void> {
		return this.modelAdmin.appendBuiltinModel(providerId, model, reqId);
	}

	cloneProvider(provider: string, reqId: number): Promise<void> {
		return this.modelAdmin.cloneProvider(provider, reqId);
	}

	enrichModels(reqId: number, ids: string[], hints?: Record<string, string>): Promise<void> {
		return this.modelAdmin.enrichModels(reqId, ids, hints);
	}

	abortEnrichModels(reqId?: number): void {
		this.modelAdmin.abortEnrichModels(reqId);
	}

	setGoal(): Promise<void> {
		this.emitNotice("warning", "通用 Agent 模式暂不支持目标模式", "Goal mode not supported in universal agent");
		return Promise.resolve();
	}

	clearGoal(): Promise<void> {
		return Promise.resolve();
	}

	startGoalWizard(): Promise<void> {
		return Promise.resolve();
	}

	setGoalPrefs(): Promise<void> {
		return Promise.resolve();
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

	async savePreset(name: string, groups?: readonly string[]): Promise<void> {
		if (!this.stateStore) return;
		await this.presetHost.savePreset(name, groups);
	}

	async applyPreset(name: string): Promise<void> {
		if (!this.stateStore) return;
		await this.presetHost.applyPreset(name);
	}

	async deletePreset(name: string): Promise<void> {
		if (!this.stateStore) return;
		await this.presetHost.deletePreset(name);
	}

	async scmGenCommitMessage(reqId: number): Promise<void> {
		const reply = (ok: boolean, extra: { text?: string; error?: string }) => {
			this.send({ type: "scm_data", reqId, kind: "commitmsg", ok, ...extra });
		};
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), SCM_COMMITMSG_TIMEOUT_MS);
		try {
			const ctx = await scmCommitContext(this.cwd, () => this.getLang() as any);
			const input = buildCommitMsgInput(ctx, this.lang === "zh" ? "zh" : "en");
			if (!input) {
				reply(false, {
					error: this.lang === "zh" ? "没有可描述的更改（工作区干净）" : "Nothing to describe (working tree clean)",
				});
				return;
			}

			// 复用随手问配置与隔离通道，避免污染当前主会话或抢占主对话 turnSeq
			const rawSettings = (this.stateStore?.getSettingsSnapshot?.(this.clientId) ??
				this.stateStore?.getSettings?.(this.clientId) ??
				{}) as Record<string, unknown>;
			const promptMode = rawSettings.commitMsgPromptMode === "replace" ? "replace" : "append";
			const customPrompt =
				typeof rawSettings.commitMsgCustomPrompt === "string" ? rawSettings.commitMsgCustomPrompt : "";
			const baseSystemPrompt = buildCommitMsgPrompt(promptMode, customPrompt);
			const systemPrompt = `${baseSystemPrompt}\n\nIMPORTANT: Do NOT call any tools, read files, or run any commands. Use ONLY the diff and status provided in the user message, and output ONLY the single commit subject line immediately.`;

			const currentModelSpec = this.currentModel.includes("/")
				? this.currentModel
				: `${this.driver.id}/${this.currentModel}`;

			type EphemeralCapableDriver = {
				runEphemeralPrompt?: (params: {
					messages: Array<{ role: "user" | "assistant"; content: string }>;
					model?: string;
					thinkingLevel?: string;
					systemPrompt?: string;
					signal?: AbortSignal;
				}) => Promise<{ text: string; model: string }>;
			};
			const ephemeralDriver = this.driver as unknown as EphemeralCapableDriver;

			let commitText = await runQuickAskStatelessPrompt({
				rawSettings,
				fallbackModelSpec: currentModelSpec,
				defaultDriverId: this.driver.id,
				agentDir: this.agentDir,
				systemPrompt,
				userPrompt: input,
				signal: ac.signal,
				maxTokens: 4096,
				runEphemeral: async ({ isAgySpec, specModelId, thinkingLevel }) => {
					const targetDriver = isAgySpec ? getQuickAskAcpDriver() : ephemeralDriver;
					if (typeof targetDriver.runEphemeralPrompt === "function") {
						const res = await targetDriver.runEphemeralPrompt({
							messages: [{ role: "user", content: input }],
							model: isAgySpec ? specModelId : undefined,
							thinkingLevel,
							systemPrompt,
							signal: ac.signal,
						});
						return res.text;
					}
					return null;
				},
			});

			if (!commitText) {
				// 其他未实现 runEphemeralPrompt 的 Universal 引擎兜底：禁止抢占正在流式输出的主对话，并带超时保护
				if (this.isStreaming) {
					reply(false, {
						error:
							this.lang === "zh"
								? "当前会话正在生成中，请先在设置中配置随手问 API 模型或等待回答结束后再生成提交信息"
								: "Session is busy streaming; configure a Quick Ask API model or wait for the turn to finish",
					});
					return;
				}
				const prompt = `${systemPrompt}\n\n${input}`;
				let doneResolve!: () => void;
				const p = new Promise<void>((res) => {
					doneResolve = res;
				});
				const onAbort = () => doneResolve();
				ac.signal.addEventListener("abort", onAbort, { once: true });
				const sink: AgentEventSink = {
					onThinkingDelta: () => {},
					onTextDelta: (d) => {
						commitText += d;
					},
					onToolStart: () => {},
					onToolEnd: () => {},
					onTurnComplete: () => doneResolve(),
					onError: () => doneResolve(),
				};
				try {
					await Promise.race([
						(async () => {
							await this.driver.sendPrompt(prompt, undefined, sink);
							await p;
						})(),
						new Promise<void>((res) => ac.signal.addEventListener("abort", () => res(), { once: true })),
					]);
				} finally {
					ac.signal.removeEventListener("abort", onAbort);
				}
				ac.signal.throwIfAborted();
			}

			const clean = sanitizeCommitMessage(commitText.trim());
			if (clean) {
				reply(true, { text: clean });
			} else {
				reply(false, {
					error: this.lang === "zh" ? "未能生成提交信息" : "Failed to generate commit message",
				});
			}
		} catch (err: unknown) {
			if (ac.signal.aborted || (err instanceof Error && /abort/i.test(`${err.name} ${err.message}`))) {
				const secs = Math.round(SCM_COMMITMSG_TIMEOUT_MS / 1000);
				reply(false, {
					error:
						this.lang === "zh" ? `生成提交信息超时（${secs} 秒）` : `Commit-message generation timed out (${secs}s)`,
				});
				return;
			}
			reply(false, { error: err instanceof Error ? err.message : String(err) });
		} finally {
			clearTimeout(timer);
		}
	}

	private sharePort(): PresetSharePort {
		return {
			lang: () => this.getLang() as any,
			appVersion: () => getAppVersion(),
			presets: () => this.stateStore?.getPresets(this.clientId) ?? [],
			currentSettings: () => (this.stateStore?.getSettings(this.clientId) as any) ?? {},
			upsertPreset: (preset) => {
				const presets = this.stateStore?.getPresets(this.clientId) ?? [];
				const filtered = presets.filter((p) => p.name !== preset.name);
				filtered.push(preset);
				this.stateStore?.savePresets(this.clientId, filtered);
			},
			applyPreset: async (name) => this.applyPreset(name),
			pushSettings: () => this.pushSettings(),
			emit: (msg) => this.send(msg),
		};
	}

	async exportPreset(msg: Extract<ClientMessage, { type: "preset_export" }>): Promise<void> {
		exportPresetVia(this.sharePort(), msg);
	}

	async importPreset(msg: Extract<ClientMessage, { type: "preset_import" }>): Promise<void> {
		await importPresetVia(this.sharePort(), msg);
	}

	async importPresetFromUrl(msg: Extract<ClientMessage, { type: "preset_import_url" }>): Promise<void> {
		await importPresetFromUrlVia(this.sharePort(), msg);
	}

	async pushPresetCatalog(msg: Extract<ClientMessage, { type: "preset_catalog" }>): Promise<void> {
		await pushPresetCatalogVia(this.sharePort(), msg);
	}

	async sharePreset(msg: Extract<ClientMessage, { type: "preset_share" }>): Promise<void> {
		await sharePresetVia(this.sharePort(), msg);
	}

	async saveSubagentTemplate(template: Parameters<SubagentTemplatesStore["upsert"]>[0]): Promise<void> {
		const err = this.subagentTemplates.upsert(template);
		if (err) {
			this.emitNotice("error", `子代理模板保存失败：${err}`, `Failed to save subagent template: ${err}`);
			return;
		}
		this.pushSettings();
		const n = (template as { name?: string })?.name?.trim() ?? "";
		this.emitNotice("info", `子代理模板已保存：${n}`, `Subagent template saved: ${n}`);
	}

	async deleteSubagentTemplate(name: string): Promise<void> {
		this.subagentTemplates.remove(name);
		this.pushSettings();
		this.emitNotice("info", `子代理模板已删除：${name}`, `Subagent template deleted: ${name}`);
	}

	async installSkill(
		name: string,
		scope: "global" | "project",
		content: string,
		engine?: import("../protocol.js").SkillEngineId,
	): Promise<void> {
		const cleanName = name.trim();
		const res = installEngineSkill({
			engine,
			name: cleanName,
			scope,
			content,
			cwd: this.cwd,
			agentDir: this.agentDir,
		});
		if (!res.ok) {
			this.emitNotice("error", res.error ?? "安装技能失败", res.errorEn ?? "Failed to install skill");
			return;
		}
		await this.reloadSessionResources();
		this.pushSettings();
		this.emitNotice(
			"info",
			`技能「${cleanName}」已成功安装至${scope === "global" ? "全局" : "当前项目"}`,
			`Skill "${cleanName}" installed successfully to ${scope === "global" ? "global" : "project"}`,
		);
	}

	async uninstallSkill(
		name: string,
		scope: "global" | "project",
		engine?: import("../protocol.js").SkillEngineId,
	): Promise<void> {
		const cleanName = name.trim();
		const res = uninstallEngineSkill({
			engine,
			name: cleanName,
			scope,
			cwd: this.cwd,
			agentDir: this.agentDir,
		});
		if (!res.ok) {
			this.emitNotice(
				res.error?.includes("未找到") ? "warning" : "error",
				res.error ?? "卸载技能失败",
				res.errorEn ?? "Failed to uninstall skill",
			);
			return;
		}
		await this.reloadSessionResources();
		this.pushSettings();
		this.emitNotice(
			"info",
			`技能「${cleanName}」已从${scope === "global" ? "全局" : "当前项目"}卸载`,
			`Skill "${cleanName}" uninstalled from ${scope === "global" ? "global" : "project"}`,
		);
	}

	async fetchMcpMarket(source?: string, query?: string, page?: number, refresh?: boolean): Promise<void> {
		const res = await fetchRemoteMcpMarket({
			source,
			query,
			page,
			refresh,
			dataDir: this.dataDir,
		});
		this.send({
			type: "mcp_market_result",
			ok: res.ok,
			servers: res.servers,
			source: res.source,
			total: res.total,
			error: res.error,
		});
	}

	async fetchSkillMarket(repo?: string, refresh?: boolean): Promise<void> {
		const res = await fetchRemoteSkillMarket({
			repo,
			refresh,
			dataDir: this.dataDir,
		});
		this.send({
			type: "skill_market_result",
			ok: res.ok,
			skills: res.skills,
			repo: res.repo,
			error: res.error,
		});
	}

	async fetchSkillContent(
		repo: string,
		skillId: string,
		engine?: import("../protocol.js").SkillEngineId,
	): Promise<void> {
		if (repo === "local" || !repo) {
			const local = readLocalSkillInstruction({
				cwd: this.cwd,
				agentDir: this.agentDir,
				skillId,
				engine,
			});
			if (local.found) {
				this.send({
					type: "skill_content_result",
					ok: true,
					skillId,
					content: local.content,
				});
				return;
			}
		}
		const res = await fetchRemoteSkillContent({
			repo,
			skillId,
			dataDir: this.dataDir,
		});
		this.send({
			type: "skill_content_result",
			ok: res.ok,
			skillId: res.skillId,
			content: res.content,
			error: res.error,
		});
	}
	async listEngineRules() {
		this.send({
			type: "engine_rules_result",
			state: listEngineRules({
				engine: this.driver.id.startsWith("agy") ? "agy" : "pi",
				cwd: this.cwd,
				agentDir: this.agentDir,
			}),
		});
	}
	async readEngineRule(scope: import("../protocol.js").EngineRuleScope, name?: string) {
		this.send({
			type: "engine_rule_content_result",
			...readEngineRule({
				engine: this.driver.id.startsWith("agy") ? "agy" : "pi",
				cwd: this.cwd,
				agentDir: this.agentDir,
				scope,
				name,
			}),
		});
	}
	async saveEngineRule(
		scope: import("../protocol.js").EngineRuleScope,
		content: string,
		name?: string,
		prevName?: string,
	) {
		executeEngineRulesMutation({
			action: "save",
			engine: this.driver.id.startsWith("agy") ? "agy" : "pi",
			cwd: this.cwd,
			agentDir: this.agentDir,
			scope,
			name,
			content,
			prevName,
			send: (m) => this.send(m),
		});
	}
	async deleteEngineRule(scope: "global" | "project", name: string) {
		executeEngineRulesMutation({
			action: "delete",
			engine: this.driver.id.startsWith("agy") ? "agy" : "pi",
			cwd: this.cwd,
			agentDir: this.agentDir,
			scope,
			name,
			send: (m) => this.send(m),
		});
	}

	private getLiveSubagentsCount(): number {
		let count = 0;
		for (const conv of this.conversations.values()) {
			if (conv.isSubagent && conv.subagentStreaming) {
				count++;
			}
		}
		return count;
	}

	async spawnSubagent(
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
		if (_notifyOnDone === "manual") {
			throw new Error("notifyOnDone=manual is only supported by the pi engine.");
		}
		assertEngineWorkspaceSupported(this.sandboxes, cwd, this.engine);
		if (this.switchingProject || this.disposed) throw new Error("Workspace is switching");
		const generation = this.projectGeneration;
		const maxSubagents = Number(process.env.PI_WEB_MAX_SUBAGENTS) || 8;
		const liveCount = this.getLiveSubagentsCount();
		if (liveCount >= maxSubagents) {
			throw new Error(
				pick(
					this.lang as ServerLang,
					`同时运行的子代理数量已达上限（${maxSubagents} 个），请先用 wait 等一部分完成、或用 stop 停掉不需要的再派发`,
					`Active subagent limit reached (${maxSubagents} live). Wait for some with wait_all or stop unneeded ones with stop before spawning more`,
				),
			);
		}

		let template: SubagentTemplate | undefined;
		let effectivePrompt = prompt;
		if (templateName) {
			template = this.subagentTemplates.get(templateName);
			if (!template) {
				throw new Error(`Subagent template "${templateName}" not found`);
			}
			if (template.enabled === false) {
				throw new Error(`Subagent template "${templateName}" is disabled`);
			}
			const tplPrompt = pickTemplatePrompt(template, this.lang as ServerLang);
			if (tplPrompt?.trim()) {
				effectivePrompt = `${tplPrompt.trim()}\n\n${prompt}`;
			}
		}

		const now = Date.now();
		const convId = `subconv-${now}-${randomUUID().slice(0, 8)}`;
		const effectiveParentId = parentId || this.activeConvId;
		const effectiveType = type || "general";
		const effectiveTitle = title ?? subagentTitle(prompt);
		const effectiveModel = model ?? (template?.model?.trim() || null) ?? this.currentModel;
		const targetCwd = cwd || this.cwd;

		const subConv: UniversalConversation = {
			id: convId,
			title: effectiveTitle,
			createdAt: now,
			updatedAt: now,
			messages: [
				{
					id: `u-${now}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text: prompt }],
					timestamp: now,
				},
			],
			isEphemeral: !persist,
			isSubagent: true,
			subagentType: effectiveType,
			subagentPrompt: prompt,
			subagentParentId: effectiveParentId,
			subagentState: "running",
			subagentStreaming: true,
			subagentTemplate: template,
			subagentModel: effectiveModel,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: this.resolveCurrentModelContextWindow(), percent: null },
			},
		};

		this.conversations.set(convId, subConv);
		if (persist) {
			await this.store.saveConversation(targetCwd, subConv);
		}

		this.flushSnapshot();
		void this.refreshSessions();

		let subDriver: BaseAgentDriver;
		if (this.driverFactory) {
			subDriver = this.driverFactory(targetCwd);
		} else if ((this.driver.constructor as any) && typeof (this.driver.constructor as any) === "function") {
			try {
				subDriver = new (this.driver.constructor as any)(targetCwd);
			} catch {
				subDriver = this.driver;
			}
		} else {
			subDriver = this.driver;
		}

		this.subagentDrivers.set(convId, subDriver);

		if (effectiveModel && subDriver.setModel) {
			try {
				await subDriver.setModel(effectiveModel);
			} catch {}
		}

		if (this.disposed || generation !== this.projectGeneration || this.subagentDrivers.get(convId) !== subDriver)
			return { convId };
		void this.runSubagent(convId, subDriver, effectivePrompt, targetCwd);

		return { convId };
	}

	private async runSubagent(convId: string, subDriver: BaseAgentDriver, prompt: string, cwd: string): Promise<void> {
		const conv = this.conversations.get(convId);
		if (!conv) return;
		const generation = this.projectGeneration;
		const isCurrent = () =>
			!this.disposed && generation === this.projectGeneration && this.subagentDrivers.get(convId) === subDriver;

		const now = Date.now();
		const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
		let assistantText = "";

		const assistantMsg: UiMessage = {
			id: assistantMsgId,
			role: "assistant",
			content: [],
			timestamp: now,
			model: conv.subagentModel,
		};
		conv.messages.push(assistantMsg);

		const sink: AgentEventSink = {
			// Subagent prompts surface in the PARENT conversation. Without this the driver
			// cannot tell it has a channel (see AgentEventSink.supportsApproval) and the CLI
			// would wait forever on a prompt nobody answers.
			supportsApproval: true,
			onApprovalRequest: (requestId, toolName, params, options) => {
				const title = conv.title || "子代理";
				// Same rails as the parent: deny when nobody is attached, watchdog for
				// unattended clients, and answer on the subagent's own driver.
				this.requestApproval(requestId, toolName, params, subDriver, {
					idPrefix: `sa-${conv.id}-`,
					reason: `子代理请求执行（${title}）`,
					reasonEn: `Subagent request (${title})`,
					conversationTitle: title,
					disableEdit: options?.disableEdit,
					// The prompt is answered while the user sits in the parent conversation; `activeConvId`
					// would send the dialog's "jump to conversation" to whatever tab happens to be open.
					conversationId: conv.subagentParentId ?? this.activeConvId ?? undefined,
				});
			},
			onSessionStarted: (sessionId) => {
				conv.driverSessionId = sessionId;
				if (!conv.isEphemeral) this.store.queueWrite(cwd, conv);
			},
			onThinkingDelta: (delta: string) => {
				const lastBlock = assistantMsg.content.at(-1);
				if (lastBlock?.type === "thinking") {
					lastBlock.thinking += delta;
				} else {
					assistantMsg.content.push({ type: "thinking", thinking: delta });
				}
				this.markMessagesMutated(this.activeConvId === convId);
			},
			onTextDelta: (delta: string) => {
				assistantText += delta;
				const lastBlock = assistantMsg.content[assistantMsg.content.length - 1];
				if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
					(lastBlock as UiTextBlock).text += delta;
				} else {
					assistantMsg.content.push({ type: "text", text: delta });
				}
				this.markMessagesMutated(this.activeConvId === convId);
			},
			onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
				const toolBlock: UiContentBlock = {
					type: "toolCall",
					id: callId,
					name: toolName,
					argumentsText: JSON.stringify(args, null, 2),
				};
				assistantMsg.content.push(toolBlock);
				this.markMessagesMutated(this.activeConvId === convId);
			},
			onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
				const toolMsg: UiMessage = {
					id: `t-${callId}`,
					role: "toolResult",
					toolCallId: callId,
					content: [{ type: "text", text: result.output ?? result.error ?? "" }],
					isError: Boolean(result.error),
					timestamp: Date.now(),
				};
				conv.messages.push(toolMsg);
				if (this.activeConvId === convId) this.scheduleThrottledSnapshot();
			},
			onContextUsageUpdate: (usage) => {
				this.applyContextUsageUpdate(conv, usage);
				if (this.activeConvId === convId) this.scheduleThrottledSnapshot();
			},
			onTurnComplete: (meta?: AgentTurnMeta) => {
				conv.subagentStreaming = false;
				conv.subagentState = conv.subagentCanceled ? "canceled" : "done";
				conv.updatedAt = Date.now();
				if (meta?.usage && conv.stats) {
					conv.stats.tokens.input += meta.usage.inputTokens ?? 0;
					conv.stats.tokens.output += meta.usage.outputTokens ?? 0;
					conv.stats.tokens.cacheRead += meta.usage.cacheReadTokens ?? 0;
					conv.stats.tokens.cacheWrite += meta.usage.cacheWriteTokens ?? 0;
					conv.stats.tokens.total =
						conv.stats.tokens.input +
						conv.stats.tokens.output +
						conv.stats.tokens.cacheRead +
						conv.stats.tokens.cacheWrite;
					if (typeof meta.costUSD === "number") {
						conv.stats.cost += meta.costUSD;
					}
					const lastAssistant = [...conv.messages].reverse().find((m) => m?.role === "assistant");
					if (lastAssistant && !lastAssistant.usage) {
						lastAssistant.usage = {
							inputTokens: meta.usage.inputTokens ?? 0,
							outputTokens: meta.usage.outputTokens ?? 0,
							cacheReadTokens: meta.usage.cacheReadTokens ?? 0,
							cacheWriteTokens: meta.usage.cacheWriteTokens ?? 0,
							...(typeof meta.costUSD === "number" ? { costUSD: meta.costUSD } : {}),
						};
						lastAssistant.model = formatMessageModelForEngine(
							lastAssistant.model ?? conv.lastModel ?? this.currentModel,
							this.engine,
						);
					}
				}
				if (!conv.isEphemeral) {
					this.store.queueWrite(cwd, conv);
				}
				this.subagentDrivers.delete(convId);
				try {
					void subDriver.dispose();
				} catch {}
				this.notifySubagentWaitListeners();
				this.flushSnapshot();
				void this.refreshSessions();
			},
			onError: (err: Error | string) => {
				const errMsg = typeof err === "string" ? err : err.message;
				conv.subagentError = errMsg;
				conv.subagentStreaming = false;
				conv.subagentState = "done";
				conv.updatedAt = Date.now();
				if (!conv.isEphemeral) {
					this.store.queueWrite(cwd, conv);
				}
				this.subagentDrivers.delete(convId);
				try {
					void subDriver.dispose();
				} catch {}
				this.notifySubagentWaitListeners();
				this.flushSnapshot();
				void this.refreshSessions();

				this.emitNotice(
					"error",
					`子代理 ${conv.id.slice(0, 8)}（${conv.subagentType ?? "general"}）运行失败：${errMsg}`,
					`Subagent ${conv.id.slice(0, 8)} (${conv.subagentType ?? "general"}) failed: ${errMsg}`,
				);
			},
		};

		try {
			if (subDriver.createSession) {
				const sid = await subDriver.createSession();
				conv.driverSessionId = sid;
			}
			if (!isCurrent()) return;
			await subDriver.sendPrompt(prompt, undefined, this.guardSink(sink, isCurrent));
		} catch (err: unknown) {
			if (!isCurrent()) return;
			const msg = err instanceof Error ? err.message : String(err);
			sink.onError(msg);
		}
	}

	async getSubagentResult(convId: string): Promise<SubagentSnapshot> {
		const conv = this.conversations.get(convId);
		if (!conv || !conv.isSubagent) {
			throw new Error(`Subagent ${convId} not found`);
		}
		return this.subagentToSnapshot(conv);
	}

	private extractSubagentOutput(conv: UniversalConversation): string {
		const assistantMsgs = conv.messages.filter((m) => m.role === "assistant");
		const pieces: string[] = [];
		for (const m of assistantMsgs) {
			for (const b of m.content) {
				if (b.type === "text" && typeof (b as UiTextBlock).text === "string") {
					pieces.push((b as UiTextBlock).text);
				}
			}
		}
		return pieces.join("\n").trim();
	}

	private subagentToSnapshot(conv: UniversalConversation): SubagentSnapshot {
		const output = this.extractSubagentOutput(conv);
		const state: SubagentState =
			conv.subagentState ?? (conv.subagentStreaming ? "running" : conv.subagentCanceled ? "canceled" : "done");
		return {
			convId: conv.id,
			type: conv.subagentType ?? "general",
			title: conv.title,
			prompt: conv.subagentPrompt ?? "",
			state,
			streaming: Boolean(conv.subagentStreaming),
			error: conv.subagentError,
			canceled: conv.subagentCanceled,
			messageCount: conv.messages.length,
			model: conv.subagentModel,
			output,
			parentId: conv.subagentParentId,
			persisted: !conv.isEphemeral,
			handoffTo: conv.subagentHandoffTo ? [...conv.subagentHandoffTo] : undefined,
			handoffFrom: conv.subagentHandoffFrom ? [...conv.subagentHandoffFrom] : undefined,
		};
	}

	async stopSubagent(convId: string): Promise<void> {
		const conv = this.conversations.get(convId);
		if (!conv) return;

		conv.subagentCanceled = true;
		conv.subagentStreaming = false;
		conv.subagentState = "canceled";
		conv.updatedAt = Date.now();

		const driver = this.subagentDrivers.get(convId);
		if (driver) {
			this.subagentDrivers.delete(convId);
			try {
				await driver.abort();
				void driver.dispose();
			} catch {}
		}

		this.notifySubagentWaitListeners();
		this.flushSnapshot();
		void this.refreshSessions();
	}

	async waitSubagents(timeoutSeconds?: number, runIds?: string[], callerId?: string): Promise<SubagentSnapshot[]> {
		const waitCapMs = computeWaitCapMs();
		const requestedMs =
			typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.floor(timeoutSeconds * 1000) : waitCapMs;
		const effectiveTimeoutMs = Math.min(requestedMs, waitCapMs);

		const targetIds =
			runIds && runIds.length > 0
				? new Set(runIds)
				: new Set(
						Array.from(this.conversations.values())
							.filter((c) => c.isSubagent && (!callerId || c.subagentParentId === callerId))
							.map((c) => c.id),
					);

		const checkFinished = (): { finished: boolean; snapshots: SubagentSnapshot[] } => {
			const snapshots: SubagentSnapshot[] = [];
			let allDone = true;
			for (const id of targetIds) {
				const conv = this.conversations.get(id);
				if (!conv) continue;
				const snap = this.subagentToSnapshot(conv);
				snapshots.push(snap);
				if (!isSubagentTerminal(snap)) {
					allDone = false;
				}
			}
			return { finished: allDone, snapshots };
		};

		const initial = checkFinished();
		if (initial.finished) {
			return initial.snapshots;
		}

		return new Promise<SubagentSnapshot[]>((resolve) => {
			let timer: NodeJS.Timeout | null = null;

			const onUpdate = () => {
				const result = checkFinished();
				if (result.finished) {
					cleanup();
					resolve(result.snapshots);
				}
			};

			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				this.subagentWaitListeners.delete(onUpdate);
			};

			timer = setTimeout(() => {
				cleanup();
				const result = checkFinished();
				resolve(result.snapshots);
			}, effectiveTimeoutMs);

			this.subagentWaitListeners.add(onUpdate);
		});
	}

	private notifySubagentWaitListeners(): void {
		for (const listener of this.subagentWaitListeners) {
			try {
				listener();
			} catch {}
		}
	}

	/**
	 * 通用引擎没有逐运行的结算边沿，只能借用「子代理状态变化」监听：
	 * 唤醒后由等待循环自己重新判定，语义与 pi 引擎一致。
	 */
	private waitForSubagentChange(
		ids: string[],
		opts: { timeoutMs: number; signal?: AbortSignal },
	): Promise<SettleWakeReason> {
		void ids;
		if (opts.signal?.aborted) return Promise.resolve("aborted");
		if (opts.timeoutMs <= 0) return Promise.resolve("timeout");
		return new Promise<SettleWakeReason>((resolve) => {
			let done = false;
			let timer: NodeJS.Timeout | undefined;
			const finish = (reason: SettleWakeReason): void => {
				if (done) return;
				done = true;
				if (timer) clearTimeout(timer);
				this.subagentWaitListeners.delete(onChange);
				opts.signal?.removeEventListener("abort", onAbort);
				resolve(reason);
			};
			const onChange = (): void => finish("changed");
			const onAbort = (): void => finish("aborted");
			timer = setTimeout(() => finish("timeout"), Math.max(1, Math.floor(opts.timeoutMs)));
			timer.unref?.();
			this.subagentWaitListeners.add(onChange);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	listSubagents(scope: "all" | "subagent" | "persistent" = "all"): SubagentSnapshot[] {
		const snaps: SubagentSnapshot[] = [];
		for (const conv of this.conversations.values()) {
			if (!conv.isSubagent) continue;
			if (scope === "persistent" && conv.isEphemeral) continue;
			if (scope === "subagent" && !conv.isEphemeral) continue;
			snaps.push(this.subagentToSnapshot(conv));
		}
		return snaps;
	}

	async steerSubagent(convId: string, message: string): Promise<void> {
		const conv = this.conversations.get(convId);
		if (!conv || !conv.isSubagent) {
			throw new Error(`Subagent ${convId} not found`);
		}
		conv.messages.push({
			id: `u-${Date.now()}-${randomUUID().slice(0, 6)}`,
			role: "user",
			content: [{ type: "text", text: message }],
			timestamp: Date.now(),
		});
		conv.updatedAt = Date.now();
		this.flushSnapshot();
	}

	async handoffSubagent(fromRunId: string, toRunId: string, payload: string): Promise<void> {
		const fromConv = this.conversations.get(fromRunId);
		const toConv = this.conversations.get(toRunId);
		if (!toConv) {
			throw new Error(`Target subagent ${toRunId} not found`);
		}

		if (fromConv) {
			fromConv.subagentHandoffTo = fromConv.subagentHandoffTo ? [...fromConv.subagentHandoffTo, toRunId] : [toRunId];
		}
		toConv.subagentHandoffFrom = toConv.subagentHandoffFrom ? [...toConv.subagentHandoffFrom, fromRunId] : [fromRunId];

		const record: SubagentHandoffRecord = {
			fromRunId,
			toRunId,
			timestamp: Date.now(),
		};
		this.subagentHandoffs = recordSubagentHandoff(this.subagentHandoffs, record, 50);

		const now = Date.now();
		const fromType = fromConv?.subagentType ?? "peer";
		toConv.messages.push({
			id: `handoff-${now}-${randomUUID().slice(0, 6)}`,
			role: "user",
			content: [{ type: "text", text: formatSubagentHandoffMessage(fromType, fromRunId, payload) }],
			timestamp: now,
		});
		toConv.updatedAt = now;
		this.flushSnapshot();
	}

	/**
	 * 更新会话绑定的底层 driverSessionId，并在变更时重置 transcript 同步水位线与监听器
	 */
	private setDriverSessionId(conv: UniversalConversation | null | undefined, sessionId: string | undefined): void {
		if (!conv || conv.driverSessionId === sessionId) return;
		conv.driverSessionId = sessionId;
		conv.agySyncedStep = -1;
		this.stopAgyWatcher(conv.id);
	}

	private extractLastAssistantText(conv: UniversalConversation | null | undefined): string {
		for (let i = (conv?.messages?.length ?? 0) - 1; i >= 0; i--) {
			const m = conv!.messages[i];
			if (m?.role === "assistant" && Array.isArray(m.content)) {
				const txt = m.content
					.filter((b): b is UiTextBlock => b?.type === "text" && typeof (b as UiTextBlock).text === "string")
					.map((b) => b.text)
					.join("\n")
					.trim();
				if (txt) return txt;
			}
		}
		return "";
	}

	/**
	 * 提取最后一轮流式助手消息（排除 agy-wakeup-*）中最后一条原生 stepUsages 的 token 签名，
	 * 用于流式跨越定时唤醒或被中断时精确对齐 transcript 的 step_index 水位线。
	 */
	private extractLastStreamingAssistantStepUsage(
		conv: UniversalConversation | null | undefined,
	): { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined {
		const msgs = conv?.messages;
		if (!Array.isArray(msgs) || msgs.length === 0) return undefined;
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (!m) continue;
			if (m.role === "user") break;
			if (m.role !== "assistant" || m.id.startsWith("agy-wakeup-")) continue;
			if (!Array.isArray(m.stepUsages) || m.stepUsages.length === 0) continue;
			for (let j = m.stepUsages.length - 1; j >= 0; j--) {
				const st = m.stepUsages[j];
				if (!st || st.source === "bili") continue;
				const uIn = st.inputTokens ?? 0;
				const uOut = st.outputTokens ?? 0;
				const uCache = st.cacheReadTokens ?? 0;
				const uCacheWrite = st.cacheWriteTokens ?? 0;
				if (uIn > 0 || uOut > 0 || uCache > 0 || uCacheWrite > 0) {
					return { inputTokens: uIn, outputTokens: uOut, cacheReadTokens: uCache, cacheWriteTokens: uCacheWrite };
				}
			}
		}
		return undefined;
	}

	/**
	 * 停止单个对话的 Antigravity transcript 文件监听与定时轮询
	 */
	private stopAgyWatcher(convId: string): void {
		const entry = this.agyWatchers?.get(convId);
		if (!entry) return;
		this.agyWatchers.delete(convId);
		if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
		if (entry.pollTimer) clearInterval(entry.pollTimer);
		try {
			entry.watcher?.close();
		} catch {}
	}

	/**
	 * 停止当前会话内全部 Antigravity transcript 监听器
	 */
	private stopAllAgyWatchers(): void {
		if (!this.agyWatchers) return;
		for (const id of [...this.agyWatchers.keys()]) {
			this.stopAgyWatcher(id);
		}
	}

	/**
	 * 比较两组 agy 重建消息是否存在实质变化（覆盖中间历史消息被改写的场景）
	 */
	private hasAgyMessagesChanged(prevMsgs: UiMessage[], nextMsgs: UiMessage[]): boolean {
		if (prevMsgs.length !== nextMsgs.length) return true;
		for (let i = 0; i < prevMsgs.length; i++) {
			const a = prevMsgs[i];
			const b = nextMsgs[i];
			if (a.id !== b.id || a.role !== b.role) return true;
			const ac = a.content;
			const bc = b.content;
			if (ac.length !== bc.length) return true;
			for (let j = 0; j < ac.length; j++) {
				const ab = ac[j] as Record<string, unknown>;
				const bb = bc[j] as Record<string, unknown>;
				if (ab.type !== bb.type) return true;
				if (ab.text !== bb.text || ab.thinking !== bb.thinking) return true;
				if (ab.type === "toolCall" || bb.type === "toolCall") {
					if (ab.id !== bb.id || ab.name !== bb.name) return true;
					if (JSON.stringify(ab.arguments ?? null) !== JSON.stringify(bb.arguments ?? null)) return true;
				}
			}
		}
		return false;
	}

	/**
	 * 增量同步 Antigravity 后台唤醒写入 transcript.jsonl 的后续助手消息；
	 * 对外部原生 agy-* 会话在非流式状态下直接以 transcript.jsonl 为唯一真值全量对齐，避免跨轮跳步丢消息
	 */
	private syncAgyWakeupForConv(conv: UniversalConversation | null | undefined, cwd: string, force = false): boolean {
		const liveConv = conv ? (this.conversations.get(conv.id) ?? conv) : null;
		if (!liveConv?.driverSessionId || liveConv.isEphemeral || this.disposed) return false;
		// 回滚后、新回合覆盖 transcript 前禁止同步：否则磁盘上的旧尾部会被重新拉回界面（一次性抑制，回合收尾时解除）
		if (!force && this.agyRollbackSyncSuppressed.has(liveConv.id)) return false;
		// 若 agy-* 会话已被删除（磁盘已无对应文件），立即停止监听并清理内存态，防止残留 watcher/跨标签页将其写回复活
		if (liveConv.id.startsWith("agy-") && !this.store.loadConversation(cwd, liveConv.id)) {
			this.stopAgyWatcher(liveConv.id);
			this.conversations.delete(liveConv.id);
			return false;
		}
		// 任一标签页/连接正在流式执行该会话时，禁止 agy-wakeup 抢写 transcript 造成重复消息
		if (this.isConvStreaming(liveConv.id)) return false;
		const fp = getAgyTranscriptFingerprint(liveConv.driverSessionId);
		if (!fp) return false;
		const watcherEntry = this.agyWatchers?.get(liveConv.id);
		const isAgyMirror = liveConv.id.startsWith("agy-");
		const fingerprintMatched =
			!force &&
			typeof liveConv.agyTranscriptFingerprint === "string" &&
			liveConv.agyTranscriptFingerprint === fp.fingerprint;
		if (fingerprintMatched) {
			if (watcherEntry) {
				watcherEntry.conv = liveConv;
				watcherEntry.lastMtimeMs = fp.mtimeMs;
				watcherEntry.lastSize = fp.size;
			}
			// 外部原生 agy-* 会话：即使指纹未变（如刚由 syncAgyCliSessions 落盘最新指纹后首次打开，
			// 或模型思考期间 transcript 未追加新步骤），也必须按最新步骤重算工作中状态并刷新快照。
			if (isAgyMirror) {
				const working = isAgyConversationWorking(liveConv.driverSessionId);
				if (Boolean(liveConv.externalWorking) !== working) {
					liveConv.externalWorking = working ? true : undefined;
					if (this.activeConvId === liveConv.id) {
						this.flushSnapshot(true);
					}
					return true;
				}
			}
			return false;
		}
		if (
			!force &&
			!isAgyMirror &&
			watcherEntry &&
			watcherEntry.conv === liveConv &&
			watcherEntry.lastMtimeMs === fp.mtimeMs &&
			watcherEntry.lastSize === fp.size
		) {
			return false;
		}
		if (watcherEntry) {
			watcherEntry.conv = liveConv;
		}
		// 外部原生 agy-* 会话：直接全量重建并保留已有指标，杜绝水位线缺失/跨多轮导致的中间消息丢失
		if (isAgyMirror) {
			const rebuilt = rebuildAgyConversationFromTranscript(
				liveConv.driverSessionId,
				liveConv as unknown as AgySyncedConversation,
			);
			if (watcherEntry) {
				watcherEntry.lastMtimeMs = fp.mtimeMs;
				watcherEntry.lastSize = fp.size;
			}
			if (!rebuilt) return false;
			const prevFingerprint = liveConv.agyTranscriptFingerprint;
			liveConv.agyTranscriptFingerprint = fp.fingerprint;
			const stepChanged = rebuilt.maxStepIndex !== (liveConv.agySyncedStep ?? -1);
			const contentChanged = this.hasAgyMessagesChanged(liveConv.messages, rebuilt.messages);
			const workingChanged = Boolean(liveConv.externalWorking) !== rebuilt.isWorking;
			if (!stepChanged && !contentChanged && !workingChanged) {
				// 首次补写指纹时静默落盘，避免无实质变化也触发前端刷新
				if (prevFingerprint !== fp.fingerprint) {
					this.store.queueWrite(cwd, liveConv);
				}
				return false;
			}
			liveConv.externalWorking = rebuilt.isWorking ? true : undefined;
			liveConv.messages = rebuilt.messages;
			if (rebuilt.maxStepIndex >= 0) {
				liveConv.agySyncedStep = rebuilt.maxStepIndex;
			}
			if (rebuilt.lastModel) {
				liveConv.lastModel = rebuilt.lastModel;
			}
			liveConv.stats = rebuilt.stats as UniversalConversation["stats"];
			liveConv.updatedAt = Math.max(liveConv.updatedAt || 0, Math.floor(fp.mtimeMs));
			this.store.queueWrite(cwd, liveConv);
			if (watcherEntry) {
				watcherEntry.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
			}
			this.flushSnapshot(true);
			void this.refreshSessions();
			return true;
		}
		const hasUnansweredLastUser = (() => {
			for (let i = liveConv.messages.length - 1; i >= 0; i--) {
				const role = liveConv.messages[i]?.role;
				if (role === "assistant" || role === "toolResult") return false;
				if (role === "user") return true;
			}
			return false;
		})();
		const lastStreamingStepUsage = this.extractLastStreamingAssistantStepUsage?.(liveConv);
		const lastAssistantText = this.extractLastAssistantText(liveConv);
		const existingMessageIds = liveConv.messages.map((m) => m.id);
		if (typeof liveConv.agySyncedStep !== "number" || liveConv.agySyncedStep < 0) {
			liveConv.agySyncedStep = findAgyTurnWatermark(liveConv.driverSessionId, {
				lastAssistantText,
				lastStepUsage: lastStreamingStepUsage,
				existingMessageIds,
				unansweredLastUser: hasUnansweredLastUser,
			});
		} else if (!hasUnansweredLastUser && lastStreamingStepUsage) {
			// 流式长轮次被服务重启/异常中断时，conv.messages 已落盘最新 stepUsages 但 agySyncedStep 可能滞留在旧轮次；
			// 按已落盘的最后一步原生 token 签名向上校准水位线，避免重复追加 agy-wakeup-* 消息。
			const calibrated = findAgyTurnWatermark(liveConv.driverSessionId, {
				minStepIndex: liveConv.agySyncedStep,
				lastAssistantText,
				lastStepUsage: lastStreamingStepUsage,
				existingMessageIds,
			});
			if (calibrated > liveConv.agySyncedStep) {
				liveConv.agySyncedStep = calibrated;
			}
		}
		let {
			maxStepIndex,
			transcriptMaxStep,
			messages: wakeupMsgs,
		} = collectAgyWakeupMessages(
			liveConv.driverSessionId,
			liveConv.agySyncedStep,
			liveConv.lastModel ?? this.currentModel,
		);
		if (transcriptMaxStep >= 0 && liveConv.agySyncedStep > transcriptMaxStep) {
			// 历史残留水位线高于当前 transcript 最大步数时自愈重校准，避免漏掉后续唤醒输出
			liveConv.agySyncedStep = findAgyTurnWatermark(liveConv.driverSessionId, {
				lastAssistantText,
				lastStepUsage: lastStreamingStepUsage,
				existingMessageIds,
				unansweredLastUser: hasUnansweredLastUser,
			});
			({ maxStepIndex, messages: wakeupMsgs } = collectAgyWakeupMessages(
				liveConv.driverSessionId,
				liveConv.agySyncedStep,
				liveConv.lastModel ?? this.currentModel,
			));
		}
		if (watcherEntry) {
			watcherEntry.lastMtimeMs = fp.mtimeMs;
			watcherEntry.lastSize = fp.size;
		}
		liveConv.agyTranscriptFingerprint = fp.fingerprint;
		const bgResults = collectAgyBackgroundTaskResults(liveConv.driverSessionId);
		const patchedBg = applyAgyBackgroundTaskResults(liveConv.messages, bgResults);
		if (wakeupMsgs.length === 0) {
			if (maxStepIndex > liveConv.agySyncedStep || patchedBg) {
				if (maxStepIndex > liveConv.agySyncedStep) {
					liveConv.agySyncedStep = maxStepIndex;
				}
				if (patchedBg) {
					liveConv.updatedAt = Date.now();
				}
				this.store.queueWrite(cwd, liveConv);
				if (patchedBg) {
					this.flushSnapshot(true);
				}
			}
			return patchedBg;
		}
		const existingIds = new Set(liveConv.messages.map((m) => m.id));
		const extractUserText = (m: UiMessage): string => {
			if (!Array.isArray(m.content)) return "";
			return m.content
				.filter((b): b is { type: "text"; text: string } =>
					Boolean(b && typeof b === "object" && b.type === "text" && typeof b.text === "string"),
				)
				.map((b) => b.text)
				.join("\n")
				.trim();
		};
		// 正常发送的用户消息 ID 为 u-*，wakeup 同步的为 agy-wakeup-u-*；补充尾部内容+时间窗去重，防重复插两条相同用户消息
		const recentUsers = liveConv.messages
			.slice(-8)
			.filter((m) => m.role === "user")
			.map((m) => ({ text: extractUserText(m), ts: typeof m.timestamp === "number" ? m.timestamp : 0 }));
		const fresh = wakeupMsgs.filter((m) => {
			if (existingIds.has(m.id)) return false;
			if (m.role === "user" && m.id.startsWith("agy-wakeup-u-")) {
				const text = extractUserText(m);
				const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
				if (text && recentUsers.some((u) => u.text === text && Math.abs(u.ts - ts) <= 120_000)) {
					return false;
				}
			}
			return true;
		});
		liveConv.agySyncedStep = Math.max(liveConv.agySyncedStep, maxStepIndex);
		if (fresh.length === 0 && !patchedBg) {
			this.store.queueWrite(cwd, liveConv);
			return false;
		}
		let rewroteExistingMessages = patchedBg;
		if (fresh.length > 0) {
			liveConv.messages.push(...fresh);
			if (applyAgyBackgroundTaskResults(liveConv.messages, bgResults)) {
				rewroteExistingMessages = true;
			}
		}
		this.reconcileAgyStatsFromMessages(liveConv);
		liveConv.updatedAt = Date.now();
		this.store.queueWrite(cwd, liveConv);
		if (watcherEntry) {
			// 收到唤醒产出后顺延监听窗口，避免多段后台接力被提前关闭
			watcherEntry.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
		}
		// 仅末尾追加新消息时走增量快照（命中 snapshot_delta 只下发新增消息）；
		// 若回填/改写了已有消息，仍需全量重发确保前端与内存一致。
		if (rewroteExistingMessages) this.flushSnapshot(true);
		else this.flushSnapshot();
		void this.refreshSessions();
		return true;
	}

	/**
	 * 根据会话消息明细全量重算 agy 会话累计 token 统计，修复重启或唤醒同步导致的 stats.tokens 增量漏计
	 */
	private reconcileAgyStatsFromMessages(conv: UniversalConversation | null | undefined): boolean {
		if (!conv || !Array.isArray(conv.messages) || conv.messages.length === 0) return false;
		const convEngine = conv.engine || this.engine || this.driver?.id;
		const isAgy = convEngine === "agy" || convEngine === "agy-acp" || convEngine === "agy-quick";
		if (!isAgy) return false;
		const { stats: rebuilt } = buildAgyStatsFromMessages(conv.messages as unknown as AgyUiMessage[], conv.stats);
		const nextTok = rebuilt.tokens;
		if (nextTok.total <= 0) return false;
		const curTok = conv.stats?.tokens;
		if (
			curTok &&
			curTok.input === nextTok.input &&
			curTok.output === nextTok.output &&
			curTok.cacheRead === nextTok.cacheRead &&
			curTok.cacheWrite === nextTok.cacheWrite &&
			curTok.total === nextTok.total
		) {
			return false;
		}
		if (!conv.stats) {
			conv.stats = {
				tokens: nextTok,
				cost: rebuilt.cost,
				contextUsage: {
					tokens: rebuilt.contextUsage.tokens,
					contextWindow: rebuilt.contextUsage.contextWindow ?? 0,
					percent: rebuilt.contextUsage.percent,
				},
			};
		} else {
			conv.stats.tokens = nextTok;
		}
		return true;
	}

	/**
	 * 监听 Antigravity 对话对应的 transcript.jsonl，在后台唤醒产出新步骤时自动推入前端聊天区
	 */
	private watchAgyTranscript(conv: UniversalConversation | null | undefined, cwd: string): void {
		if (!conv?.driverSessionId || conv.isEphemeral || this.disposed) return;
		if (this.reconcileAgyStatsFromMessages(conv)) {
			this.store.queueWrite(cwd, conv);
		}
		const logPath = getAgyTranscriptPath(conv.driverSessionId);
		if (!logPath) return;
		const existing = this.agyWatchers.get(conv.id);
		const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
		if (existing && existing.logPath === logPath) {
			if (existing.conv !== conv) {
				existing.conv = conv;
				existing.lastMtimeMs = 0;
				existing.lastSize = 0;
			}
			existing.cwd = cwd;
			existing.expiresAt = expiresAt;
			return;
		}
		this.stopAgyWatcher(conv.id);
		const entry: {
			conv: UniversalConversation;
			logPath: string;
			cwd: string;
			expiresAt: number;
			lastMtimeMs: number;
			lastSize: number;
			debounceTimer: NodeJS.Timeout | null;
			pollTimer: NodeJS.Timeout | null;
			watcher: FSWatcher | null;
		} = {
			conv,
			logPath,
			cwd,
			expiresAt,
			lastMtimeMs: 0,
			lastSize: 0,
			debounceTimer: null,
			pollTimer: null,
			watcher: null,
		};
		const scheduleSync = () => {
			if (this.disposed) {
				this.stopAgyWatcher(conv.id);
				return;
			}
			if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
			entry.debounceTimer = setTimeout(() => {
				entry.debounceTimer = null;
				this.syncAgyWakeupForConv(entry.conv, entry.cwd);
			}, 250);
			entry.debounceTimer.unref?.();
		};
		if (existsSync(logPath)) {
			try {
				entry.watcher = watch(logPath, { persistent: false }, () => scheduleSync());
				entry.watcher.on?.("error", () => {});
			} catch {}
		}
		entry.pollTimer = setInterval(() => {
			if (this.disposed || Date.now() > entry.expiresAt) {
				this.stopAgyWatcher(conv.id);
				return;
			}
			if (!entry.watcher && existsSync(logPath)) {
				try {
					entry.watcher = watch(logPath, { persistent: false }, () => scheduleSync());
					entry.watcher.on?.("error", () => {});
				} catch {}
			}
			this.syncAgyWakeupForConv(entry.conv, entry.cwd);
		}, 2000);
		entry.pollTimer.unref?.();
		this.agyWatchers.set(conv.id, entry);
	}

	dispose(): void {
		this.disposed = true;
		this.unsubModelPricing?.();
		this.stopAllAgyWatchers();
		this.agyRollbackSyncSuppressed.clear();
		this.stopAgyBgPoll();
		this.clearTurnSteeringTimers(this.turn);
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
		for (const timer of this.convPlanClearTimers.values()) {
			clearTimeout(timer);
		}
		this.convPlanClearTimers.clear();
		for (const bgTurn of [...this.bgTurns.values()]) {
			this.clearTurnSteeringTimers(bgTurn);
			this.finalizeTurn(undefined, bgTurn, { aborted: true, stopReason: "aborted" });
			try {
				void bgTurn.driver.abort();
				void bgTurn.driver.dispose();
			} catch {}
		}
		this.bgTurns.clear();
		this.markerOrigins.clear();
		for (const driver of this.subagentDrivers.values()) {
			try {
				void driver.abort();
				void driver.dispose();
			} catch {}
		}
		this.subagentDrivers.clear();
		this.subagentWaitListeners.clear();
		this.files.unwatchDir();
		this.approvalCoordinator.dispose();
		this.modelAdmin.dispose();
		this.webUi.dispose();
		this.terminals.killAll({ shutdown: true });
		// 标签页销毁（刷新/断连重连/切引擎）时，将空闲且存活的常驻 driver 归还全局闲置池，
		// 避免误杀 `agy-acp` 进程导致下次发消息冷启动重启与上下文回退。
		for (const [slotKey, drv] of this.driverSlots) {
			if (drv === this.driver) continue;
			const parked = parkIdleDriver(buildIdleDriverPoolKey(this.engine, slotKey), drv);
			if (!parked) {
				try {
					void drv.dispose();
				} catch {}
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
