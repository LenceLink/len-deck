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
	sharedConversation?: { owner?: string | null; conversationId?: string | null } | null;
};
export const normTargetPath = (s?: string | null): string =>
	(s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const sharedOwnerOf = (s?: TransitionTargetState | null): string => normTargetPath(s?.sharedConversation?.owner);
function matchesConversationTransition(t: WorkspaceTransitionState, s?: TransitionTargetState | null): boolean {
	if (!t.target || !s) return false;
	if (normTargetPath(s.conversationId) !== normTargetPath(t.target)) return false;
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
	const streamCid = sessionStreamConversationId(msg);
	if (t.kind === "conversation") {
		if (!t.target) return false;
		if (msg.type === "snapshot") return !matchesConversationTransition(t, msg.state);
		if (streamCid === null) return false;
		if (normTargetPath(streamCid) !== normTargetPath(t.target)) return true;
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
