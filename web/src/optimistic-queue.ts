import type { PromptAttachment, UiContentBlock, UiMessage, UiState } from "./types";
import { hasSendableContent } from "./composer-gate";
import { removeQueuedByIndexOrText } from "../../server/queue-utils.js";
import { formatQueuedPromptDisplay, readTextQuote, splitQuotedPrompt } from "../../server/text-quote.js";
import { buildAttachmentUiMessage } from "../../shared/attachment-ui.js";
import { getServerNow } from "./server-clock";

export const OPTIMISTIC_ADD_TTL_MS = 15_000;
export const OPTIMISTIC_REMOVE_TTL_MS = 3_000;
export const OPTIMISTIC_ECHO_TTL_MS = 15_000;
/**
 * 真实 user 消息已落账但同批附件卡片尚未到达时的前端防撕裂等待上限：
 * 超过此窗口（如某附件读取失败被服务端跳过）自动回收残留的乐观附件卡片，避免变成幽灵卡片。
 */
export const OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS = 4_000;
/**
 * 已入队回显的「安全上限」：压缩期间服务端回执 `prompt_queued` 后，气泡不能按 15 秒 TTL 消失
 * （压缩常超过 15 秒，消失再冒出来比直接报错更糟）。真正的回收点是真实 user 消息落账。
 * 这里只给一个「不会变成永久幽灵」的上限：服务端丢弃排队意图会另有 warning 提示。
 */
export const OPTIMISTIC_ECHO_QUEUED_TTL_MS = 10 * 60_000;
export const OPTIMISTIC_ECHO_ID_PREFIX = "echo-";

export function makeEchoMessageId(seq: number): string {
	return `${OPTIMISTIC_ECHO_ID_PREFIX}${seq}`;
}

export function isEchoMessageId(id: string | undefined): boolean {
	return typeof id === "string" && id.startsWith(OPTIMISTIC_ECHO_ID_PREFIX);
}

export interface PendingQueueAdd {
	conversationId: string;
	kind: "steer" | "followUp";
	rawText: string;
	formattedText: string;
	attachments?: PromptAttachment[];
	baselineQueueMatches: number;
	baselineUserMsgMatches: number;
	createdAt: number;
}

export interface PendingQueueRemove {
	conversationId: string;
	kind: "steer" | "followUp";
	text: string;
	index?: number;
	expectedRemainingMatches: number;
	createdAt: number;
}

export interface PendingPromptEcho {
	conversationId: string;
	rawText: string;
	attachments?: PromptAttachment[];
	messageId: string;
	baselineUserMsgMatches: number;
	createdAt: number;
	/** 展示给用户的气泡时间戳（优先使用服务端校准后的时间，避免与服务端落账时跳秒）。 */
	displayTimestamp?: number;
	/** 服务端回执「这条消息已进队列」的时刻；有值就不再按 15 秒 TTL 回收。 */
	queuedAt?: number;
}

export interface OptimisticQueueTracker {
	adds: PendingQueueAdd[];
	removes: PendingQueueRemove[];
	echoes: PendingPromptEcho[];
}

export function createOptimisticQueueTracker(): OptimisticQueueTracker {
	return { adds: [], removes: [], echoes: [] };
}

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

export function formatOptimisticQueuedPrompt(text: string, attachments?: readonly PromptAttachment[]): string {
	return formatQueuedPromptDisplay(text, attachments);
}

export function normalizeQueuedPromptKey(value: string): string {
	const parsed = splitQuotedPrompt(value);
	const body = parsed.text.trim();
	const quoteSig = parsed.quotes.map((q) => `${q.role}:${q.messageId}:${q.text.trim()}`).join("|");
	return `${body}\u0000${quoteSig}`;
}

export function isSameQueuedPrompt(a: string, b: string): boolean {
	if (a === b) return true;
	return normalizeQueuedPromptKey(a) === normalizeQueuedPromptKey(b);
}

export function countMatchingInQueue(list: readonly string[], target: string): number {
	let count = 0;
	for (const item of list) {
		if (isSameQueuedPrompt(item, target)) count += 1;
	}
	return count;
}

function matchesUserMessageText(msg: UiMessage, normRawText: string): boolean {
	if (msg.role !== "user") return false;
	if (isEchoMessageId(msg.id)) return false;
	const textBlock = msg.content.find((b) => b.type === "text") as { type: "text"; text: string } | undefined;
	const msgText = (textBlock?.text ?? "").trim();
	return msgText === normRawText || splitQuotedPrompt(msgText).text.trim() === normRawText;
}

