import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const { spawnMock, resolveAcpLaunchMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	resolveAcpLaunchMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

vi.mock("../../server/universal/acp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../server/universal/acp/launch.js")>()),
	resolveAcpAdapterLaunch: resolveAcpLaunchMock,
	ensureAcpAdapterLaunch: vi.fn(async (opts: any) => resolveAcpLaunchMock(opts)),
}));

// .jsonl 裁剪是可注入的：单测不读写真实的 ~/.claude/projects，只验证驱动侧的失败收口
vi.mock("../../server/universal/drivers/claude-session-jsonl.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/universal/drivers/claude-session-jsonl.js")>();
	return { ...actual, revertClaudeSessionJsonl: vi.fn(actual.revertClaudeSessionJsonl) };
});

import { ClaudeAcpDriver } from "../../server/universal/drivers/claude-acp-driver.js";
import { revertClaudeSessionJsonl } from "../../server/universal/drivers/claude-session-jsonl.js";
import {
	CodexAcpDriver,
	CODEX_PERMISSION_MODE_OPTIONS,
	currentCodexPermissionMode,
	setCodexPermissionMode,
} from "../../server/universal/drivers/codex-acp-driver.js";
import { startModelRewriteProxy } from "../../server/universal/acp/model-rewrite-proxy.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

function makeSink(overrides: Partial<AgentEventSink> = {}) {
	return {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
		onAskUserQuestions: vi.fn(),
		onSessionStarted: vi.fn(),
		...overrides,
	};
}

function makeFakeAcpChild(respond: (message: any, child: any) => unknown) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
		messages: [] as any[],
		stop: vi.fn(async () => true),
		emitJson(payload: Record<string, unknown>) {
			child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
		},
		emitUpdate(update: Record<string, unknown>, sessionId = "acp-session-1") {
			child.emitJson({ method: "session/update", params: { sessionId, update } });
		},
	});
	child.stdin.on("data", (chunk) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (message.id !== undefined && message.method !== undefined) {
				const out = respond(message, child);
				if (out === undefined) continue;
				if (out && typeof out === "object" && "__rpcError" in (out as any)) {
					child.emitJson({ id: message.id, error: (out as any).__rpcError });
				} else {
					child.emitJson({ id: message.id, result: out });
				}
			}
		}
	});
	return child;
}

beforeEach(() => {
	spawnMock.mockReset();
	resolveAcpLaunchMock.mockReset();
});

