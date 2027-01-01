import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, resolveEngineCliLaunchMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	resolveEngineCliLaunchMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

vi.mock("../../server/engine-cli.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/engine-cli.js")>();
	return { ...actual, resolveEngineCliLaunch: resolveEngineCliLaunchMock };
});

import {
	CodebuddyAcpDriver,
	extractCodebuddyCachedReadTokens,
	extractCodebuddyStepUsage,
	parseCredits,
	probeCodebuddyAcp,
	type CodebuddyAcpDriverOptions,
} from "../../server/universal/drivers/codebuddy-acp.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { findCodebuddyTurnUsage, prefetchBiliCacheSamples } from "../../server/universal/agy/agy-session-sync.js";

// 在 fake timers 生效前捕获真实定时器，确保等待真实 I/O / 流事件的辅助函数不会被冻结。
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realClearTimeout = globalThis.clearTimeout.bind(globalThis);

function sleepReal(ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		realSetTimeout(resolve, ms);
	});
}

/** 真实时钟轮询等待（与 vi.useFakeTimers 兼容，不使用被冻结的 Date.now 作截止判断）。 */
async function waitReal(cond: () => boolean, timeoutMs = 2000, label = "条件"): Promise<void> {
	const attempts = Math.max(1, Math.ceil(timeoutMs / 5));
	for (let i = 0; i < attempts; i++) {
		if (cond()) return;
		await sleepReal(5);
	}
	if (cond()) return;
	throw new Error(`等待${label}超时（${timeoutMs}ms）`);
}

/** 让真实事件循环跑几拍，用于消费 fs 异步 I/O 与流事件。 */
function flushIo(ms = 30): Promise<void> {
	return sleepReal(ms);
}

/** 真实时钟兜底超时，防止挂起 Promise 让测试卡死。 */
async function settleWithin<T>(promise: Promise<T>, timeoutMs = 3000, label = "promise"): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = realSetTimeout(() => reject(new Error(`等待${label}超时（${timeoutMs}ms）`)), timeoutMs);
			}),
		]);
	} finally {
		if (timer) realClearTimeout(timer);
	}
}

type FakeChild = EventEmitter & {
	stdin: PassThrough;
	stdout: PassThrough;
	stderr: PassThrough;
	kill: ReturnType<typeof vi.fn>;
	messages: any[];
	promptIds: number[];
	exitCode: number | null;
	killed: boolean;
	emitJson(payload: Record<string, unknown>): void;
	emitUpdate(update: Record<string, unknown>, sessionId?: string): void;
	waitForResponse(id: number): Promise<any>;
	waitForMethod(method: string): Promise<any>;
	waitForPrompt(): Promise<any>;
};

type FakeHandler = (message: any, child: FakeChild) => unknown | Promise<unknown>;

/** 可编程假 ACP stdio 子进程：解析驱动写入 stdin 的 JSON-RPC，并把回调返回值写回 stdout。 */
function makeFakeChild(handler: FakeHandler): FakeChild {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
		messages: [] as any[],
		promptIds: [] as number[],
		exitCode: null as number | null,
		killed: false,
		emitJson(payload: Record<string, unknown>) {
			child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
		},
		emitUpdate(update: Record<string, unknown>, sessionId = "sid-1") {
			child.emitJson({ method: "session/update", params: { sessionId, update } });
		},
		async waitForResponse(id: number) {
			await waitReal(
				() => child.messages.some((message) => message.id === id && message.method === undefined),
				2000,
				`response ${id}`,
			);
			return child.messages.find((message) => message.id === id && message.method === undefined);
		},
		async waitForMethod(method: string) {
			await waitReal(() => child.messages.some((message) => message.method === method), 2000, `method ${method}`);
			return child.messages.find((message) => message.method === method);
		},
		async waitForPrompt() {
			await waitReal(
				() => child.messages.some((message) => message.method === "session/prompt"),
				2000,
				"session/prompt",
			);
			return child.messages.find((message) => message.method === "session/prompt");
		},
	});
	let stdinBuf = "";
	child.stdin.on("data", (chunk: Buffer) => {
		stdinBuf += chunk.toString();
		const lines = stdinBuf.split("\n");
		stdinBuf = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (message.method === "session/prompt" && typeof message.id === "number") child.promptIds.push(message.id);
			void Promise.resolve(handler(message, child)).then((result) => {
				if (result !== undefined && message.id !== undefined && message.method !== undefined) {
					if (result && typeof result === "object" && "__rpcError" in (result as Record<string, unknown>)) {
						child.emitJson({ id: message.id, error: (result as { __rpcError: unknown }).__rpcError });
					} else {
						child.emitJson({ id: message.id, result });
					}
				}
			});
		}
	});
	return child;
}

/** 构造一个最小 sink，记录宿主收到的事件。 */
function makeSink(overrides: Partial<AgentEventSink> = {}) {
	const calls: Array<{ name: string; args: unknown[] }> = [];
	const record =
		(name: string) =>
		(...args: unknown[]) => {
			calls.push({ name, args });
		};
	const sink = {
		onTextDelta: record("onTextDelta"),
		onThinkingDelta: record("onThinkingDelta"),
		onToolStart: record("onToolStart"),
		onToolUpdate: record("onToolUpdate"),
		onToolEnd: record("onToolEnd"),
		onTurnComplete: record("onTurnComplete"),
		onContextUsageUpdate: record("onContextUsageUpdate"),
		onSessionStarted: record("onSessionStarted"),
		onError: record("onError"),
		onTurnStatus: record("onTurnStatus"),
		onUserMessageChunk: record("onUserMessageChunk"),
		supportsQuestion: false,
		...overrides,
	} as unknown as AgentEventSink;
	return {
		calls,
		sink,
		callsOf: (name: string) => calls.filter((call) => call.name === name),
	};
}

const trackedDrivers: CodebuddyAcpDriver[] = [];
const tempDirs: string[] = [];

