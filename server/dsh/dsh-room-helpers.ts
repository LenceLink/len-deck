/**
 * DSH Room 会话侧纯适配 helper（零反向依赖，便于单测直接覆盖）。
 */
import type { ServerMessage } from "../protocol.js";
import type { DshRoomConversationLike } from "./dsh-room-hub.js";

/** 为共享观战快照兜底补齐 sharedConversation 身份（兼容仅实现旧签名的会话假体）。 */
export function withSharedSnapshotMeta(
	snapshot: ServerMessage,
	ownerClientId: string,
	conversationId: string,
	readOnly: boolean,
): ServerMessage {
	if (snapshot.type !== "snapshot" || snapshot.state.sharedConversation) return snapshot;
	return {
		...snapshot,
		state: {
			...snapshot.state,
			sharedConversation: { owner: ownerClientId, conversationId, readOnly },
		},
	};
}

/** 读取会话级帧所属对话 ID（仅会话相关消息镜像给同屏订阅端；question_retracted 归当前激活会话）。 */
export function dshRoomConvIdForFrame(session: { activeId: string }, msg: ServerMessage): string | undefined {
	switch (msg.type) {
		case "snapshot":
			return msg.state.conversationId || session.activeId;
		case "snapshot_delta":
			return msg.conversationId || msg.state.conversationId;
		case "message_delta":
		case "tool_delta":
		case "tool_status":
			return msg.conversationId;
		case "question_pending":
			return msg.conversationId ?? session.activeId;
		case "question_retracted":
			return session.activeId || undefined;
		default:
			return undefined;
	}
}

/** DshClientSession Room 宿主适配：列出内存会话。 */
export function dshRoomListConversations<C extends DshRoomConversationLike>(session: { convs: Map<string, C> }): C[] {
	return [...session.convs.values()];
}

/** DshClientSession Room 宿主适配：按 id / sessionId / sessionFile 定位内存会话。 */
export function dshRoomFindConversation<C extends DshRoomConversationLike>(
	session: { convs: Map<string, C> },
	id: string,
): C | undefined {
	if (!id) return undefined;
	const direct = session.convs.get(id);
	if (direct) return direct;
	for (const conv of session.convs.values()) {
		if (conv.sessionId === id || conv.sessionFile === id) return conv;
	}
	return undefined;
}

/** DshClientSession Room 宿主适配：判断指定会话是否正在本端流式生成。 */
export function dshRoomIsConvStreaming(
	session: { convs: Map<string, { isStreaming?: boolean }> },
	convId: string,
): boolean {
	return Boolean(session.convs.get(convId)?.isStreaming);
}

/** DshClientSession 只读观战端统一写门禁：命中时回执错误 notice 并返回 true 表示已拒绝。 */
export function dshRejectIfRoomReadOnly(
	session: { isRoomReadOnly?: (convId?: string) => boolean; emit: (msg: ServerMessage) => void },
	action: string,
	convId?: string,
): boolean {
	if (!session.isRoomReadOnly?.(convId)) return false;
	session.emit({
		type: "notice",
		level: "error",
		text: `当前会话为只读模式，无法执行「${action}」；请先解锁读写权限后再操作。`,
		textEn: `This conversation is read-only; "${action}" is blocked. Unlock read-write mode first.`,
	});
	return true;
}
