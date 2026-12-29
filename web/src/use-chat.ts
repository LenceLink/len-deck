import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { defaultHiddenEngines } from "../../shared/hidden-engines";

import {
	isClientTerminalStream,
	makeTerminalBridge,
	type TerminalWriter,
	type TerminalOwnerKind,
} from "./terminal-bridge";

import { notifySessionSwitch } from "./composer-bridge";

import { useT } from "./i18n";

import { syncMessagesFromState } from "./messages-store";
import { resetHostTelemetry } from "./host-telemetry-store";
import { resetLoadingCompactedHistory } from "./compacted-history-state";
import { abortPendingRemoteSsh } from "./remote-ssh-client";
import { resetLoadingToolInfo } from "./tool-info-state";
import { resetLoadingToolPrompts } from "./tool-prompt-state";
import { resetLoadingTurnDiffs } from "./turn-diff-state";
import type { ClientMessage, ServerMessage, UiPendingQuestion } from "./types";

import { createOptimisticQueueTracker } from "./optimistic-queue";
import { resolvePendingQuestion, type QuestionSource } from "./pending-question";
import { hasUnconfirmedAnswer } from "./question-answer-relay";

import { setAppGlobals, setAppSend, type AppSendContext } from "./app-globals";
import { currentUiLocale, UI_LOCALE_EVENT } from "./ui-locale.js";

import { attachIntentCwd, noteSent, type PendingCwd } from "./pending-workspace";
import { recordUserPrompt } from "./conversation-order";

import { initialProviderOAuthState } from "./provider-oauth-state";
import { transitionClearDelay } from "./transition-timing";

function readUiLocale(): string {
	return currentUiLocale();
}

import { normTargetPath, sessionStreamConversationId, shouldDropMessageDuringTransition } from "./chat/transition-drop";
export { shouldDropMessageDuringTransition } from "./chat/transition-drop";

/** 解析/连接类调试日志限频 10s，避免断线重连或脏帧时刷屏。 */
const debugLogLastAt = new Map<string, number>();
function debugLogThrottled(key: string, ...args: unknown[]): void {
	const now = Date.now();
	const last = debugLogLastAt.get(key) ?? 0;
	if (now - last < 10_000) return;
	debugLogLastAt.set(key, now);
	console.debug(...args);
}

const WS_OPEN = typeof WebSocket !== "undefined" && WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
const WS_CLOSING = typeof WebSocket !== "undefined" && WebSocket.CLOSING !== undefined ? WebSocket.CLOSING : 2;
const WS_CLOSED = typeof WebSocket !== "undefined" && WebSocket.CLOSED !== undefined ? WebSocket.CLOSED : 3;

const isWsOpen = (ws?: WebSocket | null): ws is WebSocket => Boolean(ws && ws.readyState === WS_OPEN);
export { reducer } from "./chat/chat-reducer";
import { DEFAULT_GOAL, reducer, writeLocalUiLayout } from "./chat/chat-reducer";
import {
	getClientId,
	getResumeClientId,
	normalizeSessionPathKey,
	readCachedProjects,
	readCachedSessions,
	readLastCwd,
	sessionsStorageKey,
	writeCachedProjects,
	writeLastCwd,
	wsUrl,
} from "./chat/chat-storage";
import type { Notice, TerminalMeta, WorkspaceTransitionState } from "./chat/chat-types";
import { dispatchServerMessage } from "./chat/ws-dispatch";
import { createInitialChatState } from "./chat/initial-state";

