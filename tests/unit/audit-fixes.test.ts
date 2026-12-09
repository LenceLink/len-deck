import { describe, expect, it, vi } from "vitest";
import { getLiveMessagesSnapshot, pushMessageDelta, syncMessagesFromState } from "../../web/src/messages-store";
import { resetStateForConversationSwitch } from "../../web/src/chat/state-ownership";
import { reduceSessionAction } from "../../web/src/chat/reducer-session";
import type { ChatState } from "../../web/src/chat/chat-state-types";
import type { UiMessage, UiState } from "../../web/src/types";

describe("audit fixes regression", () => {
	it("messages-store: 外部 state 变动（如乐观排队）不会用旧 streamingMessage 覆盖本地 message_delta", () => {
		const initialStream: UiMessage = {
			id: "streaming",
			role: "assistant",
			content: [{ type: "text", text: "hello" }],
			timestamp: 1,
		};
		const state1 = {
			conversationId: "conv-1",
			messages: [],
			streamingMessage: initialStream,
			isStreaming: true,
			queue: { steering: [], followUp: [] },
			stats: { tokens: { input: 10, output: 5 } },
		} as unknown as UiState;

		syncMessagesFromState(state1);
		// 流式 delta 推进局部快照
		pushMessageDelta({
			type: "message_delta",
			conversationId: "conv-1",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " world!" },
			usage: { input: 10, output: 12 },
		} as any);
		const afterDelta = (getLiveMessagesSnapshot().streamingMessage?.content[0] as any)?.text;
		expect(afterDelta).toContain("world!");

		// 模拟用户发送排队消息导致 chat.state 浅拷贝变化，但 state.streamingMessage 引用未变
		const state2 = {
			...state1,
			queue: { steering: [], followUp: ["queued"] },
		} as unknown as UiState;
		syncMessagesFromState(state2);
		// 本地增量必须保留，不被旧主状态回退
		expect((getLiveMessagesSnapshot().streamingMessage?.content[0] as any)?.text).toBe(afterDelta);
		expect(getLiveMessagesSnapshot().tokens?.output).toBe(12);

		// 服务端下发新的 streamingMessage 引用（或清空）时才刷新
		syncMessagesFromState({
			...state2,
			streamingMessage: null,
			isStreaming: false,
		} as unknown as UiState);
		expect(getLiveMessagesSnapshot().streamingMessage).toBeNull();
	});

	it("state-ownership: 切会话时清空 liveOutputs 与 toolStatuses", () => {
		const reset = resetStateForConversationSwitch();
		expect(reset.liveOutputs).toBeInstanceOf(Map);
		expect(reset.liveOutputs?.size).toBe(0);
		expect(reset.toolStatuses).toBeInstanceOf(Map);
		expect(reset.toolStatuses?.size).toBe(0);
	});

	it("reducer-session: 仅服务端 error notice 才回滚乐观排队消息", () => {
		const queued = {
			notices: [],
			state: {
				conversationId: "conv-1",
				queue: { steering: [], followUp: ["queued msg"] },
			},
			optimisticQueue: {
				adds: [
					{
						id: "opt-1",
						conversationId: "conv-1",
						kind: "followUp" as const,
						text: "queued msg",
						createdAt: 1,
					},
				],
				removes: [],
			},
		} as unknown as ChatState;

		// 客户端本地 toast 不应回滚
		const afterLocalErr = reduceSessionAction(queued, {
			type: "notice",
			notice: { id: 1, level: "error", text: "file preview failed" },
		});
		expect(afterLocalErr?.optimisticQueue.adds).toHaveLength(1);

		// 服务端 warning 也不应回滚
		const afterServerWarn = reduceSessionAction(queued, {
			type: "notice",
			notice: { id: 2, level: "warning", text: "rate limit warning" },
			fromServer: true,
		});
		expect(afterServerWarn?.optimisticQueue.adds).toHaveLength(1);

		// 服务端 error notice 才回滚
		const afterServerErr = reduceSessionAction(queued, {
			type: "notice",
			notice: { id: 3, level: "error", text: "server rejected prompt" },
			fromServer: true,
		});
		expect(afterServerErr?.optimisticQueue.adds).toHaveLength(0);
	});

	it("multi-engine: switchActiveEngine 在 ensureAttached 失败时回滚 activeEngine 并通知客户端", async () => {
		const { MultiEngineBroker } = await import("../../server/multi-engine");
		const sent: any[] = [];
		const onEngineChanged = vi.fn();
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "dsh"],
			ensureEngine: () => {
				throw new Error("engine offline");
			},
			probeEngine: async () => ({ installed: true }),
			send: (msg) => {
				sent.push(msg);
				return true;
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, managed: true }) as any,
			onEngineChanged,
		});

		expect(await broker.switchActiveEngine("dsh")).toBeNull();
		expect(broker.getActiveEngine()).toBe("pi");
		expect(onEngineChanged).toHaveBeenLastCalledWith("pi");
		expect(sent.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
	});
});
