import { mergeEarlierPage } from "../history-window";
import { applyMessageDelta } from "../message-delta";
import { enqueueNotice } from "../notice-policy";
import {
	isEchoMessageId,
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
import type { UiState } from "../types";
import { normalizeSessionPathKey, readCachedSessions, writeCachedProjects, writeCachedSessions } from "./chat-storage";
import {
	appendDisconnectLossNotice,
	capLiveOutput,
	pruneLiveOutputs,
	pruneToolStatuses,
	resolveSnapshotTransition,
} from "./reducer-session-helpers";
import { resetStateForConversationSwitch, resetStateForEngineSwitch } from "./state-ownership";
import type { Action, ChatState, PluginJobState } from "./chat-types";

/** 断线后把未完成的插件任务标为失败，避免安装/更新按钮因残留运行态永久禁用。 */
function markUnfinishedPluginJobsFailed(jobs: ChatState["pluginJobs"]): ChatState["pluginJobs"] {
	let changed = false;
	const next: Record<string, PluginJobState> = {};
	for (const [jobId, job] of Object.entries(jobs ?? {})) {
		if (job.phase === "done") {
			next[jobId] = job;
			continue;
		}
		changed = true;
		next[jobId] = {
			...job,
			phase: "done",
			ok: false,
			error: job.error || "WebSocket connection unavailable",
		};
	}
	return changed ? next : jobs;
}

export function reduceSessionAction(state: ChatState, action: Action): ChatState | null {
	switch (action.type) {
		case "status": {
			if (action.silentSwitch) {
				return {
					...state,
					status: action.status,
					transportSwitching: action.status !== "open",
				};
			}
			// WS 断开或 onWake 直接发起新连接（可能吞掉旧 WS 的 onclose）时，统一标记仍在途的乐观消息
			const shouldMarkDisconnected =
				action.status === "closed" || (action.status === "connecting" && state.status !== "closed");
			return {
				...state,
				status: action.status,
				transportSwitching: false,
				ready: action.status === "open" ? state.ready : false,
				terminals: action.status === "closed" ? [] : state.terminals,
				hostMetrics: action.status === "closed" ? null : state.hostMetrics,
				latencyMs: action.status === "open" ? state.latencyMs : null,
				optimisticQueue: shouldMarkDisconnected
					? markOptimisticQueueDisconnected(state.optimisticQueue)
					: state.optimisticQueue,
				pluginJobs: shouldMarkDisconnected ? markUnfinishedPluginJobsFailed(state.pluginJobs) : state.pluginJobs,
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
			// 新握手后清掉上一连接残留的 viewSeq：服务端重启或换客户端后序号可能回退，
			// 否则新首帧会因小于旧序号被 snapshot 淘汰守卫误丢。
			const nextUiState =
				state.state && typeof state.state.viewSeq === "number" ? { ...state.state, viewSeq: undefined } : state.state;
			return {
				...state,
				// 每次握手 +1：重连后侧栏识别为新连接并重新拉取展开项目的历史会话（#1041）。
				connectionEpoch: (state.connectionEpoch ?? 0) + 1,
				state: nextUiState,
				serverVersion: action.serverVersion,
				engine: action.engine,
				appVersion: action.appVersion,
				managed: action.managed === true,
				tabs: action.tabs,
				ready: true,
				transportSwitching: false,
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
			const nextTransition = resolveSnapshotTransition(state.transition, prevConvId, state.engine, action.state);
			const prevSameConv = state.state?.conversationId === action.state.conversationId ? state.state : null;
			const incomingSnapshot: UiState =
				prevSameConv &&
				((action.state.draft === undefined && prevSameConv.draft !== undefined) ||
					(action.state.turnDiffs === undefined && prevSameConv.turnDiffs !== undefined))
					? {
							...action.state,
							...(action.state.draft === undefined && prevSameConv.draft !== undefined
								? { draft: prevSameConv.draft }
								: {}),
							...(action.state.turnDiffs === undefined && prevSameConv.turnDiffs !== undefined
								? { turnDiffs: prevSameConv.turnDiffs }
								: {}),
						}
					: action.state;
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, incomingSnapshot);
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
			const replaceTail = d.replaceTail ?? 0;
			if (
				!ui ||
				ui.conversationId !== d.conversationId ||
				ui.rev !== d.baseRev ||
				(ui.sharedConversation?.owner ?? "") !== (d.state.sharedConversation?.owner ?? "") ||
				typeof replaceTail !== "number" ||
				!Number.isInteger(replaceTail) ||
				replaceTail < 0
			)
				return state;
			// replaceTail 是相对服务端真实消息尾部的计数；先剥离客户端乐观 echo / 附件桥接卡再校验与截尾，
			// 避免错删 echo 或留下旧服务端尾消息，随后交由 reconcileOptimisticPromptEchoes 重新对账挂载
			const serverMessages = replaceTail > 0 ? ui.messages.filter((m) => !isEchoMessageId(m.id)) : ui.messages;
			if (replaceTail > serverMessages.length) return state;
			// d.state 是服务端下发的除 messages 外的完整轻量快照，不能再展开 ...ui，
			// 否则服务端省略的可选字段（externalWorking / lastTurnClientId / nativeCli /
			// subagentHandoffs / errorMessage 等）会在前端永久粘滞旧值。
			// 仅显式保留 4 个合法的增量缺省字段：
			// - historyStart / historyTotal / historyGeneration：分页窗口基线，通常由
			//   MessageWindowTap 注入，但未命中窗口缓存（如 LRU 淘汰或 scope 重置）时增量帧
			//   会省略它们；其中 historyTotal 需补计本次 d.appended.length 以防偏小；
			// - draft：Pi 引擎在 snapshot_delta 中刻意省略以节省带宽，仅当服务端
			//   未下发（undefined）时沿用旧草稿，显式 null/新对象则以服务端为准。
			const carried: Partial<UiState> = {};
			if (d.state.historyStart === undefined && ui.historyStart !== undefined) carried.historyStart = ui.historyStart;
			if (d.state.historyTotal === undefined && ui.historyTotal !== undefined) {
				carried.historyTotal = Math.max(0, ui.historyTotal - replaceTail + d.appended.length);
			}
			if (d.state.historyGeneration === undefined && ui.historyGeneration !== undefined) {
				carried.historyGeneration = ui.historyGeneration;
			}
			if (d.state.draft === undefined && ui.draft !== undefined) carried.draft = ui.draft;
			// turnDiffs：未变化时服务端在 snapshot_delta 中省略以节省带宽，仅当未下发（undefined）时沿用旧值
			if (d.state.turnDiffs === undefined && ui.turnDiffs !== undefined) carried.turnDiffs = ui.turnDiffs;
			const baseMessages = replaceTail > 0 ? serverMessages.slice(0, serverMessages.length - replaceTail) : ui.messages;
			const nextMessages = d.appended.length > 0 ? [...baseMessages, ...d.appended] : baseMessages;
			const rawMerged: UiState = {
				...d.state,
				// 协议上 state.conversationId 必填；兼容精简夹具缺失时回落到帧信封上的会话 ID。
				conversationId: d.state.conversationId ?? d.conversationId,
				...carried,
				messages: nextMessages,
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
				approval: merged.pendingApproval ?? null,
				approvals: merged.pendingApprovals ?? (merged.pendingApproval ? [merged.pendingApproval] : []),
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
					// 本地乐观截断已改变消息基线：置 rev=-1 使其与服务端正整数 baseRev 失配，
					// 在服务端全量 snapshot 对齐前拒绝任意旧基线 snapshot_delta（防 replaceTail 二次截断误删前置消息）
					rev: -1,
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

			const capped = capLiveOutput(text);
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
