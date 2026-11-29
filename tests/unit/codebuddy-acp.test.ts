import { describe, expect, it, vi } from "vitest";
import {
	CodebuddyAcpDriver,
	extractCodebuddyCachedReadTokens,
	probeCodebuddyAcp,
} from "../../server/universal/drivers/codebuddy-acp.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

/** 构造一个最小 sink，记录宿主收到的事件。 */
function makeSink() {
	const calls: Array<{ name: string; args: unknown[] }> = [];
	const record =
		(name: string) =>
		(...args: unknown[]) => {
			calls.push({ name, args });
		};
	return {
		calls,
		sink: {
			onTextDelta: record("onTextDelta"),
			onThinkingDelta: record("onThinkingDelta"),
			onToolStart: record("onToolStart"),
			onToolUpdate: record("onToolUpdate"),
			onToolEnd: record("onToolEnd"),
			onTurnComplete: record("onTurnComplete"),
			onContextUsageUpdate: record("onContextUsageUpdate"),
			onSessionStarted: record("onSessionStarted"),
			onError: record("onError"),
			supportsQuestion: false,
		} as unknown as AgentEventSink,
	};
}

describe("CodeBuddy ACP 缓存读取提取", () => {
	it("从 codebuddy.ai/usage.prompt_tokens_details.cached_tokens 提取", () => {
		expect(
			extractCodebuddyCachedReadTokens({
				sessionUpdate: "usage_update",
				used: 38098,
				size: 960000,
				_meta: {
					"codebuddy.ai/usage": {
						prompt_tokens_details: { cached_tokens: 1024 },
						prompt_cache_hit_tokens: 1024,
					},
				},
			}),
		).toBe(1024);
	});

	it("缺失 usage 元数据时显式留空，不伪造数据", () => {
		expect(
			extractCodebuddyCachedReadTokens({
				sessionUpdate: "usage_update",
				used: 100,
				size: 960000,
			}),
		).toBeUndefined();
		expect(
			extractCodebuddyCachedReadTokens({
				sessionUpdate: "usage_update",
				_meta: { "codebuddy.ai/usage": { prompt_tokens_details: { cached_tokens: 0 } } },
			}),
		).toBeUndefined();
	});
});

describe("CodeBuddy ACP 驱动能力", () => {
	it("声明 ACP 引擎 id 与中文名", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		expect(driver.id).toBe("codebuddy-acp");
		expect(driver.name).toContain("CodeBuddy");
		driver.dispose();
	});

	it("关闭 steer 能力并声明保守排队（不中途打断）", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		expect(driver.capabilities.steerAsQueue).toBe(true);
		expect(driver.getEngineCapabilities().steer).toBe(false);
		// 不实现 steerTurn：走 followUp 排队路径
		expect((driver as unknown as { steerTurn?: unknown }).steerTurn).toBeUndefined();
		driver.dispose();
	});

	it("支持模型切换与交互问答，关闭树分叉/历史编辑/子代理", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		expect(driver.capabilities.supportsModelSwitch).toBe(true);
		expect(driver.capabilities.supportsAskUser).toBe(true);
		expect(driver.capabilities.supportsTreeFork).toBe(false);
		expect(driver.capabilities.supportsHistoryEdit).toBe(false);
		expect(driver.capabilities.supportsSubagents).toBe(false);
		driver.dispose();
	});
});

