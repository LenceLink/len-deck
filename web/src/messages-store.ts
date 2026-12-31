import { useSyncExternalStore } from "react";
import { applyMessageDelta, type MessageDeltaMsg } from "./message-delta";
import type { UiMessage, UiState } from "./types";

export interface LiveMessagesSnapshot {
	conversationId: string;
	messages: UiMessage[];
	streamingMessage: UiMessage | null;
	tokens: UiState["stats"]["tokens"] | null;
}

/** 低频流式存在态投影：仅在有无可见流式消息、ID 或角色切换时引用变化，正文吐字期间恒等。 */
export interface LiveStreamingPresence {
	hasRaw: boolean;
	hasVisible: boolean;
	id: string | null;
	role: UiMessage["role"] | null;
}

const EMPTY_MESSAGES: UiMessage[] = [];
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

const EMPTY_SNAPSHOT: LiveMessagesSnapshot = {
	conversationId: "",
	messages: EMPTY_MESSAGES,
	streamingMessage: null,
	tokens: null,
};

const EMPTY_PRESENCE: LiveStreamingPresence = Object.freeze({
	hasRaw: false,
	hasVisible: false,
	id: null,
	role: null,
});

/** 后台标签页 RAF 被浏览器节流/暂停时的最大兜底刷新间隔（ms） */
const BACKGROUND_FLUSH_TIMEOUT_MS = 80;

let snapshot: LiveMessagesSnapshot = EMPTY_SNAPSHOT;
let committedIdSet: ReadonlySet<string> = EMPTY_ID_SET;
let currentPresence: LiveStreamingPresence = EMPTY_PRESENCE;

// 记录上一次从主状态同步的权威引用，避免本地乐观状态更新触发 syncMessagesFromState 时回退已到达的 message_delta
let lastSyncedConvId = "";
let lastSyncedStreaming: UiMessage | null = null;
let lastSyncedTokens: UiState["stats"]["tokens"] | null = null;
const listeners = new Set<() => void>();

// 待合批的流式 delta 队列与调度句柄
let pendingDeltas: MessageDeltaMsg[] = [];
let rafId: number | null = null;
let fallbackTimerId: ReturnType<typeof setTimeout> | null = null;
let visibilityBound = false;
let batchingOverride: boolean | null = null;

function isVisibleStreamingMessage(msg: UiMessage | null): boolean {
	if (!msg) return false;
	return msg.role !== "assistant" || msg.content.length > 0 || Boolean(msg.errorMessage);
}

function updatePresence(msg: UiMessage | null): void {
	const hasRaw = Boolean(msg);
	const hasVisible = isVisibleStreamingMessage(msg);
	const id = msg?.id ?? null;
	const role = msg?.role ?? null;
	if (
		currentPresence.hasRaw === hasRaw &&
		currentPresence.hasVisible === hasVisible &&
		currentPresence.id === id &&
		currentPresence.role === role
	) {
		return;
	}
	currentPresence = Object.freeze({ hasRaw, hasVisible, id, role });
}

function rebuildCommittedIdSet(messages: UiMessage[]): ReadonlySet<string> {
	if (messages.length === 0) return EMPTY_ID_SET;
	const set = new Set<string>();
	for (let i = 0; i < messages.length; i++) {
		set.add(messages[i].id);
	}
	return set;
}

function shouldBatchDeltas(): boolean {
	if (batchingOverride !== null) return batchingOverride;
	// 仅在存在浏览器渲染管线（RAF + document）时启用 RAF 合批；纯 Node 单测默认保持同步语义
	return typeof requestAnimationFrame === "function" && typeof document !== "undefined";
}

/** 仅供单测显式开关 RAF 合批模式（传 null 恢复自动判定）。 */
export function setMessageDeltaBatchingForTest(enabled: boolean | null): void {
	batchingOverride = enabled;
}

