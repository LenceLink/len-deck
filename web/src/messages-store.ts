import { useSyncExternalStore } from "react";
import { applyMessageDelta, type MessageDeltaMsg } from "./message-delta";
import type { UiMessage, UiState } from "./types";

export interface LiveMessagesSnapshot {
	conversationId: string;
	messages: UiMessage[];
	streamingMessage: UiMessage | null;
	tokens: UiState["stats"]["tokens"] | null;
}

const EMPTY_MESSAGES: UiMessage[] = [];

const EMPTY_SNAPSHOT: LiveMessagesSnapshot = {
	conversationId: "",
	messages: EMPTY_MESSAGES,
	streamingMessage: null,
	tokens: null,
};

let snapshot: LiveMessagesSnapshot = EMPTY_SNAPSHOT;
// 记录上一次从主状态同步的权威引用，避免本地乐观状态更新触发 syncMessagesFromState 时回退已到达的 message_delta
let lastSyncedConvId = "";
let lastSyncedStreaming: UiMessage | null = null;
let lastSyncedTokens: UiState["stats"]["tokens"] | null = null;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) {
		listener();
	}
}

export function subscribeLiveMessages(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getLiveMessagesSnapshot(): LiveMessagesSnapshot {
	return snapshot;
}

/**
 * 从主状态树同步当前会话的 messages / streamingMessage / tokens 到局部订阅存储。
 * 在 snapshot、snapshot_delta、earlier_messages、optimistic_prompt_echo 等结构性更新后调用。
 */
export function syncMessagesFromState(state: UiState | null): void {
	if (!state) {
		lastSyncedConvId = "";
		lastSyncedStreaming = null;
		lastSyncedTokens = null;
		if (snapshot === EMPTY_SNAPSHOT) return;
		snapshot = EMPTY_SNAPSHOT;
		emit();
		return;
	}
	const stateStreaming = state.streamingMessage ?? null;
	const stateTokens = state.stats?.tokens ?? null;
	const sameConv = snapshot.conversationId === state.conversationId && lastSyncedConvId === state.conversationId;
	// 同一会话内若主状态中的 streamingMessage/tokens 引用未变，说明只是本地 UI 字段变更（如乐观排队），保留局部流式进度；
	// 但若回合已结束（!state.isStreaming）或局部残留的 streamingMessage 已落盘到 state.messages，则必须清空，防止正文重复渲染。
	const localStreamingSettled =
		!stateStreaming &&
		Boolean(snapshot.streamingMessage) &&
		(!state.isStreaming || state.messages.some((m) => m.id === snapshot.streamingMessage?.id));
	const nextStreaming =
		sameConv && stateStreaming === lastSyncedStreaming && !localStreamingSettled
			? snapshot.streamingMessage
			: stateStreaming;
	const nextTokens = sameConv && stateTokens === lastSyncedTokens ? snapshot.tokens : stateTokens;
	lastSyncedConvId = state.conversationId;
	lastSyncedStreaming = stateStreaming;
	lastSyncedTokens = stateTokens;
	if (
		snapshot.conversationId === state.conversationId &&
		snapshot.messages === state.messages &&
		snapshot.streamingMessage === nextStreaming &&
		snapshot.tokens === nextTokens
	) {
		return;
	}
	snapshot = {
		conversationId: state.conversationId,
		messages: state.messages,
		streamingMessage: nextStreaming,
		tokens: nextTokens,
	};
	emit();
}

/**
 * 接收流式 message_delta 并仅更新局部订阅存储中的 streamingMessage / tokens，
 * 避免流式输出期间触发 App 顶层状态树重渲染。
 */
export function pushMessageDelta(msg: MessageDeltaMsg): void {
	if (!snapshot.conversationId || msg.conversationId !== snapshot.conversationId) {
		return;
	}
	// 迟到的 message_delta 不得为已落盘的消息重新创建 streamingMessage，避免与 messages 末尾重复展示
	if (snapshot.messages.some((m) => m.id === msg.messageId)) {
		return;
	}
	const prevStreaming = snapshot.streamingMessage;
	const prevTokens = snapshot.tokens ?? {};
	const next = applyMessageDelta(
		{
			streamingMessage: prevStreaming as Parameters<typeof applyMessageDelta>[0]["streamingMessage"],
			stats: { tokens: prevTokens },
		},
		msg,
	);
	const nextStreaming = (next.streamingMessage as UiMessage | null | undefined) ?? null;
	const nextTokens = next.stats.tokens as UiState["stats"]["tokens"];
	if (nextStreaming === prevStreaming && nextTokens === prevTokens) {
		return;
	}
	snapshot = {
		...snapshot,
		streamingMessage: nextStreaming,
		tokens: nextTokens,
	};
	emit();
}

export function useLiveMessages(conversationId: string, fallback: UiMessage[], enabled = true): UiMessage[] {
	return useSyncExternalStore(
		subscribeLiveMessages,
		() => {
			if (!enabled) return fallback;
			if (snapshot.conversationId === conversationId) return snapshot.messages;
			return fallback;
		},
		() => fallback,
	);
}

export function useLiveStreamingMessage(
	conversationId: string,
	fallback: UiMessage | null,
	enabled = true,
): UiMessage | null {
	return useSyncExternalStore(
		subscribeLiveMessages,
		() => {
			if (!enabled) return fallback;
			if (snapshot.conversationId === conversationId) return snapshot.streamingMessage;
			return fallback;
		},
		() => fallback,
	);
}

export function useHasMessages(conversationId: string, fallbackHasMessages: boolean): boolean {
	return useSyncExternalStore(
		subscribeLiveMessages,
		() => {
			if (snapshot.conversationId === conversationId) {
				return snapshot.messages.length > 0 || Boolean(snapshot.streamingMessage);
			}
			return fallbackHasMessages;
		},
		() => fallbackHasMessages,
	);
}