export function countMatchingUserMessages(messages: readonly UiMessage[], rawText: string): number {
	const norm = rawText.trim();
	let count = 0;
	for (const msg of messages) {
		if (matchesUserMessageText(msg, norm)) count += 1;
	}
	return count;
}

function findLastMatchingUserMessageIndex(messages: readonly UiMessage[], rawText: string): number {
	const norm = rawText.trim();
	for (let i = messages.length - 1; i >= 0; i--) {
		if (matchesUserMessageText(messages[i]!, norm)) return i;
	}
	return -1;
}

function inspectLandedAttachmentsAfter(
	messages: readonly UiMessage[],
	userIdx: number,
): { count: number; hasAssistantAfter: boolean } {
	let count = 0;
	let hasAssistantAfter = false;
	for (let i = userIdx + 1; i < messages.length; i++) {
		const m = messages[i]!;
		if (isEchoMessageId(m.id)) continue;
		if (m.role === "custom" && m.customType === "file") {
			count += 1;
		} else if (m.role === "assistant") {
			hasAssistantAfter = true;
		}
	}
	return { count, hasAssistantAfter };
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

function echoesOf(tracker: OptimisticQueueTracker): PendingPromptEcho[] {
	return tracker.echoes ?? [];
}

/** 回显气泡该不该回收：已入队的从入队时刻起算更长的上限，其余仍是 15 秒 TTL。 */
function echoExpired(echo: PendingPromptEcho, now: number): boolean {
	if (echo.queuedAt === undefined) return now - echo.createdAt >= OPTIMISTIC_ECHO_TTL_MS;
	return now - echo.queuedAt >= OPTIMISTIC_ECHO_QUEUED_TTL_MS;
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
	let changed = false;
	const echoes = echoesOf(tracker).map((echo) => {
		if (changed || echo.queuedAt !== undefined) return echo;
		if (echo.conversationId !== conversationId || echo.rawText !== target) return echo;
		changed = true;
		return { ...echo, queuedAt: now };
	});
	return changed ? { ...tracker, echoes } : tracker;
}

function nextEchoSeq(tracker: OptimisticQueueTracker): number {
	let max = 0;
	for (const e of echoesOf(tracker)) {
		const n = Number.parseInt(e.messageId.slice(OPTIMISTIC_ECHO_ID_PREFIX.length), 10);
		if (Number.isFinite(n) && n > max) max = n;
	}
	return max + 1;
}

function makeEchoId(seq: number): string {
	return makeEchoMessageId(seq);
}

function matchesEchoIdSet(msgId: string, idSet: Set<string>): boolean {
	if (idSet.has(msgId)) return true;
	const attIdx = msgId.indexOf("-att-");
	if (attIdx > 0 && idSet.has(msgId.slice(0, attIdx))) return true;
	return false;
}

/**
 * 构建首帧乐观回显消息列表：
 * 与服务端 `createAttachmentUiMessages` 保持完全同构——1 条 `role: "user"` 文本气泡 +
 * N 条折叠的 `role: "custom", customType: "file"` 附件卡片（图片/引用/网页/文件），
 * 避免首帧把图片渲染成展开大图、服务端回包后又突然折叠跳动。
 */
function buildEchoAttachmentMessages(entry: PendingPromptEcho, createdAt: number): UiMessage[] {
	const out: UiMessage[] = [];
	const atts = entry.attachments ?? [];
	for (let i = 0; i < atts.length; i++) {
		const card = buildAttachmentUiMessage(atts[i], {
			id: `${entry.messageId}-att-${i}`,
			timestamp: createdAt,
			readQuote: readTextQuote,
		});
		if (card) out.push(card as UiMessage);
	}
	return out;
}

function buildEchoMessages(entry: PendingPromptEcho, createdAt: number): UiMessage[] {
	const out: UiMessage[] = [];
	const content: UiContentBlock[] = [];
	if (entry.rawText) content.push({ type: "text", text: entry.rawText });
	out.push({
		id: entry.messageId,
		role: "user",
		content,
		timestamp: createdAt,
	});
	out.push(...buildEchoAttachmentMessages(entry, createdAt));
	return out;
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

	const agyEngine = opts.engine === "agy-acp" || opts.engine === "agy-quick" || opts.engine === "agy";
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
		baselineQueueMatches,
		baselineUserMsgMatches,
		createdAt: now,
	};

	const prevEntries = state.queue.entries;
	const optEntry = {
		id: `opt-${now}-${unconfirmedSameCount}`,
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
				isSameQueuedPrompt(formatQueuedPromptDisplay(item.text, item.attachments), canonicalText),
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

export function reconcileOptimisticQueue(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState } {
	if (tracker.adds.length === 0 && tracker.removes.length === 0) {
		return { tracker, state: incomingState };
	}

	const convId = incomingState.conversationId;
	if (!incomingState.isStreaming) {
		const keptAdds = tracker.adds.filter(
			(a) => a.conversationId !== convId && now - a.createdAt < OPTIMISTIC_ADD_TTL_MS,
		);
		const keptRemoves = tracker.removes.filter(
			(r) => r.conversationId !== convId && now - r.createdAt < OPTIMISTIC_REMOVE_TTL_MS,
		);
		if (keptAdds.length === tracker.adds.length && keptRemoves.length === tracker.removes.length) {
			return { tracker, state: incomingState };
		}
		return {
			tracker: { ...tracker, adds: keptAdds, removes: keptRemoves },
			state: incomingState,
		};
	}

	let steering = [...incomingState.queue.steering];
	let followUp = [...incomingState.queue.followUp];
	const hasEntries = Boolean(incomingState.queue.entries);
	let steeringEntries = incomingState.queue.entries ? [...incomingState.queue.entries.steering] : null;
	let followUpEntries = incomingState.queue.entries ? [...incomingState.queue.entries.followUp] : null;
	let queueMutated = false;

	const removeEntryAt = <T extends { text: string; attachments?: PromptAttachment[] }>(
		entries: T[],
		text: string,
		index?: number,
	): T[] => {
		if (typeof index === "number" && index >= 0 && index < entries.length) {
			return [...entries.slice(0, index), ...entries.slice(index + 1)];
		}
		const matchIdx = entries.findIndex(
			(item) =>
				isSameQueuedPrompt(item.text, text) ||
				isSameQueuedPrompt(formatQueuedPromptDisplay(item.text, item.attachments), text),
		);
		if (matchIdx < 0) return entries;
		return [...entries.slice(0, matchIdx), ...entries.slice(matchIdx + 1)];
	};

	const nextRemoves: PendingQueueRemove[] = [];
	for (const rem of tracker.removes) {
		if (now - rem.createdAt >= OPTIMISTIC_REMOVE_TTL_MS) continue;
		if (rem.conversationId !== convId) {
			nextRemoves.push(rem);
			continue;
		}
		const targetList = rem.kind === "steer" ? steering : followUp;
		const serverMatches = countMatchingInQueue(targetList, rem.text);
		if (serverMatches > rem.expectedRemainingMatches) {
			let stripped = removeQueuedByIndexOrText(targetList, rem.text, rem.index);
			if (stripped.length === targetList.length) {
				const fallbackIdx = targetList.findIndex((item) => isSameQueuedPrompt(item, rem.text));
				if (fallbackIdx >= 0) {
					stripped = [...targetList.slice(0, fallbackIdx), ...targetList.slice(fallbackIdx + 1)];
				}
			}
			if (rem.kind === "steer") {
				steering = stripped;
				if (steeringEntries) steeringEntries = removeEntryAt(steeringEntries, rem.text, rem.index);
			} else {
				followUp = stripped;
				if (followUpEntries) followUpEntries = removeEntryAt(followUpEntries, rem.text, rem.index);
			}
			queueMutated = true;
			nextRemoves.push(rem);
		}
	}

	const nextAdds: PendingQueueAdd[] = [];
	const claimedServerExtras = new Map<string, number>();

	for (const add of tracker.adds) {
		if (now - add.createdAt >= OPTIMISTIC_ADD_TTL_MS) continue;
		if (add.conversationId !== convId) {
			nextAdds.push(add);
			continue;
		}
		const targetList = add.kind === "steer" ? steering : followUp;
		const key = `${add.kind}:${normalizeQueuedPromptKey(add.formattedText)}`;
		const claimed = claimedServerExtras.get(key) ?? 0;

		const serverQueueMatches = countMatchingInQueue(targetList, add.formattedText);
		const serverUserMsgMatches = countMatchingUserMessages(incomingState.messages, add.rawText);

		const confirmedInQueue = serverQueueMatches > add.baselineQueueMatches + claimed;
		const confirmedInMessages = serverUserMsgMatches > add.baselineUserMsgMatches;

		if (confirmedInQueue) {
			claimedServerExtras.set(key, claimed + 1);
			continue;
		}
		if (confirmedInMessages) {
			continue;
		}

		const optEntry = {
			id: `opt-${add.createdAt}-${claimed}`,
			text: add.formattedText,
			...(add.attachments ? { attachments: add.attachments } : {}),
		};
		if (add.kind === "steer") {
			steering.push(add.formattedText);
			steeringEntries?.push(optEntry);
		} else {
			followUp.push(add.formattedText);
			followUpEntries?.push(optEntry);
		}
		claimedServerExtras.set(key, claimed + 1);
		queueMutated = true;
		nextAdds.push(add);
	}

	const nextTracker =
		nextAdds.length === tracker.adds.length && nextRemoves.length === tracker.removes.length
			? tracker
			: { ...tracker, adds: nextAdds, removes: nextRemoves };

	if (!queueMutated) {
		return { tracker: nextTracker, state: incomingState };
	}

	return {
		tracker: nextTracker,
		state: {
			...incomingState,
			queue: {
				steering,
				followUp,
				...(hasEntries && steeringEntries && followUpEntries
					? { entries: { steering: steeringEntries, followUp: followUpEntries } }
					: {}),
			},
		},
	};
}

export function rollbackUnconfirmedOptimisticAdds(
	tracker: OptimisticQueueTracker,
	state: UiState | null,
): { tracker: OptimisticQueueTracker; state: UiState | null } {
	if (!state) return { tracker, state };
	const convId = state.conversationId;
	const toRollback = tracker.adds.filter((a) => a.conversationId === convId);
	const echoesToRollback = echoesOf(tracker).filter((e) => e.conversationId === convId);
	if (toRollback.length === 0 && echoesToRollback.length === 0) return { tracker, state };

	let steering = [...state.queue.steering];
	let followUp = [...state.queue.followUp];
	const hasEntries = Boolean(state.queue.entries);
	let steeringEntries = state.queue.entries ? [...state.queue.entries.steering] : null;
	let followUpEntries = state.queue.entries ? [...state.queue.entries.followUp] : null;
	const stripOneEntry = <T extends { text: string; attachments?: PromptAttachment[] }>(
		entries: T[],
		formattedText: string,
	): T[] => {
		const idx = entries.findIndex(
			(e) =>
				isSameQueuedPrompt(e.text, formattedText) ||
				isSameQueuedPrompt(formatQueuedPromptDisplay(e.text, e.attachments), formattedText),
		);
		if (idx < 0) return entries;
		return [...entries.slice(0, idx), ...entries.slice(idx + 1)];
	};
	for (const item of toRollback) {
		if (item.kind === "steer") {
			steering = removeQueuedByIndexOrText(steering, item.formattedText);
			if (steeringEntries) steeringEntries = stripOneEntry(steeringEntries, item.formattedText);
		} else {
			followUp = removeQueuedByIndexOrText(followUp, item.formattedText);
			if (followUpEntries) followUpEntries = stripOneEntry(followUpEntries, item.formattedText);
		}
	}

	const echoIds = new Set(echoesToRollback.map((e) => e.messageId));
	const nextMessages =
		echoIds.size > 0 ? state.messages.filter((m) => !matchesEchoIdSet(m.id, echoIds)) : state.messages;

	return {
		tracker: {
			adds: tracker.adds.filter((a) => a.conversationId !== convId),
			removes: tracker.removes,
			echoes: echoesOf(tracker).filter((e) => e.conversationId !== convId),
		},
		state: {
			...state,
			queue: {
				steering,
				followUp,
				...(hasEntries && steeringEntries && followUpEntries
					? { entries: { steering: steeringEntries, followUp: followUpEntries } }
					: {}),
			},
			messages: nextMessages,
		},
	};
}

export function reconcileOptimisticPromptEchoes(
	tracker: OptimisticQueueTracker,
	incomingState: UiState,
	now = Date.now(),
): { tracker: OptimisticQueueTracker; state: UiState } {
	if (echoesOf(tracker).length === 0) return { tracker, state: incomingState };

	const convId = incomingState.conversationId;
	const keptEchoes: PendingPromptEcho[] = [];
	const stripIds = new Set<string>();
	const appendEchoes: UiMessage[] = [];
	const pendingAttachmentBridges: Array<{ insertAfterUserIdx: number; cards: UiMessage[] }> = [];

	// 先过滤出不含当前对话回显的真实消息视图，用于准确核对真实 user 与附件卡片是否已落账
	const realMessages = incomingState.messages.filter((m) => !isEchoMessageId(m.id));

	const tryBridgeMissingAttachments = (echo: PendingPromptEcho): boolean => {
		const expectedCards = buildEchoAttachmentMessages(echo, echo.displayTimestamp ?? echo.createdAt);
		if (expectedCards.length === 0) return false;
		if (now - echo.createdAt >= OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS) return false;
		const userIdx = findLastMatchingUserMessageIndex(realMessages, echo.rawText);
		if (userIdx < 0) return false;
		const { count: landedCount, hasAssistantAfter } = inspectLandedAttachmentsAfter(realMessages, userIdx);
		if (hasAssistantAfter || landedCount >= expectedCards.length) return false;
		// 真实 user 已落账但同批附件尚未齐：清掉 echo 的 user 气泡，仅补齐未落账的乐观附件卡片，避免界面闪跳
		stripIds.add(echo.messageId);
		pendingAttachmentBridges.push({
			insertAfterUserIdx: userIdx + landedCount,
			cards: expectedCards.slice(landedCount),
		});
		keptEchoes.push(echo);
		return true;
	};

	if (incomingState.isStreaming) {
		for (const echo of echoesOf(tracker)) {
			if (echoExpired(echo, now)) {
				if (echo.conversationId === convId) stripIds.add(echo.messageId);
				continue;
			}
			if (echo.conversationId !== convId) {
				keptEchoes.push(echo);
				continue;
			}
			const serverMatches = countMatchingUserMessages(realMessages, echo.rawText);
			if (serverMatches > echo.baselineUserMsgMatches && tryBridgeMissingAttachments(echo)) {
				continue;
			}
			stripIds.add(echo.messageId);
		}
	} else {
		for (const echo of echoesOf(tracker)) {
			if (echoExpired(echo, now)) {
				if (echo.conversationId === convId) stripIds.add(echo.messageId);
				continue;
			}
			if (echo.conversationId !== convId) {
				keptEchoes.push(echo);
				continue;
			}
			const serverMatches = countMatchingUserMessages(realMessages, echo.rawText);
			if (serverMatches > echo.baselineUserMsgMatches) {
				if (!tryBridgeMissingAttachments(echo)) {
					stripIds.add(echo.messageId);
				}
				continue;
			}
			keptEchoes.push(echo);
			if (!incomingState.messages.some((m) => m.id === echo.messageId)) {
				appendEchoes.push(...buildEchoMessages(echo, echo.displayTimestamp ?? echo.createdAt));
			}
		}
	}

	const nextTracker =
		keptEchoes.length === echoesOf(tracker).length
			? tracker
			: { adds: tracker.adds, removes: tracker.removes, echoes: keptEchoes };
	if (stripIds.size === 0 && appendEchoes.length === 0 && pendingAttachmentBridges.length === 0) {
		return { tracker: nextTracker, state: incomingState };
	}

	let messages =
		stripIds.size > 0
			? incomingState.messages.filter((m) => !matchesEchoIdSet(m.id, stripIds))
			: [...incomingState.messages];

	if (pendingAttachmentBridges.length > 0) {
		// 将补位附件卡片插到对应真实 user（及其已落账附件）紧后位置，保持与最终服务端顺序一致
		for (const bridge of pendingAttachmentBridges) {
			const anchorMsg = realMessages[bridge.insertAfterUserIdx];
			const anchorIdx = anchorMsg ? messages.findIndex((m) => m.id === anchorMsg.id) : -1;
			if (anchorIdx >= 0) {
				messages = [...messages.slice(0, anchorIdx + 1), ...bridge.cards, ...messages.slice(anchorIdx + 1)];
			} else {
				messages = [...messages, ...bridge.cards];
			}
		}
	}

	if (appendEchoes.length > 0) {
		messages = [...messages, ...appendEchoes];
	}

	const nextState: UiState = {
		...incomingState,
		messages,
	};
	return { tracker: nextTracker, state: nextState };
}