function clearScheduledFlush(): void {
	if (rafId !== null && typeof cancelAnimationFrame === "function") {
		cancelAnimationFrame(rafId);
	}
	rafId = null;
	if (fallbackTimerId !== null) {
		clearTimeout(fallbackTimerId);
		fallbackTimerId = null;
	}
}

function ensureVisibilityFlushListener(): void {
	if (visibilityBound || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
	visibilityBound = true;
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible" && pendingDeltas.length > 0) {
			flushPendingMessageDeltas();
		}
	});
}

function emit(): void {
	for (const listener of listeners) {
		listener();
	}
}

/**
 * 将连续到达的同类文本/思考 chunk 原地拼接，减少单帧内重复调用 applyMessageDelta 的对象分配。
 */
function enqueuePendingDelta(msg: MessageDeltaMsg): void {
	const ame = msg.assistantMessageEvent;
	const canMerge =
		(ame.type === "text_delta" || ame.type === "thinking_delta") &&
		typeof ame.delta === "string" &&
		pendingDeltas.length > 0;
	if (canMerge) {
		const prev = pendingDeltas[pendingDeltas.length - 1];
		const prevAme = prev.assistantMessageEvent;
		if (
			prev.conversationId === msg.conversationId &&
			prev.messageId === msg.messageId &&
			prevAme.type === ame.type &&
			prevAme.contentIndex === ame.contentIndex
		) {
			pendingDeltas[pendingDeltas.length - 1] = {
				...msg,
				usage: msg.usage !== null ? msg.usage : prev.usage,
				assistantMessageEvent: {
					...prevAme,
					delta: (prevAme.delta ?? "") + (ame.delta ?? ""),
				},
			};
			return;
		}
	}
	pendingDeltas.push(msg);
}

function applyDeltasToSnapshot(deltas: MessageDeltaMsg[]): boolean {
	if (deltas.length === 0 || !snapshot.conversationId) return false;
	let curStreaming = snapshot.streamingMessage;
	let curTokens = snapshot.tokens ?? {};
	let changed = false;
	for (let i = 0; i < deltas.length; i++) {
		const msg = deltas[i];
		if (msg.conversationId !== snapshot.conversationId) continue;
		// 迟到的 message_delta 不得为已落盘的消息重新创建 streamingMessage，避免与 messages 末尾重复展示
		if (committedIdSet.has(msg.messageId)) continue;
		const next = applyMessageDelta(
			{
				streamingMessage: curStreaming as Parameters<typeof applyMessageDelta>[0]["streamingMessage"],
				stats: { tokens: curTokens },
			},
			msg,
		);
		const nextStreaming = (next.streamingMessage as UiMessage | null | undefined) ?? null;
		const nextTokens = next.stats.tokens as UiState["stats"]["tokens"];
		if (nextStreaming !== curStreaming || nextTokens !== curTokens) {
			curStreaming = nextStreaming;
			curTokens = nextTokens;
			changed = true;
		}
	}
	if (!changed) return false;
	snapshot = {
		...snapshot,
		streamingMessage: curStreaming,
		tokens: curTokens as UiState["stats"]["tokens"],
	};
	updatePresence(curStreaming);
	return true;
}

/** 取消所有尚未提交的流式 delta（用于切会话或重置）。 */
export function cancelPendingMessageDeltas(): void {
	clearScheduledFlush();
	pendingDeltas = [];
}

/** 立即将当前队列中的流式 delta 合批写入快照并通知订阅者。 */
export function flushPendingMessageDeltas(options?: { silent?: boolean }): boolean {
	clearScheduledFlush();
	if (pendingDeltas.length === 0) return false;
	const batch = pendingDeltas;
	pendingDeltas = [];
	const changed = applyDeltasToSnapshot(batch);
	if (changed && !options?.silent) {
		emit();
	}
	return changed;
}

