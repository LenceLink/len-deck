import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	CodebuddyAcpDriver,
	extractCodebuddyCachedReadTokens,
	parseCredits,
	probeCodebuddyAcp,
} from "../../server/universal/drivers/codebuddy-acp.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { findCodebuddyTurnUsage, prefetchBiliCacheSamples } from "../../server/universal/agy-session-sync.js";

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

describe("CodeBuddy ACP credits 倍率解析", () => {
	it("把 'x0.29 credits' 解析为 '0.29x'", () => {
		expect(parseCredits("x0.29 credits")).toBe("0.29x");
	});

	it("保留 0.00 倍率（免费模型）", () => {
		expect(parseCredits("x0.00 credits")).toBe("0.00x");
	});

	it("兼容无空格写法与其它大小写", () => {
		expect(parseCredits("X1.62")).toBe("1.62x");
	});

	it("空值或非法输入留空，不伪造倍率", () => {
		expect(parseCredits(undefined)).toBeUndefined();
		expect(parseCredits("")).toBeUndefined();
		expect(parseCredits("credits")).toBeUndefined();
		expect(parseCredits(123)).toBeUndefined();
	});
});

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

	it("开启 steer 能力并实现 steerTurn（支持流式中途插队）", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		expect(driver.capabilities.steerAsQueue).toBe(false);
		expect(driver.getEngineCapabilities().steer).toBe(true);
		expect(typeof driver.steerTurn).toBe("function");
		driver.dispose();
	});

	it("支持模型切换、交互问答、树分叉与历史编辑回滚，关闭子代理", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		expect(driver.capabilities.supportsModelSwitch).toBe(true);
		expect(driver.capabilities.supportsAskUser).toBe(true);
		expect(driver.capabilities.supportsTreeFork).toBe(true);
		expect(driver.capabilities.supportsHistoryEdit).toBe(true);
		expect(driver.capabilities.supportsSubagents).toBe(false);
		const caps = driver.getEngineCapabilities();
		expect(caps.treeFork).toBe(true);
		expect(caps.messageEdit).toBe(true);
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
		return {
			driver,
			turn: turn as never,
			dispatch: (update: unknown, t: never) =>
				(
					driver as never as {
						dispatchSessionUpdate: (u: unknown, t: never) => void;
					}
				).dispatchSessionUpdate(update, t),
		};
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
				content: [{ type: "content", content: { type: "text", text: '{"command": "echo hi"}' } }],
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
			{
				name: "onContextUsageUpdate",
				args: [
					{
						contextTokens: 38098,
						contextWindow: 960000,
						lastRequestUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1024, cacheWriteTokens: 0 },
						turnUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1024, cacheWriteTokens: 0 },
						stepUsages: [
							{ label: "回复", inputTokens: 0, outputTokens: 0, cacheReadTokens: 1024, cacheWriteTokens: 0 },
						],
					},
				],
			},
		]);
		expect((turn as { cachedReadTokens?: number }).cachedReadTokens).toBe(1024);
	});

	it("忽略仅含 usageByCategory 预估值的 usage_update.used，避免首轮虚高展示", () => {
		const { turn, dispatch } = makeDriver();
		const { calls, sink } = makeSink();
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch(
			{
				sessionUpdate: "usage_update",
				used: 57177,
				size: 960000,
				_meta: {
					"codebuddy.ai/requestId": "req-est",
					"codebuddy.ai/usageByCategory": { systemPrompt: 3390, conversation: 2, tools: 53372, skills: 413 },
				},
			},
			turn,
		);
		expect(calls).toEqual([
			{
				name: "onContextUsageUpdate",
				args: [{ contextTokens: undefined, contextWindow: 960000 }],
			},
		]);
	});

	it("带真实 usage 的 usage_update 用 prompt+completion 覆盖本地预估 used，避免首轮上下文虚高", () => {
		const { turn, dispatch } = makeDriver();
		const { calls, sink } = makeSink();
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch(
			{
				sessionUpdate: "usage_update",
				used: 58376,
				size: 1000000,
				_meta: {
					"codebuddy.ai/requestId": "req-real",
					"codebuddy.ai/usageByCategory": { systemPrompt: 3390, conversation: 2, tools: 53372, skills: 413 },
					"codebuddy.ai/usage": {
						prompt_tokens: 3342,
						completion_tokens: 18,
						prompt_tokens_details: { cached_tokens: 0 },
					},
				},
			},
			turn,
		);
		expect(calls).toEqual([
			{
				name: "onContextUsageUpdate",
				args: [
					{
						contextTokens: 3360,
						contextWindow: 1000000,
						lastRequestUsage: { inputTokens: 3342, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 },
						turnUsage: { inputTokens: 3342, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 },
						stepUsages: [
							{ label: "回复", inputTokens: 3342, outputTokens: 18, cacheReadTokens: 0, cacheWriteTokens: 0 },
						],
					},
				],
			},
		]);
		expect((turn as { contextTokens?: number }).contextTokens).toBe(3360);
	});

	it("从 _meta.usage 提取 inputTokens/outputTokens/cacheReadTokens 并按 requestId 累加", () => {
		const { turn, dispatch } = makeDriver();
		const { sink } = makeSink();
		const ctxUpdates: Array<{ stepUsages?: Array<{ label: string }> }> = [];
		sink.onContextUsageUpdate = (u) => ctxUpdates.push(u as { stepUsages?: Array<{ label: string }> });
		(turn as { sink: AgentEventSink }).sink = sink;
		dispatch(
			{
				sessionUpdate: "tool_call",
				toolCallId: "tc-step-1",
				status: "pending",
				_meta: { "codebuddy.ai/toolName": "Bash" },
				rawInput: { command: "date" },
			},
			turn,
		);
		dispatch(
			{
				sessionUpdate: "usage_update",
				used: 32455,
				size: 960000,
				_meta: {
					"codebuddy.ai/requestId": "req-1",
					usage: {
						prompt_tokens: 32455,
						completion_tokens: 21,
						prompt_tokens_details: { cached_tokens: 10000 },
						prompt_cache_miss_tokens: 22455,
					},
				},
			},
			turn,
		);
		dispatch(
			{
				sessionUpdate: "usage_update",
				used: 33000,
				size: 960000,
				_meta: {
					"codebuddy.ai/requestId": "req-2",
					usage: {
						prompt_tokens: 33000,
						completion_tokens: 40,
						prompt_tokens_details: { cached_tokens: 30000 },
					},
				},
			},
			turn,
		);
		const steps = (
			turn as { stepUsages?: Map<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number }> }
		).stepUsages;
		expect(steps?.get("req-1")).toEqual({ inputTokens: 22455, outputTokens: 21, cacheReadTokens: 10000 });
		expect(steps?.get("req-2")).toEqual({ inputTokens: 3000, outputTokens: 40, cacheReadTokens: 30000 });
		expect(ctxUpdates.at(-1)?.stepUsages?.map((s) => s.label)).toEqual(["Bash", "回复"]);
	});

	it("AskUserQuestion 权限请求转发到 onQuestionRequest 并回传 resolveInterruption 与放行响应", async () => {
		const { driver, turn } = makeDriver();
		const { sink } = makeSink();
		const asked: Array<{ requestId: string; questions: unknown; opts?: unknown }> = [];
		// 生产 sink 只提供 onQuestionRequest，未提供 onAskUser
		sink.supportsQuestion = true;
		sink.onQuestionRequest = (requestId, questions, opts) => {
			asked.push({ requestId, questions, opts });
		};
		(turn as { sink: AgentEventSink }).sink = sink;
		(driver as never as { activeTurns: Map<string, unknown> }).activeTurns.set("sid-1", turn);

		const writes: string[] = [];
		const fakeProc = {
			stdin: {
				writable: true,
				write: (chunk: string) => {
					writes.push(chunk);
					const parsed = JSON.parse(chunk.trim()) as { id?: number; method?: string };
					if (parsed.method === "_codebuddy.ai/resolveInterruption" && parsed.id !== undefined) {
						(driver as never as { handleAcpMessage: (p: unknown, m: unknown) => void }).handleAcpMessage(fakeProc, {
							id: parsed.id,
							result: { resolved: true },
						});
					}
					return true;
				},
			},
		};

		(driver as never as { handleAcpMessage: (p: unknown, m: unknown) => void }).handleAcpMessage(fakeProc, {
			id: 77,
			method: "session/request_permission",
			params: {
				sessionId: "sid-1",
				options: [{ kind: "allow_once", optionId: "allow" }],
				toolCall: {
					toolCallId: "tc-ask-1",
					title: "AskUserQuestion",
					_meta: { "codebuddy.ai/toolName": "AskUserQuestion" },
					rawInput: {
						questions: [
							{
								question: "选哪个方案？",
								options: [{ label: "方案 A" }, { label: "方案 B", description: "推荐" }],
							},
						],
					},
				},
			},
		});

		expect(asked).toHaveLength(1);
		const first = asked[0]!;
		expect((first.questions as Array<{ question: string }>)[0]?.question).toBe("选哪个方案？");
		expect((first.opts as { toolCallId?: string } | undefined)?.toolCallId).toBe("tc-ask-1");

		// 模拟前端提交问卷答案，驱动应回写 resolveInterruption 并放行原 permission
		await driver.respondQuestion(first.requestId, [{ id: "q_0", selected: ["方案 B"] }]);

		const parsedWrites = writes.map((w) => JSON.parse(w.trim()));
		expect(
			parsedWrites.some((w) => w.method === "_codebuddy.ai/resolveInterruption" && w.params?.answers?.q_0 === "方案 B"),
		).toBe(true);
		expect(parsedWrites.some((w) => w.id === 77 && w.result?.outcome?.optionId === "allow")).toBe(true);
		driver.dispose();
	});

	it("steerTurn 发送 session/steer 并处理成功与空闲降级", async () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		const writes: string[] = [];
		const fakeProc = {
			exitCode: null,
			stdin: { writable: true, write: (s: string) => writes.push(s) },
		};
		(driver as unknown as { activeProcess: unknown }).activeProcess = fakeProc;

		const internals = driver as unknown as {
			handleAcpMessage: (proc: unknown, msg: unknown) => void;
			activeTurns: Map<
				string,
				{
					sink: { onUserMessageChunk?: (text: string) => void } | null;
					seenToolStarts: Set<string>;
					seenToolEnds: Set<string>;
					pendingToolOutputs: Map<string, string>;
				}
			>;
		};
		const userChunks: string[] = [];
		internals.activeTurns.set("sid-1", {
			sink: { onUserMessageChunk: (t) => userChunks.push(t) },
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		});

		const okPromise = driver.steerTurn("sid-1", "中途插话");
		const req1 = JSON.parse(writes[0]!.trim());
		expect(req1.method).toBe("session/steer");
		expect(req1.params.sessionId).toBe("sid-1");
		expect(req1.params.contentBlocks).toEqual([{ type: "text", text: "中途插话" }]);
		internals.handleAcpMessage(fakeProc, {
			jsonrpc: "2.0",
			id: req1.id,
			result: { steered: true, ownerRequestId: "req-1" },
		});
		expect(await okPromise).toEqual({ ok: true });
		expect(userChunks).toEqual(["中途插话"]);

		// 若后续引擎又补发同文本 user_message_chunk，应去重不重复触发
		internals.handleAcpMessage(fakeProc, {
			jsonrpc: "2.0",
			method: "session/update",
			params: { sessionId: "sid-1", update: { sessionUpdate: "user_message_chunk", content: { text: "中途插话" } } },
		});
		expect(userChunks).toEqual(["中途插话"]);

		const idlePromise = driver.steerTurn("sid-1", "再插一句");
		const req2 = JSON.parse(writes[1]!.trim());
		internals.handleAcpMessage(fakeProc, { jsonrpc: "2.0", id: req2.id, result: { steered: false, reason: "idle" } });
		expect(await idlePromise).toEqual({ ok: false, reason: "当前会话已空闲" });

		(driver as unknown as { activeProcess: unknown }).activeProcess = null;
		driver.dispose();
	});

	it("forkSession 调用 session/fork 并返回新 sessionId", async () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		const writes: string[] = [];
		const fakeProc = {
			exitCode: null,
			stdin: { writable: true, write: (s: string) => writes.push(s) },
		};
		(
			driver as unknown as { activeProcess: unknown; activeSpawnCwd: string; initPromise: Promise<unknown> }
		).activeProcess = fakeProc;
		(driver as unknown as { activeSpawnCwd: string }).activeSpawnCwd = "/tmp";
		(driver as unknown as { initPromise: Promise<unknown> }).initPromise = Promise.resolve({});
		(driver as unknown as { loadedSessions: Map<string, unknown> }).loadedSessions.set("sid-1", {
			cwd: "/tmp",
			modelId: "",
			effort: "",
		});

		const internals = driver as unknown as {
			handleAcpMessage: (proc: unknown, msg: unknown) => void;
		};

		const forkPromise = driver.forkSession("sid-1");
		await new Promise((r) => setTimeout(r, 10));
		const req = JSON.parse(writes[0]!.trim());
		expect(req.method).toBe("session/fork");
		expect(req.params).toEqual({ sessionId: "sid-1", cwd: "/tmp" });
		internals.handleAcpMessage(fakeProc, { jsonrpc: "2.0", id: req.id, result: { sessionId: "sid-fork-2" } });
		expect(await forkPromise).toBe("sid-fork-2");

		(driver as unknown as { activeProcess: unknown }).activeProcess = null;
		driver.dispose();
	});

	it("revertToTurn 从本地 jsonl 解析消息 id 并调用 _codebuddy.ai/session/rollback", async () => {
		const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
		const { homedir } = await import("node:os");
		const { join } = await import("node:path");
		const tmpProjDir = join(homedir(), ".codebuddy", "projects", "tmp-ut-revert-test");
		mkdirSync(tmpProjDir, { recursive: true });
		const sid = `ut-sid-${Date.now()}`;
		const jsonlFile = join(tmpProjDir, `${sid}.jsonl`);
		writeFileSync(
			jsonlFile,
			[
				JSON.stringify({ id: "m-0", type: "session-meta" }),
				JSON.stringify({
					id: "cb-user-1",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "第一句" }],
				}),
				JSON.stringify({
					id: "cb-user-2",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "第二句" }],
				}),
			].join("\n"),
		);

		try {
			const driver = new CodebuddyAcpDriver("/tmp");
			const writes: string[] = [];
			const fakeProc = {
				exitCode: null,
				stdin: { writable: true, write: (s: string) => writes.push(s) },
			};
			(
				driver as unknown as { activeProcess: unknown; activeSpawnCwd: string; initPromise: Promise<unknown> }
			).activeProcess = fakeProc;
			(driver as unknown as { activeSpawnCwd: string }).activeSpawnCwd = "/tmp";
			(driver as unknown as { initPromise: Promise<unknown> }).initPromise = Promise.resolve({});
			(driver as unknown as { loadedSessions: Map<string, unknown> }).loadedSessions.set(sid, {
				cwd: "/tmp",
				modelId: "",
				effort: "",
			});

			const internals = driver as unknown as {
				handleAcpMessage: (proc: unknown, msg: unknown) => void;
			};

			const revPromise = driver.revertToTurn(sid, {
				messageId: "ui-msg-2",
				userTurnIndex: 1,
				messageText: "第二句",
				inclusive: true,
			});
			await new Promise((r) => setTimeout(r, 10));
			const req = JSON.parse(writes[0]!.trim());
			expect(req.method).toBe("_codebuddy.ai/session/rollback");
			expect(req.params).toEqual({
				sessionId: sid,
				files: false,
				targetMessageId: "cb-user-2",
				reason: "resend_edit",
			});
			internals.handleAcpMessage(fakeProc, { jsonrpc: "2.0", id: req.id, result: { applied: true } });
			expect(await revPromise).toEqual({ ok: true });

			(driver as unknown as { activeProcess: unknown }).activeProcess = null;
			driver.dispose();
		} finally {
			rmSync(tmpProjDir, { recursive: true, force: true });
		}
	});

	it("userTurnIndex 越界且消息带 image_local_path 时仍可按剥离后的最近文本匹配回滚", async () => {
		const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
		const { homedir } = await import("node:os");
		const { join } = await import("node:path");
		const sid = `cb-rollback-img-${Date.now()}`;
		const tmpProjDir = join(homedir(), ".codebuddy", "projects", `test-tmp-${Date.now()}`);
		mkdirSync(tmpProjDir, { recursive: true });
		const jsonlFile = join(tmpProjDir, `${sid}.jsonl`);
		writeFileSync(
			jsonlFile,
			[
				JSON.stringify({
					id: "cb-u0",
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "重复问题" }],
				}),
				JSON.stringify({
					id: "cb-u1",
					type: "message",
					role: "user",
					content: [
						{ type: "input_text", text: "没有参数是为啥" },
						{ type: "image_blob_ref", blob_id: "b1" },
						{ type: "input_text", text: "<image_local_path>/tmp/clipboard.jpg</image_local_path>" },
					],
				}),
			].join("\n"),
		);

		try {
			const driver = new CodebuddyAcpDriver("/tmp");
			const writes: string[] = [];
			const fakeProc = {
				exitCode: null,
				stdin: { writable: true, write: (s: string) => writes.push(s) },
			};
			(
				driver as unknown as { activeProcess: unknown; activeSpawnCwd: string; initPromise: Promise<unknown> }
			).activeProcess = fakeProc;
			(driver as unknown as { activeSpawnCwd: string }).activeSpawnCwd = "/tmp";
			(driver as unknown as { initPromise: Promise<unknown> }).initPromise = Promise.resolve({});
			(driver as unknown as { loadedSessions: Map<string, unknown> }).loadedSessions.set(sid, {
				cwd: "/tmp",
				modelId: "",
				effort: "",
			});

			const internals = driver as unknown as {
				handleAcpMessage: (proc: unknown, msg: unknown) => void;
			};

			const revPromise = driver.revertToTurn(sid, {
				messageId: "ui-msg-img",
				userTurnIndex: 5,
				messageText: "没有参数是为啥",
				inclusive: true,
			});
			await new Promise((r) => setTimeout(r, 10));
			const req = JSON.parse(writes[0]!.trim());
			expect(req.method).toBe("_codebuddy.ai/session/rollback");
			expect(req.params).toEqual({
				sessionId: sid,
				files: false,
				targetMessageId: "cb-u1",
				reason: "resend_edit",
			});
			internals.handleAcpMessage(fakeProc, { jsonrpc: "2.0", id: req.id, result: { applied: true } });
			expect(await revPromise).toEqual({ ok: true });

			(driver as unknown as { activeProcess: unknown }).activeProcess = null;
			driver.dispose();
		} finally {
			rmSync(tmpProjDir, { recursive: true, force: true });
		}
	});

	it("session/request_permission 从 toolCall.rawInput 提取审批弹窗请求参数并回写选择", async () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		const prevMode = driver.currentPermissionMode();
		driver.setPermissionMode("default");
		const approvals: Array<{
			requestId: string;
			toolName: string;
			params: Record<string, unknown>;
			disableEdit?: boolean;
		}> = [];
		const writes: string[] = [];
		const fakeProc = {
			exitCode: null,
			stdin: { writable: true, write: (s: string) => writes.push(s) },
		};

		const internals = driver as unknown as {
			activeTurns: Map<string, { sessionId: string; aborted: boolean; sink: AgentEventSink }>;
			handleAcpMessage: (proc: unknown, msg: unknown) => void;
		};
		const sink: AgentEventSink = {
			...makeSink().sink,
			supportsApproval: true,
			onApprovalRequest: (requestId, toolName, params, options) => {
				approvals.push({ requestId, toolName, params, disableEdit: options?.disableEdit });
			},
		};
		internals.activeTurns.set("sid-perm", { sessionId: "sid-perm", aborted: false, sink });

		try {
			internals.handleAcpMessage(fakeProc, {
				jsonrpc: "2.0",
				id: 99,
				method: "session/request_permission",
				params: {
					sessionId: "sid-perm",
					options: [
						{ kind: "allow_once", optionId: "allow" },
						{ kind: "reject_once", optionId: "reject" },
					],
					toolCall: {
						toolCallId: "call-perm-1",
						rawInput: { command: "echo acp_test", description: "输出 acp_test" },
						_meta: { "codebuddy.ai/toolName": "Bash" },
					},
				},
			});

			expect(approvals).toHaveLength(1);
			expect(approvals[0]!.toolName).toBe("Bash");
			expect(approvals[0]!.params).toEqual({ command: "echo acp_test", description: "输出 acp_test" });
			expect(approvals[0]!.disableEdit).toBe(true);

			const ok = await driver.respondApproval(approvals[0]!.requestId, "approve");
			expect(ok).toBe(true);
			expect(JSON.parse(writes[0]!.trim())).toEqual({
				jsonrpc: "2.0",
				id: 99,
				result: { outcome: { outcome: "selected", optionId: "allow" } },
			});
		} finally {
			driver.setPermissionMode(prevMode);
			driver.dispose();
		}
	});
});

