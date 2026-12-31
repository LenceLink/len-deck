/**
 * Pi 会话事件主分发器（Layer 2）。
 *
 * 承载 `onEvent` 的完整事件路由：生命周期（`agent_start` / `agent_end` / `agent_settled` /
 * `turn_start` / `turn_end`）、压缩（`compaction_start` / `compaction_end`）、自动重试、
 * 队列同步，并直接调用 `pi-event-sink.ts` 的热路径处理函数。
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import { compactionStartReason, runningCompaction } from "../conversation-delivery.js";
import { isBillionContextEnabled } from "../domains/billion-context-proxy.js";
import { finalizeTurnDiff, startTurnDiffCapture } from "../domains/turn-diff.js";
import { upsertTurnDiff } from "../domains/turn-diff-store.js";
import type { GoalService } from "../goal-service.js";
import { createLogger } from "../logger.js";
import { mobileNotificationOutcome } from "../mobile-notification-events.js";
import { piTurnGenState } from "../pi-bili-runtime.js";
import { hasPiTurnOutput, recordPiTurnMetrics } from "../pi-turn-metrics.js";
import { reconcileQueuedEntries } from "../queue-utils.js";
import type { SettingsService } from "../settings-service.js";
import { finishTurnTiming, startTurnTiming } from "../turn-timing.js";
import {
	handlePiMessageEnd,
	handlePiMessageUpdate,
	handlePiToolExecutionEnd,
	handlePiToolExecutionStart,
	handlePiToolExecutionUpdate,
	schedulePiBiliCacheRefresh,
	type PiEventSinkDeps,
} from "./pi-event-sink.js";

const agentLog = createLogger("agent");

/** 会话归属方在 `agent_settled` 中用到的最小接口 */
export interface PiConversationOwnerLike {
	hasConversation: (id: string, conv: Conversation) => boolean;
	releaseConversationClaims: (conv: Conversation) => void;
	scheduleSubagentCompletionNotice: (conv: Conversation) => void;
	emitConversations: () => void;
}

/** Pi 会话事件主分发器依赖接口 */
export interface PiEventHandlerDeps extends PiEventSinkDeps {
	goalSvc: GoalService;
	settingsSvc: SettingsService;
	conversationSettingsTargets: WeakMap<
		Conversation,
		{ isStreaming: () => boolean; reloadSession: () => Promise<void> }
	>;
	isSessionsRequested: () => boolean;
	markCompactionPending: (conv: Conversation) => Promise<void>;
	clearCompactionPending: (
		conv: Conversation,
		outcome?:
			| { status: "completed"; tokensBefore: number; tokensAfter: number }
			| { status: "cancelled" }
			| { status: "failed"; error: string },
	) => void;
	drainDeliveries: (conv: Conversation) => Promise<void>;
	notificationTurn: (conv: Conversation) => { settled: boolean; error: boolean; aborted: boolean };
	scheduleSessionsRefresh: () => void;
	refreshConversationTitle: (conv: Conversation) => void;
	notifyTurnEnd: (conv: Conversation) => void;
	scheduleSubagentCompletionNotice: (conv: Conversation) => void;
	subagentRunOutcome: (conv: Conversation) => { error?: string };
	applySettingsReload: () => Promise<void>;
	scheduleQueuedCompaction: (conv: Conversation, delayMs: number) => void;
	triggerSoftCapCompactionIfExceeded: (conv: Conversation) => Promise<boolean>;
	resolveConversationOwner: (session: AgentSession) => PiConversationOwnerLike;
	currentBaseTokens: (conv: Conversation) => number | null;
	hasSettledAssistantUsage: (conv: Conversation) => boolean;
	turnDiffDataDir: () => string;
	pushSessionsForCwd: (cwd: string) => Promise<void>;
	invalidateSessionStatsCache: () => void;
	scheduleSnapshot: () => void;
}

