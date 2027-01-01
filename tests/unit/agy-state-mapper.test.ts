import { describe, expect, it } from "vitest";
import type { AgyStateUpdateEnvelope } from "../../server/universal/agy/agy-connect-client.js";
import {
	AgyCascadeProjection,
	isAgyStatusRunning,
	parseAgyDurationMs,
	parseAgyTimestampMs,
} from "../../server/universal/agy/agy-state-mapper.js";

/** 构造一帧 stepsUpdate（indices 与 steps 一一对应） */
function stepsEnvelope(
	indices: number[],
	steps: Array<Record<string, unknown>>,
	totalLength?: number,
	extra: Record<string, unknown> = {},
): AgyStateUpdateEnvelope {
	return {
		update: {
			conversationId: "conv-1",
			mainTrajectoryUpdate: { stepsUpdate: { indices, steps, totalLength } },
			...extra,
		},
	};
}

const plannerStep = (overrides: Record<string, unknown> = {}) => ({
	type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
	plannerResponse: { thinking: "", response: "", ...overrides },
});

describe("parseAgyTimestampMs / parseAgyDurationMs", () => {
	it("时间戳支持 ISO 字符串、protobuf Timestamp 与秒/毫秒数字，无效返回 undefined", () => {
		expect(parseAgyTimestampMs("2024-01-02T03:04:05Z")).toBe(Date.parse("2024-01-02T03:04:05Z"));
		expect(parseAgyTimestampMs({ seconds: 1704164645, nanos: 500_000_000 })).toBe(1704164645500);
		expect(parseAgyTimestampMs(1704164645000)).toBe(1704164645000);
		expect(parseAgyTimestampMs(1704164645)).toBe(1704164645000);
		expect(parseAgyTimestampMs("not-a-date")).toBeUndefined();
		expect(parseAgyTimestampMs(0)).toBeUndefined();
	});

	it("时长支持 protobuf Duration 字符串与 { seconds, nanos } 对象，无效返回 undefined", () => {
		expect(parseAgyDurationMs("1.234s")).toBe(1234);
		expect(parseAgyDurationMs({ seconds: 2, nanos: 250_000_000 })).toBe(2250);
		expect(parseAgyDurationMs(1500)).toBe(1500);
		expect(parseAgyDurationMs("fast")).toBeUndefined();
		expect(parseAgyDurationMs({})).toBeUndefined();
	});
});

