import type { Dispatch, MutableRefObject } from "react";
import type { MessageKey } from "../i18n/catalog";
import type { QuestionSource } from "../pending-question";
import type { PendingCwd } from "../pending-workspace";
import type { makeTerminalBridge } from "../terminal-bridge";
import type { ClientMessage, ServerMessage, UiPendingQuestion } from "../types";
import type { Action, ChatState } from "./chat-types";

const WS_OPEN = typeof WebSocket !== "undefined" && WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
export const isWsOpen = (ws?: WebSocket | null): ws is WebSocket => Boolean(ws && ws.readyState === WS_OPEN);

export interface WsDispatchContext {
	dispatch: Dispatch<Action>;
	send: (msg: ClientMessage) => boolean;
	chatApi: MutableRefObject<{ chat: ChatState; [k: string]: unknown }>;
	retryRef: MutableRefObject<number>;
	wsRef: MutableRefObject<WebSocket | null>;
	ws: WebSocket;
	pendingCwdRef: MutableRefObject<PendingCwd | null>;
	bridgeRef: MutableRefObject<ReturnType<typeof makeTerminalBridge>>;
	helloSentAt: number;
	serverRunIdRef: MutableRefObject<string | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	lastDeltaSeqRef: MutableRefObject<Map<string, number>>;
	viewSeqRef?: MutableRefObject<number>;
	appliedViewSeqRef?: MutableRefObject<number | undefined>;
	questionSourceRef: MutableRefObject<QuestionSource>;
	noticeId: MutableRefObject<number>;
	syncPendingQuestion: (p: UiPendingQuestion | null | undefined, activeConversationId: string) => void;
	scheduleResync: () => void;
	noteDeltaSeq: (conversationId: string, seq: number) => void;
	t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

export type WsMessageHandler = (msg: ServerMessage, ctx: WsDispatchContext) => void;
