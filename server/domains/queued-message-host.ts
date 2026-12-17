/**
 * 排队消息编辑宿主域（S3）：把 `ClientSession` 的 `removeQueued`（撤回单条排队消息）
 * 与 `sendQueuedNow`（立即发送排队消息）抽成与引擎无关的 Host 工厂，供后续多引擎复用。
 *
 * 约束：
 * - 不 import 任何引擎实现，也不 import 其他 `server/domains/*`；
 * - 队列条目快照 / clearQueue / 过滤 / 重入的顺序与错误文案逐字保持原行为；
 * - 引擎侧保留同名薄委托方法，假体测试按原型方法调用零改动。
 */
import type { Conversation } from "../contracts/agent-contracts.js";
import type { ServerMessage } from "../protocol.js";
import {
	createQueuedEntry,
	findQueuedEntry,
	reconcileQueuedEntries,
	removeQueuedByIndexOrText,
	removeQueuedEntry,
	type QueuedMessageEntry,
} from "../queue-utils.js";
import { followUpSession, promptSession, steerSession } from "../session-turns.js";
import { splitQuotedPrompt } from "../text-quote.js";

/** 排队消息编辑宿主的最小依赖面（由引擎侧 `ClientSession` 注入）。 */
export interface QueuedMessageHost {
	readonly conv: Conversation;
	readonly convs: Map<string, Conversation>;
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	cancelParkedUserPrompt(conv: Conversation, text: string, index?: number): boolean;
}

export interface QueuedMessageHostOps {
	removeQueued(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
		targetConversation?: Conversation,
	): Promise<boolean>;
	sendQueuedNow(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
		targetConversation?: Conversation,
	): Promise<void>;
}

/** 创建绑定到指定宿主的最小操作面（后续 universal / dsh 可直接复用同一套骨架）。 */
export function createQueuedMessageHost(host: QueuedMessageHost): QueuedMessageHostOps {
	return {
		removeQueued: (kind, text, index, id, targetConversation) =>
			removeQueuedWithHost(host, kind, text, index, id, targetConversation),
		sendQueuedNow: (kind, text, index, id, targetConversation) =>
			sendQueuedNowWithHost(host, kind, text, index, id, targetConversation),
	};
}

