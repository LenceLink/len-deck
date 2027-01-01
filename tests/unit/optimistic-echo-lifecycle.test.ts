import { describe, expect, it } from "vitest";
import { reducer, DEFAULT_GOAL } from "../../web/src/chat/chat-reducer";
import {
	createOptimisticQueueTracker,
	isEchoTailMessage,
	reconcileOptimisticPromptEchoes,
	recordOptimisticQueueAdd,
} from "../../web/src/optimistic-queue";
import type { ChatState } from "../../web/src/chat/chat-state-types";
import type { UiMessage, UiState } from "../../web/src/types";

function makeUi(overrides: Partial<UiState> = {}): UiState {
	return {
		clientId: "c1",
		cwd: "/repo",
		workspaceRoots: [],
		homeDir: "/home/user",
		desktopDir: "/home/user/Desktop",
		sessionId: "s1",
		sessionFile: "/repo/s1.jsonl",
		conversationId: "conv-1",
		isEphemeral: false,
		sandbox: null,
		worktree: null,
		rev: 1,
		streamingMessage: null,
		isStreaming: false,
		model: { id: "m1", name: "Model 1", provider: "p1", vision: true },
		thinkingLevel: "medium",
		availableThinkingLevels: ["low", "medium", "high"],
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
			tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
			cost: 0,
			contextUsage: { tokens: 15, contextWindow: 128000, percent: 0.01 },
		},
		messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 1000 }],
		...overrides,
	};
}

function makeChat(ui: UiState): ChatState {
	return {
		status: "open",
		ready: true,
		state: ui,
		optimisticQueue: createOptimisticQueueTracker(),
		notices: [],
		goal: { ...DEFAULT_GOAL },
		engine: "pi",
	} as unknown as ChatState;
}