describe("CodeBuddy ACP 卡死保护与完成对账", () => {
	function makeRecoveryTurn(prompt: string) {
		const driver = new CodebuddyAcpDriver("/tmp");
		const sid = `recovery-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const { calls, sink } = makeSink();
		sink.onTurnStatus = (...args: unknown[]) => calls.push({ name: "onTurnStatus", args });
		const turn = {
			seq: 1,
			sessionId: sid,
			sink: sink as AgentEventSink,
			aborted: false,
			completed: false,
			inTextBlock: false,
			contextTokens: 0,
			contextWindow: 0,
			seenToolStarts: new Set<string>(),
			seenToolEnds: new Set<string>(),
			pendingToolArgs: new Map(),
			pendingToolOutputs: new Map(),
			promptText: prompt,
			streamedText: "",
			startedAt: Date.now(),
			lastActivityAt: Date.now(),
			startupNotified: false,
			recoveryInFlight: false,
			resolve: () => {},
		};
		(driver as unknown as { activeTurns: Map<string, unknown> }).activeTurns.set(sid, turn);
		return { driver, turn: turn as never, calls, sid };
	}

	function writeHistory(
		baseDir: string,
		sid: string,
		prompt: string,
		assistantText: string,
		final: boolean,
		options: { requestId?: string; timestamp?: number; fileId?: string } = {},
	) {
		const dir = join(baseDir, "tmp");
		mkdirSync(dir, { recursive: true });
		const requestId = options.requestId ?? "req-recovery";
		const ts = options.timestamp ?? Date.now();
		// 实测结构：rawUsage 嵌在 providerData 内，finish_reason 取 model_calls 末条。
		const lines = [
			{
				id: options.fileId ? `${options.fileId}-user` : "user-recovery",
				timestamp: ts,
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: prompt }],
				providerData: { conversationRequestId: requestId },
			},
			{
				id: options.fileId ? `${options.fileId}-answer` : "answer-recovery",
				timestamp: ts + 1000,
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: assistantText }],
				providerData: {
					conversationRequestId: requestId,
					stepSeq: 1,
					rawUsage: { model_calls: [{ finish_reason: final ? "stop" : "tool_calls" }] },
				},
			},
		];
		writeFileSync(join(dir, `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
	}

	it("回包丢失时从本地完成记录补齐最终回复并结束回合", async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const base = mkdtempSync(join(tmpdir(), "cb-recovery-"));
		const prompt = "看下 amd2 机器的 xray 设置对吗";
		const { driver, turn, calls, sid } = makeRecoveryTurn(prompt);
		(driver as unknown as { historyBaseDir: string }).historyBaseDir = base;
		writeHistory(base, sid, prompt, "核对完成，设置是对的", true);
		try {
			await (
				driver as unknown as {
					reconcileCompletedTurn: (t: never, model: string) => Promise<void>;
				}
			).reconcileCompletedTurn(turn, "test-model");
			expect(calls).toContainEqual({ name: "onTextDelta", args: ["核对完成，设置是对的"] });
			expect((turn as unknown as { completed: boolean }).completed).toBe(true);
			expect(calls.at(-1)).toMatchObject({ name: "onTurnComplete" });
		} finally {
			driver.dispose();
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("答案写在另一个会话文件且 requestId 不同时，按原文跨会话补齐", async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const prompt = "看下amd2机器的xray设置对吗";
		const base = mkdtempSync(join(tmpdir(), "cb-recovery-cross-"));
		const { driver, turn, calls } = makeRecoveryTurn(prompt);
		(driver as unknown as { historyBaseDir: string }).historyBaseDir = base;
		// 本会话文件只有用户消息、无答案；答案落在另一个会话文件，requestId 也不同。
		writeHistory(base, "ui-session", prompt, "不应使用", false, { timestamp: Date.now() - 1000 });
		writeHistory(base, "cli-session", prompt, "核对完成，设置是对的", true, {
			requestId: "另一会话的-requestId",
			timestamp: Date.now(),
		});
		// 删掉本会话文件中被 writeHistory 写入的假答案行，只保留用户消息。
		const ownPath = join(base, "tmp", "ui-session.jsonl");
		const ownLines = JSON.parse(readFileSync(ownPath, "utf8").trim().split("\n")[0]!);
		writeFileSync(ownPath, JSON.stringify(ownLines));
		try {
			await (
				driver as unknown as {
					reconcileCompletedTurn: (t: never, model: string) => Promise<void>;
				}
			).reconcileCompletedTurn(turn, "test-model");
			expect(calls).toContainEqual({ name: "onTextDelta", args: ["核对完成，设置是对的"] });
			expect((turn as unknown as { completed: boolean }).completed).toBe(true);
		} finally {
			driver.dispose();
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("本会话被中断时，不把并行会话里相同短 prompt 的答案误补为本轮回复", async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const prompt = "继续";
		const base = mkdtempSync(join(tmpdir(), "cb-recovery-cross-mismatch-"));
		const { driver, turn, calls, sid } = makeRecoveryTurn(prompt);
		(driver as unknown as { historyBaseDir: string }).historyBaseDir = base;
		// 本会话：user「继续」+ 被中断的 assistant（无 status=completed / finish_reason=stop），归属 req-S1。
		const ownPath = join(base, "tmp", `${sid}.jsonl`);
		mkdirSync(join(base, "tmp"), { recursive: true });
		writeFileSync(
			ownPath,
			[
				{
					id: "own-user",
					timestamp: Date.now(),
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: prompt }],
					providerData: { conversationRequestId: "req-S1" },
				},
				{
					id: "own-interrupted",
					timestamp: Date.now() + 1,
					type: "message",
					role: "assistant",
					status: "incomplete",
					content: [{ type: "output_text", text: "Interrupted by user" }],
					providerData: { conversationRequestId: "req-S1" },
				},
			]
				.map((l) => JSON.stringify(l))
				.join("\n"),
		);
		// 并行会话：同样 user「继续」（时间窗口内）+ 完整 stop 答案，但归属 req-S2。
		writeHistory(base, "other-session", prompt, "另一会话的评审结论", true, {
			requestId: "req-S2",
			timestamp: Date.now(),
		});
		try {
			await (
				driver as unknown as {
					reconcileCompletedTurn: (t: never, model: string) => Promise<void>;
				}
			).reconcileCompletedTurn(turn, "test-model");
			expect(calls.some((c) => c.name === "onTextDelta")).toBe(false);
			expect((turn as unknown as { completed: boolean }).completed).toBe(false);
			expect(calls.some((c) => c.name === "onTurnComplete")).toBe(false);
		} finally {
			driver.dispose();
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("本地记录不是最终回复时不误判完成，等待真实回包", async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const base = mkdtempSync(join(tmpdir(), "cb-recovery-"));
		const prompt = "稍等片刻";
		const { driver, turn, calls, sid } = makeRecoveryTurn(prompt);
		(driver as unknown as { historyBaseDir: string }).historyBaseDir = base;
		writeHistory(base, sid, prompt, "中间进展", false);
		try {
			await (
				driver as unknown as {
					reconcileCompletedTurn: (t: never, model: string) => Promise<void>;
				}
			).reconcileCompletedTurn(turn, "test-model");
			expect((turn as unknown as { completed: boolean }).completed).toBe(false);
			expect(calls.some((c) => c.name === "onTurnComplete")).toBe(false);
		} finally {
			driver.dispose();
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("20 秒无首事件只提示不自动重发，90 秒无活动才取消", async () => {
		vi.useFakeTimers();
		try {
			const now = Date.now();
			vi.setSystemTime(now);
			const { driver, turn, calls } = makeRecoveryTurn("很长的任务");
			(driver as unknown as { readCompletedRecovery: () => string | null }).readCompletedRecovery = () => null;
			(turn as unknown as { startedAt: number }).startedAt = now - 20_000;
			(turn as unknown as { lastActivityAt: number }).lastActivityAt = now - 20_000;
			(
				driver as unknown as {
					startTurnWatchdog: (t: never, model: string) => void;
				}
			).startTurnWatchdog(turn, "test-model");
			await vi.advanceTimersByTimeAsync(1_000);
			expect(calls.some((c) => c.name === "onTurnStatus")).toBe(true);
			expect((turn as unknown as { aborted: boolean }).aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(71_000);
			expect(calls.some((c) => c.name === "onError")).toBe(true);
			expect((turn as unknown as { aborted: boolean }).aborted).toBe(true);
			driver.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("CodeBuddy ACP sendPrompt 报错分类", () => {
	it("prepareSession 失败提示会话初始化失败，不误报为未安装/未登录", async () => {
		const driver = new CodebuddyAcpDriver("/tmp") as any;
		vi.spyOn(driver, "ensureCleanProcessForSession").mockImplementation(() => {});
		vi.spyOn(driver, "ensureAcpReady").mockResolvedValue({} as any);
		vi.spyOn(driver, "prepareSession").mockRejectedValue(new Error("ACP session/new 未返回 sessionId"));
		const { sink, calls } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const errorCall = calls.find((c) => c.name === "onError");
		expect(errorCall?.args[0]).toBe("CodeBuddy ACP 会话初始化失败: ACP session/new 未返回 sessionId");
		expect(String(errorCall?.args[0])).not.toContain("无法启动");
	});

	it("ensureAcpReady 启动失败仍提示安装与登录", async () => {
		const driver = new CodebuddyAcpDriver("/tmp") as any;
		vi.spyOn(driver, "ensureCleanProcessForSession").mockImplementation(() => {});
		vi.spyOn(driver, "ensureAcpReady").mockRejectedValue(new Error("spawn codebuddy ENOENT"));
		const { sink, calls } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const errorCall = calls.find((c) => c.name === "onError");
		expect(errorCall?.args[0]).toBe(
			"无法启动 CodeBuddy ACP: spawn codebuddy ENOENT。请确保已安装 codebuddy 并完成登录。",
		);
	});
});

describe("CodeBuddy ACP 引擎探测", () => {
	it("探测函数存在且返回结构合法", async () => {
		expect(typeof probeCodebuddyAcp).toBe("function");
		const res = await probeCodebuddyAcp();
		expect(typeof res.available).toBe("boolean");
	});
});

describe("CodeBuddy ACP 基于 bili samples 的逐步用量重建", () => {
	it("每次调用一条，同一 captureId 的中间轮标 source=bili，并过滤本轮外样本", async () => {
		const convId = `cb-step-test-${Date.now()}`;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/__bili/cache-samples")) {
				return new Response(
					JSON.stringify({
						samples: [
							// 本轮之前的样本，应被时间窗过滤
							{ seq: 1, at: 1000, input: 100, cached: 50, output: 10, captureId: "old", captureRound: 1 },
							// 本轮：单轮调用
							{ seq: 2, at: 5000, input: 1200, cached: 1000, output: 100, captureId: "cap-a", captureRound: 1 },
							// 本轮：bili 内部重发（round 2/3），tail 为 round 3
							{ seq: 3, at: 6000, input: 1300, cached: 1100, output: 200, captureId: "cap-b", captureRound: 1 },
							{ seq: 4, at: 6500, input: 1400, cached: 1200, output: 300, captureId: "cap-b", captureRound: 2 },
							{ seq: 5, at: 7000, input: 1500, cached: 1300, output: 400, captureId: "cap-b", captureRound: 3 },
						],
					}),
					{ status: 200 },
				);
			}
			return realFetch(input);
		}) as typeof fetch;
		try {
			await prefetchBiliCacheSamples(convId, true);
			const live = findCodebuddyTurnUsage(convId, 4000);
			expect(live).not.toBeNull();
			// 2 个 captureId 组，cap-b 有 3 轮 → 共 4 条 stepUsages
			expect(live!.stepUsages).toHaveLength(4);
			// 中间轮标 source=bili，tail 不标
			expect(live!.stepUsages.map((s) => s.source)).toEqual([undefined, "bili", "bili", undefined]);
			// 未缓存输入 = input - cached
			expect(live!.stepUsages[0]!.inputTokens).toBe(200);
			expect(live!.stepUsages[0]!.cacheReadTokens).toBe(1000);
			// tail 为 cap-b 的 round 3
			expect(live!.latest.inputTokens).toBe(200);
			expect(live!.latest.outputTokens).toBe(400);
			// turnUsage 汇总本轮所有样本（不含本轮外 seq=1）
			expect(live!.turnUsage.outputTokens).toBe(100 + 200 + 300 + 400);
			expect(live!.turnOutputTokens).toBe(100 + 200 + 300 + 400);
			// 无匹配样本时返回 null
			expect(findCodebuddyTurnUsage(convId, 999_999)).toBeNull();
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it("bili samples 带 acpTools / realTools 时显示真实工具名，缺失时保留序号标签", async () => {
		const convId = `cb-label-test-${Date.now()}`;
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/__bili/cache-samples")) {
				return new Response(
					JSON.stringify({
						samples: [
							// 单轮组 tail，无工具名 → 保留「请求 #N」
							{ seq: 1, at: 5000, input: 1200, cached: 1000, output: 100, captureId: "cap-x", captureRound: 1 },
							// 中间轮带工具名 → 显示工具名并标记 source="bili"
							{
								seq: 2,
								at: 6000,
								input: 1300,
								cached: 1100,
								output: 200,
								captureId: "cap-y",
								captureRound: 1,
								acpTools: ["compress"],
							},
							// tail 带 acpTools + realTools → 合并拼接显示
							{
								seq: 3,
								at: 6500,
								input: 1400,
								cached: 1200,
								output: 300,
								captureId: "cap-y",
								captureRound: 2,
								acpTools: ["acp_status", "compress"],
								realTools: ["Read", "Bash"],
							},
							// 单轮组 tail 仅带 realTools（宿主侧工具） → 显示真实工具名且不标 source="bili"
							{
								seq: 4,
								at: 7000,
								input: 1500,
								cached: 1300,
								output: 250,
								captureId: "cap-z",
								captureRound: 1,
								realTools: ["Skill", "Bash"],
							},
						],
					}),
					{ status: 200 },
				);
			}
			return realFetch(input);
		}) as typeof fetch;
		try {
			await prefetchBiliCacheSamples(convId, true);
			const live = findCodebuddyTurnUsage(convId, 4000);
			expect(live).not.toBeNull();
			// 4 条：cap-x 单轮 tail、cap-y round1 中间轮、cap-y round2 tail、cap-z 单轮 tail
			expect(live!.stepUsages).toHaveLength(4);
			expect(live!.stepUsages[0]!.label).toBe("请求 #1");
			expect(live!.stepUsages[1]!.label).toBe("compress");
			expect(live!.stepUsages[1]!.source).toBe("bili");
			expect(live!.stepUsages[2]!.label).toBe("acp_status + compress + Read + Bash");
			expect(live!.stepUsages[2]!.source).toBeUndefined();
			expect(live!.stepUsages[3]!.label).toBe("Skill + Bash");
			expect(live!.stepUsages[3]!.source).toBeUndefined();
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it("setPermissionMode 在活跃会话就绪时立即下发 session/set_mode 并更新缓存", async () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		const sentRpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
		const fakeProc = { exitCode: null, killed: false };
		const loadedSessions = (
			driver as unknown as {
				loadedSessions: Map<string, { cwd: string; modelId: string; effort: string; mode: string }>;
			}
		).loadedSessions;
		loadedSessions.set("sid-perm-1", { cwd: "/tmp", modelId: "", effort: "", mode: "default" });
		(driver as unknown as { activeProcess: unknown }).activeProcess = fakeProc;
		(driver as unknown as { activeSessionId: string | null }).activeSessionId = "sid-perm-1";
		(
			driver as unknown as {
				sendRpc: (proc: unknown, method: string, params: Record<string, unknown>) => Promise<unknown>;
			}
		).sendRpc = async (_proc, method, params) => {
			sentRpcs.push({ method, params });
			return {};
		};

		try {
			driver.setPermissionMode("auto");
			await Promise.resolve();
			expect(sentRpcs).toEqual([{ method: "session/set_mode", params: { sessionId: "sid-perm-1", modeId: "auto" } }]);
			expect(loadedSessions.get("sid-perm-1")?.mode).toBe("auto");

			// 切回 autoPick 应映射为引擎侧 default 并立即下发
			driver.setPermissionMode("autoPick");
			await Promise.resolve();
			expect(sentRpcs).toEqual([
				{ method: "session/set_mode", params: { sessionId: "sid-perm-1", modeId: "auto" } },
				{ method: "session/set_mode", params: { sessionId: "sid-perm-1", modeId: "default" } },
			]);
			expect(loadedSessions.get("sid-perm-1")?.mode).toBe("default");
		} finally {
			driver.setPermissionMode("autoPick");
		}
	});
});

describe("CodeBuddy ACP 进程防串会话与防卡死保护", () => {
	it("跨会话切换且进程空闲时主动重启常驻进程，避免 AcpView 绑定旧会话", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		let stopCount = 0;
		(driver as unknown as { activeProcess: unknown }).activeProcess = { exitCode: null, killed: false };
		(driver as unknown as { processHasSession: boolean }).processHasSession = true;
		(
			driver as unknown as {
				loadedSessions: Map<string, { cwd: string; modelId: string; effort: string; mode: string }>;
			}
		).loadedSessions.set("sid-old", { cwd: "/tmp", modelId: "", effort: "", mode: "" });
		(driver as unknown as { stopPersistentProcess: () => void }).stopPersistentProcess = () => {
			stopCount++;
		};

		// 仍在同一会话时，不重启
		(driver as unknown as { ensureCleanProcessForSession: (sid: string | null) => void }).ensureCleanProcessForSession(
			"sid-old",
		);
		expect(stopCount).toBe(0);

		// 切换到另一个会话（或新建会话 null）时，触发重启
		(driver as unknown as { ensureCleanProcessForSession: (sid: string | null) => void }).ensureCleanProcessForSession(
			"sid-new",
		);
		expect(stopCount).toBe(1);
		(driver as unknown as { ensureCleanProcessForSession: (sid: string | null) => void }).ensureCleanProcessForSession(
			null,
		);
		expect(stopCount).toBe(2);
	});

	it("存在进行中的 turn 时绝不打断或重启常驻进程", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		let stopCount = 0;
		(driver as unknown as { activeProcess: unknown }).activeProcess = { exitCode: null, killed: false };
		(driver as unknown as { processHasSession: boolean }).processHasSession = true;
		(driver as unknown as { activeTurns: Map<string, unknown> }).activeTurns.set("sid-running", {});
		(driver as unknown as { stopPersistentProcess: () => void }).stopPersistentProcess = () => {
			stopCount++;
		};

		(driver as unknown as { ensureCleanProcessForSession: (sid: string | null) => void }).ensureCleanProcessForSession(
			"sid-other",
		);
		expect(stopCount).toBe(0);
	});

	it("存在未收尾的 pendingRpcs（如取消中的旧请求）且空闲时主动重启干净进程", () => {
		const driver = new CodebuddyAcpDriver("/tmp");
		let stopCount = 0;
		(driver as unknown as { activeProcess: unknown }).activeProcess = { exitCode: null, killed: false };
		(driver as unknown as { pendingRpcs: Map<number, unknown> }).pendingRpcs.set(99, {});
		(driver as unknown as { stopPersistentProcess: () => void }).stopPersistentProcess = () => {
			stopCount++;
		};

		(driver as unknown as { ensureCleanProcessForSession: (sid: string | null) => void }).ensureCleanProcessForSession(
			"sid-same",
		);
		expect(stopCount).toBe(1);
	});

	it("abort 时同步取消并清理挂起的 AskUserQuestion 与 elicitation 问卷，且 5 秒兜底不误杀新对话", async () => {
		vi.useFakeTimers();
		try {
			const driver = new CodebuddyAcpDriver("/tmp");
			const written: string[] = [];
			const fakeProc = {
				exitCode: null,
				killed: false,
				stdin: {
					writable: true,
					write: (chunk: string) => {
						written.push(chunk);
						return true;
					},
				},
			};
			let stopCount = 0;
			(driver as unknown as { activeProcess: unknown }).activeProcess = fakeProc;
			(driver as unknown as { mainTurnSessionId: string | null }).mainTurnSessionId = "sid-abort";
			(driver as unknown as { activeTurns: Map<string, unknown> }).activeTurns.set("sid-abort", {
				sessionId: "sid-abort",
				aborted: false,
				promptRpcId: 77,
				resolve: () => {},
			});
			(driver as unknown as { pendingRpcs: Map<number, unknown> }).pendingRpcs.set(77, {});
			(driver as unknown as { pendingAskUserPermissions: Map<string, unknown> }).pendingAskUserPermissions.set(
				"ask-1",
				{ proc: fakeProc, rpcId: 11 },
			);
			(driver as unknown as { pendingElicitations: Map<string, unknown> }).pendingElicitations.set("elicit-1", {
				proc: fakeProc,
				rpcId: 12,
			});
			(driver as unknown as { stopPersistentProcess: () => void }).stopPersistentProcess = () => {
				stopCount++;
			};

			await driver.abort();

			expect(
				(driver as unknown as { pendingAskUserPermissions: Map<string, unknown> }).pendingAskUserPermissions.size,
			).toBe(0);
			expect((driver as unknown as { pendingElicitations: Map<string, unknown> }).pendingElicitations.size).toBe(0);
			const parsed = written.map((s) => JSON.parse(s));
			expect(parsed).toContainEqual({ jsonrpc: "2.0", id: 11, result: { outcome: { outcome: "cancelled" } } });
			expect(parsed).toContainEqual({ jsonrpc: "2.0", id: 12, result: { action: "cancel" } });

			// 模拟用户在 5 秒内发起了新对话（activeTurns 非空），killFallback 不得误杀新进程
			(driver as unknown as { activeTurns: Map<string, unknown> }).activeTurns.set("sid-new-turn", {});
			await vi.advanceTimersByTimeAsync(5_100);
			expect(stopCount).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
