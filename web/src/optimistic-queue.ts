/**
 * 乐观队列（store 层）：记录本地排队/插队/回显的乐观状态，并把纯函数对账层挂到公共出口。
 *
 * 模块拆分：
 * - `optimistic-queue-types.ts`：类型、TTL 常量与回显 ID；
 * - `optimistic-queue-core.ts`：排队文本归一化、计数匹配、回显消息构造；
 * - `optimistic-queue-reconcile.ts`：与权威快照对账的纯函数；
 * - 本文件：有状态的记录/回滚入口，并保持原有导出兼容。
 */
import type { PromptAttachment, UiState } from "./types";
import { hasSendableContent } from "./composer-gate";
import { removeQueuedByIndexOrText } from "../../shared/queue-utils.js";
import { splitQuotedPrompt } from "../../shared/text-quote.js";
import { getServerNow } from "./server-clock";
import {
	buildEchoMessages,
	countMatchingInQueue,
	countMatchingUserMessages,
	echoesOf,
	formatOptimisticQueuedPrompt,
	isSameQueuedPrompt,
	makeEchoId,
	nextEchoSeq,
	nextOptimisticEntryId,
} from "./optimistic-queue-core";
import {
	type OptimisticQueueTracker,
	type PendingPromptEcho,
	type PendingQueueAdd,
	type PendingQueueRemove,
} from "./optimistic-queue-types";

export * from "./optimistic-queue-types";
export {
	countMatchingInQueue,
	countMatchingUserMessages,
	echoesOf,
	formatOptimisticQueuedPrompt,
	isEchoTailMessage,
	isSameQueuedPrompt,
	normalizeQueuedPromptKey,
} from "./optimistic-queue-core";
export * from "./optimistic-queue-reconcile";

/**
 * 服务端拒绝 queue_remove（ok=false，例如消息已发出或未命中）时，
 * 立即清除对应方向的乐观删除墓碑，避免后续快照中的真实排队条目被误隐藏。
 */
export function clearPendingQueueRemoves(
	tracker: OptimisticQueueTracker,
	kind?: "steer" | "followUp",
): OptimisticQueueTracker {
	if (tracker.removes.length === 0) return tracker;
	const nextRemoves = kind ? tracker.removes.filter((r) => r.kind !== kind) : [];
	if (nextRemoves.length === tracker.removes.length) return tracker;
	return { ...tracker, removes: nextRemoves };
}

export function shouldOptimisticallyQueuePrompt(opts: {
	state: UiState | null;
	text: string;
	attachments?: readonly PromptAttachment[];
	queue?: boolean;
	goalReviewing?: boolean;
}): boolean {
	const { state, text, attachments, queue = false, goalReviewing = false } = opts;
	if (!state || !state.isStreaming) return false;
	if (state.delegateMode === true) return false;
	const trimmed = (text ?? "").trim();
	if (!hasSendableContent(trimmed, attachments)) return false;
	if (trimmed.startsWith("/")) return false;
	if (goalReviewing && !queue) return false;
	return true;
}

export function shouldOptimisticallyEchoPrompt(opts: {
	state: UiState | null;
	text: string;
	attachments?: readonly PromptAttachment[];
}): boolean {
	const { state, text, attachments } = opts;
	if (!state || state.isStreaming) return false;
	if (state.delegateMode === true) return false;
	const trimmed = (text ?? "").trim();
	if (!hasSendableContent(trimmed, attachments)) return false;
	if (trimmed.startsWith("/")) return false;
	return true;
}

export function recordOptimisticPromptEcho(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		text: string;
		attachments?: readonly PromptAttachment[];
		clientTurnId?: string;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const now = opts.now ?? Date.now();
	if (!state || !shouldOptimisticallyEchoPrompt({ state, text: opts.text, attachments: opts.attachments })) {
		return { tracker, state };
	}

	const rawText = (opts.text ?? "").trim();
	const seq = nextEchoSeq(tracker);
	const entry: PendingPromptEcho = {
		conversationId: state.conversationId,
		rawText,
		...(opts.attachments?.length ? { attachments: [...opts.attachments] } : {}),
		messageId: makeEchoId(seq),
		...(opts.clientTurnId ? { clientTurnId: opts.clientTurnId } : {}),
		baselineUserMsgMatches: countMatchingUserMessages(state.messages, rawText),
		createdAt: now,
		displayTimestamp: opts.now ?? getServerNow(now),
	};
	const echoMessages = buildEchoMessages(entry, entry.displayTimestamp ?? now);

	return {
		tracker: { ...tracker, echoes: [...echoesOf(tracker), entry] },
		state: { ...state, messages: [...state.messages, ...echoMessages] },
	};
}

