import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cancelPendingMessageDeltas,
	flushPendingMessageDeltas,
	getLiveMessagesSnapshot,
	pushMessageDelta,
	setMessageDeltaBatchingForTest,
	subscribeLiveMessages,
	syncMessagesFromState,
} from "../../web/src/messages-store";
import type { UiState } from "../../web/src/types";

function makeState(overrides: Partial<UiState> = {}): UiState {
	return {
		clientId: "c1",
		cwd: "/tmp",
		workspaceRoots: [],
		homeDir: "/home/user",
		desktopDir: "/home/user/Desktop",
		sessionId: "s1",
		sessionFile: "/tmp/s1.jsonl",
		conversationId: "conv-1",
		isEphemeral: false,
		sandbox: null,
		worktree: null,
		rev: 1,
		streamingMessage: null,
		isStreaming: false,
		model: { id: "m1", name: "Model 1", provider: "p1", vision: true },
		thinkingLevel: "off",
		availableThinkingLevels: ["off"],
		queue: { steering: [], followUp: [] },
		errorMessage: undefined,
		retry: null,
		compaction: null,
		pendingQuestion: null,
		actionSuggestions: null,
		pendingApproval: null,
		plan: null,
		planMode: false,
		delegateMode: false,
		delegateConvId: null,
		agentPreset: { id: "standard", name: "全功能", locked: true },
		permission: "workspace-write-never",
		tools: [],
		version: 1,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 1,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: 0, contextWindow: 128000, percent: 0 },
		},
		messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }],
		...overrides,
	};
}