describe("AgyCascadeProjection", () => {
	it("稀疏索引覆写：只下发变化 step，未下发的保留，同索引重复下发以最新为准", () => {
		const p = new AgyCascadeProjection("conv-1");
		p.applyEnvelope(
			stepsEnvelope(
				[0, 1],
				[
					{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { userResponse: "你好" } },
					plannerStep({ response: "第一版" }),
				],
				2,
			),
		);
		p.applyEnvelope(stepsEnvelope([1], [plannerStep({ response: "第二版" })], 2));
		const snap = p.buildSnapshot();
		expect(snap.messages.map((m) => m.id)).toEqual(["agy-live-u-0", "agy-live-a-1"]);
		expect(snap.messages[1].content).toEqual([{ type: "text", text: "第二版" }]);
		expect(snap.maxStepIndex).toBe(1);
	});

	it("thinking / text 差分：只发射新增片段，内容未增长时不重复发射", () => {
		const p = new AgyCascadeProjection("conv-1");
		const d1 = p.applyEnvelope(stepsEnvelope([0], [plannerStep({ thinking: "思", response: "答" })], 1));
		expect(d1).toEqual([
			{ type: "thinking_delta", stepIndex: 0, delta: "思", timestamp: undefined, durationMs: undefined },
			{ type: "text_delta", stepIndex: 0, delta: "答" },
		]);
		const d2 = p.applyEnvelope(stepsEnvelope([0], [plannerStep({ thinking: "思考中", response: "答案" })], 1));
		expect(d2).toEqual([
			{ type: "thinking_delta", stepIndex: 0, delta: "考中", timestamp: undefined, durationMs: undefined },
			{ type: "text_delta", stepIndex: 0, delta: "案" },
		]);
		const d3 = p.applyEnvelope(stepsEnvelope([0], [plannerStep({ thinking: "思考中", response: "答案" })], 1));
		expect(d3).toEqual([]);
		// modifiedResponse 改写前缀时不切错位后缀（不产重复文本），但 buildSnapshot 呈现最新完整文本
		const d4 = p.applyEnvelope(stepsEnvelope([0], [plannerStep({ modifiedResponse: "修订答案" })], 1));
		expect(d4).toEqual([]);
		expect(p.buildSnapshot().messages[0].content).toEqual([{ type: "text", text: "修订答案" }]);
	});

	it("totalLength 回滚截断会同步清理已记录的 toolCalls，重新执行同一 toolCallId 仍可正常 start/end", () => {
		const p = new AgyCascadeProjection("conv-rb");
		p.applyEnvelope(
			stepsEnvelope(
				[0, 1],
				[
					plannerStep({ toolCalls: [{ id: "tc-rb", name: "run_command", argumentsJson: '{"cmd":"ls"}' }] }),
					{
						type: "CORTEX_STEP_TYPE_RUN_COMMAND",
						status: "CORTEX_STEP_STATUS_DONE",
						metadata: { toolCall: { id: "tc-rb", name: "run_command" } },
						runCommand: { output: "ok1" },
					},
				],
				2,
			),
		);
		// 回滚裁剪掉 step 1
		p.applyEnvelope(stepsEnvelope([], [], 1));
		// 重新生成 step 1（复用同一 toolCallId）必须能再次触发 tool_end
		const reEnd = p.applyEnvelope(
			stepsEnvelope(
				[1],
				[
					{
						type: "CORTEX_STEP_TYPE_RUN_COMMAND",
						status: "CORTEX_STEP_STATUS_DONE",
						metadata: { toolCall: { id: "tc-rb", name: "run_command" } },
						runCommand: { output: "ok2" },
					},
				],
				2,
			),
		);
		expect(reEnd).toEqual([
			{
				type: "tool_end",
				stepIndex: 1,
				toolCallId: "tc-rb",
				toolName: "run_command",
				resultText: "ok2",
				isError: false,
			},
		]);
	});

	it("tool_start / tool_end：toolCalls 触发 start（参数 JSON 解析），工具结果 step 终态触发 end 并带 isError", () => {
		const p = new AgyCascadeProjection("conv-1");
		const start = p.applyEnvelope(
			stepsEnvelope(
				[1],
				[
					plannerStep({
						toolCalls: [
							{ id: "tc-1", name: "run_command", argumentsJson: '{"command":"ls"}' },
							{ id: "tc-1", name: "run_command" },
						],
					}),
				],
				3,
			),
		);
		expect(start).toEqual([
			{ type: "tool_start", stepIndex: 1, toolCallId: "tc-1", toolName: "run_command", args: { command: "ls" } },
		]);
		const end = p.applyEnvelope(
			stepsEnvelope(
				[2],
				[
					{
						type: "CORTEX_STEP_TYPE_RUN_COMMAND",
						status: "CORTEX_STEP_STATUS_FAILED",
						metadata: { toolCall: { id: "tc-1", name: "run_command" } },
						runCommand: { output: "boom" },
					},
				],
				3,
			),
		);
		expect(end).toEqual([
			{
				type: "tool_end",
				stepIndex: 2,
				toolCallId: "tc-1",
				toolName: "run_command",
				resultText: "boom",
				isError: true,
			},
		]);
		// 重复下发同一终态（完整 step）不重复发射
		const resultStep = {
			type: "CORTEX_STEP_TYPE_RUN_COMMAND",
			status: "CORTEX_STEP_STATUS_FAILED",
			metadata: { toolCall: { id: "tc-1", name: "run_command" } },
			runCommand: { output: "boom" },
		};
		expect(p.applyEnvelope(stepsEnvelope([2], [resultStep], 3))).toEqual([]);
		const snap = p.buildSnapshot();
		expect(snap.messages.map((m) => m.role)).toEqual(["assistant", "toolResult"]);
		// 该 step 无文本，仅产出 toolCall 块（快照按 toolCalls 原样逐条输出，去重只发生在差分层）
		expect(snap.messages[0].content).toEqual([
			{ type: "toolCall", id: "tc-1", name: "run_command", argumentsText: '{"command":"ls"}' },
			{ type: "toolCall", id: "tc-1", name: "run_command" },
		]);
		expect(snap.messages[1]).toMatchObject({ role: "toolResult", toolCallId: "tc-1", isError: true });
	});

	it("clientMessageId 本端去重：登记后回推的 USER_INPUT 不再发射 external_user_message，未登记的正常发射", () => {
		const p = new AgyCascadeProjection("conv-1");
		p.registerLocalClientMessageId("local-1");
		const deltas = p.applyEnvelope(
			stepsEnvelope(
				[0, 1],
				[
					{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { clientMessageId: "local-1", userResponse: "本端发的" } },
					{
						type: "CORTEX_STEP_TYPE_USER_INPUT",
						userInput: { clientMessageId: "ext-1", items: [{ text: "外部发的" }] },
					},
				],
				2,
			),
		);
		expect(deltas).toEqual([
			{ type: "external_user_message", stepIndex: 1, clientMessageId: "ext-1", text: "外部发的", timestamp: undefined },
		]);
	});

	it("USER_INPUT 携带 [Attachments] 区块时，差分正文与快照均拆为纯正文 + 附件卡片", () => {
		const p = new AgyCascadeProjection("conv-att");
		const raw = "这个效果是啥\n\n[Attachments]\n<quote>\n现在能校验\n</quote>";
		const deltas = p.applyEnvelope(
			stepsEnvelope([0], [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { userResponse: raw } }], 1),
		);
		expect(deltas).toEqual([
			{
				type: "external_user_message",
				stepIndex: 0,
				clientMessageId: undefined,
				text: "这个效果是啥",
				timestamp: undefined,
			},
		]);
		const snap = p.buildSnapshot();
		expect(snap.messages.map((m) => m.id)).toEqual(["agy-live-u-0", "agy-live-u-0-att-0"]);
		expect(snap.messages[0].content).toEqual([{ type: "text", text: "这个效果是啥" }]);
		expect(snap.messages[1]).toMatchObject({
			role: "custom",
			customType: "file",
			details: { mode: "quote", quote: { text: "现在能校验", messageId: "", role: "" } },
		});
	});

	it("回滚截断：totalLength 变小时清理越界 step，其游标一并清空（重新下发可再次发射）", () => {
		const p = new AgyCascadeProjection("conv-1");
		p.applyEnvelope(
			stepsEnvelope(
				[0, 1, 2],
				[
					{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { userResponse: "q" } },
					plannerStep({ response: "a1" }),
					plannerStep({ response: "a2" }),
				],
				3,
			),
		);
		expect(p.getMaxStepIndex()).toBe(2);
		p.applyEnvelope(stepsEnvelope([], [], 2));
		expect(p.getMaxStepIndex()).toBe(1);
		expect(p.buildSnapshot().messages.map((m) => m.id)).toEqual(["agy-live-u-0", "agy-live-a-1"]);
		// 索引 2 游标已清空：回滚后重新下发同样文本会再次发射差分
		expect(p.applyEnvelope(stepsEnvelope([2], [plannerStep({ response: "a2" })], 3))).toEqual([
			{ type: "text_delta", stepIndex: 2, delta: "a2" },
		]);
	});

	it("思考块 timestamp / durationMs 严格来自 step.metadata 与 plannerResponse.thinkingDuration，缺失不伪造", () => {
		const p = new AgyCascadeProjection("conv-1");
		p.applyEnvelope(
			stepsEnvelope(
				[0, 1],
				[plannerStep({ thinking: "想一想", thinkingDuration: "2.5s" }), plannerStep({ thinking: "再想想" })],
				2,
			),
		);
		p.applyEnvelope(
			stepsEnvelope(
				[0],
				[
					{
						type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
						metadata: { createdAt: "2024-05-06T07:08:09Z", generatorModel: "model-a" },
						plannerResponse: { thinking: "想一想", thinkingDuration: "2.5s" },
					},
				],
				2,
			),
		);
		const snap = p.buildSnapshot();
		expect(snap.messages[0].content[0]).toEqual({
			type: "thinking",
			thinking: "想一想",
			timestamp: Date.parse("2024-05-06T07:08:09Z"),
			durationMs: 2500,
		});
		expect(snap.messages[0].model).toBe("model-a");
		expect(snap.messages[1].content[0]).toEqual({ type: "thinking", thinking: "再想想" });
		// 首帧（无 metadata）发射的 delta 不得伪造 timestamp/durationMs
		const q = new AgyCascadeProjection("conv-2");
		const [d] = q.applyEnvelope(stepsEnvelope([0], [plannerStep({ thinking: "x" })], 1));
		expect(d).toMatchObject({ type: "thinking_delta", timestamp: undefined, durationMs: undefined });
	});

	it("未知 CortexStep.type 与残缺字段安全容错：不抛异常、不产生消息", () => {
		const p = new AgyCascadeProjection("conv-1");
		const deltas = p.applyEnvelope(
			stepsEnvelope(
				[0, 1, 2, 3],
				[
					{ type: "CORTEX_STEP_TYPE_FUTURE_THING", payload: { foo: 1 } },
					{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE" },
					{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: "not-an-object" },
					{ type: "CORTEX_STEP_TYPE_RUN_COMMAND" },
				],
				4,
			),
		);
		expect(deltas).toEqual([]);
		expect(p.buildSnapshot().messages).toEqual([]);
		// 整个 update 缺失或 malformed 也安全
		expect(p.applyEnvelope({} as AgyStateUpdateEnvelope)).toEqual([]);
		expect(p.applyEnvelope({ update: "bad" } as unknown as AgyStateUpdateEnvelope)).toEqual([]);
	});

	it("status / fullyIdle 变化派发 status 事件，上下文用量按 used/max 计算", () => {
		const p = new AgyCascadeProjection("conv-1");
		const deltas = p.applyEnvelope(
			stepsEnvelope([], [], 0, {
				status: "CASCADE_RUN_STATUS_RUNNING",
				contextWindowUsage: { usedTokens: 500, maxTokens: 1000 },
			}),
		);
		expect(deltas).toEqual([
			{ type: "status", status: "CASCADE_RUN_STATUS_RUNNING", isRunning: true, fullyIdle: false },
		]);
		expect(p.buildSnapshot()).toMatchObject({
			status: "CASCADE_RUN_STATUS_RUNNING",
			isWorking: true,
			contextUsage: { tokens: 500, contextWindow: 1000, percent: 50 },
		});
		expect(p.applyEnvelope(stepsEnvelope([], [], 0, { status: "CASCADE_RUN_STATUS_RUNNING" }))).toEqual([]);
		const idle = p.applyEnvelope(stepsEnvelope([], [], 0, { status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
		expect(idle).toEqual([{ type: "status", status: "CASCADE_RUN_STATUS_IDLE", isRunning: false, fullyIdle: true }]);
		expect(isAgyStatusRunning("CASCADE_RUN_STATUS_WAITING_FOR_USER")).toBe(true);
		expect(isAgyStatusRunning(undefined)).toBe(false);
	});

	it("buildSnapshot 从 PLANNER_RESPONSE metadata 提取 durationMs / ttftMs / genDurationMs 与 usage", () => {
		const p = new AgyCascadeProjection("conv-timing");
		p.applyEnvelope(
			stepsEnvelope(
				[0, 1],
				[
					{
						type: "CORTEX_STEP_TYPE_USER_INPUT",
						status: "CORTEX_STEP_STATUS_DONE",
						metadata: { createdAt: "2026-12-18T08:50:10.195Z" },
						userInput: { items: [{ text: "你好啊" }] },
					},
					{
						type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
						status: "CORTEX_STEP_STATUS_DONE",
						metadata: {
							createdAt: "2026-12-18T08:50:10.550Z",
							viewableAt: "2026-12-18T08:50:11.517Z",
							completedAt: "2026-12-18T08:50:12.199Z",
							generatorModel: "MODEL_PLACEHOLDER_M403",
							modelUsage: {
								inputTokens: "573",
								outputTokens: "23",
								cacheReadTokens: "23457",
							},
						},
						plannerResponse: { response: "你好！" },
					},
				],
				2,
				{ status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true },
			),
		);
		const snap = p.buildSnapshot();
		expect(snap.messages).toHaveLength(2);
		expect(snap.messages[1]).toMatchObject({
			role: "assistant",
			durationMs: 1649,
			ttftMs: 967,
			genDurationMs: 682,
			usage: {
				inputTokens: 573,
				outputTokens: 23,
				cacheReadTokens: 23457,
				cacheWriteTokens: 0,
			},
		});
	});

	it("解包 runCommand.combinedOutput.full，并解析 backgroundTasksUpdate / compactionInfo / subtrajectoryUpdates", () => {
		const p = new AgyCascadeProjection("conv-extra");
		const deltas = p.applyEnvelope({
			update: {
				trajectoryId: "traj-extra",
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1],
						steps: [
							{
								type: "CORTEX_STEP_TYPE_RUN_COMMAND",
								status: "CORTEX_STEP_STATUS_DONE",
								metadata: { toolCall: { id: "tc-cmd", name: "run_command" } },
								runCommand: {
									commandLine: "echo ok",
									combinedOutput: { full: "Command exited with code 0.\nhello" },
								},
							},
							{
								type: "CORTEX_STEP_TYPE_CODE_SEARCH",
								status: "CORTEX_STEP_STATUS_DONE",
								metadata: { toolCall: { id: "tc-cs", name: "code_search" } },
								codeSearch: { result: "match at foo.ts:1" },
							},
						],
						totalLength: 2,
					},
				},
				backgroundTasksUpdate: {
					indices: [0],
					backgroundTasks: [
						{
							taskSnapshot: {
								taskId: "conv-extra/task-1",
								description: "npm test",
								logUri: "file:///tmp/task-1.log",
								startTime: "2026-12-18T15:00:00Z",
							},
						},
					],
					totalLength: 1,
				},
				compactionInfo: { compactedAtStepIndices: [0] },
				subtrajectoryUpdates: {
					"sub-1": { status: "CASCADE_RUN_STATUS_RUNNING", metadata: { title: "Researcher" } },
				},
			},
		});
		expect(p.trajectoryId).toBe("traj-extra");
		expect(deltas).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "tool_end",
					toolCallId: "tc-cmd",
					resultText: "Command exited with code 0.\nhello",
				}),
				expect.objectContaining({ type: "tool_end", toolCallId: "tc-cs", resultText: "match at foo.ts:1" }),
				expect.objectContaining({
					type: "background_tasks",
					tasks: [
						expect.objectContaining({ taskId: "conv-extra/task-1", name: "npm test", logPath: "/tmp/task-1.log" }),
					],
				}),
				expect.objectContaining({ type: "compaction", compactedAtStepIndices: [0] }),
				expect.objectContaining({ type: "subtrajectory_status", activeCount: 1, summary: "Researcher" }),
			]),
		);
	});

	it("getTurnStepTimingSummary：按水位汇总本轮多步 PLANNER_RESPONSE 的真实 ttftMs 与 genDurationMs", () => {
		const proj = new AgyCascadeProjection("cas-timing-1");
		proj.applyEnvelope({
			update: {
				conversationId: "cas-timing-1",
				trajectoryId: "traj-timing-1",
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						totalLength: 5,
						indices: [0, 1, 2, 3, 4],
						steps: [
							// 旧轮次（应被 afterStepIndex=2 忽略）
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								userInput: { items: [{ text: "old" }], clientMessageId: "msg-old" },
							},
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								metadata: {
									createdAt: "2026-01-01T00:00:00.000Z",
									viewableAt: "2026-01-01T00:00:09.000Z",
									completedAt: "2026-01-01T00:00:20.000Z",
								},
								plannerResponse: { response: "old reply" },
							},
							// 本轮起点
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								userInput: { items: [{ text: "new" }], clientMessageId: "msg-new" },
							},
							// 第 1 个规划步：TTFT=1200ms，完整模型调用耗时=3700ms
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								metadata: {
									createdAt: "2026-01-01T00:01:00.000Z",
									viewableAt: "2026-01-01T00:01:01.200Z",
									completedAt: "2026-01-01T00:01:03.700Z",
								},
								plannerResponse: { response: "step1" },
							},
							// 第 2 个规划步：TTFT=800ms（非首步不覆盖本轮 ttftMs），完整模型调用耗时=2300ms
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								metadata: {
									createdAt: "2026-01-01T00:01:10.000Z",
									viewableAt: "2026-01-01T00:01:10.800Z",
									finishedGeneratingAt: "2026-01-01T00:01:12.300Z",
								},
								plannerResponse: { response: "step2" },
							},
						],
					},
				},
			},
		});

		const userIdx = proj.findUserStepIndexByClientMessageId("msg-new");
		expect(userIdx).toBe(2);
		expect(proj.getTurnStepTimingSummary(userIdx)).toEqual({
			ttftMs: 1200,
			genDurationMs: 6000,
		});
		expect(proj.findUserStepIndexByClientMessageId("non-existent")).toBe(-1);
	});

	it("getTurnStepTimingSummary：工具步 viewableAt 接近 completedAt 时按完整调用跨度计入生成耗时，避免思考 token 拉爆 tok/s", () => {
		const proj = new AgyCascadeProjection("cas-timing-tool");
		proj.applyEnvelope({
			update: {
				conversationId: "cas-timing-tool",
				trajectoryId: "traj-timing-tool",
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						totalLength: 2,
						indices: [0, 1],
						steps: [
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								userInput: { items: [{ text: "new" }], clientMessageId: "msg-tool" },
							},
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								metadata: {
									createdAt: "2026-01-01T00:00:00.000Z",
									viewableAt: "2026-01-01T00:00:06.716Z",
									completedAt: "2026-01-01T00:00:06.797Z",
								},
								plannerResponse: { toolCalls: [{ id: "tc1", name: "search_web" }] },
							},
						],
					},
				},
			},
		});

		expect(proj.getTurnStepTimingSummary(0)).toEqual({
			ttftMs: 6716,
			genDurationMs: 6797,
		});
	});

	it("backgroundTasksUpdate 为 proto3 省略零值的空对象 {} 时清空活跃后台任务", () => {
		const proj = new AgyCascadeProjection("cas-bg-empty");
		const d1 = proj.applyEnvelope({
			update: {
				conversationId: "cas-bg-empty",
				backgroundTasksUpdate: {
					indices: [0],
					backgroundTasks: [
						{
							taskSnapshot: {
								taskId: "cas-bg-empty/task-1",
								toolSummary: "Run unit tests",
								description: "npx vitest run",
							},
							step: { status: "CORTEX_STEP_STATUS_RUNNING" },
						},
					],
					totalLength: 1,
				},
			},
		});
		expect(d1).toContainEqual({
			type: "background_tasks",
			tasks: [{ taskId: "cas-bg-empty/task-1", name: "Run unit tests", command: "npx vitest run" }],
		});
		expect(proj.getActiveBackgroundTasks()).toHaveLength(1);

		// proto3 JSON 省略 totalLength=0 与空数组，下发 backgroundTasksUpdate: {}
		const d2 = proj.applyEnvelope({
			update: {
				conversationId: "cas-bg-empty",
				backgroundTasksUpdate: {},
			},
		});
		expect(d2).toContainEqual({ type: "background_tasks", tasks: [] });
		expect(proj.getActiveBackgroundTasks()).toEqual([]);
	});

	it("消费 generatorMetadatasUpdate 与 costSummary：逐 step token、轮次费用与快照 usage", () => {
		const proj = new AgyCascadeProjection("conv-stream-cost");
		proj.applyEnvelope({
			update: {
				conversationId: "conv-stream-cost",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						totalLength: 3,
						indices: [0, 1, 2],
						steps: [
							{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "hi" }] } },
							plannerStep({
								response: "a",
								toolCalls: [{ id: "tc-1", name: "run_command" }],
							}),
							plannerStep({ response: "" }),
						],
					},
					generatorMetadatasUpdate: {
						indices: [0, 1],
						generatorMetadatas: [
							{
								stepIndices: [1],
								chatModel: {
									model: "MODEL_X",
									usage: { inputTokens: "100", outputTokens: "20", cacheReadTokens: "50" },
								},
							},
							{
								stepIndices: [2],
								chatModel: {
									model: "MODEL_X",
									usage: { inputTokens: "200", outputTokens: "30", cacheReadTokens: "60", cacheWriteTokens: "5" },
								},
							},
						],
					},
				},
				contextWindowUsage: { usedTokens: 430, maxTokens: 1000 },
				costSummary: {
					total: { estimatedCostUsd: 0.12 },
					turnCosts: {
						"1": { turn: { estimatedCostUsd: 0.02 }, subagent: { estimatedCostUsd: 0.01 } },
					},
				},
			},
		});
		expect(proj.getTurnLiveUsage(0)).toEqual({
			latest: { inputTokens: 200, outputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 5 },
			turnUsage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 110, cacheWriteTokens: 5 },
			stepUsages: [
				{ label: "run_command", inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0 },
				{ label: "空响应/重试", inputTokens: 200, outputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 5 },
			],
		});
		expect(proj.getTurnCostUsd()).toBeCloseTo(0.03, 6);
		expect(proj.getTotalCostUsd()).toBeCloseTo(0.12, 6);
		expect(proj.buildSnapshot().messages[1].usage).toEqual({
			inputTokens: 100,
			outputTokens: 20,
			cacheReadTokens: 50,
			cacheWriteTokens: 0,
		});
	});

	it("local_steer_ack 按真实 stepIndex 回执，支持纯附件、缺 clientMessageId 兜底与 reset 后去重", () => {
		const proj = new AgyCascadeProjection("conv-steer");
		// 1) 普通文本插话：夹在两条 PLANNER_RESPONSE 中间
		proj.registerPendingLocalSteer("steer-1", "插话文本");
		const deltas1 = proj.applyEnvelope({
			update: {
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1, 2],
						totalLength: 3,
						steps: [
							{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "前半段" } },
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								userInput: { clientMessageId: "steer-1", items: [{ text: "插话文本" }] },
							},
							{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "后半段" } },
						],
					},
				},
			},
		});
		expect(deltas1.map((d) => d.type)).toEqual(["text_delta", "local_steer_ack", "text_delta"]);
		expect(deltas1[1]).toMatchObject({
			type: "local_steer_ack",
			stepIndex: 1,
			clientMessageId: "steer-1",
			text: "插话文本",
		});

		// 2) reset 后全量重放同一 stepIndex：已被移入 localClientMessageIds，不得再发 local_steer_ack 或 external_user_message
		proj.reset();
		const replayDeltas = proj.applyEnvelope({
			update: {
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [1],
						totalLength: 2,
						steps: [
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								userInput: { clientMessageId: "steer-1", items: [{ text: "插话文本" }] },
							},
						],
					},
				},
			},
		});
		expect(replayDeltas.filter((d) => d.type === "local_steer_ack" || d.type === "external_user_message")).toEqual([]);

		// 3) 纯图片/纯附件插话（userInput 无文本）：仍能用登记时的 syntheticText 触发 local_steer_ack
		proj.registerPendingLocalSteer("steer-img", "[图片]");
		const imgDeltas = proj.applyEnvelope({
			update: {
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [2],
						totalLength: 3,
						steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { clientMessageId: "steer-img", items: [] } }],
					},
				},
			},
		});
		expect(imgDeltas).toMatchObject([
			{ type: "local_steer_ack", stepIndex: 2, clientMessageId: "steer-img", text: "[图片]" },
		]);

		// 4) 服务端偶发缺 clientMessageId：按归一化文本兜底匹配，不误报 external_user_message
		proj.registerPendingLocalSteer("steer-noid", "补充说明");
		const noIdDeltas = proj.applyEnvelope({
			update: {
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [3],
						totalLength: 4,
						steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: " 补充说明 " }] } }],
					},
				},
			},
		});
		expect(noIdDeltas).toMatchObject([
			{ type: "local_steer_ack", stepIndex: 3, clientMessageId: "steer-noid", text: "补充说明" },
		]);

		// 5) 失败清理：unregister 后不误匹配，按外部消息处理
		proj.registerPendingLocalSteer("steer-fail", "已失败");
		proj.unregisterPendingLocalSteer("steer-fail");
		const failDeltas = proj.applyEnvelope({
			update: {
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [4],
						totalLength: 5,
						steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "已失败" }] } }],
					},
				},
			},
		});
		expect(failDeltas).toMatchObject([{ type: "external_user_message", stepIndex: 4, text: "已失败" }]);
	});

	it("外部旁观与快照工作态：IDLE 但存在非 daemon 活跃后台任务且未 fullyIdle 时 isWorking 为 true", () => {
		const p = new AgyCascadeProjection("conv-bg-working");

		// 1) 主循环进入 IDLE 等待非 daemon 后台任务唤醒（fullyIdle=false）：isWorking 必须为 true
		p.applyEnvelope({
			update: {
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: false,
				backgroundTasksUpdate: {
					indices: [0],
					totalLength: 1,
					backgroundTasks: [
						{
							taskSnapshot: {
								taskId: "conv-bg-working/task-1",
								description: "Install isolated Node 22",
								isDaemon: false,
							},
						},
					],
				},
			},
		});
		expect(p.isRunning()).toBe(false);
		expect(p.hasActiveForegroundBackgroundTasks()).toBe(true);
		expect(p.isWorking()).toBe(true);
		expect(p.buildSnapshot().isWorking).toBe(true);

		// 2) 仅剩 daemon 后台任务：isWorking 回落为 false
		p.applyEnvelope({
			update: {
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: false,
				backgroundTasksUpdate: {
					indices: [0],
					totalLength: 1,
					backgroundTasks: [
						{
							taskSnapshot: {
								taskId: "conv-bg-working/daemon-1",
								description: "dev server",
								isDaemon: true,
							},
						},
					],
				},
			},
		});
		expect(p.hasActiveForegroundBackgroundTasks()).toBe(false);
		expect(p.isWorking()).toBe(false);
		expect(p.buildSnapshot().isWorking).toBe(false);

		// 3) 即使仍有非 daemon 后台任务，若收到 fullyIdle=true 或 CANCELED 则不再视为工作中
		p.applyEnvelope({
			update: {
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				backgroundTasksUpdate: {
					indices: [0],
					totalLength: 1,
					backgroundTasks: [
						{
							taskSnapshot: {
								taskId: "conv-bg-working/task-2",
								description: "still listed",
								isDaemon: false,
							},
						},
					],
				},
			},
		});
		expect(p.isWorking()).toBe(false);
		expect(p.buildSnapshot().isWorking).toBe(false);

		p.applyEnvelope({
			update: {
				status: "CASCADE_RUN_STATUS_CANCELED",
				fullyIdle: false,
			},
		});
		expect(p.isWorking()).toBe(false);
		expect(p.buildSnapshot().isWorking).toBe(false);
	});

	it("CORTEX_STEP_TYPE_ERROR_MESSAGE 映射带 errorInfo 分类（原文保留在 errorMessage）", () => {
		const p = new AgyCascadeProjection("conv-err");
		const raw = "408 <html><body><h1>408 Request Time-out</h1></body></html>";
		p.applyEnvelope(
			stepsEnvelope(
				[0],
				[
					{
						type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
						errorMessage: { error: { userErrorMessage: raw } },
					},
				],
				1,
			),
		);
		const msg = p.buildSnapshot().messages[0];
		expect(msg.role).toBe("assistant");
		expect(msg.errorMessage).toBe(raw);
		expect(msg.errorInfo).toMatchObject({ kind: "gateway", status: 408 });
		expect(msg.errorInfo?.summary).not.toContain("<");
	});
});