/**
 * 服务端确认「这条消息已排队」（压缩期间）。回显气泡从此不再按 TTL 回收：
 * 它等的是压缩结束时那次真正的落账，而不是几秒钟的确认窗口。
 */
export function markOptimisticPromptEchoQueued(
	tracker: OptimisticQueueTracker,
	conversationId: string,
	text: string,
	now = Date.now(),
): OptimisticQueueTracker {
	const target = (text ?? "").trim();
	if (!target) return tracker;
	let echoChanged = false;
	const echoes = echoesOf(tracker).map((echo) => {
		if (echoChanged || echo.queuedAt !== undefined) return echo;
		if (echo.conversationId !== conversationId || echo.rawText !== target) return echo;
		echoChanged = true;
		return { ...echo, queuedAt: now, disconnectedAt: undefined };
	});
	let addChanged = false;
	const adds = tracker.adds.map((add) => {
		if (addChanged || add.queuedAt !== undefined) return add;
		if (add.conversationId !== conversationId || add.rawText !== target) return add;
		addChanged = true;
		return { ...add, queuedAt: now, disconnectedAt: undefined };
	});
	return echoChanged || addChanged ? { ...tracker, adds, echoes } : tracker;
}

export function recordOptimisticQueueAdd(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		text: string;
		attachments?: readonly PromptAttachment[];
		queue?: boolean;
		engine?: string;
		agySteerOnSend?: boolean;
		goalReviewing?: boolean;
		clientTurnId?: string;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	const now = opts.now ?? Date.now();
	if (
		!shouldOptimisticallyQueuePrompt({
			state,
			text: opts.text,
			attachments: opts.attachments,
			queue: opts.queue,
			goalReviewing: opts.goalReviewing,
		}) ||
		!state
	) {
		return { tracker, state };
	}

	const agyEngine =
		opts.engine === "agy-acp" || opts.engine === "agy-quick" || opts.engine === "agy-q" || opts.engine === "agy";
	const steerSupported =
		state?.engineCapabilities?.steer !== false &&
		opts.engine !== "dsh" &&
		(!agyEngine || opts.agySteerOnSend !== false);
	const kind: "steer" | "followUp" = opts.queue || !steerSupported ? "followUp" : "steer";
	const formattedText = formatOptimisticQueuedPrompt(opts.text, opts.attachments);
	const rawText = splitQuotedPrompt(formattedText).text.trim();
	const currentList = kind === "steer" ? state.queue.steering : state.queue.followUp;

	const unconfirmedSameCount = tracker.adds.filter(
		(a) =>
			a.conversationId === state.conversationId &&
			a.kind === kind &&
			isSameQueuedPrompt(a.formattedText, formattedText),
	).length;
	const currentTotalMatches = countMatchingInQueue(currentList, formattedText);
	const baselineQueueMatches = Math.max(0, currentTotalMatches - unconfirmedSameCount);
	const baselineUserMsgMatches = countMatchingUserMessages(state.messages, rawText);

	const clonedAttachments = opts.attachments?.length ? [...opts.attachments] : undefined;
	const addEntry: PendingQueueAdd = {
		conversationId: state.conversationId,
		kind,
		rawText,
		formattedText,
		...(clonedAttachments ? { attachments: clonedAttachments } : {}),
		id: nextOptimisticEntryId(now),
		...(opts.clientTurnId ? { clientTurnId: opts.clientTurnId } : {}),
		baselineQueueMatches,
		baselineUserMsgMatches,
		createdAt: now,
	};

	const prevEntries = state.queue.entries;
	const optEntry = {
		id: addEntry.id,
		text: formattedText,
		...(clonedAttachments ? { attachments: clonedAttachments } : {}),
	};
	const nextEntries = prevEntries
		? {
				steering: kind === "steer" ? [...prevEntries.steering, optEntry] : prevEntries.steering,
				followUp: kind === "followUp" ? [...prevEntries.followUp, optEntry] : prevEntries.followUp,
			}
		: undefined;
	const nextQueue =
		kind === "steer"
			? {
					...state.queue,
					steering: [...state.queue.steering, formattedText],
					...(nextEntries ? { entries: nextEntries } : {}),
				}
			: {
					...state.queue,
					followUp: [...state.queue.followUp, formattedText],
					...(nextEntries ? { entries: nextEntries } : {}),
				};

	return {
		tracker: {
			adds: [...tracker.adds, addEntry],
			removes: tracker.removes,
			echoes: echoesOf(tracker),
		},
		state: {
			...state,
			queue: nextQueue,
		},
	};
}

