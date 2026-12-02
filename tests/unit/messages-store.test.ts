import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	getLiveMessagesSnapshot,
	pushMessageDelta,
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
		syncMessagesFromState(null);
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
});
