/**
 * Pi 引擎 Layer 2：会话/事件/提示词/状态投影等协作者的 deps 组装工厂。
 *
 * 统一收口原先散落在 `server/agent-service.ts` 中的 `buildPi*Deps` 胶水：
 * - 全部基于 `PiSessionCore` 强类型状态袋，用 `extendPiSessionCore` 叠加域特有回调；
 * - 按宿主实例 WeakMap 惰性缓存，兼容 `Object.create(ClientSession.prototype)` 测试假体；
 * - 严禁反向导入 `server/agent-service.ts`，宿主能力通过结构宽松的 `host` 视图访问。
 */
import type { AgentSession, AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { PreviewIdSeed } from "../pi-session-helpers.js";
import type { TerminalManager } from "../terminals.js";
import type { PiEventHandlerDeps } from "./pi-event-handlers.js";
import type { PiHistoryOpsDeps } from "./pi-history-ops.js";
import type { PiPromptRunnerDeps } from "./pi-prompt-runner.js";
import { extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";
import type { PiSessionCreateDeps } from "./pi-session-create.js";
import type { PiSessionDismissDeps } from "./pi-session-dismiss.js";
import type { PiSessionLifecycleDeps } from "./pi-session-lifecycle.js";
import type { PiSessionSwitchDeps } from "./pi-session-switch.js";
import type { PiSessionTakeoverDeps } from "./pi-session-takeover.js";
import type { PiStateProjectionDeps } from "./pi-state-projection.js";
import type { PiWorkspaceCwdDeps, PiSandboxOwnerLike } from "./pi-workspace-cwd.js";

/** 宿主视图：由 ClientSession 传入，跨层结构访问（禁止反向导入 ClientSession 类型） */
type HostLike = any;

function cachedDeps<T extends object>(cache: WeakMap<object, T>, host: object, build: () => T): T {
	const hit = cache.get(host);
	if (hit) return hit;
	const created = build();
	cache.set(host, created);
	return created;
}

const historyOpsCache = new WeakMap<object, PiHistoryOpsDeps>();
export function createPiHistoryOpsDeps(core: PiSessionCore, host: HostLike): PiHistoryOpsDeps {
	return cachedDeps(historyOpsCache, host, () => {
		const specific: Partial<PiHistoryOpsDeps> = {
			getActiveConv: () => host.conv,
			getCommitPromptSettings: () => {
				const s = host.settingsSvc.current;
				return {
					mode: s.scmCommitMsgPromptMode === "replace" ? "replace" : "append",
					prompt: s.scmCommitMsgPrompt ?? "",
				};
			},
			getSearchController: () => host.sessionSearchController,
			setSearchController: (controller) => {
				host.sessionSearchController = controller;
			},
			messagesOf: (conv) => host.messagesOf(conv),
			uiMessageKey: (conv, m) => host.uiMessageKey(conv, m),
			getTurnDiffs: (conv) => host.getTurnDiffs(conv),
			loadSessionInfos: (cwd, opts) => host.loadSessionInfos(cwd, opts),
		};
		return extendPiSessionCore<PiHistoryOpsDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const eventCache = new WeakMap<object, PiEventHandlerDeps>();
export function createPiEventDeps(core: PiSessionCore, host: HostLike): PiEventHandlerDeps {
	return cachedDeps(eventCache, host, () => {
		const specific: Partial<PiEventHandlerDeps> = {
			isSessionsRequested: () => host.sessionsRequested,
			getConversationViewers: () => host.conversationViewers,
			peekActive: () => host.peekActive(),
			emitRun: (conv, ev) => host.emitRun(conv, ev),
			scheduleSnapshot: () => host.scheduleSnapshot(),
			autoActivateToolIfLoadable: (session, conv, toolName) => host.autoActivateToolIfLoadable(session, conv, toolName),
			armToolWatchdog: (conv, toolCallId, toolName, args) => host.armToolWatchdog(conv, toolCallId, toolName, args),
			clearToolWatchdog: (conv, toolCallId) => host.clearToolWatchdog(conv, toolCallId),
			syncSolUpdatePlan: (conv, args) => host.syncSolUpdatePlan(conv, args),
			resolveLatestUserMessageMeta: (conv) => host.resolveLatestUserMessageMeta(conv),
			getTurnDiffs: (conv) => host.getTurnDiffs(conv),
			setTurnDiffs: (conv, list, persist) => host.setTurnDiffs(conv, list, persist),
			bindOrStartWorkspaceSnapshotForUserMessage: (conv) => host.bindOrStartWorkspaceSnapshotForUserMessage(conv),
			sessionStats: (session) => host.sessionStats(session),
			setLastDeltaAt: (at) => {
				host.lastDeltaAt = at;
			},
			onToolEvent: (ev) => host.onToolEvent?.(ev),
			markCompactionPending: (conv) => host.markCompactionPending(conv),
			clearCompactionPending: (conv, outcome) => host.clearCompactionPending(conv, outcome),
			drainDeliveries: (conv) => host.drainDeliveries(conv),
			notificationTurn: (conv) => host.notificationTurn(conv),
			scheduleSessionsRefresh: () => host.scheduleSessionsRefresh(),
			refreshConversationTitle: (conv) => host.refreshConversationTitle(conv),
			notifyTurnEnd: (conv) => host.notifyTurnEnd(conv),
			scheduleSubagentCompletionNotice: (conv) => host.scheduleSubagentCompletionNotice(conv),
			subagentRunOutcome: (conv) => host.subagentRunOutcome(conv),
			applySettingsReload: () => host.applySettingsReload(),
			scheduleQueuedCompaction: (conv, delayMs) => host.scheduleQueuedCompaction(conv, delayMs),
			triggerSoftCapCompactionIfExceeded: (conv) => host.triggerSoftCapCompactionIfExceeded(conv),
			resolveConversationOwner: (session) => {
				const owner = host.findConversationHome?.(session)?.session ?? host;
				return {
					hasConversation: (id: string, c: Conversation) => owner.convs.get(id) === c,
					releaseConversationClaims: (c: Conversation) => owner.releaseConversationClaims(c),
					scheduleSubagentCompletionNotice: (c: Conversation) => owner.scheduleSubagentCompletionNotice(c),
					emitConversations: () => owner.emitConversations(),
				};
			},
			currentBaseTokens: (conv) => host.currentBaseTokens(conv),
			hasSettledAssistantUsage: (conv) => host.hasSettledAssistantUsage(conv),
			turnDiffDataDir: () => host.turnDiffDataDir(),
			pushSessionsForCwd: (cwd) => host.pushSessionsForCwd(cwd),
			invalidateSessionStatsCache: () => {
				host.sessionStatsCache = null;
			},
		};
		return extendPiSessionCore<PiEventHandlerDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const stateProjectionCache = new WeakMap<object, PiStateProjectionDeps>();
export function createPiStateProjectionDeps(core: PiSessionCore, host: HostLike): PiStateProjectionDeps {
	return cachedDeps(stateProjectionCache, host, () => {
		const specific: Partial<PiStateProjectionDeps> = {
			sessionStats: (session: AgentSession) => host.sessionStats(session),
			currentBaseTokens: (conv: Conversation) => host.currentBaseTokens(conv),
			getEffectiveContextTokens: (conv: Conversation) => host.getEffectiveContextTokens(conv),
			hasSettledAssistantUsage: (conv: Conversation) => host.hasSettledAssistantUsage(conv),
			isBlankConversation: (conv: Conversation) => host.isBlankConversation(conv),
			activeSoftCap: (contextWindow: number) => host.activeSoftCap(contextWindow),
			contextCategories: (conv: Conversation, tokens: number) => host.contextCategories(conv, tokens),
			completionPending: (conv: Conversation) => host.completionPending(conv),
			getTurnDiffs: (conv: Conversation) => host.getTurnDiffs(conv),
			getAvailableThinkingLevels: (session: AgentSession) => host.getAvailableThinkingLevels(session),
			parkedUserPrompts: (conv: Conversation) => host.parkedUserPrompts(conv),
			pendingQuestionForSnapshot: (conv: Conversation) => host.pendingQuestionForSnapshot(conv),
			pendingApprovalForSnapshot: (conv: Conversation) => host.pendingApprovalForSnapshot(conv),
			pendingApprovalsForSnapshot: () => host.pendingApprovalsForSnapshot(),
			draftForSnapshot: (conv: Conversation) => host.draftForSnapshot(conv),
			nextVersion: () => ++host.version,
			isPiConfigured: () => host.isPiConfigured(),
			isPiCliInstalled: () => host.isPiCliInstalled(),
			conversationStreaming: (conv: Conversation) => host.conversationStreaming(conv),
			shownInRunningList: (conv: Conversation) => host.shownInRunningList(conv),
			getPendingQuestionForConv: (convId: string) => host.getPendingQuestionForConv(convId),
			localParentId: (conv: Conversation) => host.localParentId(conv),
			notifyConversationCompletion: (conv: Conversation) => host.notifyConversationCompletion(conv),
			drainDeliveries: (conv: Conversation) => host.drainDeliveries(conv),
			subagentRunOutcome: (conv: Conversation) => host.subagentRunOutcome(conv),
			isWaitingOnUser: (conversationId: string) => host.isWaitingOnUser(conversationId),
			getLastRunningSig: () => host.lastRunningSig,
			setLastRunningSig: (sig: string) => {
				host.lastRunningSig = sig;
			},
			emitQuestionQueue: () => host.emitQuestionQueue(),
			switchSession: (path: string) => host.switchSession(path),
		};
		return extendPiSessionCore<PiStateProjectionDeps, Record<string, unknown>, Record<string, () => unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
			{
				// 四个回调由 daemon 在构造后注入，必须每次读取当前值（不能在建缓存时固化）。
				listPeerStreamingConversations: () => host.listPeerStreamingConversations,
				listExternalRunning: () => host.listExternalRunning,
				onLocalConversations: () => host.onLocalConversations,
				onRunningChanged: () => host.onRunningChanged,
			},
		);
	});
}

const promptCache = new WeakMap<object, PiPromptRunnerDeps>();
export function createPiPromptDeps(core: PiSessionCore, host: HostLike): PiPromptRunnerDeps {
	return cachedDeps(promptCache, host, () => {
		const specific: Partial<PiPromptRunnerDeps> = {
			getActiveConv: () => host.conv,
			peekActive: () => host.peekActive(),
			getClientBotExecution: () => host.botExecution,
			getConversationViewers: () => host.conversationViewers,
			botOf: (conversationId) => host.botOf(conversationId),
			memoryQuotaFor: (conversationId) => host.memoryQuotaFor(conversationId),
			assertSubagentWorktreeAdmission: (conv) => host.assertSubagentWorktreeAdmission(conv),
			deliveryModeOf: (conv) => host.deliveryModeOf(conv),
			parkGatedPrompt: (conv, text, attachments) => host.parkGatedPrompt(conv, text, attachments),
			drainSuspendedSubagents: (conv) => {
				const drainer = host.drainSuspendedSubagents ?? Object.getPrototypeOf(host)?.drainSuspendedSubagents;
				return drainer ? drainer.call(host, conv) : [];
			},
			markProjectConversationActivity: (cwd) => host.markProjectConversationActivity(cwd),
			applyToolGating: (session) => host.applyToolGating(session),
			dispatchToDelegate: (conv, text) => host.dispatchToDelegate(conv, text),
			dispatchToGoalExecutor: (conv, text, queue) => host.dispatchToGoalExecutor(conv, text, queue),
			emitPromptRejected: (conv, clientTurnId, text) => host.emitPromptRejected(conv, clientTurnId, text),
			quiesceBlocked: () => host.quiesceBlocked(),
			danglingCauseFor: (sessionFile) => host.danglingCauseFor(sessionFile),
			applySessionOverrides: (conv) => host.applySessionOverrides(conv),
			activeSessionFileResolved: () => host.activeSessionFileResolved(),
			findSessionOwner: (file) => host.findSessionOwner?.(file),
			conversationStreaming: (conv) => host.conversationStreaming(conv),
			parentExecution: (conv) => host.parentExecution(conv),
			convTranscript: (conv) => host.convTranscript(conv),
			notificationTurn: (conv) => host.notificationTurn(conv),
			findTerminalManager: (terminalId) =>
				host.terminals.findTerminalManager?.(terminalId) as TerminalManager | undefined,
			prepareCanvasReference: (session, conv) => host.prepareCanvasReference(session, conv),
			triggerSoftCapCompactionIfExceeded: (conv) => host.triggerSoftCapCompactionIfExceeded(conv),
			consumeCancelledInFlightQueue: (conv, kind, rawText, fullPromptText) =>
				host.consumeCancelledInFlightQueue(conv, kind, rawText, fullPromptText),
			startWorkspaceSnapshot: (conv) => host.startWorkspaceSnapshot(conv),
			releaseConversationClaims: (conv) => host.releaseConversationClaims(conv),
			notifyHomeConversations: (session) => {
				const owner = host.findConversationHome?.(session)?.session ?? host;
				if (owner !== host) owner.emitConversations();
			},
			interruptRun: (conv, reason) => host.interruptRun(conv, reason),
		};
		return extendPiSessionCore<PiPromptRunnerDeps, Record<string, unknown>, Record<string, () => unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
			{
				getClaimStore: () => (host.getClaimStore ? () => host.getClaimStore() : undefined),
				listProjectRunners: () => (host.listProjectRunners ? (cwd: string) => host.listProjectRunners(cwd) : undefined),
				notifyExternalClients: () =>
					host.notifyExternalClients
						? (msg: { type: "notice"; level: "info" | "warning" | "error"; text: string; textEn?: string }) =>
								host.notifyExternalClients(msg)
						: undefined,
			},
		);
	});
}

const sessionCreateCache = new WeakMap<object, PiSessionCreateDeps>();
export function createPiSessionCreateDeps(core: PiSessionCore, host: HostLike): PiSessionCreateDeps {
	return cachedDeps(sessionCreateCache, host, () => {
		const specific: Partial<PiSessionCreateDeps> = {
			getActiveConv: () => host.conv,
			getSession: () => host.session,
			getRuntime: () => host.runtime,
			hasSharedModelRuntime: () => Boolean(host.sharedModelRuntime),
			quiesceBlocked: () => host.quiesceBlocked(),
			invalidateSessionInfos: (filePath) => host.invalidateSessionInfos(filePath),
			openManagerAndRuntime: (makeManager, makeRuntime, locateFile, onTranscriptLoaded) =>
				host.openManagerAndRuntime(makeManager, makeRuntime, locateFile, onTranscriptLoaded),
			makeRuntimeFactory: (terminals, apply, ownerId, initialModel, targetPreset, noSpawnTools) =>
				host.makeRuntimeFactory(terminals, apply, ownerId, initialModel, targetPreset, noSpawnTools),
			makeConversation: (runtime, id, terminals) => host.makeConversation(runtime, id, terminals),
			nextConversationId: () => host.nextConversationId(),
			makeTerminalManager: (conversationId, cwd) => host.makeTerminalManager(conversationId, cwd),
			bindSession: (target) => host.bindSession(target),
			switchConversation: (id) => host.switchConversation(id),
			newChat: (preset, ephemeral) => host.newChat(preset, ephemeral),
			makeRoomForConversation: (cwd, needed) => host.makeRoomForConversation(cwd, needed),
			countOpenConversations: (cwd) => host.countOpenConversations(cwd),
			maxOpenConversationsNotice: (limit) => host.maxOpenConversationsNotice(limit),
			reserveConversationSlot: (cwd) => host.reserveConversationSlot(cwd),
			applyToolGating: (session, preset) => host.applyToolGating(session, preset),
			selectAgentPreset: (preset) => host.selectAgentPresetImpl(preset),
			setConversationIndependent: (id, independent) => host.setConversationIndependent(id, independent),
			restoreKeyForModel: (modelId, cwd) => host.restoreKeyForModel(modelId, cwd),
			applySessionModel: (session, model) => host.applySessionModel(session, model),
			newChatThinkingLevel: (session) => host.newChatThinkingLevel(session),
			botFallbackModel: (cwd) => host.botFallbackModel(cwd),
			clearConversationToolStates: (conv) => host.clearConversationToolStates(conv),
			releaseConversationClaims: (conv) => host.releaseConversationClaims(conv),
			danglingCauseFor: (file) => host.danglingCauseFor(file),
			transcriptRepairNotices: (repair) => host.transcriptRepairNotices(repair),
			subagentAtDepthLimit: (parentId) => host.subagentAtDepthLimit(parentId),
			parentExecutionKey: (child) => host.parentExecutionKey(child),
		};
		return extendPiSessionCore<PiSessionCreateDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const takeoverCache = new WeakMap<object, PiSessionTakeoverDeps>();
export function createPiTakeoverDeps(core: PiSessionCore, host: HostLike): PiSessionTakeoverDeps {
	return cachedDeps(takeoverCache, host, () => {
		const specific: Partial<PiSessionTakeoverDeps> = {
			isBotExecution: () => Boolean(host.botExecution),
			nextPageSeq: () => ++host.pageSeq,
			localParentId: (conv) => host.localParentId(conv),
			parentExecution: (conv) => host.parentExecution(conv),
			switchConversation: (id) => host.switchConversation(id),
			newChat: () => host.newChat(),
			clearAllToolWatchdogs: (conv) => host.clearAllToolWatchdogs(conv),
			notifyGoalTakeover: (conv) => host.goalSvc.notifyTakeover(conv),
			questionsChanged: () => host.questionsChanged(),
			registerQuestion: (q) => host.registerQuestion(q),
			armPageCallTimeout: (id, resolveFn, timeoutMs) => host.armPageCallTimeout(id, resolveFn, timeoutMs),
			ensurePendingApprovals: (conv) => host.ensurePendingApprovals(conv),
			nextConversationId: () => host.nextConversationId(),
			emitTerminal: (convId, msg) => host.emitTerminal(convId, msg),
			configureNativeCliRuntime: (convId, terminals, conv) => host.configureNativeCliRuntime(convId, terminals, conv),
			notifyTerminalIdle: (convId, terminalId, idleMs, title, lastLines) =>
				host.notifyTerminalIdle(convId, terminalId, idleMs, title, lastLines),
			onEvent: (conv, event) => host.onEvent(conv, event),
			getBaseToolWatchdogTimeoutMs: () => host.getBaseToolWatchdogTimeoutMs(),
			rearmToolWatchdog: (conv, toolCallId, remainingMs, baseMs) =>
				host.rearmToolWatchdog(conv, toolCallId, remainingMs, baseMs),
		};
		return extendPiSessionCore<PiSessionTakeoverDeps, Record<string, unknown>, Record<string, () => unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
			{ homeToken: () => host },
		);
	});
}

const sessionDismissCache = new WeakMap<object, PiSessionDismissDeps>();
export function createPiSessionDismissDeps(core: PiSessionCore, host: HostLike): PiSessionDismissDeps {
	return cachedDeps(sessionDismissCache, host, () => {
		const specific: Partial<PiSessionDismissDeps> = {
			pushProjects: () => host.pushProjects(),
			loadSessionInfos: (cwd, opts) => host.loadSessionInfos(cwd, opts),
			invalidateSessionInfos: (filePath) => host.invalidateSessionInfos(filePath),
			refreshSessions: (opts) => host.refreshSessions(opts),
			pushSessionsForCwd: (targetCwd, opts) => host.pushSessionsForCwd(targetCwd, opts),
			switchSession: (path) => host.switchSession(path),
			switchConversation: (id) => host.switchConversation(id),
			newChat: () => host.newChat(),
			deliveryModeOf: (conv) => host.deliveryModeOf(conv),
			findSessionOwner: (abs) => host.findSessionOwner?.(abs),
			shownInRunningList: (conv) => host.shownInRunningList(conv),
			parentExecutionKey: (conv) => host.parentExecutionKey(conv),
			resolveExecution: (id) => host.resolveExecution(id),
			parentExecution: (conv) => host.parentExecution(conv),
			isDismissableFinishedSubagent: (conv) => host.isDismissableFinishedSubagent(conv),
			stopNativeCliConversation: (conv) => host.stopNativeCliConversation(conv),
			stopSubagent: (identity) => host.subagentHost.stopSubagent(identity),
			interruptRun: (conv, reason) => host.interruptRun(conv, reason),
		};
		return extendPiSessionCore<PiSessionDismissDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const sessionSwitchCache = new WeakMap<object, PiSessionSwitchDeps>();
export function createPiSessionSwitchDeps(core: PiSessionCore, host: HostLike): PiSessionSwitchDeps {
	return cachedDeps(sessionSwitchCache, host, () => {
		const specific: Partial<PiSessionSwitchDeps> = {
			quiesceBlocked: () => host.quiesceBlocked(),
			refreshWebUi: () => host.webUi.refresh(),
			emitGoalStatus: () => host.goalSvc.emitGoalStatus(),
			unwatchGit: () => host.filesHost.unwatchGit(),
			switchConversation: (id: string) => host.switchConversation(id),
			resolveSessionPathById: (sid: string) => host.resolveSessionPathById(sid),
			applyToolGating: (session: AgentSession, preset?: string) => host.applyToolGating(session, preset),
			setConversationIndependent: (convId: string, independent: boolean) =>
				host.setConversationIndependent(convId, independent),
			repairTranscriptFileBeforeOpen: (targetPath: string) => host.repairTranscriptFileBeforeOpen(targetPath),
			findSessionOwner: (abs: string) => host.findSessionOwner?.(abs),
			nextConversationId: () => host.nextConversationId(),
			extractTranscriptPreview: (manager: SessionManager, maxPreview?: number) =>
				host.extractTranscriptPreview(manager, maxPreview),
			seedConversationIds: (conv: Conversation, seed: PreviewIdSeed | undefined) =>
				host.seedConversationIds(conv, seed),
			makeRoomForConversation: (cwd: string, needed: number, activeWillBeFreed?: boolean | (() => boolean)) =>
				host.makeRoomForConversation(cwd, needed, activeWillBeFreed),
			wouldDisplaceActive: () => host.wouldDisplaceActive(),
			emitMaxOpenConversationsReached: (targetPath: string) => host.emitMaxOpenConversationsReached(targetPath),
			makeTerminalManager: (conversationId: string, cwd: string) => host.makeTerminalManager(conversationId, cwd),
			makeRuntimeFactory: (terminals: TerminalManager, _apply: unknown, ownerId: string) =>
				host.makeRuntimeFactory(terminals, undefined, ownerId),
			makeConversation: (runtime: AgentSessionRuntime, id: string, terminals: TerminalManager) =>
				host.makeConversation(runtime, id, terminals),
			projectedOpenSlots: (cwd: string, displaced?: Conversation | null) => host.projectedOpenSlots(cwd, displaced),
			noticeInterruptedCompaction: (conv: Conversation) => host.noticeInterruptedCompaction(conv),
			bindSession: (target?: Conversation) => host.bindSession(target),
		};
		return extendPiSessionCore<PiSessionSwitchDeps, Record<string, unknown>, Record<string, () => unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
			{
				// 三个回调由 daemon 在构造后注入，必须每次读取当前值（不能在建缓存时固化）。
				takeOverConversationElsewhere: () =>
					host.takeOverConversationElsewhere
						? (ownerId: string, convId: string) => host.takeOverConversationElsewhere(ownerId, convId)
						: undefined,
				releaseSchedulerConversation: () =>
					host.releaseSchedulerConversation
						? (ownerId: string, convId: string) => host.releaseSchedulerConversation(ownerId, convId)
						: undefined,
				prepareBotSessionResume: () =>
					host.prepareBotSessionResume ? (targetPath: string) => host.prepareBotSessionResume(targetPath) : undefined,
			},
		);
	});
}

const sessionLifecycleCache = new WeakMap<object, PiSessionLifecycleDeps>();
export function createPiSessionLifecycleDeps(core: PiSessionCore, host: HostLike): PiSessionLifecycleDeps {
	return cachedDeps(sessionLifecycleCache, host, () => {
		const specific: Partial<PiSessionLifecycleDeps> = {
			getActiveConv: () => host.conv,
			getSession: () => host.session,
			hasSharedModelRuntime: () => Boolean(host.sharedModelRuntime),
			quiesceBlocked: () => host.quiesceBlocked(),
			emitPromptRejected: (conv, clientTurnId, text) => host.emitPromptRejected(conv, clientTurnId, text),
			resetSnapshotEmitter: () => host.snapshotEmitter.reset(),
			incSnapshotSuppressed: () => {
				host.snapshotSuppressed++;
			},
			decSnapshotSuppressed: () => {
				host.snapshotSuppressed = Math.max(0, host.snapshotSuppressed - 1);
			},
			resolveMessageEntry: (conv, messageId) => host.resolveMessageEntry(conv, messageId),
			resolveUserMessageEntryId: (messageId, targetConversation) =>
				host.resolveUserMessageEntryId(messageId, targetConversation),
			visibleBranchEntries: (conv) => host.visibleBranchEntries(conv),
			nextConversationId: () => host.nextConversationId(),
			makeTerminalManager: (conversationId, cwd) => host.makeTerminalManager(conversationId, cwd),
			makeRuntimeFactory: (terminals, botOverride, ownerId, initialModel) =>
				host.makeRuntimeFactory(terminals, botOverride, ownerId, initialModel),
			makeConversation: (runtime, id, terminals) => host.makeConversation(runtime, id, terminals),
			projectedOpenSlots: (cwd, displaced) => host.projectedOpenSlots(cwd, displaced),
			maxOpenConversationsNotice: (limit) => host.maxOpenConversationsNotice(limit),
			bindSession: (target) => host.bindSession(target),
			invalidateSessionInfos: (filePath) => host.invalidateSessionInfos(filePath),
			scheduleSessionsRefresh: () => host.scheduleSessionsRefresh(),
			restoreKeyForModel: (modelId, cwd) => host.restoreKeyForModel(modelId, cwd),
			applySessionModel: (session, model) => host.applySessionModel(session, model),
			applySessionOverrides: (conv) => host.applySessionOverrides(conv),
			prompt: (text, attachments, queue, targetConversationOrTurnId, samplingOverrides, clientTurnIdOverride) =>
				host.prompt(text, attachments, queue, targetConversationOrTurnId, samplingOverrides, clientTurnIdOverride),
		};
		return extendPiSessionCore<PiSessionLifecycleDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}

const workspaceCwdCache = new WeakMap<object, PiWorkspaceCwdDeps>();
export function createPiWorkspaceCwdDeps(core: PiSessionCore, host: HostLike): PiWorkspaceCwdDeps {
	return cachedDeps(workspaceCwdCache, host, () => {
		const wrapOwner = (owner: HostLike): PiSandboxOwnerLike => ({
			get cwd() {
				return owner.cwd;
			},
			get activeId() {
				return owner.activeId;
			},
			set activeId(id: string) {
				owner.activeId = id;
			},
			sandboxes: owner.sandboxes,
			userTerminals: owner.userTerminals,
			convs: owner.convs,
			settlePendingsForConv: (convId) => owner.settlePendingsForConv(convId),
			clearConversationToolStates: (conv) => owner.clearConversationToolStates(conv),
			notifyGoalConversationRemoved: (conv) => owner.goalSvc.notifyConversationRemoved(conv),
			removeConversation: (id, force) => owner.removeConversation(id, force),
			setCwd: (newCwd) => owner.setCwd(newCwd),
		});
		const specific: Partial<PiWorkspaceCwdDeps> = {
			isBotExecution: () => Boolean(host.botExecution),
			setCwdField: (abs) => {
				host.cwd = abs;
			},
			getActiveConv: () => host.conv,
			getSession: () => host.session,
			getRuntime: () => host.runtime,
			getOpenRecentOnSwitch: () => host.settingsSvc?.current.openRecentSessionOnProjectSwitch ?? true,
			isSessionsRequested: () => host.sessionsRequested,
			unwatchGit: () => host.filesHost.unwatchGit(),
			loadSessionInfos: (cwd, opts) => host.loadSessionInfos(cwd, opts),
			listExternalRunning: () => host.listExternalRunning?.() ?? [],
			findSessionOwner: (path) => host.findSessionOwner?.(path) ?? null,
			nextConversationId: () => host.nextConversationId(),
			makeTerminalManager: (conversationId, cwd) => host.makeTerminalManager(conversationId, cwd),
			makeRuntimeFactory: (terminals, apply, ownerId) => host.makeRuntimeFactory(terminals, apply, ownerId),
			openManagerAndRuntime: (openManager, createRuntime, resolveTargetFile, onManagerOpened) =>
				host.openManagerAndRuntime(openManager, createRuntime, resolveTargetFile, onManagerOpened),
			extractTranscriptPreview: (m, limit) => host.extractTranscriptPreview(m, limit),
			transcriptRepairNotices: (repair) => host.transcriptRepairNotices(repair),
			makeConversation: (runtime, id, terminals) => host.makeConversation(runtime, id, terminals),
			noticeInterruptedCompaction: (conv) => host.noticeInterruptedCompaction(conv),
			bindSession: (conv) => host.bindSession(conv),
			applyToolGating: (session, preset) => host.applyToolGating(session, preset),
			refreshWebUi: () => host.webUi.refresh(),
			emitGoalStatus: () => host.goalSvc.emitGoalStatus(),
			refreshWorktreeInfo: () => host.sandbox.refreshWorktreeInfo?.() ?? Promise.resolve(),
			allSandboxOwners: () => [...new Set([host, ...(host.allSubagentSessions?.() ?? [])])].map(wrapOwner),
		};
		return extendPiSessionCore<PiWorkspaceCwdDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
