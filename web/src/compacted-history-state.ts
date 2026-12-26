/// <reference lib="dom" />

import { useSyncExternalStore } from "react";
import { appSend } from "./app-globals";
import type { ServerMessage, UiMessage } from "./types";

type CompactedMessagesPayload = Extract<ServerMessage, { type: "compacted_messages_result" }>;

type CompactedHistoryStatus = "idle" | "loading" | "ready" | "error";

interface CompactedHistoryState {
	status: CompactedHistoryStatus;
	messages: UiMessage[];
	error?: string;
}

const IDLE_STATE: CompactedHistoryState = Object.freeze({
	status: "idle",
	messages: [],
});

const cache = new Map<string, CompactedHistoryState>();
const listeners = new Set<() => void>();

const MAX_COMPACTED_CACHE = 16;

function pruneCache(): void {
	while (cache.size > MAX_COMPACTED_CACHE) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

function notify(): void {
	for (const l of listeners) l();
}

export function fetchCompactedHistory(compactionMessageId: string, conversationId?: string): void {
	const id = (compactionMessageId ?? "").trim();
	if (!id) return;

	const existing = cache.get(id);
	if (existing && (existing.status === "loading" || existing.status === "ready")) {
		return;
	}

	cache.set(id, {
		status: "loading",
		messages: existing?.messages ?? [],
	});
	pruneCache();
	notify();

	const sent = appSend({
		type: "get_compacted_messages",
		compactionMessageId: id,
		conversationId,
	});
	if (!sent) {
		// 连接不可用时直接置 error，避免面板永久停在 loading
		cache.set(id, {
			status: "error",
			messages: existing?.messages ?? [],
			error: "WebSocket connection unavailable",
		});
		notify();
	}
}

/** 断线/重连时把仍在 loading 的条目清回未加载态，下次展开可重新拉取。 */
export function resetLoadingCompactedHistory(): void {
	let changed = false;
	for (const [id, entry] of cache) {
		if (entry.status !== "loading") continue;
		cache.set(id, { status: "idle", messages: entry.messages });
		changed = true;
	}
	if (changed) notify();
}

export function receiveCompactedMessages(payload: CompactedMessagesPayload): void {
	const id = payload.compactionMessageId;
	if (!id) return;

	if (payload.error) {
		cache.set(id, {
			status: "error",
			messages: [],
			error: payload.error,
		});
	} else {
		cache.set(id, {
			status: "ready",
			messages: payload.messages ?? [],
		});
	}
	pruneCache();
	notify();
}

function getCompactedHistoryState(compactionMessageId: string): CompactedHistoryState {
	const hit = cache.get(compactionMessageId);
	if (!hit) return IDLE_STATE;
	cache.delete(compactionMessageId);
	cache.set(compactionMessageId, hit);
	return hit;
}

function subscribeCompactedHistory(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function useCompactedHistory(compactionMessageId: string): CompactedHistoryState {
	return useSyncExternalStore(
		subscribeCompactedHistory,
		() => getCompactedHistoryState(compactionMessageId),
		() => IDLE_STATE,
	);
}
