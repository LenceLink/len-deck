import { enqueueNotice } from "../notice-policy";
import type { ToolStatus, UiState } from "../types";
import type { Action, ChatState, WorkspaceTransitionState } from "./chat-types";

const MAX_LIVE_OUTPUT = 200_000;
const LIVE_OMIT_MARK = "LIVE_OMIT";
let reducerNoticeSeq = 900_000_000;

/** 连接断开导致乐观消息未送达时追加一条 error notice；无丢失时原样返回。 */
export function appendDisconnectLossNotice(
	notices: ChatState["notices"],
	droppedEchoCount: number,
	droppedAddCount: number,
): ChatState["notices"] {
	if (droppedEchoCount === 0 && droppedAddCount === 0) return notices;
	return enqueueNotice(notices, {
		id: ++reducerNoticeSeq,
		level: "error",
		text: "连接断开导致刚发送的消息未送达服务端，请重试",
		textEn: "Connection dropped before your last message reached the server — please retry",
	});
}

/** 清掉已完成工具调用的实时输出，减少快照后的状态残留。 */
export function pruneLiveOutputs(
	live: Map<string, { toolName: string; text: string }>,
	state: UiState,
): Map<string, { toolName: string; text: string }> {
	const completed = new Set<string>();
	for (const m of state.messages) {
		if (m.role === "toolResult" && m.toolCallId) completed.add(m.toolCallId);
		if (m.role === "bashExecution") completed.add(`bash-${m.id}`);
	}
	let next: Map<string, { toolName: string; text: string }> | null = null;
	for (const id of live.keys()) {
		if (completed.has(id)) {
			if (!next) next = new Map(live);
			next.delete(id);
		}
	}
	return next ?? live;
}

/** 清掉已落地工具结果的运行态状态。 */
export function pruneToolStatuses(statuses: Map<string, ToolStatus>, state: UiState): Map<string, ToolStatus> {
	if (statuses.size === 0) return statuses;
	const landed = new Set<string>();
	for (const m of state.messages) {
		if (m.role === "toolResult" && m.toolCallId) landed.add(m.toolCallId);
	}
	let next: Map<string, ToolStatus> | null = null;
	for (const id of statuses.keys()) {
		if (landed.has(id)) {
			if (!next) next = new Map(statuses);
			next.delete(id);
		}
	}
	return next ?? statuses;
}

/** 超长实时输出截断为尾部窗口，并保留省略标记。 */
export function capLiveOutput(text: string): string {
	return text.length > MAX_LIVE_OUTPUT
		? `…[${LIVE_OMIT_MARK}:${text.length - MAX_LIVE_OUTPUT}]…\n` + text.slice(text.length - MAX_LIVE_OUTPUT)
		: text;
}

function normPath(s?: string): string {
	return (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** 根据新快照内容判定进行中的工作区过渡是否命中目标/完成/失效。 */
export function resolveSnapshotTransition(
	prevTransition: WorkspaceTransitionState | null,
	prevConvId: string | undefined,
	engine: ChatState["engine"],
	next: Extract<Action, { type: "snapshot" }>["state"],
): WorkspaceTransitionState | null {
	let nextTransition = prevTransition;
	if (!nextTransition) return nextTransition;
	const normTarget = normPath(nextTransition.target);
	const normSessionFile = normPath(next.sessionFile);
	const normConvId = normPath(next.conversationId);
	const normSessionId = normPath(next.sessionId);
	const normSharedOwner = normPath(next.sharedConversation?.owner);
	const stateViewSeq = typeof next.viewSeq === "number" ? next.viewSeq : undefined;
	const expectedViewSeq = nextTransition.expectedViewSeq;
	const viewSeqMatched =
		typeof expectedViewSeq === "number" && typeof stateViewSeq === "number" && stateViewSeq >= expectedViewSeq;

	if (nextTransition.phase === "done" || nextTransition.phase === "error") {
		nextTransition = null;
	} else if (nextTransition.kind === "cwd" && normPath(next.cwd) === normTarget) {
		nextTransition = null;
	} else if (
		nextTransition.kind === "session" &&
		(normSessionFile === normTarget ||
			normSessionId === normTarget ||
			normConvId === normTarget ||
			(normSessionId && (normSessionId.includes(normTarget) || normTarget.includes(normSessionId))) ||
			(normSessionFile &&
				(normSessionFile.includes(normTarget) ||
					normSessionFile.endsWith("/" + normTarget) ||
					normTarget.endsWith("/" + normSessionFile))))
	) {
		nextTransition = null;
	} else if (
		nextTransition.kind === "conversation" &&
		(viewSeqMatched ||
			(normConvId === normTarget &&
				(!nextTransition.targetOwner || normSharedOwner === normPath(nextTransition.targetOwner))))
	) {
		// 命中目标视图（含 expectedViewSeq 匹配）：保留到 done 由最短可见时长延时清除，保证有明确加载反馈
		nextTransition =
			viewSeqMatched || nextTransition.targetOwner ? { ...nextTransition, phase: "done", progress: 100 } : null;
	} else if (nextTransition.kind === "engine" && normPath(engine) === normTarget) {
		nextTransition = null;
	} else if (
		nextTransition.kind === "new_chat" &&
		(!prevConvId || next.conversationId !== prevConvId || next.messages.length === 0)
	) {
		nextTransition = null;
	}
	return nextTransition;
}