describe("messages-store", () => {
	beforeEach(() => {
		setMessageDeltaBatchingForTest(null);
		cancelPendingMessageDeltas();
		syncMessagesFromState(null);
	});
	afterEach(() => {
		setMessageDeltaBatchingForTest(null);
		cancelPendingMessageDeltas();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("syncs messages and streamingMessage from UiState and notifies listeners", () => {
		const listener = vi.fn();
		const unsub = subscribeLiveMessages(listener);

		const st = makeState();
		syncMessagesFromState(st);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(getLiveMessagesSnapshot().conversationId).toBe("conv-1");
		expect(getLiveMessagesSnapshot().messages).toHaveLength(1);

		// 相同引用不重复通知
		syncMessagesFromState(st);
		expect(listener).toHaveBeenCalledTimes(1);

		unsub();
	});

	it("applies message_delta only for the active conversation without mutating messages array", () => {
		const st = makeState({ isStreaming: true });
		syncMessagesFromState(st);
		const prevMessagesRef = getLiveMessagesSnapshot().messages;

		// 非当前会话的 delta 应忽略
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-other",
			seq: 1,
			messageId: "a1",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ignored" },
		});
		expect(getLiveMessagesSnapshot().streamingMessage).toBeNull();

		// 当前会话的 delta 应增量更新 streamingMessage，同时保持 messages 引用不变
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			seq: 2,
			messageId: "a1",
			usage: { input: 10, output: 5, total: 15 },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello " },
		});
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			seq: 3,
			messageId: "a1",
			usage: { input: 10, output: 8, total: 18 },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world" },
		});

		const snap = getLiveMessagesSnapshot();
		expect(snap.messages).toBe(prevMessagesRef);
		expect(snap.streamingMessage?.id).toBe("a1");
		expect(snap.streamingMessage?.content).toEqual([{ type: "text", text: "hello world" }]);
		expect(snap.tokens).toEqual({ input: 10, output: 8, cacheRead: 0, cacheWrite: 0, total: 18 });
	});

	it("clears local streamingMessage on turn end even when state.streamingMessage stayed null, and ignores late deltas", () => {
		const userMsg = { id: "m1", role: "user" as const, content: [{ type: "text" as const, text: "hi" }] };
		const stStart = makeState({ isStreaming: true, streamingMessage: null, messages: [userMsg] });
		syncMessagesFromState(stStart);

		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			seq: 1,
			messageId: "a1",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello" },
		});
		expect(getLiveMessagesSnapshot().streamingMessage?.id).toBe("a1");

		// 流式进行中若本地 UI 字段变化触发 sync，应继续保留局部 streamingMessage
		syncMessagesFromState({ ...stStart, queue: { steering: ["next"], followUp: [] } });
		expect(getLiveMessagesSnapshot().streamingMessage?.id).toBe("a1");

		// 回合结束：a1 已落盘进 messages 且 streamingMessage 仍为 null，局部 streamingMessage 必须清空
		const assistantMsg = { id: "a1", role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] };
		syncMessagesFromState(
			makeState({
				isStreaming: false,
				streamingMessage: null,
				messages: [userMsg, assistantMsg],
			}),
		);
		expect(getLiveMessagesSnapshot().streamingMessage).toBeNull();

		// 迟到的同 ID message_delta 不得重建 streamingMessage
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			seq: 2,
			messageId: "a1",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " late" },
		});
		expect(getLiveMessagesSnapshot().streamingMessage).toBeNull();
	});

	it("batches same-frame chunks before applyMessageDelta and flushes via RAF or background timeout fallback", () => {
		vi.useFakeTimers();
		const rafQueue: FrameRequestCallback[] = [];
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		});
		vi.stubGlobal("cancelAnimationFrame", vi.fn());
		setMessageDeltaBatchingForTest(true);

		const st = makeState({ isStreaming: true });
		syncMessagesFromState(st);
		const listener = vi.fn();
		const unsub = subscribeLiveMessages(listener);

		// 同帧连续 5 个 text_delta 应合并为一个 chunk，尚未触发通知
		for (let i = 0; i < 5; i++) {
			pushMessageDelta({
				type: "message_delta",
				conversationId: "conv-1",
				seq: i + 1,
				messageId: "a1",
				usage: { input: 10, output: i + 1, total: 11 + i },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `p${i}-` },
			});
		}
		expect(listener).toHaveBeenCalledTimes(0);
		expect(getLiveMessagesSnapshot().streamingMessage).toBeNull();

		// 触发 RAF：一次合并提交，仅通知 1 次
		const cb = rafQueue.shift()!;
		cb(16);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(getLiveMessagesSnapshot().streamingMessage?.content).toEqual([{ type: "text", text: "p0-p1-p2-p3-p4-" }]);
		expect(getLiveMessagesSnapshot().tokens).toMatchObject({ output: 5, total: 15 });

		// 后台标签页 RAF 不触发时，80ms setTimeout 兜底必须刷新
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			seq: 6,
			messageId: "a1",
			usage: { input: 10, output: 9, total: 19 },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "bg" },
		});
		expect(listener).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(80);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(getLiveMessagesSnapshot().streamingMessage?.content).toEqual([{ type: "text", text: "p0-p1-p2-p3-p4-bg" }]);

		// 切会话必须 cancel 残留 pending delta，不能串号到新会话
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			seq: 7,
			messageId: "a1",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "stale" },
		});
		syncMessagesFromState(makeState({ conversationId: "conv-2", isStreaming: false }));
		expect(flushPendingMessageDeltas()).toBe(false);
		expect(getLiveMessagesSnapshot().conversationId).toBe("conv-2");
		expect(getLiveMessagesSnapshot().streamingMessage).toBeNull();

		// P1-1 回归：同帧 pending delta 入队后，在 RAF 触发前发生同会话无关字段更新，不能因早退吞帧
		const baseConv3 = makeState({ conversationId: "conv-3", isStreaming: true });
		syncMessagesFromState(baseConv3);
		const callsBeforeUnrelated = listener.mock.calls.length;
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-3",
			seq: 1,
			messageId: "a3",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello" },
		});
		// 模拟同会话无关字段浅拷贝更新（messages / streamingMessage / stats 引用均未变）
		syncMessagesFromState({ ...baseConv3, queue: { steering: [], followUp: [] } });
		expect(listener.mock.calls.length).toBe(callsBeforeUnrelated + 1);
		expect(getLiveMessagesSnapshot().streamingMessage?.content).toEqual([{ type: "text", text: "hello" }]);

		unsub();
	});
});
