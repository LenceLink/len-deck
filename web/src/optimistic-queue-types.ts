/** 乐观队列的类型、常量与轻量 ID 工具（纯类型层，不依赖运行时模块）。 */
import type { PromptAttachment } from "./types";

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
	/** 稳定的乐观条目 ID：同一毫秒发多条不同正文时也不会撞 React key。 */
	id: string;
	/** 客户端本轮发送追踪 ID：服务端拒绝时按它精确回滚。 */
	clientTurnId?: string;
	baselineQueueMatches: number;
	baselineUserMsgMatches: number;
	createdAt: number;
	/** 服务端回执「这条消息已进队列」的时刻；有值则不断连误判丢包且使用更长安全上限。 */
	queuedAt?: number;
	/** WS 断连时若仍未收到服务端入队确认，标记断连时刻；重连后权威快照仍未命中则立即回收。 */
	disconnectedAt?: number;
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
	/** 客户端本轮发送追踪 ID：用于与服务端落账的 user / 同批附件精确对账（免正文猜测） */
	clientTurnId?: string;
	baselineUserMsgMatches: number;
	createdAt: number;
	/** 展示给用户的气泡时间戳（优先使用服务端校准后的时间，避免与服务端落账时跳秒）。 */
	displayTimestamp?: number;
	/** 服务端回执「这条消息已进队列」的时刻；有值就不再按 15 秒 TTL 回收。 */
	queuedAt?: number;
	/** WS 断连时若仍未收到服务端确认，标记断连时刻；重连后权威快照仍未命中则立即回收。 */
	disconnectedAt?: number;
}

export interface OptimisticQueueTracker {
	adds: PendingQueueAdd[];
	removes: PendingQueueRemove[];
	echoes: PendingPromptEcho[];
}

export function createOptimisticQueueTracker(): OptimisticQueueTracker {
	return { adds: [], removes: [], echoes: [] };
}
