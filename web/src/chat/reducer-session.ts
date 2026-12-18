import { mergeEarlierPage } from "../history-window";
import { applyMessageDelta } from "../message-delta";
import { enqueueNotice } from "../notice-policy";
import {
	markOptimisticPromptEchoQueued,
	markOptimisticQueueDisconnected,
	reconcileOptimisticPromptEchoes,
	reconcileOptimisticQueue,
	recordOptimisticPromptEcho,
	recordOptimisticQueueAdd,
	clearPendingQueueRemoves,
	echoesOf,
	recordOptimisticQueueRemove,
	rejectOptimisticPrompt,
	rollbackUnconfirmedOptimisticAdds,
} from "../optimistic-queue";
import { updateApprovalQueue } from "../pending-queue";
import { PROTOCOL_VERSION } from "../protocol-version";
import type { ToolStatus, UiState } from "../types";
import { normalizeSessionPathKey, readCachedSessions, writeCachedProjects, writeCachedSessions } from "./chat-storage";
import { resetStateForConversationSwitch, resetStateForEngineSwitch } from "./state-ownership";
import type { Action, ChatState } from "./chat-types";

const MAX_LIVE_OUTPUT = 200_000;
const LIVE_OMIT_MARK = "LIVE_OMIT";
let reducerNoticeSeq = 900_000_000;

function appendDisconnectLossNotice(
	notices: ChatState["notices"],
	droppedEchoCount: number,
	droppedAddCount: number,
): ChatState["notices"] {
	if (droppedEchoCount === 0 && droppedAddCount === 0) return notices;
	return enqueueNotice(notices, {
		id: ++reducerNoticeSeq,
		level: "error",
		text: "连接断开导致刚发送的消息未送达服务端，请重试",
		textEn: "Connection dropped before your last message reached the server — please retry",
	});
}

function pruneLiveOutputs(
	live: Map<string, { toolName: string; text: string }>,
	state: UiState,
): Map<string, { toolName: string; text: string }> {
	const completed = new Set<string>();
	for (const m of state.messages) {
		if (m.role === "toolResult" && m.toolCallId) completed.add(m.toolCallId);
		if (m.role === "bashExecution") completed.add(`bash-${m.id}`);
	}
	let next: Map<string, { toolName: string; text: string }> | null = null;
	for (const id of live.keys()) {
		if (completed.has(id)) {
			if (!next) next = new Map(live);
			next.delete(id);
		}
	}
	return next ?? live;
}

function pruneToolStatuses(statuses: Map<string, ToolStatus>, state: UiState): Map<string, ToolStatus> {
	if (statuses.size === 0) return statuses;
	const landed = new Set<string>();
	for (const m of state.messages) {
		if (m.role === "toolResult" && m.toolCallId) landed.add(m.toolCallId);
	}
	let next: Map<string, ToolStatus> | null = null;
	for (const id of statuses.keys()) {
		if (landed.has(id)) {
			if (!next) next = new Map(statuses);
			next.delete(id);
		}
	}
	return next ?? statuses;
}

