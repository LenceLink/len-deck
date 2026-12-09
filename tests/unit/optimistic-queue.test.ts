import { describe, expect, it } from "vitest";
import {
	createOptimisticQueueTracker,
	formatOptimisticQueuedPrompt,
	markOptimisticPromptEchoQueued,
	OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS,
	OPTIMISTIC_ECHO_TTL_MS,
	reconcileOptimisticPromptEchoes,
	reconcileOptimisticQueue,
	recordOptimisticPromptEcho,
	recordOptimisticQueueAdd,
	recordOptimisticQueueRemove,
	rollbackUnconfirmedOptimisticAdds,
} from "../../web/src/optimistic-queue";
import { formatQueuedPromptDisplay, formatStreamingPrompt, splitQuotedPrompt } from "../../server/text-quote";
import { createQueuedEntry, removeQueuedEntry } from "../../server/queue-utils";
import type { UiState } from "../../web/src/types";

function makeBaseState(overrides?: Partial<UiState>): UiState {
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
		isStreaming: true,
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
		messages: [
			{
				id: "u-1",
				role: "user",
				content: [{ type: "text", text: "初始问题" }],
				timestamp: 1000,
			},
		],
		...overrides,
	};
}

describe("前端排队与插队消息乐观更新与快照对账 (optimistic-queue)", () => {
	it("流式期间按 Enter（steer）与点排队（followUp）立即在本地生成乐观排队气泡", () => {
		const tracker0 = createOptimisticQueueTracker();
		const state0 = makeBaseState();

		const step1 = recordOptimisticQueueAdd(tracker0, state0, {
			text: "先停一下，优先修这个 bug",
			queue: false,
			engine: "pi",
			now: 1000,
		});
		expect(step1.state?.queue.steering).toEqual(["先停一下，优先修这个 bug"]);
		expect(step1.state?.queue.followUp).toEqual([]);
		expect(step1.tracker.adds).toHaveLength(1);

		const step2 = recordOptimisticQueueAdd(step1.tracker, step1.state, {
			text: "跑完后再帮我补一下单测",
			queue: true,
			engine: "pi",
			now: 1010,
		});
		expect(step2.state?.queue.steering).toEqual(["先停一下，优先修这个 bug"]);
		expect(step2.state?.queue.followUp).toEqual(["跑完后再帮我补一下单测"]);
		expect(step2.tracker.adds).toHaveLength(2);
	});

	it("在途旧快照（早于服务端入队处理）到达时不冲掉乐观气泡，服务端确认后无缝交接且不重复", () => {
		const tracker0 = createOptimisticQueueTracker();
		const state0 = makeBaseState();

		const added = recordOptimisticQueueAdd(tracker0, state0, {
			text: "插队消息 A",
			queue: false,
			now: 1000,
		});
		expect(added.state?.queue.steering).toEqual(["插队消息 A"]);

		const staleServerSnapshot = makeBaseState({
			rev: 2,
			queue: { steering: [], followUp: [] },
		});
		const afterStale = reconcileOptimisticQueue(added.tracker, staleServerSnapshot, 1020);
		expect(afterStale.state.queue.steering).toEqual(["插队消息 A"]);
		expect(afterStale.tracker.adds).toHaveLength(1);

		const confirmedServerSnapshot = makeBaseState({
			rev: 3,
			queue: { steering: ["插队消息 A"], followUp: [] },
		});
		const afterConfirmed = reconcileOptimisticQueue(afterStale.tracker, confirmedServerSnapshot, 1050);
		expect(afterConfirmed.state.queue.steering).toEqual(["插队消息 A"]);
		expect(afterConfirmed.tracker.adds).toHaveLength(0);
	});

	it("支持连续发送两条完全相同的排队/插队文字（如连续两次发“继续”），逐条核销不吞不重", () => {
		const tracker0 = createOptimisticQueueTracker();
		const stateWithOne = makeBaseState({
			queue: { steering: ["继续"], followUp: [] },
		});

		const addedSecond = recordOptimisticQueueAdd(tracker0, stateWithOne, {
			text: "继续",
			queue: false,
			now: 2000,
		});
		expect(addedSecond.state?.queue.steering).toEqual(["继续", "继续"]);
		expect(addedSecond.tracker.adds[0]?.baselineQueueMatches).toBe(1);

		const staleSnap = makeBaseState({
			rev: 2,
			queue: { steering: ["继续"], followUp: [] },
		});
		const rec1 = reconcileOptimisticQueue(addedSecond.tracker, staleSnap, 2010);
		expect(rec1.state.queue.steering).toEqual(["继续", "继续"]);
		expect(rec1.tracker.adds).toHaveLength(1);

		const confirmedSnap = makeBaseState({
			rev: 3,
			queue: { steering: ["继续", "继续"], followUp: [] },
		});
		const rec2 = reconcileOptimisticQueue(rec1.tracker, confirmedSnap, 2030);
		expect(rec2.state.queue.steering).toEqual(["继续", "继续"]);
		expect(rec2.tracker.adds).toHaveLength(0);
	});

	it("带引用与图片/文件附件的流式提问在乐观阶段即可解析展示，且兼容服务端视觉桥重写", () => {
		const formatted = formatOptimisticQueuedPrompt("请看图和引用", [
			{
				path: "",
				mode: "quote",
				quote: { text: "const x = 1;", messageId: "m1", role: "assistant" },
			},
			{
				path: "src/index.ts",
				mode: "lines",
				lines: { start: 10, end: 20 },
			},
			{
				path: "",
				imageData: "data:image/png;base64,AAA",
				name: "shot.png",
			},
		]);

		const parsed = splitQuotedPrompt(formatted);
		expect(parsed.text).toBe("请看图和引用");
		expect(parsed.quotes).toHaveLength(1);
		expect(parsed.attachments).toEqual([
			{ type: "image", name: "shot.png" },
			{ type: "file", name: "index.ts", path: "src/index.ts", lines: { start: 10, end: 20 } },
		]);

		const tracker0 = createOptimisticQueueTracker();
		const state0 = makeBaseState();
		const added = recordOptimisticQueueAdd(tracker0, state0, {
			text: "请看图和引用",
			attachments: [
				{
					path: "",
					mode: "quote",
					quote: { text: "const x = 1;", messageId: "m1", role: "assistant" },
				},
				{
					path: "",
					imageData: "data:image/png;base64,AAA",
					name: "shot.png",
				},
			],
			queue: false,
			now: 3000,
		});

		const serverFormattedWithVisionBridge = formatStreamingPrompt(
			"请看图和引用",
			["<vision-bridge>\n这是一张报错截图\n</vision-bridge>"],
			[{ text: "const x = 1;", messageId: "m1", role: "assistant" }],
			["shot.png"],
		);
		const serverSnap = makeBaseState({
			rev: 2,
			queue: { steering: [serverFormattedWithVisionBridge], followUp: [] },
		});
		const reconciled = reconcileOptimisticQueue(added.tracker, serverSnap, 3500);
		expect(reconciled.state.queue.steering).toEqual([serverFormattedWithVisionBridge]);
		expect(reconciled.tracker.adds).toHaveLength(0);
	});

	it("点击 ✕ 或 ↩（queue_remove）立即移除气泡，且抵消在途旧快照的闪回", () => {
		const tracker0 = createOptimisticQueueTracker();
		const state0 = makeBaseState({
			queue: { steering: [], followUp: ["待撤回消息"] },
		});

		const removed = recordOptimisticQueueRemove(tracker0, state0, {
			kind: "followUp",
			text: "待撤回消息",
			index: 0,
			now: 4000,
		});
		expect(removed.state?.queue.followUp).toEqual([]);
		expect(removed.tracker.removes).toHaveLength(1);

		const staleSnap = makeBaseState({
			rev: 2,
			queue: { steering: [], followUp: ["待撤回消息"] },
		});
		const afterStale = reconcileOptimisticQueue(removed.tracker, staleSnap, 4050);
		expect(afterStale.state.queue.followUp).toEqual([]);
		expect(afterStale.tracker.removes).toHaveLength(1);

		const confirmedSnap = makeBaseState({
			rev: 3,
			queue: { steering: [], followUp: [] },
		});
		const afterConfirmed = reconcileOptimisticQueue(afterStale.tracker, confirmedSnap, 4100);
		expect(afterConfirmed.state.queue.followUp).toEqual([]);
		expect(afterConfirmed.tracker.removes).toHaveLength(0);
	});

	it("服务端返回 error / warning 通知时立即回滚未落账的乐观气泡", () => {
		const tracker0 = createOptimisticQueueTracker();
		const state0 = makeBaseState();
		const added = recordOptimisticQueueAdd(tracker0, state0, {
			text: "将被拒绝的消息",
			queue: false,
			now: 5000,
		});
		expect(added.state?.queue.steering).toEqual(["将被拒绝的消息"]);

		const rolled = rollbackUnconfirmedOptimisticAdds(added.tracker, added.state);
		expect(rolled.state?.queue.steering).toEqual([]);
		expect(rolled.tracker.adds).toHaveLength(0);
	});

	it("非流式态、斜杠命令、审查者模式（delegateMode）与目标审查回合 steer 不产生错误乐观入队", () => {
		const tracker0 = createOptimisticQueueTracker();

		const idleState = makeBaseState({ isStreaming: false });
		expect(recordOptimisticQueueAdd(tracker0, idleState, { text: "普通消息" }).tracker.adds).toHaveLength(0);

		const streamingState = makeBaseState({ isStreaming: true });
		expect(recordOptimisticQueueAdd(tracker0, streamingState, { text: "/compact" }).tracker.adds).toHaveLength(0);

		const delegateState = makeBaseState({ isStreaming: true, delegateMode: true });
		expect(recordOptimisticQueueAdd(tracker0, delegateState, { text: "转交执行会话" }).tracker.adds).toHaveLength(0);

		expect(
			recordOptimisticQueueAdd(tracker0, streamingState, {
				text: "审查中插话",
				queue: false,
				goalReviewing: true,
			}).tracker.adds,
		).toHaveLength(0);
	});

	it("空闲态发送立即本地回显用户气泡，快照落账后无缝消解不重复", () => {
		const tracker0 = createOptimisticQueueTracker();
		const idleState = makeBaseState({ isStreaming: false, rev: 1 });

		const sent = recordOptimisticPromptEcho(tracker0, idleState, { text: "你好", now: 1000 });
		expect(sent.state).not.toBeNull();
		expect(sent.state!.messages).toHaveLength(2);
		const echo = sent.state!.messages[1];
		expect(echo.id.startsWith("echo-")).toBe(true);
		expect(echo.role).toBe("user");
		expect(echo.content).toEqual([{ type: "text", text: "你好" }]);
		expect(sent.tracker.echoes).toHaveLength(1);
		expect(sent.tracker.echoes[0].baselineUserMsgMatches).toBe(0);

		const staleSnap = makeBaseState({ isStreaming: false, rev: 1 });
		const afterStale = reconcileOptimisticPromptEchoes(sent.tracker, staleSnap, 1100);
		expect(afterStale.state.messages).toHaveLength(2);
		expect(afterStale.tracker.echoes).toHaveLength(1);

		const landedSnap = makeBaseState({
			isStreaming: false,
			rev: 2,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 1000 },
				{ id: "u-2", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1100 },
			],
		});
		const afterLanded = reconcileOptimisticPromptEchoes(sent.tracker, landedSnap, 1200);
		expect(afterLanded.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2"]);
		expect(afterLanded.tracker.echoes).toHaveLength(0);

		const sent2 = recordOptimisticPromptEcho(createOptimisticQueueTracker(), makeBaseState({ isStreaming: false }), {
			text: "会被拒绝的消息",
			now: 2000,
		});
		const rolled = rollbackUnconfirmedOptimisticAdds(sent2.tracker, sent2.state);
		expect(rolled.state?.messages).toHaveLength(1);
		expect(rolled.tracker.echoes).toHaveLength(0);

		const sent3 = recordOptimisticPromptEcho(createOptimisticQueueTracker(), makeBaseState({ isStreaming: false }), {
			text: "落账慢的消息",
			now: 3000,
		});
		const expired = reconcileOptimisticPromptEchoes(sent3.tracker, sent3.state!, 3000 + OPTIMISTIC_ECHO_TTL_MS + 1);
		expect(expired.state.messages).toHaveLength(1);
		expect(expired.tracker.echoes).toHaveLength(0);
	});

	it("跨会话回显按 TTL 过期：切走再回来不再幽灵展示（issue #705）", () => {
		const tracker0 = createOptimisticQueueTracker();
		const convA = makeBaseState({ isStreaming: false, conversationId: "conv-A" });
		const sent = recordOptimisticPromptEcho(tracker0, convA, { text: "A 的待确认消息", now: 1000 });
		expect(sent.tracker.echoes).toHaveLength(1);
		const convB = makeBaseState({ isStreaming: false, conversationId: "conv-B" });
		const onB = reconcileOptimisticPromptEchoes(sent.tracker, convB, 1100);
		expect(onB.state.messages.some((m) => m.id.startsWith("echo-"))).toBe(false);
		expect(onB.tracker.echoes).toHaveLength(1);
		const backA = makeBaseState({ isStreaming: false, conversationId: "conv-A" });
		const expired = reconcileOptimisticPromptEchoes(onB.tracker, backA, 1000 + OPTIMISTIC_ECHO_TTL_MS + 1);
		expect(expired.state.messages.some((m) => m.id.startsWith("echo-"))).toBe(false);
		expect(expired.tracker.echoes).toHaveLength(0);
	});

	it("基线计数防误消解：先前已有同文本消息时，回显气泡等待新落账的那一条", () => {
		const stateWithDup = makeBaseState({
			isStreaming: false,
			messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 900 }],
		});
		const sent = recordOptimisticPromptEcho(createOptimisticQueueTracker(), stateWithDup, { text: "你好", now: 1000 });
		expect(sent.tracker.echoes[0].baselineUserMsgMatches).toBe(1);

		const staleSnap = makeBaseState({
			isStreaming: false,
			messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 900 }],
		});
		const afterStale = reconcileOptimisticPromptEchoes(sent.tracker, staleSnap, 1100);
		expect(afterStale.tracker.echoes).toHaveLength(1);

		const landedSnap = makeBaseState({
			isStreaming: false,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 900 },
				{ id: "u-2", role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1100 },
			],
		});
		const afterLanded = reconcileOptimisticPromptEchoes(sent.tracker, landedSnap, 1200);
		expect(afterLanded.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2"]);
		expect(afterLanded.tracker.echoes).toHaveLength(0);
	});

	it("压缩期间入队的回执让回显气泡不再按 TTL 消失，真正的消息落账时才收掉", () => {
		const tracker0 = createOptimisticQueueTracker();
		const idle = makeBaseState({ isStreaming: false });
		const sent = recordOptimisticPromptEcho(tracker0, idle, { text: "压缩时发的话", now: 1000 });
		expect(sent.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-1"]);

		const queued = markOptimisticPromptEchoQueued(sent.tracker, "conv-1", "压缩时发的话", 1200);
		expect(queued.echoes[0].queuedAt).toBe(1200);

		// 压缩远比 15 秒长：过了旧 TTL 气泡也必须在（压缩还没结束，服务端不会有新快照）
		const stillGated = makeBaseState({ isStreaming: false, rev: 2 });
		const afterTtl = reconcileOptimisticPromptEchoes(queued, stillGated, 1000 + OPTIMISTIC_ECHO_TTL_MS + 30_000);
		expect(afterTtl.state.messages.map((m) => m.id)).toEqual(["u-1", "echo-1"]);
		expect(afterTtl.tracker.echoes).toHaveLength(1);

		// 压缩结束、排空的那条消息真的落账：回显按正文对账收掉，不重复也不幽灵
		const landed = makeBaseState({
			isStreaming: false,
			rev: 3,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 1000 },
				{ id: "u-2", role: "user", content: [{ type: "text", text: "压缩时发的话" }], timestamp: 1400 },
			],
		});
		const afterLanded = reconcileOptimisticPromptEchoes(afterTtl.tracker, landed, 1500);
		expect(afterLanded.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2"]);
		expect(afterLanded.tracker.echoes).toHaveLength(0);
	});

	it("没有入队回执的回显仍然按 15 秒 TTL 回收（不变成永久幽灵）", () => {
		const tracker0 = createOptimisticQueueTracker();
		const idle = makeBaseState({ isStreaming: false });
		const sent = recordOptimisticPromptEcho(tracker0, idle, { text: "被拒绝的消息", now: 1000 });
		// 回执对不上正文时不能误标（否则被拒的消息会永久挂在会话里）
		const unmatched = markOptimisticPromptEchoQueued(sent.tracker, "conv-1", "完全不同的正文", 1100);
		expect(unmatched).toBe(sent.tracker);

		const expired = reconcileOptimisticPromptEchoes(
			unmatched,
			makeBaseState({ isStreaming: false }),
			1000 + OPTIMISTIC_ECHO_TTL_MS + 1,
		);
		expect(expired.state.messages.map((m) => m.id)).toEqual(["u-1"]);
		expect(expired.tracker.echoes).toHaveLength(0);
	});

	it("带引用文字、图片与文件附件发送时，首帧生成与服务端同构的 user 气泡与折叠 custom/file 卡片并在对账后完整清理", () => {
		const tracker0 = createOptimisticQueueTracker();
		const idle = makeBaseState({ isStreaming: false });
		const sent = recordOptimisticPromptEcho(tracker0, idle, {
			text: "帮我看下",
			attachments: [
				{
					path: "",
					mode: "quote",
					quote: { role: "assistant", messageId: "a-1", text: "被引用片段" },
				},
				{
					path: "shot.png",
					name: "shot.png",
					imageData: "AAAA",
					mimeType: "image/png",
					size: 3,
				},
				{
					path: "/tmp/demo.ts",
					name: "demo.ts",
					mode: "lines",
					lines: { start: 10, end: 20 },
				},
			],
			now: 2000,
		});
		const echoUser = sent.state!.messages.find((m) => m.id === "echo-1")!;
		expect(echoUser.content).toEqual([{ type: "text", text: "帮我看下" }]);
		const echoQuote = sent.state!.messages.find((m) => m.id === "echo-1-att-0")!;
		expect(echoQuote).toMatchObject({
			role: "custom",
			customType: "file",
			details: { mode: "quote", quote: { role: "assistant", messageId: "a-1", text: "被引用片段" } },
		});
		const echoImg = sent.state!.messages.find((m) => m.id === "echo-1-att-1")!;
		expect(echoImg).toMatchObject({
			role: "custom",
			customType: "file",
			content: [{ type: "image", dataUrl: "data:image/png;base64,AAAA" }],
			details: { name: "shot.png", mode: "image", size: 3 },
		});
		const echoFile = sent.state!.messages.find((m) => m.id === "echo-1-att-2")!;
		expect(echoFile).toMatchObject({
			role: "custom",
			customType: "file",
			details: { name: "demo.ts", path: "/tmp/demo.ts", mode: "lines", isDir: false, startLine: 10, endLine: 20 },
		});

		// 回滚时连同全部 -att-i 卡片一并清除，不残留幽灵卡片
		const rolled = rollbackUnconfirmedOptimisticAdds(sent.tracker, sent.state!);
		expect(rolled.state!.messages.some((m) => m.id.startsWith("echo-1"))).toBe(false);
	});

	it("流式启动的快照会剥离残留回显气泡（防幽灵消息）", () => {
		const tracker0 = createOptimisticQueueTracker();
		const idleState = makeBaseState({ isStreaming: false });
		const sent = recordOptimisticPromptEcho(tracker0, idleState, { text: "触发流式的消息", now: 1000 });
		expect(sent.state!.messages).toHaveLength(2);

		const streamingSnap = makeBaseState({
			isStreaming: true,
			rev: 5,
			messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 1000 }],
		});
		const after = reconcileOptimisticPromptEchoes(sent.tracker, streamingSnap, 1100);
		expect(after.state.messages.map((m) => m.id)).toEqual(["u-1"]);
		expect(after.tracker.echoes).toHaveLength(0);
	});

	it("带 clientTurnId 发送附件时，流式半成品快照按 ID 与附件序号精确补位（支持乱序落账与超时/assistant 回收）", () => {
		const tracker0 = createOptimisticQueueTracker();
		const idleState = makeBaseState({ isStreaming: false });
		const sent = recordOptimisticPromptEcho(tracker0, idleState, {
			text: "测试",
			clientTurnId: "ct-1",
			attachments: [
				{ path: "", mode: "quote", quote: { role: "assistant", messageId: "a-1", text: "恢复为" } },
				{ path: "/tmp/a.ts", name: "a.ts", mode: "reference" },
			],
			now: 1000,
		});
		expect(sent.state!.messages.map((m) => m.id)).toEqual(["u-1", "echo-1", "echo-1-att-0", "echo-1-att-1"]);
		expect(sent.state!.messages[1]).toMatchObject({ clientTurnId: "ct-1" });
		expect(sent.state!.messages[2]).toMatchObject({ clientTurnId: "ct-1", clientAttachmentIndex: 0 });
		expect(sent.state!.messages[3]).toMatchObject({ clientTurnId: "ct-1", clientAttachmentIndex: 1 });

		// 中间快照 1：isStreaming=true 且真实 user 已按 clientTurnId 落账，但 2 张附件都还没到 → 精确保留 2 张附件
		const partialSnap1 = makeBaseState({
			isStreaming: true,
			rev: 2,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 900 },
				{ id: "u-2", role: "user", clientTurnId: "ct-1", content: [{ type: "text", text: "测试" }], timestamp: 1050 },
			],
		});
		const afterPartial1 = reconcileOptimisticPromptEchoes(sent.tracker, partialSnap1, 1100);
		expect(afterPartial1.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2", "echo-1-att-0", "echo-1-att-1"]);
		expect(afterPartial1.tracker.echoes).toHaveLength(1);

		// 中间快照 2：哪怕第 2 张附件（index=1）先落账、第 1 张（index=0）还没到 → 精确只补 index=0，不按数量瞎猜
		const partialSnap2 = makeBaseState({
			isStreaming: true,
			rev: 3,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 900 },
				{ id: "u-2", role: "user", clientTurnId: "ct-1", content: [{ type: "text", text: "测试" }], timestamp: 1050 },
				{
					id: "c-2",
					role: "custom",
					customType: "file",
					clientTurnId: "ct-1",
					clientAttachmentIndex: 1,
					content: [],
					timestamp: 1051,
				},
			],
		});
		const afterPartial2 = reconcileOptimisticPromptEchoes(afterPartial1.tracker, partialSnap2, 1150);
		expect(afterPartial2.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2", "c-2", "echo-1-att-0"]);
		expect(afterPartial2.tracker.echoes).toHaveLength(1);

		// 完整快照：2 张真实附件都按序号落账 → 彻底回收乐观回显
		const fullSnap = makeBaseState({
			isStreaming: true,
			rev: 4,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 900 },
				{ id: "u-2", role: "user", clientTurnId: "ct-1", content: [{ type: "text", text: "测试" }], timestamp: 1050 },
				{
					id: "c-1",
					role: "custom",
					customType: "file",
					clientTurnId: "ct-1",
					clientAttachmentIndex: 0,
					content: [],
					timestamp: 1051,
				},
				{
					id: "c-2",
					role: "custom",
					customType: "file",
					clientTurnId: "ct-1",
					clientAttachmentIndex: 1,
					content: [],
					timestamp: 1052,
				},
			],
		});
		const afterFull = reconcileOptimisticPromptEchoes(afterPartial2.tracker, fullSnap, 1200);
		expect(afterFull.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2", "c-1", "c-2"]);
		expect(afterFull.tracker.echoes).toHaveLength(0);

		// 超时兜底：超过 OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS 自动回收
		const afterTimeout = reconcileOptimisticPromptEchoes(
			afterPartial1.tracker,
			partialSnap1,
			1000 + OPTIMISTIC_ECHO_ATTACHMENT_WAIT_MS + 1,
		);
		expect(afterTimeout.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2"]);
		expect(afterTimeout.tracker.echoes).toHaveLength(0);

		// assistant 落账兜底：本轮 assistant 写入后立即回收
		const withAssistant = makeBaseState({
			isStreaming: false,
			rev: 5,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "初始问题" }], timestamp: 900 },
				{ id: "u-2", role: "user", clientTurnId: "ct-1", content: [{ type: "text", text: "测试" }], timestamp: 1050 },
				{ id: "a-2", role: "assistant", content: [{ type: "text", text: "收到" }], timestamp: 1200 },
			],
		});
		const afterAssistant = reconcileOptimisticPromptEchoes(afterPartial1.tracker, withAssistant, 1250);
		expect(afterAssistant.state.messages.map((m) => m.id)).toEqual(["u-1", "u-2", "a-2"]);
		expect(afterAssistant.tracker.echoes).toHaveLength(0);
	});

	it("entries 存在时增删乐观队列同步更新 entries，且 agy-acp 关闭 agySteerOnSend 时归入 followUp", () => {
		const tracker0 = createOptimisticQueueTracker();
		const base = makeBaseState({
			isStreaming: true,
			queue: {
				steering: ["已存在"],
				followUp: [],
				entries: { steering: [{ id: "q-1", text: "已存在" }], followUp: [] },
			},
		});
		const added = recordOptimisticQueueAdd(tracker0, base, {
			text: "新消息",
			engine: "agy-acp",
			agySteerOnSend: true,
			now: 1000,
		});
		expect(added.state!.queue.entries?.steering.map((e) => e.text)).toEqual(["已存在", "新消息"]);

		const removed = recordOptimisticQueueRemove(added.tracker, added.state, {
			kind: "steer",
			text: "新消息",
			index: 1,
			now: 1100,
		});
		expect(removed.state!.queue.entries?.steering.map((e) => e.text)).toEqual(["已存在"]);

		const followAdded = recordOptimisticQueueAdd(tracker0, base, {
			text: "关闭插队开关时发的消息",
			engine: "agy-acp",
			agySteerOnSend: false,
			now: 1200,
		});
		expect(followAdded.state!.queue.steering).toEqual(["已存在"]);
		expect(followAdded.state!.queue.followUp).toEqual(["关闭插队开关时发的消息"]);
		expect(followAdded.state!.queue.entries?.followUp.map((e) => e.text)).toEqual(["关闭插队开关时发的消息"]);
	});

	it("带文字引用的插队消息经 formatQueuedPromptDisplay 下发后与乐观气泡精准合并，不会出现两条重复气泡", () => {
		const quoteAttachment = {
			name: "引用",
			path: "",
			mode: "quote" as const,
			quote: { text: "such", messageId: "a-1", role: "assistant" as const },
		};
		const base = makeBaseState({ isStreaming: true });
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), base, {
			text: "测试",
			attachments: [quoteAttachment],
			engine: "agy-acp",
			agySteerOnSend: true,
			now: 2000,
		});
		expect(added.state!.queue.steering).toHaveLength(1);

		// 服务端 universal-session 使用 formatQueuedPromptDisplay 格式化 queue.steering 并保留 entries 原始结构
		const serverSnap = makeBaseState({
			isStreaming: true,
			queue: {
				steering: [formatQueuedPromptDisplay("测试", [quoteAttachment])],
				followUp: [],
				entries: {
					steering: [{ id: "q-1", text: "测试", attachments: [quoteAttachment], createdAt: 2005, committed: false }],
					followUp: [],
				},
			},
		});
		const reconciled = reconcileOptimisticQueue(added.tracker, serverSnap, 2050);
		expect(reconciled.tracker.adds).toHaveLength(0);
		expect(reconciled.state.queue.steering).toHaveLength(1);
		expect(reconciled.state.queue.entries?.steering).toHaveLength(1);
	});

	it("携带附件的队列消息在乐观对账后保留 entries/committed/attachments，且按裸文本或格式化文本删除均能命中", () => {
		const fileAtt = { path: "/repo/a.ts", name: "a.ts", mode: "reference" as const };
		const base = makeBaseState({
			isStreaming: true,
			queue: {
				steering: ["已提交"],
				followUp: [],
				entries: {
					steering: [{ id: "q-committed", text: "已提交", createdAt: 1000, committed: true }],
					followUp: [],
				},
			},
		});
		// 1. 发送带附件的乐观插队，entries 中保留 attachments
		const added = recordOptimisticQueueAdd(createOptimisticQueueTracker(), base, {
			text: "看看这个文件",
			attachments: [fileAtt],
			engine: "agy-acp",
			agySteerOnSend: true,
			now: 2000,
		});
		expect(added.state!.queue.entries?.steering).toHaveLength(2);
		expect(added.state!.queue.entries?.steering[1]?.attachments).toEqual([fileAtt]);

		// 2. 在途旧快照到达：reconcile 后必须保留服务端已提交条目的 id 与 committed=true，以及乐观条目的 attachments
		const reconciledOld = reconcileOptimisticQueue(added.tracker, base, 2050);
		expect(reconciledOld.state.queue.entries?.steering).toHaveLength(2);
		expect(reconciledOld.state.queue.entries?.steering[0]).toMatchObject({ id: "q-committed", committed: true });
		expect(reconciledOld.state.queue.entries?.steering[1]?.attachments).toEqual([fileAtt]);

		// 3. 服务端确认入队后，前端从 entries 裸文本点退回/删除，乐观删除与在途旧快照抵消均生效
		const formatted = formatQueuedPromptDisplay("看看这个文件", [fileAtt]);
		const serverConfirmed = makeBaseState({
			isStreaming: true,
			queue: {
				steering: ["已提交", formatted],
				followUp: [],
				entries: {
					steering: [
						{ id: "q-committed", text: "已提交", createdAt: 1000, committed: true },
						{ id: "q-file", text: "看看这个文件", attachments: [fileAtt], createdAt: 2010, committed: false },
					],
					followUp: [],
				},
			},
		});
		const afterConfirm = reconcileOptimisticQueue(reconciledOld.tracker, serverConfirmed, 2100);
		const removed = recordOptimisticQueueRemove(afterConfirm.tracker, afterConfirm.state, {
			kind: "steer",
			text: "看看这个文件",
			index: 1,
			now: 2200,
		});
		expect(removed.state!.queue.steering).toEqual(["已提交"]);
		expect(removed.state!.queue.entries?.steering.map((e) => e.id)).toEqual(["q-committed"]);

		// 在途旧快照（仍含第 2 条）到达时被抵消且仍保留第 1 条的 committed=true
		const afterStale = reconcileOptimisticQueue(removed.tracker, serverConfirmed, 2250);
		expect(afterStale.state.queue.steering).toEqual(["已提交"]);
		expect(afterStale.state.queue.entries?.steering).toEqual([
			{ id: "q-committed", text: "已提交", createdAt: 1000, committed: true },
		]);

		// 4. 服务端 removeQueuedEntry 用前端乐观 id + 格式化文本（含纯附件空正文）也能精准移除
		const entryWithFile = createQueuedEntry("", { id: "q-only-file", attachments: [fileAtt] });
		const entryFormatted = formatQueuedPromptDisplay("", [fileAtt]);
		expect(removeQueuedEntry([entryWithFile], { id: "opt-999", text: entryFormatted, index: 0 })).toEqual([]);
	});
});