function makeDriver(cwd = "/tmp", options: CodebuddyAcpDriverOptions = {}): CodebuddyAcpDriver {
	const driver = new CodebuddyAcpDriver(cwd, options);
	trackedDrivers.push(driver);
	return driver;
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** 标准 ACP 应答：initialize/session 生命周期 + 可定制 session/prompt。 */
function standardHandler(
	sid: string,
	onPrompt?: (message: any, child: FakeChild) => unknown | Promise<unknown>,
): FakeHandler {
	return (message, child) => {
		if (message.method === "initialize") return { protocolVersion: 1 };
		if (message.method === "session/new") return { sessionId: sid };
		if (message.method === "session/load" || message.method === "session/resume") {
			return { sessionId: message.params?.sessionId ?? sid };
		}
		if (
			message.method === "session/set_mode" ||
			message.method === "session/set_model" ||
			message.method === "session/set_config_option"
		) {
			return {};
		}
		if (message.method === "session/prompt") {
			if (onPrompt) return onPrompt(message, child);
			child.emitUpdate(
				{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
				message.params?.sessionId ?? sid,
			);
			return { stopReason: "end_turn" };
		}
		if (message.method === "session/fork") return { sessionId: "sid-fork-2" };
		if (message.method === "_codebuddy.ai/session/rollback") return { applied: true };
		return {};
	};
}

/** 写本地 CodeBuddy CLI 历史 JSONL（实测结构：rawUsage 嵌在 providerData 内）。 */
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
	writeFileSync(join(dir, `${sid}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n"));
}

beforeEach(() => {
	spawnMock.mockReset();
	resolveEngineCliLaunchMock.mockReset().mockReturnValue({ file: process.execPath, args: ["fake-codebuddy-acp.js"] });
	new CodebuddyAcpDriver("/tmp").setPermissionMode("autoPick");
});

afterEach(async () => {
	vi.useRealTimers();
	while (trackedDrivers.length > 0) {
		const driver = trackedDrivers.pop()!;
		await Promise.resolve(driver.dispose()).catch(() => undefined);
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
	new CodebuddyAcpDriver("/tmp").setPermissionMode("autoPick");
});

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

describe("CodeBuddy ACP 缓存读取与逐步用量提取", () => {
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

	it("extractCodebuddyStepUsage 计算未缓存输入并兼容 _meta.usage 别名", () => {
		expect(
			extractCodebuddyStepUsage({
				_meta: {
					"codebuddy.ai/usage": {
						prompt_tokens: 1000,
						completion_tokens: 50,
						prompt_tokens_details: { cached_tokens: 400 },
					},
				},
			}),
		).toEqual({ inputTokens: 600, outputTokens: 50, cacheReadTokens: 400 });
		expect(
			extractCodebuddyStepUsage({
				_meta: {
					usage: {
						prompt_tokens: 1000,
						completion_tokens: 50,
						prompt_cache_miss_tokens: 250,
						prompt_tokens_details: { cached_tokens: 400 },
					},
				},
			}),
		).toEqual({ inputTokens: 250, outputTokens: 50, cacheReadTokens: 400 });
		expect(extractCodebuddyStepUsage({ _meta: { "codebuddy.ai/usageByCategory": { tools: 10 } } })).toBeUndefined();
	});
});

describe("CodeBuddy ACP 驱动能力", () => {
	it("声明 ACP 引擎 id 与中文名", async () => {
		const driver = makeDriver();
		expect(driver.id).toBe("codebuddy-acp");
		expect(driver.name).toContain("CodeBuddy");
		await driver.dispose();
	});

	it("开启 steer 能力并实现 steerTurn（支持流式中途插队）", async () => {
		const driver = makeDriver();
		expect(driver.capabilities.steerAsQueue).toBe(false);
		expect(driver.getEngineCapabilities().steer).toBe(true);
		expect(typeof driver.steerTurn).toBe("function");
		await driver.dispose();
	});

	it("支持模型切换、交互问答、树分叉与历史编辑回滚，关闭子代理", async () => {
		const driver = makeDriver();
		expect(driver.capabilities.supportsModelSwitch).toBe(true);
		expect(driver.capabilities.supportsAskUser).toBe(true);
		expect(driver.capabilities.supportsTreeFork).toBe(true);
		expect(driver.capabilities.supportsHistoryEdit).toBe(true);
		expect(driver.capabilities.supportsSubagents).toBe(false);
		const caps = driver.getEngineCapabilities();
		expect(caps.treeFork).toBe(true);
		expect(caps.messageEdit).toBe(true);
		await driver.dispose();
	});
});

describe("CodeBuddy ACP 事件解析（按实测字段）", () => {
	it("文本与思考块按 content.text 分发", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "思考" } }, "sid-1");
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正文" } }, "sid-1");
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(callsOf("onThinkingDelta").map((c) => c.args)).toEqual([["思考"]]);
		expect(callsOf("onTextDelta").map((c) => c.args)).toEqual([["正文"]]);
		expect(callsOf("onError")).toEqual([]);
	});

	it("工具卡片使用 toolName 元数据与 input 入参，输出取 content[].content.text", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "call-1",
						title: "Bash",
						input: { command: "ls" },
						_meta: { "codebuddy.ai/toolName": "Bash" },
					},
					"sid-1",
				);
				c.emitUpdate(
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "call-1",
						status: "completed",
						rawInput: { command: "ls" },
						content: [{ type: "content", content: { type: "text", text: "file1\nfile2" } }],
					},
					"sid-1",
				);
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(callsOf("onToolStart")[0]).toEqual({
			name: "onToolStart",
			args: ["call-1", "Bash", { command: "ls" }],
		});
		expect(callsOf("onToolEnd").at(-1)).toEqual({
			name: "onToolEnd",
			args: ["call-1", { output: "file1\nfile2" }],
		});
	});

	it("延迟到参数就绪再开卡，并解包 rawOutput.text", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "call-2",
						title: "Bash",
						status: "in_progress",
						input: {},
						rawInput: {},
						_meta: { "codebuddy.ai/toolName": "Bash" },
					},
					"sid-1",
				);
				c.emitUpdate(
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "call-2",
						rawInput: { command: "echo hi" },
						content: [{ type: "content", content: { type: "text", text: '{"command": "echo hi"}' } }],
						_meta: { "codebuddy.ai/toolName": "Bash" },
					},
					"sid-1",
				);
				c.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "call-2",
						status: "pending",
						rawInput: { command: "echo hi", description: "test" },
						_meta: { "codebuddy.ai/toolName": "Bash", "codebuddy.ai/toolArgumentsComplete": true },
					},
					"sid-1",
				);
				c.emitUpdate(
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "call-2",
						status: "completed",
						rawOutput: { type: "text", text: "Stdout: hi\nExit Code: 0" },
						_meta: { "codebuddy.ai/toolName": "Bash" },
					},
					"sid-1",
				);
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(callsOf("onToolStart")).toEqual([
			{ name: "onToolStart", args: ["call-2", "Bash", { command: "echo hi", description: "test" }] },
		]);
		expect(callsOf("onToolEnd")).toEqual([
			{ name: "onToolEnd", args: ["call-2", { output: "Stdout: hi\nExit Code: 0" }] },
		]);
	});

	it("usage_update 上报上下文占用并单独提取缓存读取", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate(
					{
						sessionUpdate: "usage_update",
						used: 38098,
						size: 960000,
						_meta: { "codebuddy.ai/usage": { prompt_tokens_details: { cached_tokens: 1024 } } },
					},
					"sid-1",
				);
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(callsOf("onContextUsageUpdate")).toEqual([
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
		expect(callsOf("onTurnComplete")[0]?.args[0]).toMatchObject({
			usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1024 },
			contextTokens: 38098,
			contextWindow: 960000,
		});
	});

	it("忽略仅含 usageByCategory 预估值的 usage_update.used，避免首轮虚高展示", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate(
					{
						sessionUpdate: "usage_update",
						used: 57177,
						size: 960000,
						_meta: {
							"codebuddy.ai/requestId": "req-est",
							"codebuddy.ai/usageByCategory": { systemPrompt: 3390, conversation: 2, tools: 53372, skills: 413 },
						},
					},
					"sid-1",
				);
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(callsOf("onContextUsageUpdate")).toEqual([
			{
				name: "onContextUsageUpdate",
				args: [{ contextTokens: undefined, contextWindow: 960000 }],
			},
		]);
	});

	it("带真实 usage 的 usage_update 用 prompt+completion 覆盖本地预估 used，避免首轮上下文虚高", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate(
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
					"sid-1",
				);
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(callsOf("onContextUsageUpdate")).toEqual([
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
		expect(callsOf("onTurnComplete")[0]?.args[0]).toMatchObject({
			contextTokens: 3360,
			contextWindow: 1000000,
			usage: { inputTokens: 3342, outputTokens: 18, cacheReadTokens: 0 },
		});
	});

	it("从 _meta.usage 提取 inputTokens/outputTokens/cacheReadTokens 并按 requestId 累加", async () => {
		const child = makeFakeChild(
			standardHandler("sid-1", (_message, c) => {
				c.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "tc-step-1",
						status: "pending",
						_meta: { "codebuddy.ai/toolName": "Bash" },
						rawInput: { command: "date" },
					},
					"sid-1",
				);
				c.emitUpdate(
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
					"sid-1",
				);
				c.emitUpdate(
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
					"sid-1",
				);
				return { stopReason: "end_turn" };
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const ctxUpdates = callsOf("onContextUsageUpdate").map(
			(c) =>
				c.args[0] as {
					stepUsages?: Array<{ label: string; inputTokens: number; outputTokens: number; cacheReadTokens: number }>;
				},
		);
		const lastSteps = ctxUpdates.at(-1)?.stepUsages;
		expect(lastSteps?.map((s) => s.label)).toEqual(["Bash", "回复"]);
		expect(lastSteps?.[0]).toEqual({
			label: "Bash",
			inputTokens: 22455,
			outputTokens: 21,
			cacheReadTokens: 10000,
			cacheWriteTokens: 0,
		});
		expect(lastSteps?.[1]).toEqual({
			label: "回复",
			inputTokens: 3000,
			outputTokens: 40,
			cacheReadTokens: 30000,
			cacheWriteTokens: 0,
		});
		expect(callsOf("onTurnComplete")[0]?.args[0]).toMatchObject({
			usage: { inputTokens: 25455, outputTokens: 61, cacheReadTokens: 40000, cacheWriteTokens: 0 },
			contextTokens: 33040,
			contextWindow: 960000,
		});
	});

	it("AskUserQuestion 权限请求转发到 onQuestionRequest 并回传 resolveInterruption 与放行响应", async () => {
		let promptId = 0;
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-1" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				promptId = message.id;
				c.emitJson({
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
				return undefined;
			}
			if (message.method === "_codebuddy.ai/resolveInterruption") return { resolved: true };
			if (message.id === 77 && message.method === undefined && promptId) {
				c.emitJson({ id: promptId, result: { stopReason: "end_turn" } });
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink } = makeSink();
		const asked: Array<{ requestId: string; questions: unknown; opts?: unknown }> = [];
		sink.supportsQuestion = true;
		sink.onQuestionRequest = (requestId, questions, opts) => {
			asked.push({ requestId, questions, opts });
		};
		const done = driver.sendPrompt("hi", undefined, sink);
		await waitReal(() => asked.length === 1, 2000, "onQuestionRequest");
		const first = asked[0]!;
		expect((first.questions as Array<{ question: string }>)[0]?.question).toBe("选哪个方案？");
		expect((first.opts as { toolCallId?: string } | undefined)?.toolCallId).toBe("tc-ask-1");
		expect(await driver.respondQuestion(first.requestId, [{ id: "q_0", selected: ["方案 B"] }])).toBe(true);
		await settleWithin(done, 2000, "sendPrompt");
		const resolveReq = child.messages.find((m) => m.method === "_codebuddy.ai/resolveInterruption");
		expect(resolveReq?.params).toEqual({
			sessionId: "sid-1",
			toolCallId: "tc-ask-1",
			decision: "allow",
			answers: { q_0: "方案 B" },
		});
		const permissionResp = await child.waitForResponse(77);
		expect(permissionResp.result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
	});

	it("elicitation/create 问卷转发到 onQuestionRequest 并回传 accept content", async () => {
		let promptId = 0;
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-1" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				promptId = message.id;
				c.emitJson({
					id: 501,
					method: "elicitation/create",
					params: {
						sessionId: "sid-1",
						toolCallId: "tc-el-1",
						message: "确认配置",
						requestedSchema: {
							type: "object",
							properties: {
								choice: {
									type: "string",
									title: "方案",
									oneOf: [
										{ const: "alpha", title: "Alpha (Recommended)", description: "推荐项" },
										{ const: "beta", title: "Beta" },
									],
								},
								note: { type: "string", title: "补充说明" },
							},
						},
					},
				});
				return undefined;
			}
			if (message.id === 501 && message.method === undefined && promptId) {
				c.emitJson({ id: promptId, result: { stopReason: "end_turn" } });
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink } = makeSink();
		const asked: Array<{ requestId: string; questions: any[]; opts?: unknown }> = [];
		sink.supportsQuestion = true;
		sink.onQuestionRequest = (requestId, questions, opts) => {
			asked.push({ requestId, questions: questions as any[], opts });
		};
		const done = driver.sendPrompt("hi", undefined, sink);
		await waitReal(() => asked.length === 1, 2000, "elicitation question");
		expect(asked[0]!.questions[0]).toMatchObject({
			id: "choice",
			question: "方案",
			options: [{ label: "Alpha", description: "推荐项", recommended: true }, { label: "Beta" }],
		});
		expect(
			await driver.respondQuestion(asked[0]!.requestId, [
				{ id: "choice", selected: ["Alpha"] },
				{ id: "note", selected: [], custom: "自定义备注" },
			]),
		).toBe(true);
		await settleWithin(done, 2000, "sendPrompt");
		const elicitationResp = await child.waitForResponse(501);
		expect(elicitationResp.result).toEqual({
			action: "accept",
			content: { choice: "alpha", note: "自定义备注" },
		});
	});

	it("steerTurn 发送 session/steer 并处理成功、合成去重与空闲降级", async () => {
		let steerCount = 0;
		let promptId = 0;
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-1" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				promptId = message.id;
				return undefined;
			}
			if (message.method === "session/steer") {
				steerCount++;
				return steerCount === 1 ? { steered: true, ownerRequestId: "req-1" } : { steered: false, reason: "idle" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt("hi", undefined, sink);
		await child.waitForPrompt();
		expect(await driver.steerTurn("sid-1", "中途插话")).toEqual({ ok: true });
		const steerReq = child.messages.find((m) => m.method === "session/steer");
		expect(steerReq?.params).toEqual({ sessionId: "sid-1", contentBlocks: [{ type: "text", text: "中途插话" }] });
		expect(callsOf("onUserMessageChunk")).toEqual([{ name: "onUserMessageChunk", args: ["中途插话"] }]);
		// 若后续引擎又补发同文本 user_message_chunk，应去重不重复触发
		child.emitUpdate({ sessionUpdate: "user_message_chunk", content: { text: "中途插话" } }, "sid-1");
		await flushIo(20);
		expect(callsOf("onUserMessageChunk")).toHaveLength(1);
		expect(await driver.steerTurn("sid-1", "再插一句")).toEqual({ ok: false, reason: "当前会话已空闲" });
		child.emitJson({ id: promptId, result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "sendPrompt");
		// 空闲无运行中轮次时明确失败
		expect(await driver.steerTurn("sid-1", "空闲插话")).toEqual({ ok: false, reason: "CodeBuddy ACP 进程未运行" });
	});

	it("forkSession 调用 session/fork 并返回新 sessionId", async () => {
		const child = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
			if (message.method === "session/fork") return { sessionId: "sid-fork-2" };
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		expect(await driver.forkSession("sid-1")).toBe("sid-fork-2");
		const forkReq = child.messages.find((m) => m.method === "session/fork");
		expect(forkReq?.params).toEqual({ sessionId: "sid-1", cwd: "/tmp" });
	});

	it("revertToTurn 从本地 jsonl 解析消息 id 并调用 _codebuddy.ai/session/rollback", async () => {
		const base = makeTempDir("cb-revert-");
		const sid = `ut-sid-${Date.now()}`;
		mkdirSync(join(base, "tmp"), { recursive: true });
		writeFileSync(
			join(base, "tmp", `${sid}.jsonl`),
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
		const child = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/load") return { sessionId: message.params?.sessionId ?? sid };
			if (message.method === "_codebuddy.ai/session/rollback") return { applied: true };
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const res = await driver.revertToTurn(sid, {
			messageId: "ui-msg-2",
			userTurnIndex: 1,
			messageText: "第二句",
			inclusive: true,
		});
		expect(res).toEqual({ ok: true });
		const rollbackReq = child.messages.find((m) => m.method === "_codebuddy.ai/session/rollback");
		expect(rollbackReq?.params).toEqual({
			sessionId: sid,
			files: false,
			targetMessageId: "cb-user-2",
			reason: "resend_edit",
		});
	});

	it("userTurnIndex 越界且消息带 image_local_path 时仍可按剥离后的最近文本匹配回滚", async () => {
		const base = makeTempDir("cb-rollback-img-");
		const sid = `cb-rollback-img-${Date.now()}`;
		mkdirSync(join(base, "tmp"), { recursive: true });
		writeFileSync(
			join(base, "tmp", `${sid}.jsonl`),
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
		const child = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/load") return { sessionId: message.params?.sessionId ?? sid };
			if (message.method === "_codebuddy.ai/session/rollback") return { applied: true };
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const res = await driver.revertToTurn(sid, {
			messageId: "ui-msg-img",
			userTurnIndex: 5,
			messageText: "没有参数是为啥",
			inclusive: true,
		});
		expect(res).toEqual({ ok: true });
		const rollbackReq = child.messages.find((m) => m.method === "_codebuddy.ai/session/rollback");
		expect(rollbackReq?.params).toEqual({
			sessionId: sid,
			files: false,
			targetMessageId: "cb-u1",
			reason: "resend_edit",
		});
	});

	it("session/request_permission 非 autoPick 从 toolCall.rawInput 提取审批弹窗并回写选择", async () => {
		let promptId = 0;
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-perm" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				promptId = message.id;
				c.emitJson({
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
				return undefined;
			}
			if (message.id === 99 && message.method === undefined && promptId) {
				c.emitJson({ id: promptId, result: { stopReason: "end_turn" } });
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		driver.setPermissionMode("default");
		const approvals: Array<{
			requestId: string;
			toolName: string;
			params: Record<string, unknown>;
			disableEdit?: boolean;
		}> = [];
		const { sink } = makeSink();
		sink.supportsApproval = true;
		sink.onApprovalRequest = (requestId, toolName, params, options) => {
			approvals.push({ requestId, toolName, params, disableEdit: options?.disableEdit });
		};
		const done = driver.sendPrompt("hi", undefined, sink);
		await waitReal(() => approvals.length === 1, 2000, "approval request");
		expect(approvals[0]!.toolName).toBe("Bash");
		expect(approvals[0]!.params).toEqual({ command: "echo acp_test", description: "输出 acp_test" });
		expect(approvals[0]!.disableEdit).toBe(true);
		expect(await driver.respondApproval(approvals[0]!.requestId, "approve")).toBe(true);
		await settleWithin(done, 2000, "sendPrompt");
		const response = await child.waitForResponse(99);
		expect(response.result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
	});

	it("autoPick 自动单次放行（不选 allow_always），仅 allow_always 时回 cancelled", async () => {
		let promptId = 0;
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-auto" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				promptId = message.id;
				c.emitJson({
					id: 201,
					method: "session/request_permission",
					params: {
						sessionId: "sid-auto",
						options: [
							{ kind: "allow_always", optionId: "cb-always" },
							{ kind: "allow_once", optionId: "cb-once" },
						],
					},
				});
				c.emitJson({
					id: 202,
					method: "session/request_permission",
					params: {
						sessionId: "sid-auto",
						options: [{ kind: "allow_always", optionId: "cb-always" }],
					},
				});
				return undefined;
			}
			if (message.id === 202 && message.method === undefined && promptId) {
				c.emitJson({ id: promptId, result: { stopReason: "end_turn" } });
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		driver.setPermissionMode("autoPick");
		const { sink } = makeSink();
		sink.supportsApproval = true;
		sink.onApprovalRequest = vi.fn();
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onApprovalRequest).not.toHaveBeenCalled();
		expect((await child.waitForResponse(201)).result).toEqual({
			outcome: { outcome: "selected", optionId: "cb-once" },
		});
		expect((await child.waitForResponse(202)).result).toEqual({ outcome: { outcome: "cancelled" } });
	});
});

describe("CodeBuddy ACP 卡死保护与完成对账", () => {
	it("回包丢失时从本地完成记录补齐最终回复并结束回合，已流式文本不重复推送", async () => {
		vi.useFakeTimers();
		const base = makeTempDir("cb-recovery-");
		const sid = `recovery-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const prompt = "看下 amd2 机器的 xray 设置对吗";
		writeHistory(base, sid, prompt, "核对完成，设置是对的", true);
		const child = makeFakeChild(
			standardHandler(sid, (_message, c) => {
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "核对完成，" } }, sid);
				return undefined;
			}),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt(prompt, undefined, sink);
		await waitReal(() => callsOf("onTextDelta").length === 1, 2000, "首个流式文本");
		await vi.advanceTimersByTimeAsync(5_000);
		await settleWithin(done, 3000, "reconcile done");
		expect(callsOf("onTextDelta").map((c) => c.args)).toEqual([["核对完成，"], ["设置是对的"]]);
		expect(callsOf("onTurnComplete")[0]?.args[0]).toMatchObject({ stopReason: "end_turn" });
		expect(callsOf("onError")).toEqual([]);
	});

	it("答案写在另一个会话文件且 requestId 不同时，按原文跨会话补齐", async () => {
		vi.useFakeTimers();
		const base = makeTempDir("cb-recovery-cross-");
		const prompt = "看下amd2机器的xray设置对吗";
		const sid = `ui-session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const now = Date.now();
		mkdirSync(join(base, "tmp"), { recursive: true });
		// 本会话文件只有用户消息、无答案；答案落在另一个会话文件，requestId 也不同。
		writeFileSync(
			join(base, "tmp", `${sid}.jsonl`),
			JSON.stringify({
				id: "own-user",
				timestamp: now,
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: prompt }],
				providerData: { conversationRequestId: "req-own" },
			}),
		);
		writeHistory(base, "cli-session", prompt, "核对完成，设置是对的", true, {
			requestId: "另一会话的-requestId",
			timestamp: now,
		});
		const child = makeFakeChild(standardHandler(sid, () => undefined));
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt(prompt, undefined, sink);
		await child.waitForPrompt();
		await vi.advanceTimersByTimeAsync(5_000);
		await settleWithin(done, 3000, "reconcile done");
		expect(callsOf("onTextDelta")).toEqual([{ name: "onTextDelta", args: ["核对完成，设置是对的"] }]);
		expect(callsOf("onTurnComplete")[0]?.args[0]).toMatchObject({ stopReason: "end_turn" });
	});

	it("本会话被中断时，不把并行会话里相同短 prompt 的答案误补为本轮回复", async () => {
		vi.useFakeTimers();
		const base = makeTempDir("cb-recovery-cross-mismatch-");
		const prompt = "继续";
		const sid = `own-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const now = Date.now();
		mkdirSync(join(base, "tmp"), { recursive: true });
		// 本会话：user「继续」+ 被中断的 assistant（无 status=completed / finish_reason=stop），归属 req-S1。
		writeFileSync(
			join(base, "tmp", `${sid}.jsonl`),
			[
				{
					id: "own-user",
					timestamp: now,
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: prompt }],
					providerData: { conversationRequestId: "req-S1" },
				},
				{
					id: "own-interrupted",
					timestamp: now + 1,
					type: "message",
					role: "assistant",
					status: "incomplete",
					content: [{ type: "output_text", text: "Interrupted by user" }],
					providerData: { conversationRequestId: "req-S1" },
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		// 并行会话：同样 user「继续」（时间窗口内）+ 完整 stop 答案，但归属 req-S2。
		writeHistory(base, "other-session", prompt, "另一会话的评审结论", true, {
			requestId: "req-S2",
			timestamp: now,
		});
		const child = makeFakeChild(standardHandler(sid, () => undefined));
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt(prompt, undefined, sink);
		const promptMsg = await child.waitForPrompt();
		await vi.advanceTimersByTimeAsync(5_000);
		await flushIo(80);
		expect(callsOf("onTextDelta")).toEqual([]);
		expect(callsOf("onTurnComplete")).toEqual([]);
		expect(callsOf("onError")).toEqual([]);
		// 真实回包到达后正常结束
		child.emitJson({ id: promptMsg.id, result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "sendPrompt");
		expect(callsOf("onTurnComplete")).toHaveLength(1);
	});

	it("本地记录不是最终回复时不误判完成，等待真实回包", async () => {
		vi.useFakeTimers();
		const base = makeTempDir("cb-recovery-nonfinal-");
		const prompt = "稍等片刻";
		const sid = `recovery-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		writeHistory(base, sid, prompt, "中间进展", false);
		const child = makeFakeChild(standardHandler(sid, () => undefined));
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt(prompt, undefined, sink);
		const promptMsg = await child.waitForPrompt();
		await vi.advanceTimersByTimeAsync(5_000);
		await flushIo(80);
		expect(callsOf("onTurnComplete")).toEqual([]);
		expect(callsOf("onTextDelta")).toEqual([]);
		expect(callsOf("onError")).toEqual([]);
		child.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "真实回复" } }, sid);
		child.emitJson({ id: promptMsg.id, result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "sendPrompt");
		expect(callsOf("onTextDelta")).toEqual([{ name: "onTextDelta", args: ["真实回复"] }]);
		expect(callsOf("onTurnComplete")).toHaveLength(1);
	});

	it("20 秒无首事件只提示不自动重发，90 秒无活动才取消", async () => {
		vi.useFakeTimers();
		const base = makeTempDir("cb-watchdog-");
		const sid = "sid-watchdog";
		const child = makeFakeChild(standardHandler(sid, () => undefined));
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt("很长的任务", undefined, sink);
		await child.waitForPrompt();
		await vi.advanceTimersByTimeAsync(20_000);
		const statusCalls = callsOf("onTurnStatus");
		expect(statusCalls).toHaveLength(1);
		expect(statusCalls[0]?.args[0]).toBe("warning");
		expect(callsOf("onError")).toEqual([]);
		expect(child.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(70_000);
		await settleWithin(done, 3000, "watchdog cancel");
		const errorCalls = callsOf("onError");
		expect(errorCalls).toHaveLength(1);
		expect(String((errorCalls[0]!.args[0] as Error).message)).toContain("连续 90 秒无活动");
		expect(child.messages.some((m) => m.method === "session/cancel")).toBe(true);
	});
});

describe("CodeBuddy ACP sendPrompt 报错分类", () => {
	it("启动失败提示安装与登录", async () => {
		resolveEngineCliLaunchMock.mockImplementationOnce(() => {
			throw new Error("spawn codebuddy ENOENT");
		});
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const errorCall = callsOf("onError")[0];
		expect(errorCall?.args[0]).toBe(
			"无法启动 CodeBuddy ACP: spawn codebuddy ENOENT。请确保已安装 codebuddy 并完成登录。",
		);
		expect(spawnMock).not.toHaveBeenCalled();
	});

	it("session/new 未返回 sessionId 时提示会话初始化失败，不误报为未安装/未登录", async () => {
		const child = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "   " };
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const message = String((callsOf("onError")[0]?.args[0] as Error).message);
		expect(message).toBe("CodeBuddy ACP 会话初始化失败: ACP session/new 未返回 sessionId");
		expect(message).not.toContain("无法启动");
	});

	it("恢复历史会话失败时明确报告恢复失败", async () => {
		const child = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") {
				return { __rpcError: { code: -32000, message: "session not found" } };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		await driver.resumeSession("sid-old");
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const message = String((callsOf("onError")[0]?.args[0] as Error).message);
		expect(message).toBe("CodeBuddy ACP 会话初始化失败: 恢复历史会话失败（sid-old）：session not found");
	});

	it("运行时失败归类为执行失败", async () => {
		const child = makeFakeChild(
			standardHandler("sid-run", () => ({ __rpcError: { code: -32000, message: "boom runtime" } })),
		);
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const message = String((callsOf("onError")[0]?.args[0] as Error).message);
		expect(message).toBe("CodeBuddy ACP 执行失败: boom runtime");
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
		const sid = "sid-perm-1";
		const child = makeFakeChild(standardHandler(sid, () => undefined));
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink } = makeSink();
		const done = driver.sendPrompt("hi", undefined, sink);
		await child.waitForPrompt();
		driver.setPermissionMode("auto");
		await waitReal(
			() => child.messages.some((m) => m.method === "session/set_mode" && m.params?.modeId === "auto"),
			2000,
			"set_mode auto",
		);
		// 重复设置同模式不再重复下发
		driver.setPermissionMode("auto");
		await flushIo(30);
		driver.setPermissionMode("autoPick");
		await waitReal(
			() => child.messages.filter((m) => m.method === "session/set_mode" && m.params?.modeId === "default").length >= 2,
			2000,
			"set_mode default again",
		);
		const modeIds = child.messages.filter((m) => m.method === "session/set_mode").map((m) => m.params?.modeId);
		expect(modeIds).toEqual(["default", "auto", "default"]);
		child.emitJson({ id: child.promptIds[0], result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "sendPrompt");
	});
});

describe("CodeBuddy ACP 进程防串会话与防卡死保护", () => {
	it("跨会话切换换新进程，同会话常驻复用", async () => {
		const child1 = makeFakeChild(standardHandler("sid-old"));
		const child2 = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		const child3 = makeFakeChild(standardHandler("sid-fresh"));
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2).mockReturnValueOnce(child3);
		const driver = makeDriver();
		await driver.sendPrompt("one", undefined, makeSink().sink);
		await driver.sendPrompt("two", undefined, makeSink().sink);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(child1.messages.filter((m) => m.method === "initialize")).toHaveLength(1);
		expect(child1.messages.filter((m) => m.method === "session/new")).toHaveLength(1);
		expect(child1.messages.filter((m) => m.method === "session/prompt")).toHaveLength(2);

		await driver.resumeSession("sid-new");
		await driver.sendPrompt("three", undefined, makeSink().sink);
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child1.stdin.writableEnded).toBe(true);
		expect(child2.messages.some((m) => m.method === "session/new")).toBe(false);
		expect(child2.messages.find((m) => m.method === "session/resume")?.params).toEqual({
			sessionId: "sid-new",
			cwd: "/tmp",
			mcpServers: [],
		});
		expect(child2.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);

		driver.resetSession();
		await driver.sendPrompt("four", undefined, makeSink().sink);
		expect(spawnMock).toHaveBeenCalledTimes(3);
		expect(child2.stdin.writableEnded).toBe(true);
		expect(child3.messages.filter((m) => m.method === "session/new")).toHaveLength(1);
		expect(child3.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);
	});

	it("存在进行中的 turn 时绝不打断或重启常驻进程", async () => {
		const child = makeFakeChild(standardHandler("sid-1", () => undefined));
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		const done = driver.sendPrompt("hi", undefined, sink);
		const promptMsg = await child.waitForPrompt();
		driver.setCwd("/tmp/other");
		await flushIo(30);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(child.stdin.writableEnded).toBe(false);
		expect(driver.hasLiveProcess()).toBe(true);
		expect(child.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);
		child.emitJson({ id: promptMsg.id, result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "sendPrompt");
		expect(callsOf("onError")).toEqual([]);
	});

	it("存在未收尾的 pending RPC 且空闲时主动重启干净进程", async () => {
		const child1 = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-1" };
			if (message.method === "session/set_mode") {
				// 首次默认模式正常返回；空闲切换 auto 的请求故意不回，制造 pending RPC
				return message.params?.modeId === "auto" ? undefined : {};
			}
			if (message.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, "sid-1");
				return { stopReason: "end_turn" };
			}
			return {};
		});
		const child2 = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok2" } }, "sid-1");
				return { stopReason: "end_turn" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);
		const driver = makeDriver();
		await driver.sendPrompt("first", undefined, makeSink().sink);
		driver.setPermissionMode("auto");
		await waitReal(
			() => child1.messages.some((m) => m.method === "session/set_mode" && m.params?.modeId === "auto"),
			2000,
			"pending set_mode",
		);
		await driver.sendPrompt("second", undefined, makeSink().sink);
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child1.stdin.writableEnded).toBe(true);
		expect(child2.messages.find((m) => m.method === "session/resume")?.params?.sessionId).toBe("sid-1");
		expect(child2.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);
	});

	it("abort 同步取消挂起的 AskUserQuestion 与 elicitation 问卷并隔离后续新对话", async () => {
		const base = makeTempDir("cb-abort-");
		const child1 = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-abort" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				c.emitJson({
					id: 11,
					method: "session/request_permission",
					params: {
						sessionId: "sid-abort",
						options: [{ kind: "allow_once", optionId: "allow" }],
						toolCall: {
							toolCallId: "tc-ask-abort",
							title: "AskUserQuestion",
							_meta: { "codebuddy.ai/toolName": "AskUserQuestion" },
							rawInput: { questions: [{ question: "继续吗？", options: [{ label: "继续" }] }] },
						},
					},
				});
				c.emitJson({
					id: 12,
					method: "elicitation/create",
					params: {
						sessionId: "sid-abort",
						toolCallId: "tc-el-abort",
						message: "选择",
						requestedSchema: {
							type: "object",
							properties: {
								choice: {
									type: "string",
									title: "选项",
									oneOf: [
										{ const: "a", title: "A" },
										{ const: "b", title: "B" },
									],
								},
							},
						},
					},
				});
				return undefined;
			}
			return {};
		});
		const child2 = makeFakeChild(standardHandler("sid-new", () => undefined));
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		const { sink } = makeSink();
		const asked: string[] = [];
		sink.supportsQuestion = true;
		sink.onQuestionRequest = (requestId) => {
			asked.push(requestId);
		};
		const done1 = driver.sendPrompt("hi", undefined, sink);
		await waitReal(() => asked.length === 2, 2000, "pending questions");
		await settleWithin(driver.abort(), 2000, "abort");
		await settleWithin(done1, 2000, "aborted prompt");
		expect(child1.stdin.writableEnded).toBe(true);
		expect((await child1.waitForResponse(11)).result).toEqual({ outcome: { outcome: "cancelled" } });
		expect((await child1.waitForResponse(12)).result).toEqual({ action: "cancel" });
		expect(await driver.respondQuestion(asked[0]!, [{ id: "q_0", selected: ["继续"] }])).toBe(false);

		const { sink: sink2, callsOf: callsOf2 } = makeSink();
		const done2 = driver.sendPrompt("new", undefined, sink2);
		await child2.waitForPrompt();
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child2.stdin.writableEnded).toBe(false);
		expect(driver.hasLiveProcess()).toBe(true);
		child2.emitJson({ id: child2.promptIds[0], result: { stopReason: "end_turn" } });
		await settleWithin(done2, 2000, "new prompt");
		expect(callsOf2("onError")).toEqual([]);
	});

	it("P0-1: listModels 始终走独立临时连接发 session/new，绝不污染已绑定常驻连接", async () => {
		const child1 = makeFakeChild(standardHandler("sid-keep"));
		const childProbe = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") {
				return {
					sessionId: "sid-probe",
					models: { availableModels: [{ modelId: "m-pro", name: "Pro" }] },
				};
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(childProbe);
		const driver = makeDriver();
		await driver.sendPrompt("hi", undefined, makeSink().sink);
		const models = await driver.listModels(true);
		expect(models.map((m) => m.id)).toEqual(["m-pro"]);
		expect(spawnMock).toHaveBeenCalledTimes(2);
		// 常驻连接只收到初次 1 次 session/new，未被 listModels 污染
		expect(child1.messages.filter((m) => m.method === "session/new")).toHaveLength(1);
		expect(childProbe.stdin.writableEnded).toBe(true);
		// 下一轮继续复用原常驻连接
		await driver.sendPrompt("next", undefined, makeSink().sink);
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child1.messages.filter((m) => m.method === "session/prompt")).toHaveLength(2);
	});

	it("P0-2: 无论 initialize 是否声明 resume 或 loadSession=false，恢复历史会话均走 session/resume", async () => {
		const cases = [
			{ name: "声明 resume", init: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } },
			{ name: "未声明 resume", init: { protocolVersion: 1 } },
			{ name: "loadSession=false", init: { protocolVersion: 1, agentCapabilities: { loadSession: false } } },
		];
		for (const item of cases) {
			const child = makeFakeChild((message) => {
				if (message.method === "initialize") return item.init;
				if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
				if (message.method === "session/set_mode") return {};
				if (message.method === "session/prompt") return { stopReason: "end_turn" };
				return {};
			});
			spawnMock.mockReturnValueOnce(child);
			const driver = makeDriver();
			await driver.resumeSession("sid-hist");
			await driver.sendPrompt("continue", undefined, makeSink().sink);
			expect(
				child.messages.some((m) => m.method === "session/resume" && m.params?.sessionId === "sid-hist"),
				item.name,
			).toBe(true);
			expect(
				child.messages.some((m) => m.method === "session/new"),
				item.name,
			).toBe(false);
		}
	});

	it("P0-3: 普通审批挂起超过 90 秒时看门狗不得取消本轮", async () => {
		vi.useFakeTimers();
		const base = makeTempDir("cb-watchdog-approval-");
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-ap-90" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				c.emitJson({
					id: 31,
					method: "session/request_permission",
					params: {
						sessionId: "sid-ap-90",
						options: [
							{ kind: "allow_once", optionId: "allow" },
							{ kind: "reject_once", optionId: "deny" },
						],
						toolCall: { toolCallId: "tc-bash-1", title: "Bash", rawInput: { command: "ls" } },
					},
				});
				return undefined;
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		driver.setPermissionMode("default");
		const { sink, callsOf } = makeSink({ supportsApproval: true });
		let pendingReqId = "";
		sink.onApprovalRequest = (reqId) => {
			pendingReqId = reqId;
		};
		const done = driver.sendPrompt("run", undefined, sink);
		await waitReal(() => pendingReqId.length > 0, 2000, "approval requested");
		await vi.advanceTimersByTimeAsync(95_000);
		expect(callsOf("onError")).toEqual([]);
		expect(child.messages.some((m) => m.method === "session/cancel")).toBe(false);
		expect(await driver.respondApproval(pendingReqId, "approve")).toBe(true);
		expect((await child.waitForResponse(31)).result).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
		child.emitJson({ id: child.promptIds[0], result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "approval turn done");
	});

	it("P0-4: invalidateSession 失效已绑定会话后，下轮必须重新加载历史而非快捷复用", async () => {
		const child1 = makeFakeChild(standardHandler("sid-inv"));
		const child2 = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);
		const driver = makeDriver();
		await driver.sendPrompt("turn1", undefined, makeSink().sink);
		driver.invalidateSession("sid-inv");
		await driver.sendPrompt("turn2", undefined, makeSink().sink);
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child2.messages.some((m) => m.method === "session/resume" && m.params?.sessionId === "sid-inv")).toBe(true);
	});

	it("P1-1: revertToTurn 对非当前已绑定会话回滚时使用独立临时连接，不污染当前常驻连接", async () => {
		const base = makeTempDir("cb-revert-other-");
		mkdirSync(join(base, "tmp"), { recursive: true });
		writeFileSync(
			join(base, "tmp", "sid-other.jsonl"),
			JSON.stringify({ id: "u-0", type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }),
		);
		const childMain = makeFakeChild(standardHandler("sid-main"));
		const childTemp = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
			if (message.method === "_codebuddy.ai/session/rollback") return { applied: true };
			return {};
		});
		spawnMock.mockReturnValueOnce(childMain).mockReturnValueOnce(childTemp);
		const driver = makeDriver("/tmp", { historyBaseDir: base });
		await driver.sendPrompt("hi", undefined, makeSink().sink);
		const res = await driver.revertToTurn("sid-other", { messageId: "m0", userTurnIndex: 0, messageText: "hi" });
		expect(res).toEqual({ ok: true });
		expect(childMain.messages.some((m) => m.method === "_codebuddy.ai/session/rollback")).toBe(false);
		expect(childTemp.messages.some((m) => m.method === "session/resume" && m.params?.sessionId === "sid-other")).toBe(
			true,
		);
		expect(childTemp.stdin.writableEnded).toBe(true);
	});

	it("P1-2: 仅收到 contextWindow(size) 且无真实 token 用量时，onTurnComplete 不伪造全零 usage", async () => {
		const child = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-no-usage" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				c.emitUpdate(
					{ sessionUpdate: "usage_update", size: 200_000, used: 1200, _meta: { usageByCategory: { system: 1200 } } },
					"sid-no-usage",
				);
				return { stopReason: "end_turn" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);
		const driver = makeDriver();
		const { sink, callsOf } = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		const payload = callsOf("onTurnComplete")[0]?.args[0] as Record<string, unknown>;
		expect(payload.usage).toBeUndefined();
		expect(payload.contextWindow).toBe(200_000);
	});

	it("P1-4 & P1-8 & P2-10: 审批参数优先 rawInput 兜底缓存、跨会话 fork 不切活跃连接、steerTurn 拒跨会话", async () => {
		const childActive = makeFakeChild((message, c) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/new") return { sessionId: "sid-active" };
			if (message.method === "session/set_mode") return {};
			if (message.method === "session/prompt") {
				// 先流式推送参数缓存，再发权限请求（input 为空对象，应优先 rawInput 或兜底缓存）
				c.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "tc-cache-1",
						title: "Bash",
						rawInput: { command: "echo hi" },
					},
					"sid-active",
				);
				c.emitJson({
					id: 41,
					method: "session/request_permission",
					params: {
						sessionId: "sid-active",
						options: [{ kind: "allow_once", optionId: "allow" }],
						toolCall: { toolCallId: "tc-cache-1", title: "Bash", input: {} },
					},
				});
				return undefined;
			}
			return {};
		});
		const childFork = makeFakeChild((message) => {
			if (message.method === "initialize") return { protocolVersion: 1 };
			if (message.method === "session/resume") return { sessionId: message.params?.sessionId };
			if (message.method === "session/fork") return { sessionId: "sid-forked-b" };
			return {};
		});
		spawnMock.mockReturnValueOnce(childActive).mockReturnValueOnce(childFork);
		const driver = makeDriver();
		driver.setPermissionMode("default");
		const { sink } = makeSink({ supportsApproval: true });
		let capturedArgs: Record<string, unknown> | undefined;
		let reqId = "";
		sink.onApprovalRequest = (id, _name, args) => {
			reqId = id;
			capturedArgs = args;
		};
		const done = driver.sendPrompt("work", undefined, sink);
		await waitReal(() => reqId.length > 0, 2000, "approval with cached args");
		expect(capturedArgs).toEqual({ command: "echo hi" });

		// 跨会话 steerTurn 拒绝
		const steerRes = await driver.steerTurn("sid-other", "interrupt");
		expect(steerRes.ok).toBe(false);

		// 活跃回合为 sid-active 时 fork sid-b 必须走临时连接，不往 childActive 发 session/resume
		const forked = await driver.forkSession("sid-b");
		expect(forked).toBe("sid-forked-b");
		expect(childActive.messages.some((m) => m.method === "session/resume")).toBe(false);
		expect(childFork.stdin.writableEnded).toBe(true);

		await driver.respondApproval(reqId, "approve");
		childActive.emitJson({ id: childActive.promptIds[0], result: { stopReason: "end_turn" } });
		await settleWithin(done, 2000, "active turn done");
	});
});
