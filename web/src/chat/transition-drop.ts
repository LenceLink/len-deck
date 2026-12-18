import type { ServerMessage } from "../types";
import { isClientTerminalStream } from "../terminal-bridge";
import type { WorkspaceTransitionState } from "./chat-types";

const SESSION_STREAM_MESSAGE_TYPES = new Set(
	"snapshot_delta message_delta tool_delta earlier_messages terminal_output terminal_exit terminal_list".split(" "),
);
type TransitionTargetState = {
	conversationId?: string;
	sessionId?: string;
	sessionFile?: string;
	viewSeq?: number;
	sharedConversation?: { owner?: string | null; conversationId?: string | null } | null;
};
export const normTargetPath = (s?: string | null): string =>
	(s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const sharedOwnerOf = (s?: TransitionTargetState | null): string => normTargetPath(s?.sharedConversation?.owner);
function matchesConversationTransition(t: WorkspaceTransitionState, s?: TransitionTargetState | null): boolean {
	if (!t.target || !s) return false;
	const target = normTargetPath(t.target);
	const cid = normTargetPath(s.conversationId);
	const sid = normTargetPath(s.sessionId);
	const file = normTargetPath(s.sessionFile);
	// 当 target 与 conversationId / sessionFile（归一化，含路径尾段）或 sessionId 匹配时即命中目标会话
	const idMatched =
		Boolean(cid && cid === target) ||
		Boolean(sid && sid === target) ||
		Boolean(file && (file === target || file.endsWith(`/${target}`) || target.endsWith(`/${file}`)));
	if (!idMatched) return false;
	// 旧共享过渡带 targetOwner 时必须 owner 一致，避免不同 owner 同局部 id 误判
	return !t.targetOwner || sharedOwnerOf(s) === normTargetPath(t.targetOwner);
}
export function sessionStreamConversationId(msg: ServerMessage): string | null {
	const cid = "conversationId" in msg && typeof msg.conversationId === "string" ? msg.conversationId : null;
	return cid && SESSION_STREAM_MESSAGE_TYPES.has(msg.type) && !isClientTerminalStream(msg) ? cid : null;
}
function matchesSessionTarget(t: WorkspaceTransitionState, s?: TransitionTargetState | null): boolean {
	if (!s) return false;
	const [target, previewConv, previewFile] = [t.target, t.previewConversationId, t.previewSessionFile].map(
		normTargetPath,
	);
	const [cid, sid, file] = [s.conversationId, s.sessionId, s.sessionFile].map(normTargetPath);
	if ((previewConv && cid === previewConv) || (previewFile && file === previewFile)) return true;
	if (!target) return false;
	return (
		[cid, sid, file].includes(target) ||
		Boolean(sid && (sid.includes(target) || target.includes(sid))) ||
		Boolean(file && (file.includes(target) || target.includes(file) || file.endsWith(`/${target}`)))
	);
}

/** 切换过渡期丢弃旧会话在途帧；session 过渡 target 可能是路径/sessionId，按多标识匹配避免误丢目标首帧。 */
export function shouldDropMessageDuringTransition(
	t: WorkspaceTransitionState | null | undefined,
	msg: ServerMessage,
	currentState?: TransitionTargetState | null,
): boolean {
	if (!t || t.phase === "done" || t.phase === "error") return false;
	// 全局会话模型：带 expectedViewSeq 时按序号硬规则判定（旧帧 < expectedViewSeq 一律丢弃，>= 一律放行）
	if (typeof t.expectedViewSeq === "number") {
		if (msg.type === "snapshot" && typeof msg.state?.viewSeq === "number") {
			return msg.state.viewSeq < t.expectedViewSeq;
		}
		if (msg.type === "snapshot_delta") {
			const deltaSeq = (msg.state as { viewSeq?: unknown } | undefined)?.viewSeq;
			if (typeof deltaSeq === "number") return deltaSeq < t.expectedViewSeq;
		}
		// 消息未带 viewSeq（兼容未改造引擎/旧帧）：降级到既有 conversationId / sessionFile / targetOwner 匹配逻辑
	}
	const streamCid = sessionStreamConversationId(msg);
	if (t.kind === "conversation") {
		if (!t.target) return false;
		if (msg.type === "snapshot") return !matchesConversationTransition(t, msg.state);
		if (streamCid === null) return false;
		if (normTargetPath(streamCid) !== normTargetPath(t.target)) {
			// 放宽 peer 首帧误丢：目标为 sessionFile / peer 标识且当前已命中目标会话时放行
			return !matchesConversationTransition(t, currentState);
		}
		if (!t.targetOwner) return false;
		const streamOwner =
			msg.type === "snapshot_delta" ? sharedOwnerOf((msg as { state?: TransitionTargetState }).state) : "";
		return (streamOwner || sharedOwnerOf(currentState)) !== normTargetPath(t.targetOwner);
	}
	if (t.kind !== "session") return false;
	if (msg.type === "snapshot") return !matchesSessionTarget(t, msg.state);
	if (streamCid === null) return false;
	if (streamCid === t.previewConversationId || streamCid === t.target) return false;
	return !(currentState?.conversationId === streamCid && matchesSessionTarget(t, currentState));
}