function scheduleDeltaFlush(): void {
	ensureVisibilityFlushListener();
	if (rafId === null && typeof requestAnimationFrame === "function") {
		rafId = requestAnimationFrame(() => {
			flushPendingMessageDeltas();
		});
	}
	// 后台标签页 RAF 可能暂停，通过短定时器兜底保证流式文本与 token 仍持续刷新
	if (fallbackTimerId === null) {
		fallbackTimerId = setTimeout(() => {
			flushPendingMessageDeltas();
		}, BACKGROUND_FLUSH_TIMEOUT_MS);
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
		cancelPendingMessageDeltas();
		lastSyncedConvId = "";
		lastSyncedStreaming = null;
		lastSyncedTokens = null;
		committedIdSet = EMPTY_ID_SET;
		updatePresence(null);
		if (snapshot === EMPTY_SNAPSHOT) return;
		snapshot = EMPTY_SNAPSHOT;
		emit();
		return;
	}
	const switchingConv = snapshot.conversationId !== state.conversationId;
	if (snapshot.messages !== state.messages) {
		committedIdSet = rebuildCommittedIdSet(state.messages);
	}
	let flushedPending = false;
	if (switchingConv) {
		cancelPendingMessageDeltas();
	} else if (pendingDeltas.length > 0) {
		// 同会话结构性快照到达前先合批落入 pending delta，避免本地尚未 flush 的进度被误判丢弃
		flushedPending = flushPendingMessageDeltas({ silent: true });
	}
	const stateStreaming = state.streamingMessage ?? null;
	const stateTokens = state.stats?.tokens ?? null;
	const sameConv = !switchingConv && lastSyncedConvId === state.conversationId;
	// 同一会话内若主状态中的 streamingMessage/tokens 引用未变，说明只是本地 UI 字段变更（如乐观排队），保留局部流式进度；
	// 但若回合已结束（!state.isStreaming）或局部残留的 streamingMessage 已落盘到 state.messages，则必须清空，防止正文重复渲染。
	const localStreamingSettled =
		!stateStreaming &&
		Boolean(snapshot.streamingMessage) &&
		(!state.isStreaming || committedIdSet.has(snapshot.streamingMessage!.id));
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
		updatePresence(nextStreaming);
		// 刚才若把同帧 pending delta 静默合入过 snapshot，必须补发一次 emit，避免订阅者被早退分支吞帧
		if (flushedPending) emit();
		return;
	}
	snapshot = {
		conversationId: state.conversationId,
		messages: state.messages,
		streamingMessage: nextStreaming,
		tokens: nextTokens,
	};
	updatePresence(nextStreaming);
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
	if (committedIdSet.has(msg.messageId)) {
		return;
	}
	if (shouldBatchDeltas()) {
		enqueuePendingDelta(msg);
		scheduleDeltaFlush();
		return;
	}
	if (applyDeltasToSnapshot([msg])) {
		emit();
	}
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

const fallbackPresenceCache = new WeakMap<UiMessage, LiveStreamingPresence>();
function presenceForFallback(fallback: UiMessage | null): LiveStreamingPresence {
	if (!fallback) return EMPTY_PRESENCE;
	const cached = fallbackPresenceCache.get(fallback);
	if (cached) return cached;
	const computed = Object.freeze({
		hasRaw: true,
		hasVisible: isVisibleStreamingMessage(fallback),
		id: fallback.id,
		role: fallback.role,
	});
	fallbackPresenceCache.set(fallback, computed);
	return computed;
}

/**
 * 仅订阅流式消息的存在态/ID/角色，不随正文 delta 重渲染；供主 MessageList 驱动空态与等待行。
 */
export function useLiveStreamingPresence(
	conversationId: string,
	fallback: UiMessage | null,
	enabled = true,
): LiveStreamingPresence {
	return useSyncExternalStore(
		subscribeLiveMessages,
		() => {
			if (!enabled) return presenceForFallback(fallback);
			if (snapshot.conversationId === conversationId) return currentPresence;
			return presenceForFallback(fallback);
		},
		() => presenceForFallback(fallback),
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
