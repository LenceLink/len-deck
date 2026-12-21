import { setAppGlobals } from "../app-globals";
import { recordUserPrompt } from "../conversation-order";
import { earlierPageNeedsResync } from "../history-window";
import { getHostTelemetrySnapshot, updateHostTelemetry } from "../host-telemetry-store";
import { clearLiveTools, pruneLiveTools, pushToolDelta, pushToolStatus } from "../live-tool-store";
import { pushMessageDelta } from "../messages-store";
import { resolveNewChatResult } from "../new-chat-request";
import { settleIntent } from "../pending-workspace";
import { resendUnconfirmedAnswers, resetUnconfirmedAnswers } from "../question-answer-relay";
import { syncUnreadFromServer } from "../unread-conversations";
import { syncServerClock } from "../server-clock";
import { isMobileRuntime } from "../mobile-runtime";
import type { ClientMessage, ServerMessage } from "../types";
import { adoptClientId } from "./chat-storage";
import { isWsOpen, type WsMessageHandler } from "./ws-dispatch-types";

type MsgOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

export const sessionWsHandlers: Record<string, WsMessageHandler> = {
	ready: (raw, ctx) => {
		const msg = raw as MsgOf<"ready">;
		const { dispatch, chatApi, retryRef, bridgeRef, helloSentAt, serverRunIdRef, answeredQuestionsRef, ws } = ctx;
		retryRef.current = 0;
		adoptClientId((msg as { clientId?: string }).clientId);
		const mine = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "";
		const autoReload = chatApi.current.chat.settings?.autoReload ?? true;
		if (!isMobileRuntime() && autoReload && msg.buildId && mine && msg.buildId !== mine) {
			const key = `pi-web-ui-reloaded-${msg.buildId}`;
			try {
				if (!sessionStorage.getItem(key)) {
					sessionStorage.setItem(key, "1");
					location.reload();
					return;
				}
			} catch {
				// Sandboxed device portals can deny storage. Finish the current handshake.
			}
		}
		const prevEngine = chatApi.current.chat.engine;
		if (prevEngine && msg.engine && prevEngine !== msg.engine) {
			bridgeRef.current.clear();
		}
		setAppGlobals({
			engine: msg.engine ?? "pi",
			managed: !!msg.managed,
			tabs: msg.tabs,
			appVersion: msg.appVersion,
			serverVersion: msg.serverVersion,
			service: msg.service,
			...(msg.engineCapabilities ? { engineCapabilities: msg.engineCapabilities } : {}),
			...(msg.engines ? { engines: msg.engines } : {}),
		});
		const initialLatencyMs = helloSentAt > 0 ? Math.max(0, Math.round(performance.now() - helloSentAt)) : null;
		syncServerClock(msg.serverNow, initialLatencyMs);
		dispatch({
			type: "ready",
			serverVersion: msg.serverVersion,
			protocolVersion: msg.protocolVersion,
			engine: msg.engine,
			appVersion: msg.appVersion,
			managed: msg.managed,
			tabs: msg.tabs,
			service: msg.service,
			latencyMs: initialLatencyMs,
			engines: msg.engines,
		});
		// 与原 reducer 语义一致：仅在握手拿到有效延迟且当前尚无延迟时写入
		if (typeof initialLatencyMs === "number" && getHostTelemetrySnapshot().latencyMs == null) {
			updateHostTelemetry({ latencyMs: initialLatencyMs });
		}
		const runChanged = msg.runId !== undefined && msg.runId !== serverRunIdRef.current;
		if (runChanged || msg.runId === undefined) {
			serverRunIdRef.current = msg.runId ?? null;
			answeredQuestionsRef.current.clear();
			resetUnconfirmedAnswers();
			dispatch({ type: "question", question: null });
		} else {
			dispatch({ type: "question", question: null });
			resendUnconfirmedAnswers();
		}
		ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_files" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_models" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "list_commands" } satisfies ClientMessage));
		ws.send(JSON.stringify({ type: "get_commands" } satisfies ClientMessage));
		if (!msg.managed) {
			ws.send(JSON.stringify({ type: "check_update" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "check_updates_all" } satisfies ClientMessage));
		}
	},

	snapshot: (raw, ctx) => {
		const msg = raw as MsgOf<"snapshot">;
		const prevState = ctx.chatApi.current.chat.state;
		const prevConvId = prevState?.conversationId;
		const prevSharedOwner = prevState?.sharedConversation?.owner ?? "";
		ctx.lastDeltaSeqRef.current = new Map();
		ctx.pendingCwdRef.current = settleIntent(ctx.pendingCwdRef.current, {
			kind: "snapshot",
			cwd: msg.state.cwd,
		});
		ctx.dispatch({ type: "snapshot", state: msg.state, engineChrome: msg.engineChrome });
		// 切会话或切换共享会话所有者时清空旧会话残留的实时工具输出与状态，再按新会话消息做裁剪
		const nextSharedOwner = msg.state.sharedConversation?.owner ?? "";
		if ((prevConvId && prevConvId !== msg.state.conversationId) || prevSharedOwner !== nextSharedOwner) {
			clearLiveTools();
		}
		pruneLiveTools(msg.state);
		ctx.syncPendingQuestion(msg.state.pendingQuestion, msg.state.conversationId);
	},

	snapshot_delta: (raw, ctx) => {
		const msg = raw as MsgOf<"snapshot_delta">;
		const cur = ctx.chatApi.current.chat.state;
		// 全局会话模型：旧视图（较小 viewSeq）的增量帧直接丢弃，避免触发无谓 resync
		const curViewSeq = typeof cur?.viewSeq === "number" ? cur.viewSeq : undefined;
		const nextViewSeq = typeof msg.state?.viewSeq === "number" ? msg.state.viewSeq : undefined;
		if (curViewSeq !== undefined && nextViewSeq !== undefined && nextViewSeq < curViewSeq) return;
		const curSharedOwner = cur?.sharedConversation?.owner ?? "";
		const nextSharedOwner = msg.state.sharedConversation?.owner ?? "";
		if (!cur) {
			const activeWs = ctx.wsRef.current;
			if (isWsOpen(activeWs)) {
				activeWs.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
			}
			// 尚无基线快照时严禁执行后续 pruneLiveTools / syncPendingQuestion 副作用
			return;
		}
		if (cur.conversationId !== msg.conversationId || cur.rev !== msg.baseRev || curSharedOwner !== nextSharedOwner) {
			ctx.scheduleResync();
			// 任意失配帧都等待 resync 拿到全量快照，立即返回避免提前裁剪 liveTools 或覆盖 pendingQuestion
			return;
		}
		const activeId = ctx.chatApi.current.chat.activeConversationId || cur?.conversationId;
		if (activeId && msg.conversationId !== activeId) {
			return;
		}
		ctx.dispatch({ type: "snapshot_delta", msg });
		if (msg.appended.length > 0) {
			pruneLiveTools({ messages: msg.appended });
		}
		ctx.syncPendingQuestion(msg.state.pendingQuestion, activeId || msg.conversationId);
	},

	earlier_messages: (raw, ctx) => {
		const msg = raw as MsgOf<"earlier_messages">;
		const ui = ctx.chatApi.current.chat.state;
		if (ui?.conversationId !== msg.conversationId) return;
		if (earlierPageNeedsResync(ui, msg)) {
			ctx.scheduleResync();
			return;
		}
		ctx.dispatch({ type: "earlier_messages", msg });
	},

	tool_delta: (raw, ctx) => {
		const msg = raw as MsgOf<"tool_delta">;
		const activeId = ctx.chatApi.current.chat.activeConversationId || ctx.chatApi.current.chat.state?.conversationId;
		if (activeId && msg.conversationId && msg.conversationId !== activeId) {
			return;
		}
		ctx.noteDeltaSeq(msg.conversationId, msg.seq);
		pushToolDelta(msg.toolCallId, msg.toolName, msg.delta, msg.mode);
	},

	tool_status: (raw, ctx) => {
		const msg = raw as MsgOf<"tool_status">;
		const activeId = ctx.chatApi.current.chat.activeConversationId || ctx.chatApi.current.chat.state?.conversationId;
		if (activeId && msg.conversationId && msg.conversationId !== activeId) {
			return;
		}
		pushToolStatus(msg);
	},

	message_delta: (raw, ctx) => {
		const msg = raw as MsgOf<"message_delta">;
		ctx.noteDeltaSeq(msg.conversationId, msg.seq);
		pushMessageDelta(msg);
	},

	subagent_handoff: () => {},

	notice: (raw, ctx) => {
		const msg = raw as MsgOf<"notice">;
		const id = ++ctx.noticeId.current;
		if (msg.level === "error" || msg.level === "warning") {
			ctx.dispatch({ type: "transition_clear" });
		}
		ctx.dispatch({
			type: "notice",
			notice: { id, level: msg.level, text: msg.text, textEn: msg.textEn },
			fromServer: true,
		});
	},

	prompt_queued: (raw, ctx) => {
		const msg = raw as MsgOf<"prompt_queued">;
		ctx.dispatch({ type: "prompt_queued", conversationId: msg.conversationId, text: msg.text });
	},

	prompt_rejected: (raw, ctx) => {
		const msg = raw as MsgOf<"prompt_rejected">;
		ctx.dispatch({
			type: "prompt_rejected",
			conversationId: msg.conversationId || undefined,
			clientTurnId: msg.clientTurnId,
			text: msg.text,
		});
	},

	transition_progress: (raw, ctx) => {
		const msg = raw as MsgOf<"transition_progress">;
		ctx.pendingCwdRef.current = settleIntent(ctx.pendingCwdRef.current, {
			kind: "transition",
			transitionKind: msg.kind,
			phase: msg.phase,
			target: msg.target,
		});
		ctx.dispatch({ type: "transition_progress", msg });
	},

	engines_status: (raw, ctx) => {
		const msg = raw as MsgOf<"engines_status">;
		setAppGlobals({ engines: msg.engines });
		ctx.dispatch({ type: "engines_status", engines: msg.engines });
	},

	sessions: (raw, ctx) => {
		const msg = raw as MsgOf<"sessions">;
		ctx.dispatch({ type: "sessions", sessions: msg.sessions, cwd: msg.cwd, hasMore: msg.hasMore, total: msg.total });
	},

	unread_state: (raw) => {
		const msg = raw as MsgOf<"unread_state">;
		syncUnreadFromServer(msg.unreadKeys);
	},

	native_cli_prompt_submitted: (raw, ctx) => {
		const msg = raw as MsgOf<"native_cli_prompt_submitted">;
		const current = ctx.chatApi.current.chat;
		const conversation = current.conversations.find(
			(c) => c.id === msg.conversationId || c.sessionId === msg.sessionId,
		);
		if (conversation) {
			recordUserPrompt(
				{
					engine: current.engine,
					cwd: conversation.cwd,
					conversationId: conversation.id,
					sessionId: msg.sessionId,
					sessionFile: conversation.sessionFile,
				},
				current.conversations,
				msg.eventId,
			);
		}
	},

	conversations: (raw, ctx) => {
		const msg = raw as MsgOf<"conversations">;
		ctx.dispatch({
			type: "conversations",
			conversations: msg.conversations,
			activeId: msg.activeId,
			elsewhere: msg.elsewhere,
		});
	},

	projects: (raw, ctx) => {
		const msg = raw as MsgOf<"projects">;
		ctx.dispatch({ type: "projects", projects: msg.projects });
	},

	new_chat_result: (raw) => {
		resolveNewChatResult(raw as MsgOf<"new_chat_result">);
	},
};