export function useChat() {
	const t = useT();
	const tRef = useRef(t);
	tRef.current = t;
	const [chat, dispatch] = useReducer(reducer, undefined, createInitialChatState);
	const wsRef = useRef<WebSocket | null>(null);
	const bridgeRef = useRef(makeTerminalBridge());
	const retryRef = useRef(0);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const silentSwitchRef = useRef(false);
	const silentSwitchAttemptsRef = useRef(0);
	const silentSwitchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const aliveRef = useRef(true);
	const lastBeatRef = useRef(0);
	const noticeId = useRef(0);
	const lastDeltaSeqRef = useRef<Map<string, number>>(new Map());
	const resyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const restoreRef = useRef(false);
	const lastCwdRef = useRef<string | null>(null);

	const answeredQuestionsRef = useRef<Set<string>>(new Set());
	const questionSourceRef = useRef<QuestionSource>("live");
	const serverRunIdRef = useRef<string | null>(null);
	// 视图附着序号（单调递增）：attach_conversation 附带，服务端在快照/增量中回传，前端据此淘汰旧视图在途帧
	const viewSeqRef = useRef(0);
	// 当前 WS 连接内最近已应用帧的 viewSeq（同步更新，避免 ready 与首帧同 task 时读到上次 render 的旧 state.viewSeq）
	const appliedViewSeqRef = useRef<number | undefined>(undefined);

	const scheduleResync = (): void => {
		if (resyncTimerRef.current) return;
		resyncTimerRef.current = setTimeout(() => {
			resyncTimerRef.current = null;
			const ws = wsRef.current;
			if (isWsOpen(ws)) ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
		}, 300);
	};

	const noteDeltaSeq = (conversationId: string, seq: number): void => {
		const map = lastDeltaSeqRef.current;
		const last = map.get(conversationId);
		if (last !== undefined && seq !== last + 1) {
			const c = chatApi.current.chat;
			const active = c.activeConversationId || c.state?.conversationId;
			if (conversationId === active) {
				scheduleResync();
			}
		}
		map.set(conversationId, seq);
	};

	const pushNotice = useCallback((level: Notice["level"], text: string) => {
		const id = ++noticeId.current;
		dispatch({ type: "notice", notice: { id, level, text } });
	}, []);

	useEffect(() => {
		if (!chat.transition) return;
		if (chat.transition.phase === "done" || chat.transition.phase === "error") {
			// 极快切换（未到显示阈值）直接立即清除；共享会话过渡保底展示避免毫无反馈（见 transition-timing）。
			const wait = transitionClearDelay(Date.now(), chat.transition.startedAt, {
				minVisible: Boolean(chat.transition.targetOwner),
			});
			if (wait <= 0) {
				dispatch({ type: "transition_clear" });
				return;
			}
			const timer = setTimeout(() => dispatch({ type: "transition_clear" }), wait);
			return () => clearTimeout(timer);
		}
		const cur = chat.state;
		if (cur && chat.ready) {
			const normTarget = (chat.transition.target ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const normSid = (cur.sessionId ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const normFile = (cur.sessionFile ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const normCid = (cur.conversationId ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const sharedTransitionMatched =
				chat.transition.kind === "conversation" && chat.transition.targetOwner
					? normTarget === normCid &&
						normTargetPath(chat.transition.targetOwner) === normTargetPath(cur.sharedConversation?.owner)
					: null;
			const viewSeqMatched =
				typeof chat.transition.expectedViewSeq === "number" &&
				typeof cur.viewSeq === "number" &&
				cur.viewSeq >= chat.transition.expectedViewSeq;
			const matched =
				viewSeqMatched ||
				(sharedTransitionMatched !== null
					? sharedTransitionMatched
					: Boolean(
							normTarget &&
							(normSid === normTarget ||
								normFile === normTarget ||
								normCid === normTarget ||
								(normSid && (normSid.includes(normTarget) || normTarget.includes(normSid))) ||
								(normFile && (normFile.includes(normTarget) || normTarget.includes(normFile)))),
						));
			if (matched) {
				// 内存里切换会话时快照先于 done 到达：未到显示阈值直接立即清除，共享会话保底展示。
				const wait = transitionClearDelay(Date.now(), chat.transition.startedAt, {
					minVisible: Boolean(chat.transition.targetOwner),
				});
				if (wait <= 0) {
					dispatch({ type: "transition_clear" });
					return;
				}
				const timer = setTimeout(() => dispatch({ type: "transition_clear" }), wait);
				return () => clearTimeout(timer);
			}
		}
		const iv = setInterval(() => {
			if (Date.now() - (chat.transition?.startedAt ?? 0) > 20_000) {
				dispatch({ type: "transition_clear" });
				return;
			}
			dispatch({ type: "transition_tick" });
		}, 160);
		return () => clearInterval(iv);
	}, [chat.transition, chat.state, chat.ready]);

	// 「已声明、还没确认」的目标工作目录：让「先切项目再新建对话」的意图跟着消息走（见 pending-workspace）。
	const pendingCwdRef = useRef<PendingCwd>(null);

	const send = useCallback((msg: ClientMessage, context?: AppSendContext) => {
		if (msg.type === "set_settings" && msg.uiLayout !== undefined) {
			// 图标排列与显隐按浏览器客户端独立持久化，避免桌面端与手机端互相覆盖
			writeLocalUiLayout(msg.uiLayout);
			dispatch({ type: "local_ui_layout", uiLayout: msg.uiLayout });
			const { uiLayout: _ignored, ...rest } = msg;
			const hasOtherFields = Object.entries(rest).some(([k, v]) => k !== "type" && v !== undefined);
			if (!hasOtherFields) {
				return true;
			}
			msg = rest as ClientMessage;
		}
		const ws = wsRef.current;
		if (!isWsOpen(ws)) {
			return false;
		}
		const currentChat = chatApi.current.chat;
		if (
			(msg.type === "terminal_input" ||
				msg.type === "terminal_resize" ||
				msg.type === "terminal_kill" ||
				msg.type === "rename_terminal" ||
				msg.type === "terminal_attach") &&
			!msg.ownerKind
		) {
			msg = { ...msg, ownerKind: "client" };
		}
		const curState = currentChat.state;
		// 全局会话模型：attach_conversation 自动附带单调递增 viewSeq，用于前端按序号淘汰旧视图在途帧
		let attachViewSeq: number | undefined;
		if (msg.type === "attach_conversation") {
			const seq = typeof msg.viewSeq === "number" ? msg.viewSeq : viewSeqRef.current + 1;
			viewSeqRef.current = Math.max(viewSeqRef.current, seq);
			attachViewSeq = seq;
			msg = { ...msg, viewSeq: seq };
		}
		pendingCwdRef.current = noteSent(pendingCwdRef.current, msg);
		msg = attachIntentCwd(msg, pendingCwdRef.current, curState?.cwd);
		if (
			msg.type === "load_earlier_messages" &&
			curState &&
			(!msg.conversationId || msg.conversationId === curState.conversationId)
		) {
			msg = {
				...msg,
				conversationId: curState.conversationId,
				historyGeneration: msg.historyGeneration ?? curState.historyGeneration,
				beforeId: msg.beforeId ?? curState.messages[0]?.id,
				before: msg.before ?? curState.historyStart,
			};
		}
		// 会换掉「当前这条对话」的命令一律算导航：群组视图（activeGroupId）必须跟着退出，
		// 否则点左栏某个智能体只是服务端切了会话，用户还停在群里，看起来「点不开」私聊。
		if (
			msg.type === "new_chat" ||
			msg.type === "new_cli_chat" ||
			msg.type === "switch_engine" ||
			(msg.type === "open_bot_chat" && msg.botId) ||
			(msg.type === "switch_session" && (msg.path || msg.sessionId)) ||
			((msg.type === "switch_conversation" ||
				msg.type === "open_shared_conversation" ||
				msg.type === "take_over_conversation") &&
				msg.id) ||
			(msg.type === "attach_conversation" && (msg.conversationId || msg.sessionFile || msg.sessionId)) ||
			msg.type === "open_scheduled_conversation"
		) {
			notifySessionSwitch();
		}
		if (msg.type === "set_cwd" && msg.path) {
			const cur = (curState?.cwd ?? "")
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
			const tgt = msg.path
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
			if (tgt && tgt !== cur) {
				dispatch({
					type: "transition_start",
					kind: "cwd",
					target: msg.path,
					progress: 14,
					textKey: "transitionSwitchWorkspace",
					textVars: { path: msg.path },
				});
			}
		} else if (msg.type === "switch_session" && (msg.path || msg.sessionId)) {
			const norm = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			const cur = norm(curState?.sessionFile);
			const curSid = norm(curState?.sessionId);
			const curCid = norm(curState?.conversationId);
			const tgt = norm(msg.path || msg.sessionId);
			const matchesCurrent =
				tgt === cur ||
				tgt === curSid ||
				tgt === curCid ||
				(curSid && (curSid.includes(tgt) || tgt.includes(curSid))) ||
				(cur && (cur.includes(tgt) || tgt.includes(cur)));
			if (tgt && !matchesCurrent) {
				dispatch({
					type: "transition_start",
					kind: "session",
					target: msg.path || msg.sessionId || "",
					progress: 14,
					textKey: "transitionStreamingSession",
				});
			}
		} else if (msg.type === "new_chat" || msg.type === "new_cli_chat") {
			if (
				curState &&
				(msg.type === "new_cli_chat" || curState.nativeCli || curState.messages.length > 0 || curState.isStreaming)
			) {
				dispatch({
					type: "transition_start",
					kind: "new_chat",
					target: curState.cwd,
					progress: 22,
					textKey: "transitionNewChat",
				});
			}
		} else if (msg.type === "switch_conversation" && msg.id) {
			if (curState && msg.id !== curState.conversationId) {
				dispatch({
					type: "transition_start",
					kind: "conversation",
					target: msg.id,
					progress: 35,
					textKey: "transitionSwitchConversation",
				});
			}
		} else if (msg.type === "open_shared_conversation" && msg.id) {
			// 共享会话按 owner + 局部 conversationId 识别：不同 owner 可能使用相同的 c1 等局部 id。
			const curOwner = curState?.sharedConversation?.owner ?? "";
			if (!curState || curOwner !== msg.owner || curState.conversationId !== msg.id) {
				dispatch({
					type: "transition_start",
					kind: "conversation",
					target: msg.id,
					targetOwner: msg.owner,
					progress: 35,
					textKey: "transitionSwitchConversation",
				});
			}
		} else if (msg.type === "attach_conversation") {
			// 与 switch_conversation 一致的切换动画；expectedViewSeq 确保目标首帧不被误丢
			const target = (msg.conversationId || msg.sessionFile || msg.sessionId || "").trim();
			const norm = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			const tgt = norm(target);
			const cur = [curState?.conversationId, curState?.sessionFile, curState?.sessionId].map(norm);
			const matchesCurrent = Boolean(
				tgt && cur.some((c) => c && (c === tgt || c.endsWith(`/${tgt}`) || tgt.endsWith(`/${c}`))),
			);
			if (curState && tgt && !matchesCurrent) {
				dispatch({
					type: "transition_start",
					kind: "conversation",
					target,
					progress: 35,
					textKey: "transitionSwitchConversation",
					expectedViewSeq: attachViewSeq,
				});
			}
		} else if (msg.type === "switch_engine" && msg.engine) {
			if (msg.engine !== currentChat.engine) {
				dispatch({
					type: "transition_start",
					kind: "engine",
					target: msg.engine,
					progress: 35,
					textKey: "transitionSwitchConversation",
				});
			}
		} else if (msg.type === "fork_session" && msg.messageId) {
			dispatch({
				type: "transition_start",
				kind: "session",
				target: msg.messageId,
				progress: 22,
				textKey: "transitionSwitchConversation",
			});
		}
		let outboundMsg = msg;
		let promptClientTurnId: string | undefined;
		// prompt 与 edit_message 都带客户端本轮追踪 ID：服务端拒绝回执与落账投影都按它精确对账。
		if (msg.type === "prompt" || msg.type === "edit_message") {
			promptClientTurnId =
				msg.clientTurnId ?? `ct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
			outboundMsg = { ...msg, clientTurnId: promptClientTurnId };
		}
		if (msg.type === "switch_engine" && msg.engine && !msg.handoff && msg.fromNewChat === undefined) {
			if (curState && curState.messages.length === 0 && !curState.isStreaming && !curState.streamingMessage) {
				outboundMsg = { ...msg, fromNewChat: true };
			}
		}
		if (isWsOpen(ws)) {
			if (msg.type === "check_updates_all" && msg.force === true) {
				dispatch({ type: "updates_check_started" });
			}
			if (msg.type === "check_plugin_updates") {
				dispatch({ type: "plugin_updates_check_started" });
			}
			ws.send(JSON.stringify(outboundMsg));
			if (msg.type === "prompt") {
				if (context?.userInitiated && (msg.text.trim() || msg.attachments?.length)) {
					const targetId = msg.targetConversationId || curState?.conversationId;
					const target = targetId
						? currentChat.conversations.find((c) => c.id === targetId || c.sessionId === targetId)
						: null;
					if (target) {
						recordUserPrompt(
							{ ...target, engine: currentChat.engine, conversationId: target.id },
							currentChat.conversations,
						);
					} else if (curState && targetId === curState.conversationId) {
						recordUserPrompt({ ...curState, engine: currentChat.engine }, currentChat.conversations);
					}
				}
				dispatch({
					type: "optimistic_queue_add",
					text: msg.text,
					attachments: msg.attachments,
					queue: msg.queue,
					clientTurnId: promptClientTurnId,
				});
				dispatch({
					type: "optimistic_prompt_echo",
					text: msg.text,
					attachments: msg.attachments,
					clientTurnId: promptClientTurnId,
				});
			} else if (msg.type === "terminal_cli_paste") {
				if (msg.data?.trim() || msg.attachments?.length) {
					const targetId = msg.conversationId || curState?.conversationId;
					const target = targetId
						? currentChat.conversations.find((c) => c.id === targetId || c.sessionId === targetId)
						: null;
					if (target) {
						recordUserPrompt(
							{ ...target, engine: currentChat.engine, conversationId: target.id },
							currentChat.conversations,
						);
					} else if (curState && targetId === curState.conversationId) {
						recordUserPrompt({ ...curState, engine: currentChat.engine }, currentChat.conversations);
					}
				}
			} else if (msg.type === "edit_message") {
				dispatch({
					type: "optimistic_truncate_from_message",
					messageId: msg.messageId,
				});
				dispatch({
					type: "optimistic_prompt_echo",
					text: msg.text,
					attachments: msg.attachments,
					clientTurnId: promptClientTurnId,
				});
			} else if (msg.type === "rollback_session") {
				if (!msg.conversationId || msg.conversationId === curState?.conversationId) {
					dispatch({
						type: "optimistic_truncate_from_message",
						messageId: msg.messageId,
					});
				}
			} else if (msg.type === "queue_remove") {
				dispatch({
					type: "optimistic_queue_remove",
					kind: msg.kind,
					text: msg.text,
					index: msg.index,
				});
			}
			if (msg.type === "question_answer" && msg.global) {
				dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
			} else if (msg.type === "question_answer") {
				dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
				answeredQuestionsRef.current.add(msg.id);
				if (answeredQuestionsRef.current.size > 64) {
					const oldest = answeredQuestionsRef.current.values().next().value;
					if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
				}
				if (msg.owner) {
					if (chatApi.current.chat.question?.id === msg.id) {
						dispatch({ type: "question", question: null });
					}
					const cur = chatApi.current.chat.remoteQuestion;
					if (cur && cur.id === msg.id && cur.owner === msg.owner)
						dispatch({ type: "remote_question", question: null });
				} else {
					questionSourceRef.current = "live";
					dispatch({ type: "question", question: null });
				}
			}
			return true;
		}
		return false;
	}, []);

	const syncPendingQuestion = useCallback((p: UiPendingQuestion | null | undefined, activeConversationId: string) => {
		const decision = resolvePendingQuestion({
			current: chatApi.current.chat.question,
			source: questionSourceRef.current,
			snapshot: p,
			answered: answeredQuestionsRef.current,
			activeConversationId,
			pendingDelivery: hasUnconfirmedAnswer,
		});
		if (!decision.changed) return;
		questionSourceRef.current = decision.source;
		dispatch({ type: "question", question: decision.question });
	}, []);

	setAppSend(send);

	const connect = useCallback((options?: { silentSwitch?: boolean }) => {
		if (!aliveRef.current) return;
		const isExplicitSwitchCode = (ev?: CloseEvent): boolean => {
			const code = typeof ev?.code === "number" ? ev.code : 0;
			return code === 4100 || code === 4101;
		};
		const isTransportSwitchWindow = (): boolean => {
			if (typeof window !== "undefined") {
				const until = Number((window as { __piTransportSwitchingUntil?: number }).__piTransportSwitchingUntil || 0);
				if (Number.isFinite(until) && until > Date.now()) return true;
			}
			return false;
		};
		const clearSilentSwitchTimer = () => {
			if (silentSwitchTimerRef.current) {
				clearTimeout(silentSwitchTimerRef.current);
				silentSwitchTimerRef.current = null;
			}
		};
		// 统一处理连接状态变更：静默切流期间保留 UI 态与遥测缓存；常规断线清空宿主指标与外部 loading 缓存（保持 reducer 纯函数）
		const setConnStatus = (status: "connecting" | "open" | "closed", silentSwitch = false) => {
			if (silentSwitch) {
				dispatch({ type: "status", status, silentSwitch: true });
				return;
			}
			const prevStatus = chatApi.current.chat.status;
			const shouldMarkDisconnected = status === "closed" || (status === "connecting" && prevStatus !== "closed");
			dispatch({ type: "status", status });
			if (status === "closed") resetHostTelemetry({ clearMetrics: true, clearLatency: true });
			else if (status !== "open") resetHostTelemetry({ clearLatency: true });
			if (shouldMarkDisconnected) {
				resetLoadingTurnDiffs();
				resetLoadingCompactedHistory();
				resetLoadingToolInfo();
				resetLoadingToolPrompts();
				abortPendingRemoteSsh();
			}
		};
		const silent = options?.silentSwitch === true && silentSwitchRef.current;
		if (!silent) {
			silentSwitchRef.current = false;
			clearSilentSwitchTimer();
		}
		setConnStatus("connecting", silent);
		const targetUrl = wsUrl();
		const preWin = window as unknown as {
			__piPreWs?: { url: string; ws: WebSocket; open: boolean; closed: boolean; msgs: MessageEvent[] };
		};
		const pre = preWin.__piPreWs;
		if (pre) delete preWin.__piPreWs;
		let ws: WebSocket;
		let preOpened = false;
		let preMsgs: MessageEvent[] = [];
		if (pre && !pre.closed && pre.url === targetUrl && pre.ws.readyState <= WebSocket.OPEN) {
			ws = pre.ws;
			preOpened = pre.open || pre.ws.readyState === WebSocket.OPEN;
			preMsgs = pre.msgs;
		} else {
			if (pre && pre.ws.readyState <= WebSocket.OPEN) {
				try {
					pre.ws.close();
				} catch {}
			}
			ws = new WebSocket(targetUrl);
		}
		wsRef.current = ws;
		let helloSentAt = 0;
		// 稳定包装：connect 依赖保持 []，语言切换只更新 tRef，不触发 WS 重连。
		const liveT = (...args: Parameters<typeof t>) => tRef.current(...args);

		ws.onopen = () => {
			if (wsRef.current !== ws) return;
			silentSwitchRef.current = false;
			silentSwitchAttemptsRef.current = 0;
			clearSilentSwitchTimer();
			setConnStatus("open", false);
			lastBeatRef.current = Date.now();
			helloSentAt = performance.now();
			const cid = getClientId();
			const resumeCid = getResumeClientId() && getResumeClientId() !== cid ? getResumeClientId() : undefined;
			const viewportWidth = typeof window !== "undefined" ? Math.round(window.innerWidth) : undefined;
			ws.send(
				JSON.stringify({
					type: "hello",
					clientId: cid,
					...(resumeCid ? { resumeClientId: resumeCid } : {}),
					locale: readUiLocale(),
					...(viewportWidth ? { viewportWidth } : {}),
				} satisfies ClientMessage),
			);
		};

		ws.onmessage = (ev) => {
			if (wsRef.current !== ws) return;
			lastBeatRef.current = Date.now();
			let msg: ServerMessage;
			try {
				msg = JSON.parse(ev.data as string) as ServerMessage;
			} catch (err) {
				debugLogThrottled("ws_message_parse", "[use-chat] WebSocket message parse failed", err);
				return;
			}
			const activeTransition = chatApi.current.chat.transition;
			const curState = chatApi.current.chat.state;
			// 切换对话/会话期间直接丢弃旧会话的在途快照与流式增量，避免继续占用主线程渲染
			if (shouldDropMessageDuringTransition(activeTransition, msg, curState)) {
				return;
			}
			const streamCid = sessionStreamConversationId(msg);
			const activeId = chatApi.current.chat.activeConversationId || chatApi.current.chat.state?.conversationId;
			if (streamCid && activeId && streamCid !== activeId) return;
			dispatchServerMessage(msg, {
				dispatch,
				send,
				chatApi,
				retryRef,
				wsRef,
				ws,
				pendingCwdRef,
				bridgeRef,
				helloSentAt,
				serverRunIdRef,
				answeredQuestionsRef,
				lastDeltaSeqRef,
				viewSeqRef,
				appliedViewSeqRef,
				questionSourceRef,
				noticeId,
				syncPendingQuestion,
				scheduleResync,
				noteDeltaSeq,
				t: liveT,
			});
		};

		ws.onclose = (ev) => {
			if (wsRef.current !== ws) return;
			wsRef.current = null;
			bridgeRef.current.clear();
			if (!aliveRef.current) return;
			// 中转↔P2P 热切：4100/4101 明确切流码允许有界连续静默切换（最多 3 次防死循环），
			// 非标准关闭码仅在首次且处于切流窗口期内兜底静默，避免快速二次切流误闪红灯或普通断网久等
			const explicitSwitch = isExplicitSwitchCode(ev);
			const canSilentSwitch = explicitSwitch
				? silentSwitchAttemptsRef.current < 3
				: isTransportSwitchWindow() && !silentSwitchRef.current;
			if (canSilentSwitch) {
				silentSwitchRef.current = true;
				silentSwitchAttemptsRef.current += 1;
				clearSilentSwitchTimer();
				setConnStatus("connecting", true);
				silentSwitchTimerRef.current = setTimeout(() => {
					silentSwitchTimerRef.current = null;
					if (!aliveRef.current || !silentSwitchRef.current) return;
					silentSwitchRef.current = false;
					silentSwitchAttemptsRef.current = 0;
					const current = wsRef.current;
					if (!current || current.readyState === WS_CLOSED || current.readyState === WS_CLOSING) {
						setConnStatus("closed", false);
						if (!timerRef.current) {
							timerRef.current = setTimeout(() => {
								timerRef.current = null;
								connect();
							}, 1000);
						}
					} else {
						setConnStatus("connecting", false);
					}
				}, 3500);
				if (timerRef.current) {
					clearTimeout(timerRef.current);
					timerRef.current = null;
				}
				timerRef.current = setTimeout(() => {
					timerRef.current = null;
					connect({ silentSwitch: true });
				}, 20);
				return;
			}
			silentSwitchRef.current = false;
			silentSwitchAttemptsRef.current = 0;
			clearSilentSwitchTimer();
			setConnStatus("closed", false);
			const delay = Math.min(1000 * 2 ** retryRef.current, 10_000);
			retryRef.current += 1;
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				connect();
			}, delay);
		};

		ws.onerror = (ev) => {
			debugLogThrottled("ws_error", "[use-chat] WebSocket error", ev);
		};

		if (preOpened && ws.readyState === WebSocket.OPEN) {
			ws.onopen?.(new Event("open"));
			for (const ev of preMsgs) {
				ws.onmessage?.(ev);
			}
		}
	}, []);

	useEffect(() => {
		const onLocale = (ev: Event) => {
			const locale = (ev as CustomEvent<string>).detail ?? readUiLocale();
			if (locale) send({ type: "set_locale", locale });
		};
		window.addEventListener(UI_LOCALE_EVENT, onLocale);
		return () => window.removeEventListener(UI_LOCALE_EVENT, onLocale);
	}, [send]);

	useEffect(() => {
		const onStorage = (e: StorageEvent) => {
			const cwd = chat.state?.cwd;
			if (!cwd || !e.key) return;
			if (e.key === sessionsStorageKey(cwd, chat.engine)) {
				dispatch({ type: "sync_cached_sessions", sessions: readCachedSessions(cwd, chat.engine) });
			}
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [chat.state?.cwd, chat.engine]);

	useEffect(() => {
		aliveRef.current = true;
		connect();
		const watchdog = setInterval(() => {
			if (!aliveRef.current) return;
			const ws = wsRef.current;
			if (isWsOpen(ws) && Date.now() - lastBeatRef.current > 30_000) {
				ws.close();
			}
		}, 5_000);

		const onWake = () => {
			if (!aliveRef.current) return;
			if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
			const ws = wsRef.current;
			if (!ws || ws.readyState === WS_CLOSED || ws.readyState === WS_CLOSING) {
				if (timerRef.current) {
					clearTimeout(timerRef.current);
					timerRef.current = null;
				}
				connect();
				return;
			}
			if (isWsOpen(ws)) {
				if (Date.now() - lastBeatRef.current > 15_000 || !chatApi.current.chat.state) {
					ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
				}
			}
		};
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", onWake);
		}
		if (typeof window !== "undefined") {
			window.addEventListener("pageshow", onWake);
			window.addEventListener("online", onWake);
		}

		return () => {
			aliveRef.current = false;
			silentSwitchRef.current = false;
			clearInterval(watchdog);
			if (silentSwitchTimerRef.current) {
				clearTimeout(silentSwitchTimerRef.current);
				silentSwitchTimerRef.current = null;
			}
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			if (resyncTimerRef.current) {
				clearTimeout(resyncTimerRef.current);
				resyncTimerRef.current = null;
			}
			if (typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", onWake);
			}
			if (typeof window !== "undefined") {
				window.removeEventListener("pageshow", onWake);
				window.removeEventListener("online", onWake);
			}
			wsRef.current?.close();
			wsRef.current = null;
			bridgeRef.current.clear();
			// 组件卸载时同步清空模块级遥测快照，避免重新挂载前短暂展示上一实例残留指标
			resetHostTelemetry({ clearMetrics: true, clearLatency: true });
		};
	}, [connect]);

	useEffect(() => {
		const cwd = chat.state?.cwd;
		if (!cwd) return;
		if (!restoreRef.current) {
			restoreRef.current = true;
			const remembered = readLastCwd();
			if (remembered && remembered !== cwd) {
				send({ type: "set_cwd", path: remembered });
				return;
			}
		}
		if (lastCwdRef.current !== cwd) {
			lastCwdRef.current = cwd;
			writeLastCwd(cwd);
			if (cwd && cwd !== "@root" && cwd !== "machine-root") {
				const cached = readCachedProjects();
				const normTarget = normalizeSessionPathKey(cwd);
				const next = [
					{ path: cwd, lastUsed: 0 },
					...cached.filter((p) => normalizeSessionPathKey(p.path) !== normTarget),
				];
				writeCachedProjects(next);
			}
		}
	}, [chat.state?.cwd, send]);

	useEffect(() => {
		setAppGlobals({
			ready: chat.ready,
			status: chat.status,
			cwd: chat.state?.cwd ?? "",
			workspaceRoots: chat.state?.workspaceRoots ?? [],
			homeDir: chat.state?.homeDir ?? "",
			desktopDir: chat.state?.desktopDir ?? "",
			chatUploadMaxMb: chat.settings?.chatUploadMaxMb ?? 20,
			workspaceUploadMaxMb: chat.settings?.workspaceUploadMaxMb ?? 2048,
			folderUploadMaxMb: chat.settings?.folderUploadMaxMb ?? 32,
			hiddenEngines: chat.settings?.hiddenEngines ?? defaultHiddenEngines(),
			...(chat.state?.engineCapabilities ? { engineCapabilities: chat.state.engineCapabilities } : {}),
		});
	}, [
		chat.ready,
		chat.status,
		chat.state?.cwd,
		chat.state?.workspaceRoots,
		chat.state?.homeDir,
		chat.state?.desktopDir,
		chat.settings?.chatUploadMaxMb,
		chat.settings?.workspaceUploadMaxMb,
		chat.settings?.folderUploadMaxMb,
		chat.settings?.hiddenEngines,
		chat.state?.engineCapabilities,
	]);

	const dismissNotice = useCallback((id: number) => dispatch({ type: "dismiss_notice", id }), []);

	const terminalCreate = useCallback(
		(meta: TerminalMeta) => {
			const current = chatApi.current.chat;
			if (
				!current.ready ||
				current.terminals.some(
					(t) =>
						t.id === meta.id &&
						(t.ownerKind ?? "client") === (meta.ownerKind ?? "client") &&
						((meta.ownerKind ?? "client") === "client" || t.conversationId === meta.conversationId),
				)
			)
				return;
			const ownerKind = meta.ownerKind ?? "client";
			const route = {
				terminalId: meta.id,
				conversationId: meta.conversationId,
				ownerKind,
				cols: meta.cols,
				rows: meta.rows,
			};
			const sent = meta.command
				? send({ type: "run_command", ...route, command: meta.command })
				: send({
						type: "terminal_create",
						...route,
						ownerKind: "client",
						title: meta.title,
						cwd: meta.cwd,
						agentBash: meta.agentBash,
						nativeCli: meta.nativeCli,
						locale: readUiLocale(),
					});
			if (sent) dispatch({ type: "terminal_add", meta: { ...meta, ownerKind } });
		},
		[send],
	);
	const terminalClose = useCallback(
		(id: string, ownerKind: TerminalOwnerKind = "client", conversationId?: string) =>
			dispatch({ type: "terminal_remove", id, ownerKind, conversationId }),
		[],
	);
	const terminalRestart = useCallback(
		(id: string, ownerKind: TerminalOwnerKind = "client", conversationId?: string) =>
			dispatch({ type: "terminal_restart", terminalId: id, ownerKind, conversationId }),
		[],
	);

	const terminalSelect = useCallback((id: string) => dispatch({ type: "terminal_active", id }), []);
	const terminalRegister = useCallback(
		(conversationId: string, id: string, writer: TerminalWriter, ownerKind: TerminalOwnerKind = "client") =>
			bridgeRef.current.register(conversationId, id, writer, ownerKind),
		[],
	);

	useLayoutEffect(() => {
		syncMessagesFromState(chat.state);
	}, [chat.state]);

	// 固定 terminal 动作集合引用，避免下游 useCallback/useMemo（如 createShell → chatActions）逐帧失效
	const terminal = useMemo(
		() => ({
			create: terminalCreate,
			close: terminalClose,
			register: terminalRegister,
			restart: terminalRestart,
			select: terminalSelect,
		}),
		[terminalCreate, terminalClose, terminalRegister, terminalRestart, terminalSelect],
	);

	const chatApi = useRef({
		chat,
		send,
		pushNotice,
		dismissNotice,
		terminal,
	});
	chatApi.current = {
		chat,
		send,
		pushNotice,
		dismissNotice,
		terminal,
	};
	return chatApi.current;
}

export { reducer as _chatReducerForTest };
