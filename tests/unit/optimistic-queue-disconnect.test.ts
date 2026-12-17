import { describe, expect, it } from "vitest";
import {
	createOptimisticQueueTracker,
	markOptimisticPromptEchoQueued,
	markOptimisticQueueDisconnected,
	reconcileOptimisticPromptEchoes,
	reconcileOptimisticQueue,
	recordOptimisticPromptEcho,
	recordOptimisticQueueAdd,
} from "../../web/src/optimistic-queue";
import { reduceSessionAction } from "../../web/src/chat/reducer-session";
import type { ChatState } from "../../web/src/chat/chat-types";
import type { UiState } from "../../web/src/types";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
	return {
		conversationId: "conv-1",
		cwd: "/tmp/proj",
		rev: 1,
		isStreaming: false,
		completionPending: false,
		messages: [],
		queue: { steering: [], followUp: [] },
		...overrides,
	} as unknown as UiState;
}

describe("optimistic queue disconnect reconciliation", () => {
	it("drops unconfirmed echo on reconnect snapshot and reports droppedDisconnected", () => {
		const initial = makeUiState();
		const recorded = recordOptimisticPromptEcho(createOptimisticQueueTracker(), initial, {
			text: "发个大视频",
			clientTurnId: "turn-1",
		});
		expect(recorded.tracker.echoes).toHaveLength(1);
		expect(recorded.state?.messages).toHaveLength(1);

		const marked = markOptimisticQueueDisconnected(recorded.tracker, 1000);
		expect(marked.echoes[0]?.disconnectedAt).toBe(1000);

		const serverSnapshot = makeUiState({ messages: [], isStreaming: false, completionPending: false });
		const res = reconcileOptimisticPromptEchoes(marked, serverSnapshot, 2000);
		expect(res.droppedDisconnected).toHaveLength(1);
		expect(res.tracker.echoes).toHaveLength(0);
		expect(res.state.messages).toHaveLength(0);
	});

	it("does not misclassify echo as lost when server snapshot reports completionPending (promptInFlight)", () => {
		const initial = makeUiState();
		const recorded = recordOptimisticPromptEcho(createOptimisticQueueTracker(), initial, {
			text: "大附件受理中",
			clientTurnId: "turn-inflight",
		});
		const marked = markOptimisticQueueDisconnected(recorded.tracker, 1000);

		const serverSnapshot = makeUiState({ messages: [], isStreaming: false, completionPending: true });
		const res = reconcileOptimisticPromptEchoes(marked, serverSnapshot, 2000);
		expect(res.droppedDisconnected).toHaveLength(0);
		expect(res.tracker.echoes).toHaveLength(1);
	});

	it("does not report dropped if reconnect snapshot already persisted the message", () => {
		const initial = makeUiState();
		const recorded = recordOptimisticPromptEcho(createOptimisticQueueTracker(), initial, {
			text: "成功送达的消息",
			clientTurnId: "turn-ok",
		});
		const marked = markOptimisticQueueDisconnected(recorded.tracker, 1000);

		const serverSnapshot = makeUiState({
			messages: [
				{
					id: "u-1",
					role: "user",
					clientTurnId: "turn-ok",
					content: [{ type: "text", text: "成功送达的消息" }],
					timestamp: 1500,
				} as any,
			],
		});
		const res = reconcileOptimisticPromptEchoes(marked, serverSnapshot, 2000);
		expect(res.droppedDisconnected).toHaveLength(0);
		expect(res.tracker.echoes).toHaveLength(0);
		expect(res.state.messages).toHaveLength(1);
	});

	it("preserves server-acknowledged queued echo and add (queuedAt set) across disconnect", () => {
		const initial = makeUiState();
		const recordedEcho = recordOptimisticPromptEcho(createOptimisticQueueTracker(), initial, {
			text: "压缩期排队消息",
			clientTurnId: "turn-queued",
		});
		const recordedBoth = recordOptimisticQueueAdd(recordedEcho.tracker, makeUiState({ isStreaming: true }), {
			text: "压缩期排队消息",
			queue: true,
			engine: "pi",
			clientTurnId: "turn-queued-add",
		});
		const acked = markOptimisticPromptEchoQueued(recordedBoth.tracker, "conv-1", "压缩期排队消息", 900);
		const marked = markOptimisticQueueDisconnected(acked, 1000);
		expect(marked.echoes[0]?.disconnectedAt).toBeUndefined();
		expect(marked.adds[0]?.disconnectedAt).toBeUndefined();

		const res = reconcileOptimisticPromptEchoes(marked, makeUiState(), 2000);
		expect(res.droppedDisconnected).toHaveLength(0);
		expect(res.tracker.echoes).toHaveLength(1);
	});

	it("retains cross-conversation disconnected echo past TTL until target conversation snapshot arrives", () => {
		const recorded = recordOptimisticPromptEcho(
			createOptimisticQueueTracker(),
			makeUiState({ conversationId: "conv-A" }),
			{
				text: "会话A断连消息",
				clientTurnId: "turn-A",
			},
		);
		const marked = markOptimisticQueueDisconnected(recorded.tracker, 1000);

		// 切到会话 B 且已超过 15s TTL，不应静默丢弃 conv-A 的断连记录
		const resB = reconcileOptimisticPromptEchoes(marked, makeUiState({ conversationId: "conv-B" }), 30_000);
		expect(resB.droppedDisconnected).toHaveLength(0);
		expect(resB.tracker.echoes).toHaveLength(1);
	});

	it("drops unconfirmed optimistic queue add after disconnect when missing on reconnect", () => {
		const streamingState = makeUiState({ isStreaming: true });
		const recorded = recordOptimisticQueueAdd(createOptimisticQueueTracker(), streamingState, {
			text: "插队消息",
			queue: true,
			engine: "pi",
			clientTurnId: "turn-q1",
		});
		expect(recorded.tracker.adds).toHaveLength(1);

		const marked = markOptimisticQueueDisconnected(recorded.tracker, 1000);
		const res = reconcileOptimisticQueue(marked, makeUiState({ isStreaming: true }), 2000);
		expect(res.droppedDisconnectedAdds).toHaveLength(1);
		expect(res.tracker.adds).toHaveLength(0);
		expect(res.state.queue.followUp).toHaveLength(0);
	});

	it("pushes error notice in reducer on snapshot and snapshot_delta, and marks onWake connecting status", () => {
		const initialUi = makeUiState({ rev: 5 });
		const recorded = recordOptimisticPromptEcho(createOptimisticQueueTracker(), initialUi, {
			text: "断连丢失消息",
			clientTurnId: "turn-lost",
		});
		const chatState: ChatState = {
			status: "open",
			ready: true,
			engine: "pi",
			state: recorded.state,
			optimisticQueue: recorded.tracker,
			notices: [],
			terminals: [],
			hostMetrics: null,
			latencyMs: null,
			sessions: [],
			liveOutputs: new Map(),
			toolStatuses: new Map(),
			approval: null,
			approvals: [],
			goal: { reviewing: false },
		} as unknown as ChatState;

		// onWake 直接跳 connecting（未先收到 closed）也应标记断连
		const waking = reduceSessionAction(chatState, { type: "status", status: "connecting" })!;
		expect(waking.optimisticQueue.echoes[0]?.disconnectedAt).toBeTypeOf("number");

		// snapshot_delta 同样触发回收和错误提示
		const afterDelta = reduceSessionAction(waking, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				baseRev: 5,
				state: { rev: 6, isStreaming: false, completionPending: false },
				appended: [],
			} as any,
		})!;
		expect(afterDelta.state?.messages).toHaveLength(0);
		expect(afterDelta.notices).toHaveLength(1);
		expect(afterDelta.notices[0]?.level).toBe("error");
		expect(afterDelta.notices[0]?.text).toContain("未送达");
	});
});
