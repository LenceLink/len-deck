/**
 * DSH 引擎统一投递门辅助（阶段三）。
 *
 * 把「投递门输入 / 意图载荷 / 丢弃回报 / 唯一喂轮出口」从 dsh-agent-service.ts 抽出：
 * 既保证 DSH 侧与全仓 single source（conversation-delivery.ts）同口径，也避免主文件突破行数基线。
 */
import {
	deliveryMode,
	type ConversationDelivery,
	type DeliveryHost,
	type DeliveryIntent,
	type DeliveryMode,
} from "../conversation-delivery.js";
import type { PromptAttachment } from "../protocol.js";
import { assertTargetTurnable } from "../session-turns.js";

export interface DshDeliveryModeInput {
	closed: boolean;
	retired: boolean;
	switchingWorkspace: boolean;
	fromDisk: boolean;
	waitingQuestion: boolean;
	streaming: boolean;
	/** runtime 未就绪或正在重启（门关闭，等待 onStarted 排空）。 */
	runtimeBlocked?: boolean;
	/** 已提交提示词但首事件/轮次尚未落定（starting 门相，视为 live）。 */
	starting?: boolean;
}

/** 一次 DSH 投递的受理票据：被后续阻断挡回时置 false，意图留在队首等下次门开。 */
export interface DshDeliveryTicket {
	accepted: boolean;
}

/** DSH 侧门输入 → 全仓唯一判定（DSH 无独立压缩窗口，compacting 恒 false）。 */
export function dshDeliveryMode(input: DshDeliveryModeInput): DeliveryMode {
	return deliveryMode({
		closed: input.closed,
		retired: input.retired,
		blocked: input.switchingWorkspace || input.fromDisk || input.waitingQuestion || input.runtimeBlocked === true,
		compacting: false,
		streaming: input.streaming,
		starting: input.starting === true,
	});
}

export interface DshPromptPayload {
	text: string;
	attachments?: PromptAttachment[];
	queue?: boolean;
	sysPrefix?: string;
	existingOptimisticId?: string;
	clientTurnId?: string;
}

/** 把用户输入封进投递意图（完整载荷放 items，避免丢附件与回执 id）。 */
export function dshPromptIntent(tag: string, payload: DshPromptPayload): DeliveryIntent {
	return { tag, kind: "user-prompt", text: payload.text, items: [payload], createdAt: Date.now() };
}

export function dshPromptPayload(intent: DeliveryIntent): DshPromptPayload | undefined {
	const first = intent.items?.[0] as Partial<DshPromptPayload> | undefined;
	if (first && typeof first.text === "string") return first as DshPromptPayload;
	if (typeof intent.text === "string") return { text: intent.text };
	return undefined;
}

export interface DshPromptRuntime {
	prompt(sessionId: string, contentBlocks: unknown[]): Promise<unknown>;
}

/** 唯一喂轮出口（DSH）：目标缺失或已退役立即 fail-closed 抛 SessionRetiredError。 */
export async function sendRuntimePrompt(
	runtime: DshPromptRuntime | null | undefined,
	sessionId: string,
	contentBlocks: unknown[],
): Promise<void> {
	assertTargetTurnable(runtime, "prompt");
	await runtime.prompt(sessionId, contentBlocks);
}

/** 清空对话里尚未投出的意图，逐条走 onDropped 如实回报（ConversationDelivery 无 clear，用 removeKind 等价实现）。 */
export function dropPendingIntents(
	delivery: ConversationDelivery | undefined,
	host: DeliveryHost,
	reason: "closed" | "failed" | "superseded",
	error?: unknown,
): DeliveryIntent[] {
	if (!delivery) return [];
	const dropped: DeliveryIntent[] = [];
	for (const intent of [...delivery.pending]) {
		// 正在 deliver 中的在飞意图由 drain 自己完成结算，不可提前移出并重复 onDropped
		if (intent === delivery.active) continue;
		const removed = delivery.removeKind(intent.kind, (candidate) => candidate === intent);
		for (const item of removed) {
			dropped.push(item);
			host.onDropped(item, reason, error);
		}
	}
	return dropped;
}

export interface DroppedPromptNotice {
	clientTurnId?: string;
	text: string;
	level: "warning" | "error";
	textZh: string;
	textEn: string;
}

/** 排队消息被丢弃时的统一提示（用户消息不能静默消失）。 */
export function describeDroppedPrompt(
	intent: DeliveryIntent,
	reason: "closed" | "failed" | "superseded",
	error?: unknown,
): DroppedPromptNotice {
	const payload = dshPromptPayload(intent);
	const text = payload?.text ?? intent.text ?? "";
	const detail = error instanceof Error ? error.message : error ? String(error) : "";
	const reasonZh =
		reason === "closed"
			? "对话已关闭或被中止"
			: reason === "failed"
				? `发送失败${detail ? `：${detail}` : ""}`
				: "已被后续操作取代";
	const reasonEn =
		reason === "closed"
			? "the conversation was closed or stopped"
			: reason === "failed"
				? `delivery failed${detail ? `: ${detail}` : ""}`
				: "superseded by a newer action";
	return {
		...(payload?.clientTurnId ? { clientTurnId: payload.clientTurnId } : {}),
		text,
		level: reason === "failed" ? "error" : "warning",
		textZh: `排队中的消息未能送出：${reasonZh}。请重新发送。`,
		textEn: `Your queued message was not delivered: ${reasonEn}. Please send it again.`,
	};
}