export function reduceSessionAction(state: ChatState, action: Action): ChatState | null {
	switch (action.type) {
		case "status": {
			// WS 断开或 onWake 直接发起新连接（可能吞掉旧 WS 的 onclose）时，统一标记仍在途的乐观消息
			const shouldMarkDisconnected =
				action.status === "closed" || (action.status === "connecting" && state.status !== "closed");
			return {
				...state,
				status: action.status,
				ready: action.status === "open" ? state.ready : false,
				terminals: action.status === "closed" ? [] : state.terminals,
				hostMetrics: action.status === "closed" ? null : state.hostMetrics,
				latencyMs: action.status === "open" ? state.latencyMs : null,
				optimisticQueue: shouldMarkDisconnected
					? markOptimisticQueueDisconnected(state.optimisticQueue)
					: state.optimisticQueue,
			};
		}
		case "sync_cached_sessions": {
			const normCwd = normalizeSessionPathKey(state.state?.cwd);
			return {
				...state,
				sessions: action.sessions,
				...(normCwd
					? {
							projectSessions: {
								...(state.projectSessions ?? {}),
								[normCwd]: action.sessions,
							},
						}
					: {}),
			};
		}
		case "host_metrics":
			return {
				...state,
				...(action.metrics !== undefined ? { hostMetrics: action.metrics } : {}),
				...(action.latencyMs !== undefined ? { latencyMs: action.latencyMs } : {}),
			};
		case "ready": {
			return {
				...state,
				// 每次握手 +1：重连后侧栏识别为新连接并重新拉取展开项目的历史会话（#1041）。
				connectionEpoch: (state.connectionEpoch ?? 0) + 1,
				serverVersion: action.serverVersion,
				engine: action.engine,
				appVersion: action.appVersion,
				managed: action.managed === true,
				tabs: action.tabs,
				ready: true,
				...(action.engines ? { engines: action.engines } : {}),
				...resetStateForEngineSwitch(state, action.engine),
				...(typeof action.latencyMs === "number" && state.latencyMs == null ? { latencyMs: action.latencyMs } : {}),
				protocolMismatch: action.protocolVersion !== undefined && action.protocolVersion !== PROTOCOL_VERSION,
			};
		}
		case "snapshot": {
			const prevCwd = state.state?.cwd;
			const prevConvId = state.state?.conversationId;
			const prevSharedOwner = state.state?.sharedConversation?.owner ?? "";
			const nextSharedOwner = action.state.sharedConversation?.owner ?? "";
			const convChanged = Boolean(
				(prevConvId && action.state.conversationId && prevConvId !== action.state.conversationId) ||
				prevSharedOwner !== nextSharedOwner,
			);
			const nextCwd = action.state.cwd;
			const normNextCwd = normalizeSessionPathKey(nextCwd);
			let nextSessions = state.sessions;
			let nextProjectSessions = state.projectSessions;
			if (nextCwd && nextCwd !== prevCwd) {
				const fromMap = normNextCwd ? state.projectSessions?.[normNextCwd] : undefined;
				nextSessions = fromMap ?? readCachedSessions(nextCwd, state.engine);
				if (normNextCwd && !fromMap && nextSessions.length > 0) {
					nextProjectSessions = {
						...(state.projectSessions ?? {}),
						[normNextCwd]: nextSessions,
					};
				}
			}
			const normPath = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			let nextTransition = state.transition;
			if (nextTransition) {
				const normTarget = normPath(nextTransition.target);
				const normSessionFile = normPath(action.state.sessionFile);
				const normConvId = normPath(action.state.conversationId);
				const normSessionId = normPath(action.state.sessionId);
				const normSharedOwner = normPath(action.state.sharedConversation?.owner);
				const stateViewSeq = typeof action.state.viewSeq === "number" ? action.state.viewSeq : undefined;
				const expectedViewSeq = nextTransition.expectedViewSeq;
				const viewSeqMatched =
					typeof expectedViewSeq === "number" && typeof stateViewSeq === "number" && stateViewSeq >= expectedViewSeq;

				if (nextTransition.phase === "done" || nextTransition.phase === "error") {
					nextTransition = null;
				} else if (nextTransition.kind === "cwd" && normPath(action.state.cwd) === normTarget) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "session" &&
					(normSessionFile === normTarget ||
						normSessionId === normTarget ||
						normConvId === normTarget ||
						(normSessionId && (normSessionId.includes(normTarget) || normTarget.includes(normSessionId))) ||
						(normSessionFile &&
							(normSessionFile.includes(normTarget) ||
								normSessionFile.endsWith("/" + normTarget) ||
								normTarget.endsWith("/" + normSessionFile))))
				) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "conversation" &&
					(viewSeqMatched ||
						(normConvId === normTarget &&
							(!nextTransition.targetOwner || normSharedOwner === normPath(nextTransition.targetOwner))))
				) {
					// 命中目标视图（含 expectedViewSeq 匹配）：保留到 done 由最短可见时长延时清除，保证有明确加载反馈
					nextTransition =
						viewSeqMatched || nextTransition.targetOwner ? { ...nextTransition, phase: "done", progress: 100 } : null;
				} else if (nextTransition.kind === "engine" && normPath(state.engine) === normTarget) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "new_chat" &&
					(!prevConvId || action.state.conversationId !== prevConvId || action.state.messages.length === 0)
				) {
					nextTransition = null;
				}
			}
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, action.state);
			const reconciled = reconcileOptimisticQueue(echoReconciled.tracker, echoReconciled.state);
			const nextNotices = appendDisconnectLossNotice(
				state.notices,
				echoReconciled.droppedDisconnected.length,
				reconciled.droppedDisconnectedAdds.length,
			);
			const chrome = action.engineChrome;
			const nextSettings =
				chrome && state.settings ? { ...state.settings, goalModeEnabled: chrome.goalModeEnabled } : state.settings;
			const nextDsh = chrome
				? chrome.dshPresets || chrome.dshPermission || state.dsh?.patches || state.dsh?.market
					? {
							patches: state.dsh?.patches ?? null,
							market: state.dsh?.market ?? null,
							presets: chrome.dshPresets,
							permission: chrome.dshPermission,
						}
					: null
				: state.dsh;
			return {
				...state,
				...(convChanged ? resetStateForConversationSwitch() : {}),
				ready: true,
				state: reconciled.state,
				optimisticQueue: reconciled.tracker,
				notices: nextNotices,
				transition: nextTransition,
				sessions: nextSessions,
				projectSessions: nextProjectSessions,
				...(chrome
					? {
							settings: nextSettings,
							dsh: nextDsh,
							dshPresets: chrome.dshPresets,
							dshPermission: chrome.dshPermission,
							claudePermission: chrome.claudePermission,
						}
					: {}),
				approval: reconciled.state.pendingApproval ?? null,
				approvals:
					reconciled.state.pendingApprovals ??
					(reconciled.state.pendingApproval ? [reconciled.state.pendingApproval] : []),
				activeConversationId: reconciled.state.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, reconciled.state),
				toolStatuses: pruneToolStatuses(state.toolStatuses, reconciled.state),
			};
		}
		case "earlier_messages": {
			const ui = state.state;
			const d = action.msg;
			if (!ui || ui.conversationId !== d.conversationId) return state;
			const merged = mergeEarlierPage(ui, d);
			return merged ? { ...state, state: merged } : state;
		}
		case "snapshot_delta": {
			const ui = state.state;
			const d = action.msg;
			if (
				!ui ||
				ui.conversationId !== d.conversationId ||
				ui.rev !== d.baseRev ||
				(ui.sharedConversation?.owner ?? "") !== (d.state.sharedConversation?.owner ?? "")
			)
				return state;
			const rawMerged: UiState = {
				...ui,
				...d.state,
				messages: d.appended.length > 0 ? [...ui.messages, ...d.appended] : ui.messages,
			};
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, rawMerged);
			const reconciled = reconcileOptimisticQueue(echoReconciled.tracker, echoReconciled.state);
			const nextNotices = appendDisconnectLossNotice(
				state.notices,
				echoReconciled.droppedDisconnected.length,
				reconciled.droppedDisconnectedAdds.length,
			);
			const merged = reconciled.state;
			return {
				...state,
				ready: true,
				state: merged,
				optimisticQueue: reconciled.tracker,
				notices: nextNotices,
				approval: merged.pendingApproval !== undefined ? (merged.pendingApproval ?? null) : state.approval,
				approvals: merged.pendingApprovals ?? state.approvals,
				activeConversationId: merged.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, merged),
				toolStatuses: pruneToolStatuses(state.toolStatuses, merged),
			};
		}
		case "optimistic_queue_add": {
			const goalReviewing =
				state.goal.reviewing &&
				Boolean(state.state?.conversationId && state.goal.conversationId === state.state.conversationId);
			const res = recordOptimisticQueueAdd(state.optimisticQueue, state.state, {
				text: action.text,
				attachments: action.attachments,
				queue: action.queue,
				engine: state.engine,
				agySteerOnSend: state.settings?.agySteerOnSend,
				goalReviewing,
				clientTurnId: action.clientTurnId,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return {
				...state,
				optimisticQueue: res.tracker,
				state: res.state,
			};
		}
		case "optimistic_queue_remove": {
			const res = recordOptimisticQueueRemove(state.optimisticQueue, state.state, {
				kind: action.kind,
				text: action.text,
				index: action.index,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return {
				...state,
				optimisticQueue: res.tracker,
				state: res.state,
			};
		}
		case "optimistic_queue_remove_rejected": {
			const nextTracker = clearPendingQueueRemoves(state.optimisticQueue, action.kind);
			if (nextTracker === state.optimisticQueue) return state;
			return {
				...state,
				optimisticQueue: nextTracker,
			};
		}
		case "optimistic_prompt_echo": {
			const res = recordOptimisticPromptEcho(state.optimisticQueue, state.state, {
				text: action.text,
				attachments: action.attachments,
				clientTurnId: action.clientTurnId,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return {
				...state,
				optimisticQueue: res.tracker,
				state: res.state,
			};
		}
		case "optimistic_truncate_from_message": {
			if (!state.state) return state;
			const idx = state.state.messages.findIndex((m) => m.id === action.messageId);
			if (idx < 0) return state;
			// 与服务端 findTurnBaseEntryId / cutIdx 一致：回退时一并移除紧邻目标提问前的附件消息
			let cutIdx = idx;
			while (cutIdx > 0 && state.state.messages[cutIdx - 1]?.role === "custom") {
				cutIdx--;
			}
			const keptMessages = state.state.messages.slice(0, cutIdx);
			const keptIds = new Set(keptMessages.map((m) => m.id));
			const convId = state.state.conversationId;
			// 截断会重写服务端历史：在途回显/乐观排队项都失去了对账基准，必须一并清掉，
			// 否则下一条快照会把已被编辑掉的回显重新追加到末尾（幽灵复活）。
			const nextTracker = {
				adds: state.optimisticQueue.adds.filter((a) => a.conversationId !== convId),
				removes: state.optimisticQueue.removes.filter((r) => r.conversationId !== convId),
				echoes: echoesOf(state.optimisticQueue).filter((e) => e.conversationId !== convId || keptIds.has(e.messageId)),
			};
			return {
				...state,
				optimisticQueue: nextTracker,
				state: {
					...state.state,
					messages: keptMessages,
					streamingMessage: null,
					isStreaming: false,
				},
			};
		}
		case "prompt_queued": {
			// 服务端确认这条消息已进队列（压缩期间）：回显气泡不再按 TTL 回收。
			const tracker = markOptimisticPromptEchoQueued(state.optimisticQueue, action.conversationId, action.text);
			if (tracker === state.optimisticQueue) return state;
			return { ...state, optimisticQueue: tracker };
		}
		case "prompt_rejected": {
			// 服务端明确拒绝这条 prompt：按 clientTurnId 精确收回对应气泡，不等快照也不误伤同会话其他在途消息。
			const res = rejectOptimisticPrompt(state.optimisticQueue, state.state, {
				conversationId: action.conversationId,
				clientTurnId: action.clientTurnId,
				text: action.text,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return { ...state, optimisticQueue: res.tracker, state: res.state };
		}
		case "tool_approval":
			return {
				...state,
				approval: action.approval,
				approvals: updateApprovalQueue(state.approvals, action.approval, action.resolvedId),
			};
		case "tool_delta": {
			const prev = state.liveOutputs.get(action.toolCallId);
			const prevText = prev?.text ?? "";
			let text: string;
			if (action.mode === "replace") {
				text = action.delta;
			} else if (prevText.length > 0 && action.delta.startsWith(prevText)) {
				text = action.delta;
			} else {
				text = prevText + action.delta;
			}

			const capped =
				text.length > MAX_LIVE_OUTPUT
					? `…[${LIVE_OMIT_MARK}:${text.length - MAX_LIVE_OUTPUT}]…\n` + text.slice(text.length - MAX_LIVE_OUTPUT)
					: text;
			const liveOutputs = new Map(state.liveOutputs);
			liveOutputs.set(action.toolCallId, {
				toolName: action.toolName,
				text: capped,
			});
			return { ...state, liveOutputs };
		}
		case "message_delta": {
			const ui = state.state;
			if (!ui || ui.conversationId !== action.msg.conversationId) return state;
			return { ...state, state: applyMessageDelta(ui, action.msg) };
		}
		case "tool_status":
			return {
				...state,
				toolStatuses: new Map(state.toolStatuses).set(action.status.toolCallId, action.status),
			};
		case "notice": {
			const nextNotices = enqueueNotice(state.notices, action.notice);
			const isWarnOrError = action.notice.level === "error" || action.notice.level === "warning";
			// 仅服务端下发的 error notice 才回滚未确认的乐观排队项，避免本地/插件 warning 或无关提示误撤回队列
			const shouldRollback =
				action.fromServer === true && action.notice.level === "error" && state.optimisticQueue.adds.length > 0;
			// 切引擎或切对话失败（如目标引擎未安装/目标对话未找到）只下发 warning/error notice，不发目标 snapshot，需立即清除过渡态避免卡住 20s
			const shouldClearTransition =
				isWarnOrError && (state.transition?.kind === "engine" || state.transition?.kind === "conversation");
			const rolled = shouldRollback
				? rollbackUnconfirmedOptimisticAdds(state.optimisticQueue, state.state)
				: { tracker: state.optimisticQueue, state: state.state };
			if (nextNotices === state.notices && rolled.tracker === state.optimisticQueue && !shouldClearTransition) {
				return state;
			}
			return {
				...state,
				notices: nextNotices,
				optimisticQueue: rolled.tracker,
				state: rolled.state,
				...(shouldClearTransition ? { transition: null } : {}),
			};
		}
		case "dismiss_notice":
			return {
				...state,
				notices: state.notices.filter((n) => n.id !== action.id),
			};
		case "engines_status":
			return { ...state, engines: action.engines };
		case "sessions": {
			const targetCwd = action.cwd ?? (action as any).targetCwd;
			const normCurrent = normalizeSessionPathKey(state.state?.cwd);
			const normTarget = normalizeSessionPathKey(targetCwd) || normCurrent;
			const isCurrent = !targetCwd || normTarget === normCurrent;
			const withHasMore = (key: string) => {
				const prev = state.projectSessionsHasMore ?? {};
				if (Boolean(prev[key]) === Boolean(action.hasMore)) return state.projectSessionsHasMore;
				const next = { ...prev };
				if (action.hasMore) next[key] = true;
				else delete next[key];
				return next;
			};
			// 总数只在服务端全量枚举成功时下发；缺省即“未知”，必须清掉旧值，否则会拿旧总数骗人。
			const withTotal = (key: string) => {
				const prev = state.projectSessionsTotal ?? {};
				if (typeof action.total !== "number") {
					if (!(key in prev)) return state.projectSessionsTotal;
					const next = { ...prev };
					delete next[key];
					return next;
				}
				if (prev[key] === action.total) return state.projectSessionsTotal;
				return { ...prev, [key]: action.total };
			};
			writeCachedSessions(isCurrent ? state.state?.cwd : targetCwd, action.sessions, state.engine);
			const nextProjectSessions = normTarget
				? {
						...(state.projectSessions ?? {}),
						[normTarget]: action.sessions,
					}
				: state.projectSessions;
			return {
				...state,
				...(isCurrent ? { sessions: action.sessions } : {}),
				projectSessions: nextProjectSessions,
				projectSessionsHasMore: normTarget ? withHasMore(normTarget) : state.projectSessionsHasMore,
				projectSessionsTotal: normTarget ? withTotal(normTarget) : state.projectSessionsTotal,
			};
		}
		case "conversations": {
			// 共享旁观态下，action.activeId 是本客户端自己的本地活跃对话 ID，
			// 不能覆盖正在旁观的共享会话 ID，否则左栏「当前」高亮会错挂到本地会话上。
			const sharedConvId = state.state?.sharedConversation?.conversationId;
			return {
				...state,
				conversations: action.conversations,
				elsewhere: action.elsewhere ?? [],
				activeConversationId: sharedConvId || action.activeId,
			};
		}
		case "projects": {
			let nextProjects = action.projects;
			const curCwd = state.state?.cwd;
			if (curCwd && curCwd !== "@root" && curCwd !== "machine-root") {
				const curNorm = normalizeSessionPathKey(curCwd);
				if (!nextProjects.some((p) => normalizeSessionPathKey(p.path) === curNorm)) {
					nextProjects = [{ path: curCwd, lastUsed: 0 }, ...nextProjects];
				}
			}
			writeCachedProjects(nextProjects);
			return { ...state, projects: nextProjects };
		}
		case "transition_start": {
			const normTarget = action.kind === "cwd" ? normalizeSessionPathKey(action.target) : "";
			const fromMap = normTarget ? state.projectSessions?.[normTarget] : undefined;
			const cachedTargetSessions =
				action.kind === "cwd" ? (fromMap ?? readCachedSessions(action.target, state.engine)) : null;
			return {
				...state,
				...(cachedTargetSessions && cachedTargetSessions.length > 0 ? { sessions: cachedTargetSessions } : {}),
				transition: {
					kind: action.kind,
					target: action.target,
					...(action.targetOwner ? { targetOwner: action.targetOwner } : {}),
					...(typeof action.expectedViewSeq === "number" ? { expectedViewSeq: action.expectedViewSeq } : {}),
					phase: action.kind === "conversation" || action.kind === "engine" ? "fs" : "start",
					progress: action.progress,
					text: "",
					textEn: "",
					textKey: action.textKey,
					...(action.textVars ? { textVars: action.textVars } : {}),
					startedAt: Date.now(),
				},
			};
		}
		case "transition_progress": {
			const m = action.msg;
			if (m.phase === "done" || m.phase === "error") {
				return {
					...state,
					transition: state.transition
						? {
								...state.transition,
								phase: m.phase,
								progress: 100,
								text: m.text,
								textEn: m.textEn,
							}
						: null,
				};
			}
			const prev = state.transition;
			return {
				...state,
				transition: {
					kind: m.kind,
					target: m.target,
					...(prev?.target === m.target && prev.targetOwner ? { targetOwner: prev.targetOwner } : {}),
					phase: m.phase,
					progress: Math.max(prev?.target === m.target ? prev.progress : 0, m.progress),
					text: m.text,
					textEn: m.textEn,
					totalMessages: m.totalMessages ?? prev?.totalMessages,
					previewMessages: m.previewMessages ?? prev?.previewMessages,
					previewConversationId:
						m.conversationId ?? (prev?.target === m.target ? prev.previewConversationId : undefined),
					previewSessionFile: m.sessionFile ?? (prev?.target === m.target ? prev.previewSessionFile : undefined),
					startedAt: prev?.startedAt ?? Date.now(),
				},
			};
		}
		case "transition_tick": {
			const cur = state.transition;
			if (!cur || cur.phase === "done" || cur.phase === "error") return state;
			const cap = cur.phase === "start" ? 26 : cur.phase === "fs" ? 56 : 92;
			if (cur.progress >= cap) return state;
			const step = Math.max(1, Math.round((cap - cur.progress) * 0.16));
			return {
				...state,
				transition: {
					...cur,
					progress: Math.min(cap, cur.progress + step),
				},
			};
		}
		case "transition_clear":
			return state.transition ? { ...state, transition: null } : state;
		default:
			return null;
	}
}