export async function removeQueuedWithHost(
	host: QueuedMessageHost,
	kind: "steer" | "followUp",
	text: string,
	index?: number,
	id?: string,
	targetConversation?: Conversation,
): Promise<boolean> {
	const conv = targetConversation ?? host.conv;
	if (targetConversation && host.convs.get(conv.id) !== conv)
		throw new Error("Queue conversation is no longer available");
	const runtime = conv.runtime;
	const s = conv.session;
	const current = () => host.convs.get(conv.id) === conv && conv.runtime === runtime && conv.session === s;
	const local = kind === "steer" ? conv.queueSteering : conv.queueFollowUp;
	const entriesForKind = kind === "steer" ? (conv.queuedSteeringEntries ?? []) : (conv.queuedFollowUpEntries ?? []);
	let targetText = text;
	if (!local.includes(targetText)) {
		const hitEntry = findQueuedEntry(entriesForKind, { id, text, index });
		if (hitEntry && local.includes(hitEntry.text)) {
			targetText = hitEntry.text;
		} else if (!text && typeof index === "number" && Number.isInteger(index) && index >= 0 && index < local.length) {
			targetText = local[index]!;
		} else {
			const parsedTarget = splitQuotedPrompt(text).text.trim();
			const fallback = parsedTarget
				? local.find((item) => splitQuotedPrompt(item).text.trim() === parsedTarget)
				: undefined;
			if (fallback !== undefined) {
				targetText = fallback;
			} else {
				const parkedIndex = kind === "followUp" && typeof index === "number" ? index - local.length : undefined;
				if (host.cancelParkedUserPrompt(conv, text, parkedIndex)) {
					host.flushSnapshot();
					return true;
				}
				if (conv.promptInFlight) {
					(conv.cancelledInFlightQueue ??= []).push({ kind, text });
					host.flushSnapshot();
					return true;
				}
				host.emit({
					type: "notice",
					level: "warning",
					text: "消息已进入发送流程，无法撤销",
					textEn: "Queued message already dispatched; cannot cancel",
				});
				host.flushSnapshot();
				return false;
			}
		}
	}
	if (!s) {
		const next = removeQueuedByIndexOrText(local, targetText, index);
		const removed = next.length !== local.length;
		if (removed) {
			local.splice(0, local.length, ...next);
		} else {
			host.emit({
				type: "notice",
				level: "warning",
				text: "消息已进入发送流程，无法撤销",
				textEn: "Queued message already dispatched; cannot cancel",
			});
		}
		if (kind === "steer") {
			conv.queuedSteeringEntries = removeQueuedEntry(conv.queuedSteeringEntries ?? [], {
				id,
				text: targetText,
				index,
			});
		} else {
			conv.queuedFollowUpEntries = removeQueuedEntry(conv.queuedFollowUpEntries ?? [], {
				id,
				text: targetText,
				index,
			});
		}
		host.flushSnapshot();
		return removed;
	}
	let steering: string[];
	let followUp: string[];
	// 先快照条目再 clearQueue：queue_update 会同步清空 conv 上的镜像，晚读会丢 id/图片。
	const beforeSteeringEntries = [...(conv.queuedSteeringEntries ?? [])];
	const beforeFollowUpEntries = [...(conv.queuedFollowUpEntries ?? [])];
	try {
		({ steering, followUp } = s.clearQueue());
	} catch (err) {
		console.error("[agent-service] clearQueue failed while removing a queued message:", err);
		const next = removeQueuedByIndexOrText(local, targetText, index);
		const removed = next.length !== local.length;
		if (removed) {
			local.splice(0, local.length, ...next);
		}
		if (kind === "steer") {
			conv.queuedSteeringEntries = removeQueuedEntry(conv.queuedSteeringEntries ?? [], {
				id,
				text: targetText,
				index,
			});
		} else {
			conv.queuedFollowUpEntries = removeQueuedEntry(conv.queuedFollowUpEntries ?? [], {
				id,
				text: targetText,
				index,
			});
		}
		host.flushSnapshot();
		return removed;
	}
	const currentSteeringEntries = reconcileQueuedEntries(beforeSteeringEntries, steering);
	const currentFollowUpEntries = reconcileQueuedEntries(beforeFollowUpEntries, followUp);

	const keptSteeringEntries =
		kind === "steer"
			? removeQueuedEntry(currentSteeringEntries, { id, text: targetText, index })
			: currentSteeringEntries;
	const keptFollowUpEntries =
		kind === "followUp"
			? removeQueuedEntry(currentFollowUpEntries, { id, text: targetText, index })
			: currentFollowUpEntries;
	const removed =
		kind === "steer"
			? keptSteeringEntries.length < currentSteeringEntries.length
			: keptFollowUpEntries.length < currentFollowUpEntries.length;

	conv.queuedSteeringEntries = [];
	conv.queuedFollowUpEntries = [];

	for (const entry of keptSteeringEntries) {
		if (!current()) return removed;
		try {
			conv.queuedSteeringEntries.push(entry);
			await steerSession(s, entry.text, entry.images);
			if (!current()) return removed;
		} catch (err) {
			if (!current()) return removed;
			conv.queuedSteeringEntries.pop();
			host.emit({
				type: "notice",
				level: "error",
				text: `重新入队插队消息失败：${(err as Error).message}`,
				textEn: `Failed to re-queue the steer message: ${(err as Error).message}`,
			});
		}
	}
	for (const entry of keptFollowUpEntries) {
		if (!current()) return removed;
		try {
			conv.queuedFollowUpEntries.push(entry);
			await followUpSession(s, entry.text, entry.images);
			if (!current()) return removed;
		} catch (err) {
			if (!current()) return removed;
			conv.queuedFollowUpEntries.pop();
			host.emit({
				type: "notice",
				level: "error",
				text: `重新入队排队消息失败：${(err as Error).message}`,
				textEn: `Failed to re-queue the queued message: ${(err as Error).message}`,
			});
		}
	}
	if (!removed) {
		host.emit({
			type: "notice",
			level: "warning",
			text: "消息已进入发送流程，无法撤销",
			textEn: "Queued message already dispatched; cannot cancel",
		});
	}
	if (Array.isArray((s as unknown as { _pendingNextTurnMessages?: unknown[] })._pendingNextTurnMessages)) {
		(s as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
	}
	host.flushSnapshot();
	return removed;
}

/**
 * 立即发送排队消息（pi 引擎）：
 * - `followUp`：从 followUp 队列取出并转为 steer，立即在下一个模型调用前注入；会话已空闲时直接开新一轮。
 * - `steer`：pi 的 steer 本身没有缓冲延迟，这里把它提升到 steer 队首，保证 one-at-a-time 模式下下一轮先发它。
 * 与 `removeQueued` 共用「快照条目 → clearQueue → 过滤 → 重入」路径，其余条目（含图片/附件）原样保留。
 */
export async function sendQueuedNowWithHost(
	host: QueuedMessageHost,
	kind: "steer" | "followUp",
	text: string,
	index?: number,
	id?: string,
	targetConversation?: Conversation,
): Promise<void> {
	const conv = targetConversation ?? host.conv;
	if (targetConversation && host.convs.get(conv.id) !== conv)
		throw new Error("Queue conversation is no longer available");
	const runtime = conv.runtime;
	const s = conv.session;
	const current = () => host.convs.get(conv.id) === conv && conv.runtime === runtime && conv.session === s;

	// 在显示队列里定位目标：优先原样文本，其次按 id/entries/index，最后去掉引用包装后的正文。
	const local = kind === "steer" ? conv.queueSteering : conv.queueFollowUp;
	const entriesBefore = kind === "steer" ? (conv.queuedSteeringEntries ?? []) : (conv.queuedFollowUpEntries ?? []);
	let targetText = text;
	if (!local.includes(targetText)) {
		const hitEntry = findQueuedEntry(entriesBefore, { id, text, index });
		if (hitEntry && local.includes(hitEntry.text)) {
			targetText = hitEntry.text;
		} else if (!text && typeof index === "number" && Number.isInteger(index) && index >= 0 && index < local.length) {
			targetText = local[index]!;
		} else {
			const parsedTarget = splitQuotedPrompt(text).text.trim();
			const fallback = parsedTarget
				? local.find((item) => splitQuotedPrompt(item).text.trim() === parsedTarget)
				: undefined;
			if (fallback === undefined) {
				host.flushSnapshot();
				return;
			}
			targetText = fallback;
		}
	}

	const targetEntry = findQueuedEntry(entriesBefore, { id, text: targetText, index }) ?? createQueuedEntry(targetText);

	if (!s) {
		// 没有可用的 SDK 会话：不伪造成功，保持队列原样。
		host.flushSnapshot();
		return;
	}

	// 先快照条目再 clearQueue：queue_update 会同步清空 conv 上的镜像，晚读会丢 id/图片。
	const beforeSteeringEntries = [...(conv.queuedSteeringEntries ?? [])];
	const beforeFollowUpEntries = [...(conv.queuedFollowUpEntries ?? [])];
	let steering: string[];
	let followUp: string[];
	try {
		({ steering, followUp } = s.clearQueue());
	} catch (err) {
		console.error("[agent-service] clearQueue failed while sending a queued message now:", err);
		host.flushSnapshot();
		return;
	}

	const currentSteeringEntries = reconcileQueuedEntries(beforeSteeringEntries, steering);
	const currentFollowUpEntries = reconcileQueuedEntries(beforeFollowUpEntries, followUp);
	const keptSteeringEntries =
		kind === "steer"
			? removeQueuedEntry(currentSteeringEntries, { id: targetEntry.id, text: targetText, index })
			: currentSteeringEntries;
	const keptFollowUpEntries =
		kind === "followUp"
			? removeQueuedEntry(currentFollowUpEntries, { id: targetEntry.id, text: targetText, index })
			: currentFollowUpEntries;

	conv.queuedSteeringEntries = [];
	conv.queuedFollowUpEntries = [];

	const pushSteerEntry = async (entry: QueuedMessageEntry): Promise<boolean> => {
		if (!current()) return false;
		try {
			conv.queuedSteeringEntries.push(entry);
			await steerSession(s, entry.text, entry.images);
			if (!current()) return false;
			return true;
		} catch (err) {
			if (!current()) return false;
			conv.queuedSteeringEntries.pop();
			host.emit({
				type: "notice",
				level: "error",
				text: `立即发送失败：${(err as Error).message}`,
				textEn: `Failed to send the queued message now: ${(err as Error).message}`,
			});
			return false;
		}
	};

	// 目标先入 steer 队首；会话空闲时 steer 不会触发新一轮，改走 promptSession 直接开一轮。
	const live = s.isStreaming || conv.promptInFlight === true;
	let sent = false;
	if (live) {
		sent = await pushSteerEntry(targetEntry);
	} else {
		try {
			await promptSession(s, targetEntry.text, { images: targetEntry.images });
			sent = true;
		} catch (err) {
			host.emit({
				type: "notice",
				level: "error",
				text: `立即发送失败：${(err as Error).message}`,
				textEn: `Failed to send the queued message now: ${(err as Error).message}`,
			});
		}
	}
	if (!sent) {
		// 目标没能送出去：放回 followUp 队尾，绝不静默丢掉用户消息。
		try {
			conv.queuedFollowUpEntries.push(targetEntry);
			await followUpSession(s, targetEntry.text, targetEntry.images);
		} catch {
			conv.queuedFollowUpEntries.pop();
		}
	}

	// 其余条目按原顺序重入：steer 仍走 steer，followUp 仍等本轮结束。
	for (const entry of keptSteeringEntries) {
		if (!current()) return;
		try {
			conv.queuedSteeringEntries.push(entry);
			await steerSession(s, entry.text, entry.images);
			if (!current()) return;
		} catch (err) {
			if (!current()) return;
			conv.queuedSteeringEntries.pop();
			host.emit({
				type: "notice",
				level: "error",
				text: `重新入队插队消息失败：${(err as Error).message}`,
				textEn: `Failed to re-queue the steer message: ${(err as Error).message}`,
			});
		}
	}
	for (const entry of keptFollowUpEntries) {
		if (!current()) return;
		try {
			conv.queuedFollowUpEntries.push(entry);
			await followUpSession(s, entry.text, entry.images);
			if (!current()) return;
		} catch (err) {
			if (!current()) return;
			conv.queuedFollowUpEntries.pop();
			host.emit({
				type: "notice",
				level: "error",
				text: `重新入队排队消息失败：${(err as Error).message}`,
				textEn: `Failed to re-queue the queued message: ${(err as Error).message}`,
			});
		}
	}
	if (Array.isArray((s as unknown as { _pendingNextTurnMessages?: unknown[] })._pendingNextTurnMessages)) {
		(s as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
	}
	host.flushSnapshot();
}