/** 处理 Pi `AgentSessionEvent` 主入口 */
export function handlePiSessionEvent(deps: PiEventHandlerDeps, conv: Conversation, event: AgentSessionEvent): void {
	conv.lastSdkEventAt = Date.now();
	conv.stallNoticed = false;
	switch (event.type) {
		case "bash_execution_update": {
			if (event.id) {
				deps.emit({
					type: "tool_delta",
					conversationId: conv.id,
					seq: ++conv.deltaSeq,
					toolCallId: event.id,
					toolName: "bash",
					delta: event.delta,
				});
			}
			break;
		}
		case "tool_execution_start":
			handlePiToolExecutionStart(deps, conv, event);
			break;
		case "tool_execution_end":
			handlePiToolExecutionEnd(deps, conv, event);
			break;
		case "tool_execution_update":
			handlePiToolExecutionUpdate(deps, conv, event);
			break;
		case "queue_update":
			conv.queueSteering = [...event.steering];
			conv.queueFollowUp = [...event.followUp];
			conv.queuedSteeringEntries = reconcileQueuedEntries(conv.queuedSteeringEntries ?? [], event.steering);
			conv.queuedFollowUpEntries = reconcileQueuedEntries(conv.queuedFollowUpEntries ?? [], event.followUp);
			deps.emitConversations();
			break;
		case "compaction_start": {
			// 保留 LenDeck 自己开的门上的 reason：SDK 的 compact() 一律 emit "manual"，
			// 不能拿它覆盖软上限等自动触发来源（compaction-done / 横幅都读这个值）。
			conv.compaction = runningCompaction(
				compactionStartReason(conv.compaction, event.reason),
				conv.compaction?.startedAt ?? Date.now(),
			);
			agentLog.info("compaction_start", { convId: conv.id, reason: conv.compaction.reason });
			conv.lastCompactionTokens = null;
			void deps.markCompactionPending(conv);
			if (conv.id === deps.peekActive()?.id) deps.flushSnapshot();
			break;
		}
		case "compaction_end": {
			deps.refreshTranscriptSig(conv);
			deps.clearCompactionPending(
				conv,
				event.errorMessage
					? { status: "failed", error: event.errorMessage }
					: event.aborted
						? { status: "cancelled" }
						: event.result
							? {
									status: "completed",
									tokensBefore: event.result.tokensBefore,
									tokensAfter: event.result.estimatedTokensAfter ?? event.result.tokensBefore,
								}
							: undefined,
			);
			// SDK 在 emit compaction_end 之前已经清掉自己的压缩标志，所以这里是
			// 「一定可以提交」的时刻：开闸并排空排队中的投递（失败/取消同样排空）。
			conv.compaction = null;
			if (event.errorMessage) {
				agentLog.warn("compaction_end", { convId: conv.id, status: "failed", err: event.errorMessage });
			} else if (event.aborted) {
				agentLog.info("compaction_end", { convId: conv.id, status: "cancelled" });
			} else if (event.result) {
				agentLog.info("compaction_end", {
					convId: conv.id,
					status: "completed",
					tokensBefore: event.result.tokensBefore,
					tokensAfter: event.result.estimatedTokensAfter ?? event.result.tokensBefore,
				});
			}
			void deps.drainDeliveries(conv);
			if (event.errorMessage) {
				deps.emit({
					type: "notice",
					level: "error",
					text: `压缩上下文失败：${event.errorMessage}`,
					textEn: `Context compaction failed: ${event.errorMessage}`,
				});
			} else if (event.aborted) {
				deps.emit({
					type: "notice",
					level: "warning",
					text: "压缩上下文已取消",
					textEn: "Context compaction cancelled",
				});
			} else if (event.result) {
				const { tokensBefore, estimatedTokensAfter } = event.result;
				const after = estimatedTokensAfter ?? tokensBefore;
				conv.lastCompactionTokens = estimatedTokensAfter ?? null;
				deps.emit({
					type: "notice",
					level: "info",
					text: `上下文压缩完成：${tokensBefore.toLocaleString()} → ${after.toLocaleString()} tokens（摘要已插入消息区）`,
					textEn: `Context compacted: ${tokensBefore.toLocaleString()} → ${after.toLocaleString()} tokens (summary inserted into the message list)`,
				});
			}
			break;
		}
		case "auto_retry_start": {
			agentLog.warn("auto_retry", {
				convId: conv.id,
				phase: "start",
				attempt: event.attempt,
				maxAttempts: event.maxAttempts,
				delayMs: event.delayMs,
				err: event.errorMessage,
			});
			conv.retryState = {
				attempt: event.attempt,
				maxAttempts: event.maxAttempts,
				delayMs: event.delayMs,
				errorMessage: event.errorMessage,
			};
			break;
		}
		case "auto_retry_end": {
			agentLog.warn("auto_retry", {
				convId: conv.id,
				phase: "end",
				attempt: event.attempt,
				success: event.success,
				err: event.finalError,
			});
			// 收尾（issue #978）：重试预算耗尽时记下最后一次 attempt/maxAttempts，供最终错误气泡显示。
			if (!event.success && conv.retryState && conv.retryState.maxAttempts > 0) {
				conv.lastRetrySummary = {
					attempt: Math.max(conv.retryState.attempt, event.attempt || 0),
					maxAttempts: conv.retryState.maxAttempts,
					errorMessage: event.finalError ?? conv.retryState.errorMessage,
				};
			}
			conv.retryState = null;
			break;
		}
		case "agent_end": {
			handlePiAgentEnd(deps, conv, event);
			break;
		}
		case "agent_settled": {
			deps.refreshTranscriptSig(conv);
			const owner = deps.resolveConversationOwner(conv.session);
			if (owner.hasConversation(conv.id, conv) && !conv.session.isStreaming && !conv.retryState) {
				owner.releaseConversationClaims(conv);
			}
			if (
				owner.hasConversation(conv.id, conv) &&
				conv.isSubagent &&
				!conv.promptInFlight &&
				!conv.session.isStreaming
			) {
				owner.scheduleSubagentCompletionNotice(conv);
			}
			owner.emitConversations();
			const settledBaseTokens = deps.currentBaseTokens(conv);
			if (settledBaseTokens != null && deps.hasSettledAssistantUsage(conv)) {
				conv.lastTurnBaseTokens = settledBaseTokens;
			}
			// settled 之后立刻开压缩（不等 agent_end 的 50ms 定时器），门在 runQueuedCompaction 里翻转。
			deps.scheduleQueuedCompaction(conv, 0);
			void deps.drainDeliveries(conv);
			break;
		}
		case "entry_appended": {
			deps.refreshTranscriptSig(conv);
			deps.scheduleSessionsRefresh();
			deps.refreshConversationTitle(conv);
			break;
		}
		case "message_end":
			handlePiMessageEnd(deps, conv, event);
			break;
		case "agent_start": {
			Object.assign(deps.notificationTurn(conv), { settled: false, error: false, aborted: false });
			// 只有初次 prompt 才开启新轮：自动重试 / 压缩续跑会经 agent.continue() 再次触发 agent_start，
			// 若一并重置 turnTiming 会清空本轮已累积的 stepUsages / turnUsage，导致缓存明细丢失重试前的步骤。
			const isNewTurn = conv.promptInFlight === true;
			if (isNewTurn) {
				piTurnGenState.set(conv, { turnGenAccumMs: 0 });
				startTurnTiming(conv, Date.now(), true);
				{
					const turnDiffId = `td-${Date.now()}-${randomUUID().slice(0, 6)}`;
					const backupRoot = join(deps.turnDiffDataDir(), "turn-backups");
					const capture = startTurnDiffCapture(conv.cwd, conv.id, turnDiffId, backupRoot);
					const userMeta = deps.resolveLatestUserMessageMeta(conv);
					deps.turnDiffCaptures.set(conv.id, { capture, ...userMeta });
				}
				conv.turnUserMessageCount = 0;
				conv.lastAssistantMessageTs = undefined;
			}
			conv.promptInFlight = false;
			if (conv.pendingPluginRunId) {
				conv.pluginRunId = conv.pendingPluginRunId;
				conv.pendingPluginRunId = undefined;
			}
			const task = conv.pendingTask;
			conv.pendingTask = undefined;
			deps.emitRun(conv, task ? { type: "run_start", task } : { type: "run_start" });
			deps.emitConversations();
			break;
		}
		case "turn_start": {
			conv.turnFirstTokenSeen = false;
			conv.turnStartAt = Date.now();
			if (conv.turnTiming) {
				conv.turnTiming = { ...conv.turnTiming, inToolWait: false };
			}
			deps.emitRun(conv, { type: "turn_start" });
			break;
		}
		case "turn_end": {
			deps.refreshTranscriptSig(conv);
			deps.emitRun(conv, { type: "turn_end" });
			// 这一轮写进会话文件后，所属项目的会话列表立即按 cwd 刷新推送（无 600ms 延迟推）。
			if (conv.cwd && deps.isSessionsRequested()) {
				void deps.pushSessionsForCwd(conv.cwd).catch(() => {});
			}
			break;
		}
		case "message_update":
			handlePiMessageUpdate(deps, conv, event);
			break;
		default:
			break;
	}
	const eventMsgRole =
		event.type === "message_start" || event.type === "message_end"
			? (event.message as { role?: string } | undefined)?.role
			: undefined;
	// 公开事件边界绑定本轮 clientTurnId：SDK 构造 user 消息时不接受自定义字段，
	// 在 message_start(user) 瞬间写入内存 WeakMap 供 serializeMessage 透传，避免污染 session.jsonl。
	if (event.type === "message_start" && eventMsgRole === "user" && conv.activeClientTurnId && event.message) {
		(conv.messageClientTurnIds ??= new WeakMap()).set(event.message as object, conv.activeClientTurnId);
		conv.activeClientTurnId = undefined;
	}
	deps.getConversationViewers()?.notify(conv);
	if (conv.id !== deps.peekActive()?.id) return;
	if (
		event.type === "agent_end" ||
		event.type === "tool_execution_end" ||
		event.type === "compaction_end" ||
		event.type === "auto_retry_start" ||
		event.type === "auto_retry_end" ||
		event.type === "queue_update" ||
		(event.type === "message_end" && (eventMsgRole === "user" || eventMsgRole === "custom")) ||
		(event.type === "message_end" && eventMsgRole === "assistant")
	) {
		if (event.type === "message_end" && eventMsgRole === "assistant") {
			deps.invalidateSessionStatsCache();
		}
		deps.flushSnapshot();
	} else {
		deps.scheduleSnapshot();
	}
}