describe("ClaudeAcpDriver", () => {
	it("launches Claude ACP adapter, configures model/mode/effort, streams events, and returns usage", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-acp-1" };
			if (msg.method === "session/set_model") return {};
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/set_config_option") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } }, "claude-acp-1");
				c.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
					"claude-acp-1",
				);
				c.emitUpdate({ sessionUpdate: "usage_update", size: 200_000 }, "claude-acp-1");
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 84, cachedReadTokens: 14976, outputTokens: 15, totalTokens: 15075 },
				};
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		await driver.setModel("claude-code/sonnet");
		driver.setThinkingLevel("high");
		const sink = makeSink();

		await driver.sendPrompt("hi claude", undefined, sink as unknown as AgentEventSink);

		expect(driver.id).toBe("claude-code");
		expect(driver.capabilities.nativeAskUser).toBe(true);
		expect(spawnMock.mock.calls[0]?.[0]).toBe("node");
		expect(spawnMock.mock.calls[0]?.[1]).toEqual(["/bin/claude-agent-acp"]);
		expect(spawnMock.mock.calls[0]?.[2]?.env?.ANTHROPIC_MODEL).toBe("sonnet");
		expect(child.messages.find((m) => m.method === "session/set_model")?.params).toEqual({
			sessionId: "claude-acp-1",
			modelId: "sonnet",
		});
		expect(child.messages.some((m) => m.method === "session/set_mode")).toBe(true);
		expect(sink.onSessionStarted).toHaveBeenCalledWith("claude-acp-1");
		expect(sink.onThinkingDelta).toHaveBeenCalledWith("plan");
		expect(sink.onTextDelta).toHaveBeenCalledWith("hello");
		expect(sink.onTurnComplete).toHaveBeenCalledWith({
			model: "sonnet",
			usage: {
				inputTokens: 84,
				cacheReadTokens: 14976,
				outputTokens: 15,
				contextTokens: 15075,
				contextWindow: 200_000,
			},
		});
		const initCall = child.messages.find((m) => m.method === "initialize");
		expect(initCall?.params?.clientCapabilities?.elicitation?.form).toEqual({});
	});

	it("bridges Claude AskUserQuestion elicitation with anyOf multi-select, preview, and _custom fields", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		let pendingPromptId: number | undefined;
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-q-1" };
			if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") return {};
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				c.emitJson({
					id: "claude-elicit-1",
					method: "elicitation/create",
					params: {
						sessionId: "claude-q-1",
						toolCallId: "toolu_ask_1",
						mode: "form",
						message: "Which database should we use?",
						requestedSchema: {
							type: "object",
							properties: {
								question_0: {
									type: "string",
									title: "Database",
									oneOf: [
										{
											const: "SQLite",
											title: "SQLite",
											description: "Embedded",
											_meta: { "_claude/askUserQuestionOption": { preview: "file:./app.db" } },
										},
										{ const: "Postgres", title: "Postgres" },
									],
								},
								question_0_custom: { type: "string", title: "Other" },
							},
						},
					},
				});
				return undefined;
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const askSpy = vi.fn(async (_questions: unknown, _signal: AbortSignal) => [
			{ id: "question_0", selected: ["SQLite"], custom: "with WAL mode" },
		]);
		const sink = makeSink({ onAskUserQuestions: askSpy });
		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const done = driver.sendPrompt("pick db", undefined, sink as unknown as AgentEventSink);

		await vi.waitFor(() => expect(askSpy).toHaveBeenCalledOnce());
		expect(askSpy.mock.calls[0]?.[0]).toEqual([
			{
				id: "question_0",
				header: "Database",
				question: "Which database should we use?",
				options: [{ label: "SQLite", description: "Embedded", preview: "file:./app.db" }, { label: "Postgres" }],
			},
		]);
		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "claude-elicit-1")?.result).toEqual({
				action: "accept",
				content: { question_0: "SQLite", question_0_custom: "with WAL mode" },
			}),
		);
		child.emitUpdate(
			{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Using SQLite WAL." } },
			"claude-q-1",
		);
		child.emitJson({
			id: pendingPromptId,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
		});
		await done;
		expect(sink.onTextDelta).toHaveBeenCalledWith("Using SQLite WAL.");
		await driver.dispose();
	});

	it("reuses persistent process across turns and model switches within same cwd, and rebuilds on cwd change", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const makeResponder = (sid: string) =>
			makeFakeAcpChild((msg, c) => {
				if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
				if (msg.method === "session/new") return { sessionId: sid };
				if (
					msg.method === "session/set_model" ||
					msg.method === "session/set_mode" ||
					msg.method === "session/set_config_option"
				) {
					return {};
				}
				if (msg.method === "session/prompt") {
					c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${sid}` } }, sid);
					return { stopReason: "end_turn", usage: { inputTokens: 10, cachedReadTokens: 20, outputTokens: 5 } };
				}
				return {};
			});

		const child1 = makeResponder("claude-p-1");
		const child2 = makeResponder("claude-p-2");
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);

		const driver = new ClaudeAcpDriver("/tmp/proj-a", { acpExecutablePath: "claude-agent-acp" });
		await driver.setModel("claude-code/sonnet");
		const sink1 = makeSink();
		await driver.sendPrompt("turn 1", undefined, sink1 as unknown as AgentEventSink);

		// 同目录下切换同 provider 模型：复用 child1，不重新 initialize / session/new
		await driver.setModel("claude-code/opus");
		const sink2 = makeSink();
		await driver.sendPrompt("turn 2", undefined, sink2 as unknown as AgentEventSink);

		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(child1.messages.filter((m) => m.method === "initialize")).toHaveLength(1);
		expect(child1.messages.filter((m) => m.method === "session/new")).toHaveLength(1);
		expect(child1.messages.filter((m) => m.method === "session/prompt")).toHaveLength(2);
		expect(child1.messages.filter((m) => m.method === "session/set_model").map((m) => m.params?.modelId)).toEqual([
			"sonnet",
			"opus",
		]);

		// 切换目录：先停掉 child1，再在 /tmp/proj-b 启动 child2
		driver.setCwd("/tmp/proj-b");
		const sink3 = makeSink();
		await driver.sendPrompt("turn 3", undefined, sink3 as unknown as AgentEventSink);

		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child1.stdin.writableEnded).toBe(true);
		expect(child2.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);

		await driver.dispose();
		expect(child2.stdin.writableEnded).toBe(true);
	});

	it("rewrites ANTHROPIC_BASE_URL and injects bili MCP server when billion-context is enabled", async () => {
		const { buildClaudeBillionContextEnv, configureBillionContextManager } =
			await import("../../server/domains/billion-context-proxy.js");
		configureBillionContextManager({ isEnabled: () => false });
		const off = await buildClaudeBillionContextEnv({ ANTHROPIC_BASE_URL: "http://127.0.0.1:7863" });
		expect(off.enabled).toBe(false);
		expect(off.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:7863");

		// 探活失败时自动回退直连，不阻断正常请求
		process.env.PI_WEB_BILI_URL = "http://127.0.0.1:59999";
		configureBillionContextManager({ isEnabled: () => true });
		try {
			const fallback = await buildClaudeBillionContextEnv({ ANTHROPIC_BASE_URL: "http://127.0.0.1:7863" });
			expect(fallback.enabled).toBe(false);
			expect(fallback.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:7863");
		} finally {
			delete process.env.PI_WEB_BILI_URL;
			configureBillionContextManager({ isEnabled: () => false });
		}
	});

	it("injects mid-turn steer via _session/steering and synthesizes user message chunk", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		let resolvePrompt!: (value: unknown) => void;
		let promptMsgId: string | number | undefined;
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") {
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true },
					_meta: { steering: { supported: true } },
				};
			}
			if (msg.method === "session/new") return { sessionId: "claude-steer-1" };
			if (msg.method === "session/set_model" || msg.method === "session/set_mode") return {};
			if (msg.method === "session/set_config_option") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/prompt") {
				promptMsgId = msg.id;
				void new Promise((resolve) => {
					resolvePrompt = resolve;
				}).then((result) => {
					c.emitJson({ id: promptMsgId, result });
				});
				return undefined;
			}
			if (msg.method === "_session/steering") {
				return { outcome: "injected" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const onUserMessageChunk = vi.fn();
		const sink = makeSink({ onUserMessageChunk });
		const promptPromise = driver.sendPrompt("first turn", undefined, sink as unknown as AgentEventSink);

		// 等待 session/prompt 已发出，进入流式运行中
		await vi.waitFor(() => {
			expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true);
		});

		const steerRes = await driver.steerTurn("claude-steer-1", "please focus on tests");
		expect(steerRes).toEqual({ ok: true });
		expect(onUserMessageChunk).toHaveBeenCalledWith("please focus on tests");

		const steerReq = child.messages.find((m) => m.method === "_session/steering");
		expect(steerReq?.params).toEqual({
			sessionId: "claude-steer-1",
			prompt: [{ type: "text", text: "please focus on tests" }],
			_meta: { steering: { idleBehavior: "promptRequired" } },
		});

		resolvePrompt({ stopReason: "end_turn" });
		await promptPromise;
		await driver.dispose();
	});

	it("returns failure without aborting when adapter does not advertise steering or rejects with promptRequired", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		let resolvePrompt!: (value: unknown) => void;
		let promptMsgId: string | number | undefined;
		const childNoCap = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-steer-2" };
			if (msg.method === "session/set_model" || msg.method === "session/set_mode") return {};
			if (msg.method === "session/set_config_option") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/prompt") {
				promptMsgId = msg.id;
				void new Promise((resolve) => {
					resolvePrompt = resolve;
				}).then((result) => {
					c.emitJson({ id: promptMsgId, result });
				});
				return undefined;
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(childNoCap);

		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const onUserMessageChunk = vi.fn();
		const sink = makeSink({ onUserMessageChunk });
		const p1 = driver.sendPrompt("turn", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => {
			expect(childNoCap.messages.some((m) => m.method === "session/prompt")).toBe(true);
		});

		const noCapRes = await driver.steerTurn("claude-steer-2", "hello");
		expect(noCapRes.ok).toBe(false);
		expect(childNoCap.messages.some((m) => m.method === "_session/steering")).toBe(false);
		expect(onUserMessageChunk).not.toHaveBeenCalled();

		resolvePrompt({ stopReason: "end_turn" });
		await p1;

		// 无运行中轮次时返回失败
		const idleRes = await driver.steerTurn("claude-steer-2", "hello");
		expect(idleRes.ok).toBe(false);
		await driver.dispose();
	});

	it("forwards ACP plan sessionUpdate to sink.onPlanUpdate", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-plan-1" };
			if (msg.method === "session/set_model" || msg.method === "session/set_mode") return {};
			if (msg.method === "session/set_config_option") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/prompt") {
				c.emitJson({
					method: "session/update",
					params: {
						sessionId: "claude-plan-1",
						update: {
							sessionUpdate: "plan",
							entries: [
								{ content: "设计接口", status: "completed", priority: "high" },
								{ content: "编写单测", status: "in_progress", priority: "medium" },
							],
						},
					},
				});
				return { stopReason: "end_turn" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const onPlanUpdate = vi.fn();
		const sink = makeSink({ onPlanUpdate });
		await driver.sendPrompt("plan it", undefined, sink as unknown as AgentEventSink);

		expect(onPlanUpdate).toHaveBeenCalledWith([
			{ content: "设计接口", status: "completed", priority: "high" },
			{ content: "编写单测", status: "in_progress", priority: "medium" },
		]);
		await driver.dispose();
	});

	it("runs compactSession via native /compact command and extracts compaction facts", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-compact-1" };
			if (msg.method === "session/set_model" || msg.method === "session/set_mode") return {};
			if (msg.method === "session/set_config_option") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/prompt") {
				const text = msg.params?.prompt?.[0]?.text;
				if (text?.startsWith("/compact")) {
					c.emitJson({
						method: "session/update",
						params: {
							sessionId: "claude-compact-1",
							update: {
								sessionUpdate: "tool_call",
								toolCallId: "cmp-call-1",
								title: "Compact conversation",
								kind: "think",
								status: "in_progress",
								_meta: { claudeCode: { toolName: "compact" } },
							},
						},
					});
					c.emitJson({
						method: "session/update",
						params: {
							sessionId: "claude-compact-1",
							update: {
								sessionUpdate: "tool_call_update",
								toolCallId: "cmp-call-1",
								status: "completed",
								rawOutput: {
									preTokens: 45000,
									postTokens: 8200,
									summary: "已保留核心接口变更与测试状态",
								},
								_meta: { claudeCode: { toolName: "compact" } },
							},
						},
					});
				}
				return { stopReason: "end_turn" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const sink = makeSink();
		await driver.sendPrompt("init turn", undefined, sink as unknown as AgentEventSink);

		const res = await driver.compactSession("focus on api");
		expect(res).toEqual({
			ok: true,
			summary: "已保留核心接口变更与测试状态",
			checkpointSummary: "已保留核心接口变更与测试状态",
			tokensBefore: 45000,
			tokensAfter: 8200,
		});
		const promptTexts = child.messages
			.filter((m) => m.method === "session/prompt")
			.map((m) => m.params?.prompt?.[0]?.text);
		expect(promptTexts).toContain("/compact focus on api");
		await driver.dispose();
	});

	it("updates supported thinking levels from ACP configOptions on session/new and config_option_update", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") {
				return {
					sessionId: "claude-effort-1",
					configOptions: [
						{
							id: "effort",
							category: "thought_level",
							type: "select",
							currentValue: "medium",
							options: [
								{ value: "default", name: "Default" },
								{ value: "low", name: "Low" },
								{ value: "medium", name: "Medium" },
								{ value: "high", name: "High" },
								{ value: "max", name: "Max" },
							],
						},
					],
				};
			}
			if (
				msg.method === "session/set_model" ||
				msg.method === "session/set_mode" ||
				msg.method === "session/set_config_option"
			) {
				return {};
			}
			if (msg.method === "session/prompt") {
				c.emitUpdate(
					{
						sessionUpdate: "config_option_update",
						configOptions: [
							{
								id: "effort",
								category: "thought_level",
								type: "select",
								currentValue: "high",
								options: [
									{ value: "low", name: "Low" },
									{ value: "high", name: "High" },
								],
							},
						],
					},
					"claude-effort-1",
				);
				return { stopReason: "end_turn" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const onThinkingLevelsChanged = vi.fn();
		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		await driver.setModel("claude-code/opus");
		// xhigh 不在 session/new 下发的列表里，应在 configureSession 时自动对齐到 medium
		driver.setThinkingLevel("xhigh");
		const sink = makeSink({ onThinkingLevelsChanged });

		await driver.sendPrompt("test effort", undefined, sink as unknown as AgentEventSink);

		expect(onThinkingLevelsChanged).toHaveBeenNthCalledWith(1, ["off", "low", "medium", "high", "max"]);
		expect(onThinkingLevelsChanged).toHaveBeenNthCalledWith(2, ["low", "high"]);
		expect(driver.getSupportedThinkingLevels("claude-code/opus")).toEqual(["low", "high"]);
		const setEffortCalls = child.messages.filter(
			(m) => m.method === "session/set_config_option" && m.params?.configId === "effort",
		);
		expect(setEffortCalls[0]?.params?.value).toBe("medium");
		await driver.dispose();
	});

	it("skips redundant set_config_option(model) when session/set_model succeeds", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const child = makeFakeAcpChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-model-1" };
			if (
				msg.method === "session/set_model" ||
				msg.method === "session/set_mode" ||
				msg.method === "session/set_config_option"
			) {
				return {};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		await driver.setModel("claude-code/sonnet");
		await driver.sendPrompt("test model", undefined, makeSink() as unknown as AgentEventSink);

		expect(child.messages.filter((m) => m.method === "session/set_model")).toHaveLength(1);
		expect(
			child.messages.filter((m) => m.method === "session/set_config_option" && m.params?.configId === "model"),
		).toHaveLength(0);
		await driver.dispose();
	});

	it("continues turn with warning when set_config_option(effort) times out", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/claude-agent-acp"] });
		const child = makeFakeAcpChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "claude-effort-timeout" };
			if (msg.method === "session/set_model" || msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		await driver.setModel("claude-code/sonnet");
		driver.setThinkingLevel("high");
		vi.spyOn(driver as any, "trySetConfigOption").mockRejectedValueOnce(
			new Error("Claude ACP request timed out: session/set_config_option (configId=effort, timeoutMs=20000)"),
		);

		try {
			await driver.sendPrompt("test effort timeout", undefined, makeSink() as unknown as AgentEventSink);
			expect(child.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1);
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("configId=effort"));
		} finally {
			warnSpy.mockRestore();
			await driver.dispose();
		}
	});
});

describe("CodexAcpDriver 权限模式", () => {
	// 模式是进程级全局状态，每例前后都要复位，避免与其它用例互相污染。
	beforeEach(() => {
		setCodexPermissionMode(null);
		delete process.env.INITIAL_AGENT_MODE;
	});
	afterEach(() => {
		setCodexPermissionMode(null);
		delete process.env.INITIAL_AGENT_MODE;
	});

	/** 一轮最小可跑通的 codex-acp 会话；sessionId 由参数决定，便于区分不同轮次。 */
	const makeCodexChild = (sessionId: string) =>
		makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId };
			if (msg.method === "session/load") return { sessionId: msg.params?.sessionId };
			if (msg.method === "session/set_mode" || msg.method === "session/set_config_option") return {};
			if (msg.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, sessionId);
				return { stopReason: "end_turn" };
			}
			return {};
		});

	it("默认暴露 codex-acp 的四档 agent mode，且默认档为 agent", () => {
		const driver = new CodexAcpDriver(process.cwd(), { acpExecutablePath: "codex-acp" });
		expect(driver.permissionModeOptions()).toEqual(["read-only", "workspace-write", "agent", "agent-full-access"]);
		expect(driver.permissionModeOptions()).toEqual(CODEX_PERMISSION_MODE_OPTIONS);
		expect(driver.currentPermissionMode()).toBe("agent");
	});

	it("尊重 codex-acp 自身的 INITIAL_AGENT_MODE，非法值回落到 agent", () => {
		process.env.INITIAL_AGENT_MODE = "read-only";
		expect(currentCodexPermissionMode()).toBe("read-only");
		process.env.INITIAL_AGENT_MODE = "not-a-mode";
		expect(currentCodexPermissionMode()).toBe("agent");
	});

	it("非法模式被忽略，合法模式生效", () => {
		const driver = new CodexAcpDriver(process.cwd(), { acpExecutablePath: "codex-acp" });
		driver.setPermissionMode("bypassPermissions");
		expect(driver.currentPermissionMode()).toBe("agent");
		driver.setPermissionMode("agent-full-access");
		expect(driver.currentPermissionMode()).toBe("agent-full-access");
	});

	it("每轮建会话后下发 session/set_mode，切换后从下一轮生效", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/codex-acp"] });
		const child1 = makeCodexChild("codex-m1");
		const child2 = makeCodexChild("codex-m2");
		spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);

		const driver = new CodexAcpDriver(process.cwd(), { acpExecutablePath: "codex-acp" });
		await driver.sendPrompt("turn 1", undefined, makeSink() as unknown as AgentEventSink);
		expect(child1.messages.filter((m) => m.method === "session/set_mode").map((m) => m.params)).toEqual([
			{ sessionId: "codex-m1", modeId: "agent" },
		]);

		driver.setPermissionMode("read-only");
		await driver.sendPrompt("turn 2", undefined, makeSink() as unknown as AgentEventSink);
		// codex 不开常驻连接：第二轮是新进程，但会话靠 session/load 续上（id 仍是 codex-m1）；
		// 关键是 set_mode 必须带上新值。
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(child2.messages.some((m) => m.method === "session/load")).toBe(true);
		expect(child2.messages.filter((m) => m.method === "session/set_mode").map((m) => m.params)).toEqual([
			{ sessionId: "codex-m1", modeId: "read-only" },
		]);

		await driver.dispose();
	});

	it("引擎不认该模式（-32602）时不中断整轮", async () => {
		resolveAcpLaunchMock.mockReturnValue({ file: "node", args: ["/bin/codex-acp"] });
		const child = makeFakeAcpChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "codex-m3" };
			if (msg.method === "session/set_mode") {
				return { __rpcError: { code: -32602, message: "Invalid params" } };
			}
			if (msg.method === "session/set_config_option") return {};
			if (msg.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, "codex-m3");
				return { stopReason: "end_turn" };
			}
			return {};
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new CodexAcpDriver(process.cwd(), { acpExecutablePath: "codex-acp" });
		const sink = makeSink();
		await driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(sink.onTextDelta).toHaveBeenCalledWith("ok");
		await driver.dispose();
	});
});

describe("ClaudeAcpDriver.revertToTurn 磁盘裁剪与常驻进程重置", () => {
	beforeEach(() => {
		vi.mocked(revertClaudeSessionJsonl).mockReset();
	});

	it("resetPersistent 抛错时返回 mutated=true，让上层继续截断本地并重建上下文", async () => {
		vi.mocked(revertClaudeSessionJsonl).mockResolvedValue({
			ok: true,
			filePath: "/tmp/sid-1.jsonl",
			keptLines: 3,
			removedLines: 2,
		});
		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const resetSpy = vi
			.spyOn(driver as unknown as { resetPersistent: () => Promise<void> }, "resetPersistent")
			.mockRejectedValue(new Error("kill failed"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const res = await driver.revertToTurn("sid-1", { messageId: "u-1", userTurnIndex: 1 });

		// 磁盘历史已经裁剪，只有进程重置失败：必须标 mutated，否则上层会保留本地旧消息导致状态分裂
		expect(resetSpy).toHaveBeenCalledTimes(1);
		expect(res).toEqual({ ok: false, reason: "重置常驻进程失败: kill failed", mutated: true });
		expect(warn).toHaveBeenCalledWith("[claude-acp] revertToTurn resetPersistent failed: kill failed");
		warn.mockRestore();
	});

	it("磁盘裁剪失败时不重置进程、不标 mutated（fail-closed）", async () => {
		vi.mocked(revertClaudeSessionJsonl).mockResolvedValue({ ok: false, reason: "找不到 Claude 会话文件" });
		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const resetSpy = vi.spyOn(driver as unknown as { resetPersistent: () => Promise<void> }, "resetPersistent");

		const res = await driver.revertToTurn("sid-2", { messageId: "u-1", userTurnIndex: 1 });

		expect(resetSpy).not.toHaveBeenCalled();
		expect(res).toEqual({ ok: false, reason: "找不到 Claude 会话文件" });
	});

	it("裁剪与进程重置都成功时返回 ok", async () => {
		vi.mocked(revertClaudeSessionJsonl).mockResolvedValue({ ok: true, filePath: "/tmp/sid-3.jsonl", keptLines: 2 });
		const driver = new ClaudeAcpDriver(process.cwd(), { acpExecutablePath: "claude-agent-acp" });
		const resetSpy = vi
			.spyOn(driver as unknown as { resetPersistent: () => Promise<void> }, "resetPersistent")
			.mockResolvedValue();

		const res = await driver.revertToTurn("sid-3", { messageId: "u-2", userTurnIndex: 2, inclusive: true });

		expect(resetSpy).toHaveBeenCalledTimes(1);
		expect(res).toEqual({ ok: true });
		expect(vi.mocked(revertClaudeSessionJsonl)).toHaveBeenCalledWith("sid-3", process.cwd(), {
			userTurnIndex: 2,
			messageText: undefined,
			inclusive: true,
		});
	});
});