describe("CodeBuddy ACP 事件解析（按实测字段）", () => {
	function makeDriver() {
		const driver = new CodebuddyAcpDriver("/tmp");
		const turn = {
			seq: 1,
			sessionId: "sid-1",
			sink: null as AgentEventSink | null,
			aborted: false,
			completed: false,
			inTextBlock: false,
			contextTokens: 0,
			contextWindow: 0,
			seenToolStarts: new Set<string>(),
			seenToolEnds: new Set<string>(),
			pendingToolArgs: new Map<string, Record<string, unknown>>(),
			pendingToolOutputs: new Map<string, string>(),
		};
		return { driver, turn: turn as never, dispatch: (update: unknown, t: never) => (driver as never as {
			dispatchSessionUpdate: (u: unknown, t: never) => void;
		}).dispatchSessionUpdate(update, t) };
	}

	it("文本与思考块按 content.text 分发", () => {
		const { turn, dispatch } = makeDriver();
		const { calls, sink } = makeSink();
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } }, turn);
		dispatch({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正文" } }, turn);
		expect(calls).toEqual([
			{ name: "onThinkingDelta", args: ["思考"] },
			{ name: "onTextDelta", args: ["正文"] },
		]);
	});

	it("工具卡片使用 toolName 元数据与 input 入参，输出取 content[].content.text", () => {
		const { turn, dispatch } = makeDriver();
		const { calls, sink } = makeSink();
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch(
			{
				sessionUpdate: "tool_call",
				toolCallId: "call-1",
				title: "Bash",
				input: { command: "ls" },
				_meta: { "codebuddy.ai/toolName": "Bash" },
			},
			turn,
		);
		dispatch(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "call-1",
				status: "completed",
				rawInput: { command: "ls" },
				content: [{ type: "content", content: { type: "text", text: "file1\nfile2" } }],
			},
			turn,
		);
		expect(calls[0]).toEqual({ name: "onToolStart", args: ["call-1", "Bash", { command: "ls" }] });
		expect(calls.at(-1)).toEqual({ name: "onToolEnd", args: ["call-1", { output: "file1\nfile2" }] });
	});

	it("延迟到参数就绪再开卡，并解包 rawOutput.text", () => {
		const { turn, dispatch } = makeDriver();
		const { calls, sink } = makeSink();
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch(
			{
				sessionUpdate: "tool_call",
				toolCallId: "call-2",
				title: "Bash",
				status: "in_progress",
				input: {},
				rawInput: {},
				_meta: { "codebuddy.ai/toolName": "Bash" },
			},
			turn,
		);
		dispatch(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "call-2",
				rawInput: { command: "echo hi" },
				content: [{ type: "content", content: { type: "text", text: "{\"command\": \"echo hi\"}" } }],
				_meta: { "codebuddy.ai/toolName": "Bash" },
			},
			turn,
		);
		dispatch(
			{
				sessionUpdate: "tool_call",
				toolCallId: "call-2",
				status: "pending",
				rawInput: { command: "echo hi", description: "test" },
				_meta: { "codebuddy.ai/toolName": "Bash", "codebuddy.ai/toolArgumentsComplete": true },
			},
			turn,
		);
		dispatch(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "call-2",
				status: "completed",
				rawOutput: { type: "text", text: "Stdout: hi\nExit Code: 0" },
				_meta: { "codebuddy.ai/toolName": "Bash" },
			},
			turn,
		);
		expect(calls).toEqual([
			{ name: "onToolStart", args: ["call-2", "Bash", { command: "echo hi", description: "test" }] },
			{ name: "onToolEnd", args: ["call-2", { output: "Stdout: hi\nExit Code: 0" }] },
		]);
	});

	it("usage_update 上报上下文占用并单独提取缓存读取", () => {
		const { turn, dispatch } = makeDriver();
		const { calls, sink } = makeSink();
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch(
			{
				sessionUpdate: "usage_update",
				used: 38098,
				size: 960000,
				_meta: { "codebuddy.ai/usage": { prompt_tokens_details: { cached_tokens: 1024 } } },
			},
			turn,
		);
		expect(calls).toEqual([
			{ name: "onContextUsageUpdate", args: [{ contextTokens: 38098, contextWindow: 960000 }] },
		]);
		expect((turn as { cachedReadTokens?: number }).cachedReadTokens).toBe(1024);
	});
});

describe("CodeBuddy ACP 引擎探测", () => {
	it("探测函数存在且返回结构合法", async () => {
		expect(typeof probeCodebuddyAcp).toBe("function");
		const res = await probeCodebuddyAcp();
		expect(typeof res.available).toBe("boolean");
	});
});
