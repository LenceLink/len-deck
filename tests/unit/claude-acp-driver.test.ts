import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { ClaudeAcpDriver } from "../../server/universal/drivers/claude-acp-driver.js";
import { CodexAcpDriver } from "../../server/universal/drivers/codex-acp-driver.js";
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
	});
});