export function recordOptimisticQueueRemove(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
	opts: {
		kind: "steer" | "followUp";
		text: string;
		index?: number;
		now?: number;
	},
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const now = opts.now ?? Date.now();
	const { kind, text, index } = opts;
	const currentList = kind === "steer" ? state.queue.steering : state.queue.followUp;
	const prevEntries = state.queue.entries;
	const currentEntries = prevEntries ? (kind === "steer" ? prevEntries.steering : prevEntries.followUp) : undefined;
	// 点击 entries 时传入的可能是裸 text，而 currentList 存的是带引用/附件标签的格式化串；按 index 归一化口径
	const canonicalText =
		typeof index === "number" &&
		index >= 0 &&
		index < currentList.length &&
		(!currentEntries ||
			!currentEntries[index] ||
			currentEntries[index].text === text ||
			isSameQueuedPrompt(currentList[index]!, text))
			? currentList[index]!
			: text;
	const nextList = removeQueuedByIndexOrText(currentList, canonicalText, index);

	let nextAdds = tracker.adds;
	const pendingAddIdx = nextAdds.findIndex(
		(a) =>
			a.conversationId === state.conversationId &&
			a.kind === kind &&
			isSameQueuedPrompt(a.formattedText, canonicalText),
	);
	if (pendingAddIdx >= 0) {
		nextAdds = [...nextAdds.slice(0, pendingAddIdx), ...nextAdds.slice(pendingAddIdx + 1)];
	}

	const expectedRemainingMatches = countMatchingInQueue(nextList, canonicalText);
	const removeEntry: PendingQueueRemove = {
		conversationId: state.conversationId,
		kind,
		text: canonicalText,
		index,
		expectedRemainingMatches,
		createdAt: now,
	};

	const removeFromEntries = <T extends { text: string; attachments?: PromptAttachment[] }>(
		entries: readonly T[],
	): T[] => {
		if (typeof index === "number" && index >= 0 && index < entries.length) {
			return [...entries.slice(0, index), ...entries.slice(index + 1)];
		}
		const matchIdx = entries.findIndex(
			(item) =>
				isSameQueuedPrompt(item.text, canonicalText) ||
				isSameQueuedPrompt(formatOptimisticQueuedPrompt(item.text, item.attachments), canonicalText),
		);
		if (matchIdx < 0) return [...entries];
		return [...entries.slice(0, matchIdx), ...entries.slice(matchIdx + 1)];
	};
	const nextEntries = prevEntries
		? {
				steering: kind === "steer" ? removeFromEntries(prevEntries.steering) : prevEntries.steering,
				followUp: kind === "followUp" ? removeFromEntries(prevEntries.followUp) : prevEntries.followUp,
			}
		: undefined;
	const nextQueue =
		kind === "steer"
			? { ...state.queue, steering: nextList, ...(nextEntries ? { entries: nextEntries } : {}) }
			: { ...state.queue, followUp: nextList, ...(nextEntries ? { entries: nextEntries } : {}) };

	return {
		tracker: {
			adds: nextAdds,
			removes: [...tracker.removes, removeEntry],
			echoes: echoesOf(tracker),
		},
		state: {
			...state,
			queue: nextQueue,
		},
	};
}
