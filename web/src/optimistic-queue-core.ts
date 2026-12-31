/** 乐观队列的共享纯函数：排队文本归一化、计数匹配与回显消息构造（无状态）。 */
import type { PromptAttachment, UiContentBlock, UiMessage } from "./types";
import {
	formatQueuedPromptDisplay,
	readHistoryTextQuote,
	readTextQuote,
	splitQuotedPrompt,
} from "../../shared/text-quote.js";
import { buildAttachmentUiMessage } from "../../shared/attachment-ui";
import {
	isEchoMessageId,
	makeEchoMessageId,
	OPTIMISTIC_ECHO_ID_PREFIX,
	OPTIMISTIC_ECHO_QUEUED_TTL_MS,
	OPTIMISTIC_ECHO_TTL_MS,
	type PendingPromptEcho,
	type OptimisticQueueTracker,
} from "./optimistic-queue-types";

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

export function countMatchingUserMessages(messages: readonly UiMessage[], rawText: string): number {
	const norm = rawText.trim();
	let count = 0;
	for (const msg of messages) {
		if (msg.role !== "user") continue;
		if (isEchoMessageId(msg.id)) continue;
		const textBlock = msg.content.find((b) => b.type === "text") as { type: "text"; text: string } | undefined;
		const msgText = (textBlock?.text ?? "").trim();
		if (msgText === norm || splitQuotedPrompt(msgText).text.trim() === norm) count += 1;
	}
	return count;
}

export function echoesOf(tracker: OptimisticQueueTracker): PendingPromptEcho[] {
	return tracker.echoes ?? [];
}

/** 乐观排队条目的稳定 ID 序号：同一毫秒内多条不同正文也必须唯一（React key 依赖它）。 */
let optimisticEntrySeq = 0;

export function nextOptimisticEntryId(createdAt: number): string {
	optimisticEntrySeq += 1;
	return `opt-${createdAt}-${optimisticEntrySeq}`;
}

/**
 * 消息尾部是否是一条尚未落账的乐观回显。
 * 带附件时 echo 用户气泡后面紧跟 `custom` 附件卡片，必须跳过它们再判断，
 * 否则附件发送不会提前显示等待条（服务端 isStreaming 到达时才突然插入，列表会跳）。
 */
export function isEchoTailMessage(messages: readonly UiMessage[]): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "custom") continue;
		return m.role === "user" && isEchoMessageId(m.id);
	}
	return false;
}

/** 回显气泡该不该回收：已入队的从入队时刻起算更长的上限，其余仍是 15 秒 TTL。 */
export function echoExpired(echo: PendingPromptEcho, now: number): boolean {
	if (echo.queuedAt === undefined) return now - echo.createdAt >= OPTIMISTIC_ECHO_TTL_MS;
	return now - echo.queuedAt >= OPTIMISTIC_ECHO_QUEUED_TTL_MS;
}

export function nextEchoSeq(tracker: OptimisticQueueTracker): number {
	let max = 0;
	for (const e of echoesOf(tracker)) {
		const n = Number.parseInt(e.messageId.slice(OPTIMISTIC_ECHO_ID_PREFIX.length), 10);
		if (Number.isFinite(n) && n > max) max = n;
	}
	return max + 1;
}

export function makeEchoId(seq: number): string {
	return makeEchoMessageId(seq);
}

export function matchesEchoIdSet(msgId: string, idSet: Set<string>): boolean {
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
export function buildEchoAttachmentMessages(entry: PendingPromptEcho, createdAt: number): UiMessage[] {
	const out: UiMessage[] = [];
	const atts = entry.attachments ?? [];
	for (let i = 0; i < atts.length; i++) {
		const card = buildAttachmentUiMessage(atts[i], {
			id: `${entry.messageId}-att-${i}`,
			timestamp: createdAt,
			readQuote: (raw) => readTextQuote(raw) ?? readHistoryTextQuote(raw),
		});
		if (card) {
			out.push({
				...(card as UiMessage),
				...(entry.clientTurnId ? { clientTurnId: entry.clientTurnId, clientAttachmentIndex: out.length } : {}),
			});
		}
	}
	return out;
}

export function buildEchoMessages(entry: PendingPromptEcho, createdAt: number): UiMessage[] {
	const out: UiMessage[] = [];
	const content: UiContentBlock[] = [];
	if (entry.rawText) content.push({ type: "text", text: entry.rawText });
	out.push({
		id: entry.messageId,
		role: "user",
		content,
		...(entry.clientTurnId ? { clientTurnId: entry.clientTurnId } : {}),
		timestamp: createdAt,
	});
	out.push(...buildEchoAttachmentMessages(entry, createdAt));
	return out;
}