describe("乐观回显生命周期（拒绝回执 / 编辑截断 / 附件尾部）", () => {
	it("prompt_rejected 按 clientTurnId 精确收回回显，不误伤同会话其他在途消息", () => {
		const s0 = makeChat(makeUi());
		const s1 = reducer(s0, { type: "optimistic_prompt_echo", text: "第一条", clientTurnId: "ct-1" });
		const s2 = reducer(s1, { type: "optimistic_prompt_echo", text: "第二条", clientTurnId: "ct-2" });
		expect(s2.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-1", "echo-2"]);

		const rejected = reducer(s2, {
			type: "prompt_rejected",
			conversationId: "conv-1",
			clientTurnId: "ct-1",
			text: "第一条",
		});
		expect(rejected.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-2"]);
		expect(rejected.optimisticQueue.echoes.map((e) => e.clientTurnId)).toEqual(["ct-2"]);

		// 对不上 ID 也不该动任何气泡
		const untouched = reducer(rejected, {
			type: "prompt_rejected",
			conversationId: "conv-1",
			clientTurnId: "ct-missing",
			text: "无关正文",
		});
		expect(untouched.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-2"]);
	});

	it("prompt_rejected 收回回显时连同同批附件卡片一起清理", () => {
		const s0 = makeChat(makeUi());
		const sent = reducer(s0, {
			type: "optimistic_prompt_echo",
			text: "看图",
			clientTurnId: "ct-1",
			attachments: [{ path: "", mode: "quote", quote: { role: "assistant", messageId: "a-1", text: "被引用片段" } }],
		});
		expect(sent.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-1", "echo-1-att-0"]);

		const rejected = reducer(sent, {
			type: "prompt_rejected",
			conversationId: "conv-1",
			clientTurnId: "ct-1",
			text: "看图",
		});
		expect(rejected.state!.messages.map((m) => m.id)).toEqual(["u-1"]);
		expect(rejected.optimisticQueue.echoes).toHaveLength(0);
	});

	it("prompt_rejected 收回流式期间插入的乐观排队项", () => {
		const s0 = makeChat(makeUi({ isStreaming: true }));
		const added = reducer(s0, {
			type: "optimistic_queue_add",
			text: "插队消息",
			clientTurnId: "ct-1",
		});
		expect(added.state!.queue.steering).toEqual(["插队消息"]);
		expect(added.optimisticQueue.adds).toHaveLength(1);

		const rejected = reducer(added, {
			type: "prompt_rejected",
			conversationId: "conv-1",
			clientTurnId: "ct-1",
			text: "插队消息",
		});
		expect(rejected.state!.queue.steering).toEqual([]);
		expect(rejected.optimisticQueue.adds).toHaveLength(0);
	});

	it("编辑截断会清掉在途回显，下一条快照不会把它复活", () => {
		const s0 = makeChat(makeUi());
		const sent = reducer(s0, { type: "optimistic_prompt_echo", text: "在途消息", clientTurnId: "ct-1" });
		expect(sent.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-1"]);

		const truncated = reducer(sent, { type: "optimistic_truncate_from_message", messageId: "u-1" });
		expect(truncated.state!.messages).toEqual([]);
		expect(truncated.optimisticQueue.echoes).toHaveLength(0);

		const snap = makeUi({
			rev: 5,
			messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "改写后的提问" }], timestamp: 1200 }],
		});
		const out = reconcileOptimisticPromptEchoes(truncated.optimisticQueue, snap, 1500);
		expect(out.state.messages.map((m) => m.id)).toEqual(["u-1"]);
	});

	it("尾部是附件卡片时仍识别为乐观回显尾部", () => {
		const echoUser: UiMessage = {
			id: "echo-1",
			role: "user",
			content: [{ type: "text", text: "看图" }],
			timestamp: 1,
		};
		const card: UiMessage = {
			id: "echo-1-att-0",
			role: "custom",
			customType: "file",
			content: [],
			timestamp: 1,
		};
		expect(isEchoTailMessage([echoUser, card])).toBe(true);
		expect(
			isEchoTailMessage([{ id: "u-1", role: "user", content: [{ type: "text", text: "已落账" }], timestamp: 1 }, card]),
		).toBe(false);
		expect(isEchoTailMessage([{ id: "a-1", role: "assistant", content: [], timestamp: 1 }])).toBe(false);
	});

	it("同一毫秒入队两条不同正文时乐观条目 ID 不重复", () => {
		const ui = makeUi({
			isStreaming: true,
			queue: { steering: [], followUp: [], entries: { steering: [], followUp: [] } },
		});
		const a = recordOptimisticQueueAdd(createOptimisticQueueTracker(), ui, { text: "A", now: 1000 });
		const b = recordOptimisticQueueAdd(a.tracker, a.state, { text: "B", now: 1000 });
		const ids = b.state!.queue.entries!.steering.map((e) => e.id);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("乐观截断将 rev 置为 -1，阻止旧基线 snapshot_delta(replaceTail) 二次截断前置消息", () => {
		const initial = {
			...makeChat(
				makeUi({
					rev: 10,
					messages: [
						{ id: "u-1", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 1000 },
						{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
						{ id: "u-2", role: "user", content: [{ type: "text", text: "第二轮" }], timestamp: 2000 },
						{ id: "a-2", role: "assistant", content: [{ type: "text", text: "答2" }], timestamp: 2001 },
					],
				}),
			),
			liveOutputs: new Map(),
			toolStatuses: new Map(),
		} as unknown as ChatState;

		const truncated = reducer(initial, { type: "optimistic_truncate_from_message", messageId: "u-2" });
		expect(truncated.state!.rev).toBe(-1);
		expect(truncated.state!.messages.map((m) => m.id)).toEqual(["u-1", "a-1"]);

		const echoed = reducer(truncated, { type: "optimistic_prompt_echo", text: "第二轮", clientTurnId: "ct-reask" });
		expect(echoed.state!.messages.map((m) => m.id)).toEqual(["u-1", "a-1", "echo-1"]);

		// 即使收到基于旧 rev=10 的 replaceTail=2 增量帧，也必须因 rev 失配而拒绝，不能抹掉 u-1 / a-1
		const afterStaleDelta = reducer(echoed, {
			type: "snapshot_delta",
			msg: {
				type: "snapshot_delta",
				conversationId: "conv-1",
				rev: 11,
				baseRev: 10,
				replaceTail: 2,
				appended: [
					{
						id: "u-2-new",
						role: "user",
						content: [{ type: "text", text: "第二轮" }],
						timestamp: 3000,
						clientTurnId: "ct-reask",
					},
				],
				state: { ...makeUi({ rev: 11 }), rev: 11 },
			},
		});
		expect(afterStaleDelta.state!.messages.map((m) => m.id)).toEqual(["u-1", "a-1", "echo-1"]);
		expect(afterStaleDelta.state!.rev).toBe(-1);

		// 收到服务端全量 snapshot 后恢复正整数 rev 并保留第一轮历史与在途回显
		const afterFull = reducer(afterStaleDelta, {
			type: "snapshot",
			state: makeUi({
				rev: 11,
				messages: [
					{ id: "u-1", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 1000 },
					{ id: "a-1", role: "assistant", content: [{ type: "text", text: "答1" }], timestamp: 1001 },
				],
			}),
		});
		expect(afterFull.state!.rev).toBe(11);
		expect(afterFull.state!.messages.map((m) => m.id)).toEqual(["u-1", "a-1", "echo-1"]);
	});
});