/** 处理 `agent_end` 事件（含 turnDiff 封口、子代理完成通知、待生效设置与软上限压缩触发） */
function handlePiAgentEnd(
	deps: PiEventHandlerDeps,
	conv: Conversation,
	event: Extract<AgentSessionEvent, { type: "agent_end" }>,
): void {
	deps.refreshTranscriptSig(conv);
	if (event.willRetry) {
		let errorMessage = "";
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const m = event.messages[i] as { role?: unknown; errorMessage?: unknown };
			if (m.role === "assistant" && typeof m.errorMessage === "string") {
				errorMessage = m.errorMessage;
				break;
			}
		}
		conv.retryState = { attempt: 0, maxAttempts: 0, delayMs: 0, errorMessage };
	} else {
		conv.retryState = null;
		// 收尾（issue #978）：本轮正常结束就丢掉上一条错误的「已重试 N 次」，防止跨轮张冠李戴。
		const tailAssistant = [...(event.messages as unknown[])]
			.reverse()
			.find((m) => (m as { role?: string }).role === "assistant") as { errorMessage?: unknown } | undefined;
		if (!(typeof tailAssistant?.errorMessage === "string" && tailAssistant.errorMessage.trim())) {
			conv.lastRetrySummary = null;
		}
		finishTurnTiming(conv);
		if (hasPiTurnOutput(conv.turnTiming)) {
			recordPiTurnMetrics(conv.session.sessionManager, conv.turnTiming, event.messages);
		}
		conv.promptInFlight = false;
		Object.assign(deps.notificationTurn(conv), mobileNotificationOutcome(event.messages), { settled: true });
		const finalEntry = deps.turnDiffCaptures.get(conv.id);
		if (finalEntry) {
			deps.turnDiffCaptures.delete(conv.id);
			const latestMeta = deps.resolveLatestUserMessageMeta(conv);
			if (!finalEntry.userMessageId) {
				Object.assign(finalEntry, latestMeta);
			}
			void finalizeTurnDiff(finalEntry.capture, {
				userMessageId: finalEntry.userMessageId,
				anchorUserMessageId: latestMeta.userMessageId ?? finalEntry.userMessageId,
				userPreview: finalEntry.userPreview,
			})
				.then((finalDiff) => {
					if (deps.isDisposed()) return;
					const prev = deps.getTurnDiffs(conv);
					const next = upsertTurnDiff(prev, finalDiff, finalEntry.capture.turnId);
					if (next === prev && !finalDiff) return;
					deps.setTurnDiffs(conv, next, true);
					if (conv === deps.peekActive()) deps.flushSnapshot();
				})
				.catch(() => {});
		}
	}
	try {
		const lastAssistant = [...(event.messages as unknown[])].reverse().find((m) => {
			const a = m as { role?: string; stopReason?: string };
			return a.role === "assistant" && typeof a.stopReason === "string";
		}) as { stopReason?: string } | undefined;
		deps.emitRun(
			conv,
			lastAssistant?.stopReason ? { type: "run_end", stopReason: lastAssistant.stopReason } : { type: "run_end" },
		);
		conv.pluginRunId = undefined;
		conv.pendingPluginRunId = undefined;
	} catch {}
	deps.scheduleSessionsRefresh();
	deps.refreshConversationTitle(conv);

	const aborted = (event.messages as unknown[]).some((m) => {
		const a = m as { role?: string; stopReason?: string };
		return a.role === "assistant" && a.stopReason === "aborted";
	});
	if (aborted) {
		if (conv.notifyOnDone === "manual") {
			conv.subagentDoneNotified = false;
			conv.subagentConsumedByParent = false;
		}
		deps.notifyTurnEnd(conv);
		const stopNotice = deps.goalSvc.onAgentEnd(conv, true);
		if (stopNotice) {
			deps.emit({ type: "notice", level: "warning", text: stopNotice.text, textEn: stopNotice.textEn });
		}
		conv.autonomousTurnsWithoutUser = 0;
		conv.consecutiveIdleWakeTurns = 0;
		conv.recentWakeSubagentIds = [];
		conv.wakeReason = undefined;
		conv.wakeTurnHadAction = undefined;
		if (
			conv.isSubagent &&
			conv.notifyOnDone !== false &&
			!conv.subagentDoneNotified &&
			!conv.subagentConsumedByParent &&
			conv.parentId
		) {
			deps.scheduleSubagentCompletionNotice(conv);
		}
		deps.emitConversations();
		return;
	}
	if (conv.isSubagent) {
		const { error } = deps.subagentRunOutcome(conv);
		if (error && conv.notifyOnDone === "manual") {
			conv.subagentDoneNotified = false;
			conv.subagentConsumedByParent = false;
		}
		if (error && error !== conv.subagentErrorNotified) {
			conv.subagentError = error;
			conv.subagentErrorNotified = error;
			deps.emit({
				type: "notice",
				level: "error",
				text: `子代理 ${conv.id.slice(0, 8)}（${conv.subagentType ?? "general"}）运行失败：${error}`,
				textEn: `Subagent ${conv.id.slice(0, 8)} (${conv.subagentType ?? "general"}) failed: ${error}`,
			});
		} else if (error) {
			conv.subagentError = error;
		}
		deps.emitConversations();
	}
	deps.notifyTurnEnd(conv);
	deps.goalSvc.onAgentEnd(conv, false);
	if (conv.wakeReason === "subagent_completion") {
		if (conv.wakeTurnHadAction) {
			conv.consecutiveIdleWakeTurns = 0;
		} else {
			conv.consecutiveIdleWakeTurns = (conv.consecutiveIdleWakeTurns ?? 0) + 1;
		}
		conv.wakeReason = undefined;
		conv.wakeTurnHadAction = undefined;
	}
	if (
		conv.isSubagent &&
		!event.willRetry &&
		conv.notifyOnDone !== false &&
		!conv.subagentDoneNotified &&
		!conv.subagentConsumedByParent &&
		conv.parentId
	) {
		deps.scheduleSubagentCompletionNotice(conv);
	}
	const settingsTarget = deps.conversationSettingsTargets.get(conv);
	if (settingsTarget && deps.settingsSvc.consumePendingReload(settingsTarget) && !deps.isDisposed()) {
		void deps.settingsSvc.applyRuntime(false, settingsTarget).catch(() => {});
	}
	if (deps.settingsSvc.hasPendingReload() && !deps.isDisposed()) {
		deps.settingsSvc.consumePendingReload();
		void deps.applySettingsReload();
	}
	// 触点不再写 sidecar（issue #979）：`conversation_read` 改为从投影后的可见消息现算，
	// 再维护一份 `.touches.json` 就是「同一事实两份、只有一份在更新」。
	if (!event.willRetry && !aborted && !deps.isDisposed() && conv.compaction?.phase === "queued") {
		deps.scheduleQueuedCompaction(conv, 50);
	} else if (!event.willRetry && !aborted && !deps.isDisposed()) {
		setTimeout(() => {
			if (!deps.isDisposed()) {
				void deps.triggerSoftCapCompactionIfExceeded(conv);
			}
		}, 50);
	}
	if (!event.willRetry) {
		if (conv.queueSteering.length === 0 && conv.queueFollowUp.length === 0) {
			conv.queuedSteeringEntries = [];
			conv.queuedFollowUpEntries = [];
			if (
				Array.isArray((conv.session as unknown as { _pendingNextTurnMessages?: unknown[] })?._pendingNextTurnMessages)
			) {
				(conv.session as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
			}
		}
		deps.emitConversations();
		if (!aborted && isBillionContextEnabled()) {
			schedulePiBiliCacheRefresh(deps, conv);
		}
	}
}
