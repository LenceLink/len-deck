import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

import {
	AcpAgentDriver,
	AcpConfigOptionQueue,
	AcpConnection,
	AcpRpcError,
	AcpSessionSlot,
	acpElicitationContent,
	buildAcpPromptContent,
	extractAcpToolArgs,
	extractAcpToolName,
	extractAcpToolOutput,
	formatAcpPermissionResponse,
	handleAcpFsRequest,
	isMismatchedAcpSession,
	negotiateAcpCapabilities,
	parseAcpUsage,
	questionsFromAcpElicitation,
	toAcpMcpServers,
	type AcpAdapterFlavor,
	type AcpLaunchSpec,
	type AcpRequestContext,
	type PersistentAcpState,
	type AcpServerRequest,
	type AcpUpdateContext,
} from "../../server/universal/acp/index.js";
import type { AgentCapabilities, AgentEventSink } from "../../server/universal/driver-base.js";

function makeFakeChild(
	onMessage?: (message: any, child: ReturnType<typeof makeFakeChild>) => unknown | Promise<unknown>,
) {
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
		emitUpdate(update: Record<string, unknown>, sessionId = "sess-1") {
			child.emitJson({ method: "session/update", params: { sessionId, update } });
		},
	});
	child.stdin.on("data", (chunk) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (onMessage) {
				void Promise.resolve(onMessage(message, child)).then((result) => {
					if (result !== undefined && message.id !== undefined && message.method !== undefined) {
						if (result && typeof result === "object" && "__rpcError" in (result as any)) {
							child.emitJson({ id: message.id, error: (result as any).__rpcError });
						} else {
							child.emitJson({ id: message.id, result });
						}
					}
				});
			}
		}
	});
	return child;
}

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

class TestAcpDriver extends AcpAgentDriver {
	readonly id = "test-acp";
	readonly name = "TestACP";
	readonly capabilities: AgentCapabilities = {
		supportsModelSwitch: false,
		supportsThinkingLevels: false,
		supportsAskUser: true,
		nativeAskUser: true,
		mcpTransport: "http",
		systemPromptChannel: "turn-prefix",
	};
	customUpdates: Array<{ update: Record<string, any>; replaying: boolean }> = [];
	customRequestHandler?: (
		req: AcpServerRequest,
		ctx: AcpRequestContext,
	) => Promise<{ handled: true; result: unknown } | { handled: false }>;
	cancelModeOverride: "request" | "notification" = "request";

	protected override get cancelMode() {
		return this.cancelModeOverride;
	}

	protected override resolveLaunch(_cwd: string): AcpLaunchSpec {
		return { file: "test-acp-bin", args: ["acp", "--stdio"] };
	}

	protected override onCustomUpdate(update: Record<string, any>, ctx: AcpUpdateContext): void {
		this.customUpdates.push({ update, replaying: ctx.replaying });
	}

	protected override async onCustomRequest(request: AcpServerRequest, ctx: AcpRequestContext) {
		if (this.customRequestHandler) return this.customRequestHandler(request, ctx);
		return { handled: false as const };
	}
}

beforeEach(() => {
	spawnMock.mockReset();
});

describe("AcpConnection", () => {
	it("initializes, supports zero-timeout requests, and propagates AcpRpcError with code/data", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "demo" } };
			}
			if (msg.method === "slow/op") {
				return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 40));
			}
			if (msg.method === "fail/op") {
				return { __rpcError: { code: -32602, message: "Bad params", data: { field: "x" } } };
			}
			return undefined;
		});
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop },
			"Demo ACP",
			() => {},
			async () => ({}),
		);

		const init = await conn.initialize();
		expect(init.protocolVersion).toBe(1);
		expect(conn.initializeResult?.agentInfo?.name).toBe("demo");
		expect(child.messages.some((m) => m.method === "initialized" && m.id === undefined)).toBe(true);

		// timeoutMs = 0 must NOT immediately time out
		const slow = await conn.request("slow/op", {}, 0);
		expect(slow).toEqual({ ok: true });

		await expect(conn.request("fail/op", {})).rejects.toMatchObject({
			name: "AcpRpcError",
			message: "Bad params",
			code: -32602,
			data: { field: "x" },
		});

		await conn.stop();
		expect(conn.isClosed).toBe(true);
	});

	it("rejects mismatched protocolVersion on initialize", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 99 };
			return undefined;
		});
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		await expect(conn.initialize()).rejects.toThrow("Unsupported Demo ACP protocol version: 99");
		await conn.stop();
	});

	it("includes stderr in closeError when child exits unexpectedly", async () => {
		const child = makeFakeChild();
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		const pending = conn.request("session/new", {});
		child.stderr.write("fatal: auth token missing\n");
		child.emit("close", 1);
		await expect(pending).rejects.toThrow("Demo ACP exited before completion (1): fatal: auth token missing");
		expect(conn.closeError?.message).toContain("fatal: auth token missing");
	});

	it("supports notification mode for session/cancel without waiting for a response", async () => {
		const child = makeFakeChild();
		const conn = new AcpConnection(
			child as any,
			{ child: child as any, stop: child.stop },
			"Demo ACP",
			() => {},
			async () => ({}),
		);
		await conn.cancel("sess-42", "notification");
		expect(child.messages).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-42" } }]);
		await conn.stop();
	});
});

describe("ACP protocol helpers", () => {
	it("converts enabled MCP servers to ACP format", () => {
		const list = toAcpMcpServers({
			pi_host: { type: "http", url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "Bearer tok" } },
			local_fs: { command: "npx", args: ["-y", "mcp-fs"], env: { ROOT: "/tmp" } },
		});
		expect(list).toEqual([
			{
				name: "pi_host",
				type: "http",
				url: "http://127.0.0.1:9999/mcp",
				headers: [{ name: "Authorization", value: "Bearer tok" }],
			},
			{
				name: "local_fs",
				command: "npx",
				args: ["-y", "mcp-fs"],
				env: [{ name: "ROOT", value: "/tmp" }],
			},
		]);
	});

	it("builds prompt content with first-turn appendix, inline image, and file reference", () => {
		const blocks = buildAcpPromptContent(
			"inspect this",
			[{ path: "", imageData: "data:image/png;base64,aGVsbG8=" }, { path: "src/app.ts" }],
			{ systemPromptAppendix: "System rules", hasExistingSession: false, driverLabel: "Test" },
		);
		expect(blocks).toEqual([
			{ type: "text", text: 'System rules\n\ninspect this\nFile reference: "src/app.ts"' },
			{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
		]);

		const resumed = buildAcpPromptContent("next", undefined, {
			systemPromptAppendix: "System rules",
			hasExistingSession: true,
		});
		expect(resumed).toEqual([{ type: "text", text: "next" }]);
	});

	it("maps enum, multi-select, and freeform elicitation schemas both ways", () => {
		const schema = {
			type: "object",
			properties: {
				mode: {
					type: "string",
					title: "Mode",
					description: "Pick one",
					enum: ["fast", "safe"],
					enumNames: ["Fast", "Safe"],
				},
				tags: {
					type: "array",
					title: "Tags",
					items: { type: "string", enum: ["a", "b"] },
				},
				note: {
					type: "string",
					title: "Extra note",
				},
			},
		};
		const questions = questionsFromAcpElicitation(schema);
		expect(questions).toEqual([
			{ id: "mode", question: "Mode", detail: "Pick one", options: [{ label: "Fast" }, { label: "Safe" }] },
			{ id: "tags", question: "Tags", options: [{ label: "a" }, { label: "b" }], multiSelect: true },
			{ id: "note", question: "Extra note", options: [] },
		]);

		const content = acpElicitationContent(questions, schema, [
			{ id: "mode", selected: ["Safe"] },
			{ id: "tags", selected: ["a", "b"] },
			{ id: "note", selected: [], custom: "ship it" },
		]);
		expect(content).toEqual({ mode: "safe", tags: ["a", "b"], note: "ship it" });
	});

	it("maps Codex user_note companion fields and synthetic None-of-the-above option", () => {
		const codexSchema = {
			type: "object",
			required: ["q0"],
			properties: {
				q0: {
					type: "string",
					title: "What should we work on?",
					description: "Task",
					_meta: { codex: { isOther: true, isSecret: false } },
					oneOf: [
						{ const: "Fix bug", title: "Fix bug", description: "Debug an issue" },
						{ const: "Add feature", title: "Add feature" },
						{
							const: "None of the above",
							title: "None of the above",
							description: "Provide a different answer in the note field.",
						},
					],
				},
				q0_note: {
					type: "string",
					title: "Additional answer or note",
					_meta: { codex: { questionId: "q0", role: "user_note", isSecret: false } },
				},
			},
		};
		const questions = questionsFromAcpElicitation(codexSchema);
		expect(questions).toEqual([
			{
				id: "q0",
				question: "What should we work on?",
				detail: "Task",
				options: [{ label: "Fix bug", description: "Debug an issue" }, { label: "Add feature" }],
			},
		]);

		// Selected option + custom note writes to q0 and q0_note
		expect(
			acpElicitationContent(questions, codexSchema, [{ id: "q0", selected: ["Fix bug"], custom: "in login" }]),
		).toEqual({
			q0: "Fix bug",
			q0_note: "in login",
		});

		// Freeform-only answer maps to synthetic "None of the above" + q0_note
		expect(acpElicitationContent(questions, codexSchema, [{ id: "q0", selected: [], custom: "Refactor CSS" }])).toEqual(
			{
				q0: "None of the above",
				q0_note: "Refactor CSS",
			},
		);
	});

	it("maps Claude AskUserQuestion single-question message, multi-select anyOf, preview metadata, and _custom companion fields", () => {
		const singleSchema = {
			type: "object",
			properties: {
				question_0: {
					type: "string",
					title: "Layout",
					oneOf: [
						{
							const: "Sidebar",
							title: "Sidebar",
							description: "Left nav",
							_meta: { "_claude/askUserQuestionOption": { preview: "[Nav] | [Body]" } },
						},
						{ const: "Tabs", title: "Tabs" },
					],
				},
				question_0_custom: { type: "string", title: "Other" },
			},
		};
		const singleQuestions = questionsFromAcpElicitation(singleSchema, "Which layout do you prefer?");
		expect(singleQuestions).toEqual([
			{
				id: "question_0",
				header: "Layout",
				question: "Which layout do you prefer?",
				options: [{ label: "Sidebar", description: "Left nav", preview: "[Nav] | [Body]" }, { label: "Tabs" }],
			},
		]);
		expect(
			acpElicitationContent(singleQuestions, singleSchema, [
				{ id: "question_0", selected: ["Sidebar"], custom: "collapsible" },
			]),
		).toEqual({
			question_0: "Sidebar",
			question_0_custom: "collapsible",
		});

		const multiSchema = {
			type: "object",
			properties: {
				question_0: {
					type: "array",
					title: "Features",
					description: "Select features to include",
					items: {
						anyOf: [
							{ const: "Auth", title: "Auth", description: "OAuth2" },
							{ const: "Search", title: "Search" },
						],
					},
				},
				question_0_custom: { type: "string", title: "Other" },
				question_1: {
					type: "string",
					title: "Runtime",
					description: "Pick target runtime",
					oneOf: [
						{ const: "Node", title: "Node" },
						{ const: "Bun", title: "Bun" },
					],
				},
				question_1_custom: { type: "string", title: "Other" },
			},
		};
		const multiQuestions = questionsFromAcpElicitation(multiSchema, "Please answer the following questions.");
		expect(multiQuestions).toEqual([
			{
				id: "question_0",
				header: "Features",
				question: "Select features to include",
				options: [{ label: "Auth", description: "OAuth2" }, { label: "Search" }],
				multiSelect: true,
			},
			{
				id: "question_1",
				header: "Runtime",
				question: "Pick target runtime",
				options: [{ label: "Node" }, { label: "Bun" }],
			},
		]);
		expect(
			acpElicitationContent(multiQuestions, multiSchema, [
				{ id: "question_0", selected: ["Auth", "Search"], custom: "Audit log" },
				{ id: "question_1", selected: [], custom: "Deno" },
			]),
		).toEqual({
			question_0: ["Auth", "Search"],
			question_0_custom: "Audit log",
			question_1_custom: "Deno",
		});
	});

	it("extracts tool metadata, diff content, usage, and permission outcomes", () => {
		expect(extractAcpToolName({ title: "Edit file" })).toBe("Edit file");
		expect(extractAcpToolArgs({ rawInput: { path: "a.ts" } })).toEqual({ path: "a.ts" });
		expect(
			extractAcpToolOutput({
				status: "completed",
				content: [{ type: "diff", path: "a.ts", newText: "+line" }],
			}),
		).toEqual({ output: "[diff a.ts]\n+line" });
		expect(
			parseAcpUsage({ inputTokens: 100, cachedReadTokens: 30, outputTokens: 25, totalTokens: 125 }, 64_000),
		).toEqual({
			inputTokens: 70,
			cacheReadTokens: 30,
			outputTokens: 25,
			contextTokens: 125,
			contextWindow: 64_000,
		});
		expect(
			parseAcpUsage({ inputTokens: 84, cachedReadTokens: 14976, outputTokens: 10, totalTokens: 15070 }, 200_000, {
				inputExcludesCached: true,
			}),
		).toEqual({
			inputTokens: 84,
			cacheReadTokens: 14976,
			outputTokens: 10,
			contextTokens: 15070,
			contextWindow: 200_000,
		});
		const params = {
			options: [
				{ optionId: "allow-1", kind: "allow_once" },
				{ optionId: "deny-1", kind: "reject_once" },
			],
		};
		expect(formatAcpPermissionResponse(params, "approve")).toEqual({
			outcome: { outcome: "selected", optionId: "allow-1" },
		});
		expect(formatAcpPermissionResponse(params, "deny")).toEqual({
			outcome: { outcome: "selected", optionId: "deny-1" },
		});
		expect(formatAcpPermissionResponse(params, "cancel")).toEqual({
			outcome: { outcome: "cancelled" },
		});
	});
});

describe("AcpAgentDriver", () => {
	it("bridges session/request_permission to host approvals, streams tool updates, and exposes slash commands", async () => {
		let pendingPromptId: number | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
			if (msg.method === "session/new") return { sessionId: "acp-1" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				child.emitUpdate(
					{
						sessionUpdate: "available_commands_update",
						availableCommands: [{ name: "compact", description: "Compact context" }],
					},
					"acp-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "t1",
						title: "bash",
						rawInput: { command: "ls" },
						status: "in_progress",
					},
					"acp-1",
				);
				child.emitUpdate(
					{
						sessionUpdate: "tool_call_update",
						toolCallId: "t1",
						status: "in_progress",
						content: [{ type: "text", text: "partial output" }],
					},
					"acp-1",
				);
				child.emitJson({
					id: "perm-req-1",
					method: "session/request_permission",
					params: {
						sessionId: "acp-1",
						toolCall: { toolCallId: "t1", name: "bash", rawInput: { command: "rm -rf tmp" } },
						options: [
							{ optionId: "opt-allow", kind: "allow_once", name: "Allow once" },
							{ optionId: "opt-deny", kind: "reject_once", name: "Reject" },
						],
					},
				});
				return undefined;
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		let approvalId = "";
		const sink = makeSink({
			supportsApproval: true,
			onApprovalRequest: vi.fn((reqId) => {
				approvalId = reqId;
			}),
		});
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("run", undefined, sink as unknown as AgentEventSink);

		await vi.waitFor(() => expect(approvalId).not.toBe(""));
		expect(sink.onToolUpdate).toHaveBeenCalledWith("t1", "partial output");
		expect(await driver.respondApproval(approvalId, "approve")).toBe(true);

		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "perm-req-1")?.result).toEqual({
				outcome: { outcome: "selected", optionId: "opt-allow" },
			}),
		);

		child.emitUpdate(
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "t1",
				status: "completed",
				content: [{ type: "text", text: "final output" }],
			},
			"acp-1",
		);
		child.emitUpdate({ sessionUpdate: "custom_vendor_event", payload: 123 }, "acp-1");
		child.emitJson({
			id: pendingPromptId,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
		});
		await done;

		expect(sink.onToolEnd).toHaveBeenCalledWith("t1", { output: "final output" });
		expect(driver.customUpdates).toEqual([
			{ update: { sessionUpdate: "custom_vendor_event", payload: 123 }, replaying: false },
		]);
		expect(driver.consumeSlashCommandsChanged()).toBe(true);
		expect(driver.consumeSlashCommandsChanged()).toBe(false);
		expect(driver.handlesNativeSlashCommand("/compact")).toBe(true);
		expect(await driver.getSlashCommands()).toEqual([
			{ name: "compact", description: "Compact context", source: "builtin" },
		]);
	});

	it("falls back to session/new when agentCapabilities.loadSession is false and routes custom requests", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
			if (msg.method === "session/new") return { sessionId: "fresh-1" };
			if (msg.method === "session/prompt") {
				child.emitJson({ id: "custom-1", method: "fs/read_text_file", params: { path: "README.md" } });
				child.emitJson({ id: "unknown-1", method: "unknown/method", params: {} });
				return new Promise((resolve) =>
					setTimeout(() => resolve({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }), 30),
				);
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);

		const driver = new TestAcpDriver(process.cwd());
		driver.customRequestHandler = async (req) => {
			if (req.method === "fs/read_text_file") return { handled: true, result: { content: "hello" } };
			return { handled: false };
		};
		await driver.resumeSession("stale-session");
		const sink = makeSink();
		await driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);

		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.messages.some((m) => m.method === "session/new")).toBe(true);
		expect(child.messages.find((m) => m.id === "custom-1")?.result).toEqual({ content: "hello" });
		expect(child.messages.find((m) => m.id === "unknown-1")?.error).toMatchObject({ code: -32601 });
		expect(driver.getActiveSessionId()).toBe("fresh-1");
	});

	it("forks natively when sessionCapabilities.fork is advertised and returns empty string otherwise", async () => {
		const supportedChild = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } };
			}
			if (msg.method === "session/fork") {
				return { sessionId: `${msg.params.sessionId}-forked` };
			}
			return undefined;
		});
		const unsupportedChild = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, load: {} } } };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(supportedChild).mockReturnValueOnce(unsupportedChild);

		const driver = new TestAcpDriver(process.cwd());
		expect(await driver.forkSession("sess-1")).toBe("sess-1-forked");
		expect(supportedChild.messages.some((m) => m.method === "session/fork")).toBe(true);

		expect(await driver.forkSession("sess-1")).toBe("");
		expect(unsupportedChild.messages.some((m) => m.method === "session/fork")).toBe(false);
	});
});

class FlavorAcpDriver extends TestAcpDriver {
	constructor(
		cwd: string,
		private readonly flavorOverride: AcpAdapterFlavor,
	) {
		super(cwd);
	}
	protected override get adapterFlavor(): AcpAdapterFlavor {
		return this.flavorOverride;
	}
}

function makeAliveConnection() {
	const child = makeFakeChild();
	const connection = new AcpConnection(
		child as any,
		{ child: child as any, stop: child.stop },
		"Demo ACP",
		() => {},
		async () => ({}),
	);
	return { child, connection };
}

describe("ACP 方言能力协商与配置队列", () => {
	it("negotiateAcpCapabilities 兼容 camelCase/snake_case、loadSession=false、authMethods 与方言修正", () => {
		const camel = negotiateAcpCapabilities({
			agentCapabilities: {
				loadSession: true,
				sessionCapabilities: { resume: {}, fork: {}, close: {}, list: {} },
				promptCapabilities: { image: true, audio: false, embeddedContext: true },
				mcpCapabilities: { http: true, sse: false },
				_meta: { steer: true },
			},
			authMethods: [{ id: "demo-auth" }],
		});
		expect(camel).toEqual({
			loadSession: true,
			resumeSession: true,
			forkSession: true,
			closeSession: true,
			listSessions: true,
			steer: true,
			imagePrompt: true,
			audioPrompt: false,
			embeddedContext: true,
			mcpHttp: true,
			mcpSse: false,
			authMethodId: "demo-auth",
		});

		const snake = negotiateAcpCapabilities({
			agentCapabilities: {
				load_session: false,
				session_capabilities: { resume: {}, steer: true },
				prompt_capabilities: { embedded_context: true },
				mcp_capabilities: { sse: true },
			},
		});
		expect(snake.loadSession).toBe(false);
		expect(snake.resumeSession).toBe(true);
		expect(snake.forkSession).toBe(false);
		expect(snake.steer).toBe(true);
		expect(snake.embeddedContext).toBe(true);
		expect(snake.mcpSse).toBe(true);
		expect(snake.authMethodId).toBeUndefined();

		expect(
			negotiateAcpCapabilities({ agentCapabilities: { loadSession: false, load_session: true } }).loadSession,
		).toBe(false);
		const custom = negotiateAcpCapabilities(
			{ agentCapabilities: {} },
			{
				detectCapabilities: (_init, base) => ({ ...base, steer: true, loadSession: false }),
			},
		);
		expect(custom.steer).toBe(true);
		expect(custom.loadSession).toBe(false);
	});

	it("AcpConfigOptionQueue 并发入队 3 个异步配置 RPC 严格 FIFO 串行且单项失败不阻塞后续", async () => {
		const queue = new AcpConfigOptionQueue();
		const events: string[] = [];
		let releaseFirst!: () => void;
		const first = queue.enqueue(async () => {
			events.push("start-1");
			await new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			events.push("end-1");
			return 1;
		});
		const second = queue.enqueue(async () => {
			events.push("start-2");
			throw new Error("boom");
		});
		const third = queue.enqueue(async () => {
			events.push("start-3");
			return 3;
		});
		await vi.waitFor(() => expect(events).toEqual(["start-1"]));
		expect(releaseFirst).toBeTypeOf("function");
		releaseFirst();
		await expect(first).resolves.toBe(1);
		await expect(second).rejects.toThrow("boom");
		await expect(third).resolves.toBe(3);
		expect(events).toEqual(["start-1", "end-1", "start-2", "start-3"]);
	});
});

describe("AcpSessionSlot 跨会话隔离与常驻复用", () => {
	it("isMismatchedAcpSession 跨会话隔离矩阵", () => {
		expect(isMismatchedAcpSession("s1", "s1")).toBe(false);
		expect(isMismatchedAcpSession("s2", "s1")).toBe(true);
		expect(isMismatchedAcpSession("", "s1")).toBe(false);
		expect(isMismatchedAcpSession(undefined, "s1")).toBe(false);
		expect(isMismatchedAcpSession(null, "s1")).toBe(false);
		expect(isMismatchedAcpSession("s2", "")).toBe(false);
		expect(isMismatchedAcpSession(123, "s1")).toBe(false);
	});

	it("canReuse 在存在挂起 RPC 时拒绝复用，并在 requireCleanProcessOnSessionSwitch 时禁止跨会话/新建会话", async () => {
		const { child, connection } = makeAliveConnection();
		const slot = new AcpSessionSlot();
		const state: PersistentAcpState = {
			connection,
			initResult: { protocolVersion: 1 },
			cwd: "/tmp/ws",
			launchKey: "lk",
			mcpKey: "mk",
			loadedSessionId: "sess-1",
			hasBoundSession: true,
			idleTimer: null,
			onUpdate: () => {},
			onRequest: async () => ({}),
		};
		slot.attachPersistent(state);
		const baseOpts = {
			keepAlive: true,
			cwd: "/tmp/ws",
			launchKey: "lk",
			mcpKey: "mk",
			targetSessionId: "sess-1",
		};
		expect(slot.canReuse(baseOpts)).toBe(true);

		// 挂起中的 RPC 让连接变脏，禁止复用
		const pending = connection.request("slow/op", {}).catch(() => undefined);
		expect(connection.pendingRequestCount).toBe(1);
		expect(slot.canReuse(baseOpts)).toBe(false);
		child.emitJson({ id: 1, result: {} });
		await pending;
		expect(connection.pendingRequestCount).toBe(0);
		expect(slot.canReuse(baseOpts)).toBe(true);

		// 要求干净进程切换会话：同会话可复用，跨会话与新建会话必须重建
		expect(slot.canReuse({ ...baseOpts, requireCleanProcessOnSessionSwitch: true })).toBe(true);
		expect(slot.canReuse({ ...baseOpts, targetSessionId: "sess-2", requireCleanProcessOnSessionSwitch: true })).toBe(
			false,
		);
		expect(slot.canReuse({ ...baseOpts, targetSessionId: "", requireCleanProcessOnSessionSwitch: true })).toBe(false);
		// 仅 hasBoundSession 为 true 同样触发干净进程判定
		state.loadedSessionId = "";
		expect(slot.canReuse({ ...baseOpts, requireCleanProcessOnSessionSwitch: true })).toBe(false);
		await connection.stop();
	});
});

describe("AcpAdapterFlavor 与共享文件 RPC", () => {
	it("handleAcpFsRequest 经 enableWorkspaceFsRpc 跑通合法读写并拒绝越界、symlink+.. 与跨会话", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-acp-fs-"));
		const outsideDir = mkdtempSync(join(tmpdir(), "pi-acp-outside-"));
		try {
			writeFileSync(join(workspace, "notes.txt"), "one\r\ntwo\r\nthree", "utf8");
			const outsideFile = join(outsideDir, "secret.txt");
			writeFileSync(outsideFile, "secret", "utf8");
			mkdirSync(join(workspace, "real", "nested"), { recursive: true });
			symlinkSync(join(workspace, "real", "nested"), join(workspace, "a"));
			symlinkSync(outsideFile, join(workspace, "x"));

			let pendingPromptId: number | undefined;
			let resolvePrompt: (() => void) | undefined;
			const child = makeFakeChild((msg, c) => {
				if (msg.method === "initialize") return { protocolVersion: 1 };
				if (msg.method === "session/new") return { sessionId: "fs-sess" };
				if (msg.method === "session/prompt") {
					pendingPromptId = msg.id;
					c.emitJson({
						id: "read-1",
						method: "fs/read_text_file",
						params: { sessionId: "fs-sess", path: "notes.txt", line: 2, limit: 1 },
					});
					c.emitJson({
						id: "write-1",
						method: "fs/write_text_file",
						params: { sessionId: "fs-sess", path: "sub/out.txt", content: "written" },
					});
					c.emitJson({
						id: "mismatch-1",
						method: "fs/read_text_file",
						params: { sessionId: "other-sess", path: "notes.txt" },
					});
					c.emitJson({ id: "escape-1", method: "fs/read_text_file", params: { path: "../outside.txt" } });
					c.emitJson({ id: "escape-abs", method: "fs/write_text_file", params: { path: outsideFile, content: "x" } });
					c.emitJson({ id: "symlink-read", method: "fs/read_text_file", params: { path: "x" } });
					c.emitJson({
						id: "symlink-dotdot",
						method: "fs/write_text_file",
						params: { path: "a/../x", content: "safe" },
					});
					c.emitJson({ id: "root-read", method: "fs/read_text_file", params: { path: "." } });
					return new Promise<void>((resolve) => {
						resolvePrompt = resolve;
					});
				}
				return undefined;
			});
			spawnMock.mockReturnValueOnce(child);
			const driver = new FlavorAcpDriver(workspace, { enableWorkspaceFsRpc: true });
			const done = driver.sendPrompt("hi", undefined, makeSink() as unknown as AgentEventSink);
			await vi.waitFor(() => expect(pendingPromptId).toBeDefined());

			const waitResponse = async (id: string) => {
				let found: any;
				await vi.waitFor(() => {
					found = child.messages.find((m) => m.id === id && m.method === undefined);
					expect(found).toBeTruthy();
				});
				return found;
			};
			expect((await waitResponse("read-1")).result).toEqual({ content: "two" });
			expect((await waitResponse("write-1")).result).toEqual({});
			expect(readFileSync(join(workspace, "sub", "out.txt"), "utf8")).toBe("written");
			for (const id of ["mismatch-1", "escape-1", "escape-abs", "symlink-read", "root-read"]) {
				expect((await waitResponse(id)).error).toMatchObject({ code: -32602 });
			}
			// symlink + .. 按 OS 真实解析落到工作区内 real/x，绝不覆写区外目标
			expect((await waitResponse("symlink-dotdot")).result).toEqual({});
			expect(readFileSync(join(workspace, "real", "x"), "utf8")).toBe("safe");
			expect(readFileSync(outsideFile, "utf8")).toBe("secret");
			resolvePrompt?.();
			child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
			await done;
			await driver.dispose();
		} finally {
			rmSync(workspace, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("handleAcpFsRequest 对非文件请求返回 handled: false", async () => {
		const { connection } = makeAliveConnection();
		const result = await handleAcpFsRequest(
			{ id: "x", method: "terminal/create", params: {} },
			{ connection, sessionId: "s1", sink: makeSink() as unknown as AgentEventSink },
			process.cwd(),
		);
		expect(result).toEqual({ handled: false });
		await connection.stop();
	});

	it("disableApprovalEdit 与 onUsageUpdate 方言钩子真实生效", async () => {
		let pendingPromptId: number | undefined;
		let resolvePrompt: (() => void) | undefined;
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "flav-1" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				c.emitUpdate({ sessionUpdate: "usage_update", size: 4096, used: 128 }, "flav-1");
				c.emitJson({
					id: "perm-flav",
					method: "session/request_permission",
					params: {
						sessionId: "flav-1",
						toolCall: { toolCallId: "t1", title: "bash", rawInput: { command: "ls" } },
						options: [
							{ optionId: "allow-1", kind: "allow_once", name: "Allow" },
							{ optionId: "deny-1", kind: "reject_once", name: "Deny" },
						],
					},
				});
				return new Promise<void>((resolve) => {
					resolvePrompt = resolve;
				});
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const usageSpy = vi.fn();
		const onApprovalRequest = vi.fn();
		const sink = makeSink({ supportsApproval: true, onApprovalRequest } as Partial<AgentEventSink>);
		const driver = new FlavorAcpDriver(process.cwd(), {
			disableApprovalEdit: true,
			onUsageUpdate: usageSpy,
		});
		const done = driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(onApprovalRequest).toHaveBeenCalled());
		const [requestId, toolName, toolArgs, options] = onApprovalRequest.mock.calls[0];
		expect(toolName).toBe("bash");
		expect(toolArgs).toEqual({ command: "ls" });
		expect(options).toMatchObject({ disableEdit: true });
		expect(await driver.respondApproval(requestId, "approve")).toBe(true);
		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "perm-flav")?.result).toEqual({
				outcome: { outcome: "selected", optionId: "allow-1" },
			}),
		);
		expect(usageSpy).toHaveBeenCalledWith(
			{ sessionUpdate: "usage_update", size: 4096, used: 128 },
			expect.objectContaining({ sessionId: "flav-1", replaying: false }),
		);
		resolvePrompt?.();
		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;
		await driver.dispose();
	});

	it("interceptPermissionRequest 方言拦截优先于默认审批回调", async () => {
		let pendingPromptId: number | undefined;
		let resolvePrompt: (() => void) | undefined;
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "flav-2" };
			if (msg.method === "session/prompt") {
				pendingPromptId = msg.id;
				c.emitJson({
					id: "perm-intercept",
					method: "session/request_permission",
					params: {
						sessionId: "flav-2",
						toolCall: { toolCallId: "t1", title: "bash" },
						options: [{ optionId: "allow-1", kind: "allow_once", name: "Allow" }],
					},
				});
				return new Promise<void>((resolve) => {
					resolvePrompt = resolve;
				});
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const onApprovalRequest = vi.fn();
		const intercept = vi.fn(async () => ({
			handled: true as const,
			result: { outcome: { outcome: "selected", optionId: "intercepted" } },
		}));
		const sink = makeSink({ supportsApproval: true, onApprovalRequest } as Partial<AgentEventSink>);
		const driver = new FlavorAcpDriver(process.cwd(), { interceptPermissionRequest: intercept });
		const done = driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "perm-intercept")?.result).toEqual({
				outcome: { outcome: "selected", optionId: "intercepted" },
			}),
		);
		expect(intercept).toHaveBeenCalledOnce();
		expect(onApprovalRequest).not.toHaveBeenCalled();
		resolvePrompt?.();
		child.emitJson({ id: pendingPromptId, result: { stopReason: "end_turn" } });
		await done;
		await driver.dispose();
	});

	it("isAsyncElicitation 方言判定接管异步问卷并触发后续 prompt 补发", async () => {
		let promptCount = 0;
		let firstPromptDone = false;
		const promptTexts: string[] = [];
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "async-1" };
			if (msg.method === "session/prompt") {
				promptCount++;
				promptTexts.push(msg.params?.prompt?.[0]?.text ?? "");
				if (promptCount === 1) {
					c.emitJson({
						id: "el-async",
						method: "elicitation/create",
						params: {
							sessionId: "async-1",
							message: "Pick one",
							requestedSchema: {
								type: "object",
								properties: {
									q1: {
										type: "string",
										title: "Choose",
										oneOf: [{ const: "yes", title: "Yes" }],
									},
								},
							},
							_meta: { demo: { async: true } },
						},
					});
					return new Promise((resolve) =>
						setTimeout(() => {
							firstPromptDone = true;
							resolve({ stopReason: "end_turn" });
						}, 10),
					);
				}
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		let resolveQuestions!: (value: Array<{ id: string; selected: string[]; custom: string }>) => void;
		const onAskUserQuestions = vi.fn(
			() =>
				new Promise<Array<{ id: string; selected: string[]; custom: string }>>((resolve) => {
					resolveQuestions = resolve;
				}),
		);
		const sink = makeSink({ onAskUserQuestions } as Partial<AgentEventSink>);
		const driver = new FlavorAcpDriver(process.cwd(), {
			isAsyncElicitation: (params) => params?._meta?.demo?.async === true,
		});
		const done = driver.sendPrompt("first", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(onAskUserQuestions).toHaveBeenCalledOnce());
		await vi.waitFor(() => expect(firstPromptDone).toBe(true));
		// 等一个微任务确保 runPromptLoop 已进入 pendingAsyncElicitations 等待
		await new Promise((resolve) => setTimeout(resolve, 15));
		resolveQuestions([{ id: "q1", selected: ["Yes"], custom: "" }]);
		await vi.waitFor(() =>
			expect(child.messages.find((m) => m.id === "el-async")?.result).toEqual({ action: "cancel" }),
		);
		await vi.waitFor(() => expect(promptCount).toBe(2));
		expect(promptTexts[1]).toContain("Yes");
		await done;
		expect(sink.onTurnComplete).toHaveBeenCalledOnce();
		expect(sink.onError).not.toHaveBeenCalled();
		await driver.dispose();
	});

	it("finishActiveTurnExternally 幂等收口挂起中的 session/prompt 并断开连接释放回合", async () => {
		class WatchdogAcpDriver extends TestAcpDriver {
			finishNow(stopReason = "end_turn") {
				return this.finishActiveTurnExternally({ stopReason });
			}
		}
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "wd-1" };
			if (msg.method === "session/prompt") {
				// 故意不返回，模拟适配器丢回包
				return new Promise(() => {});
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink();
		const driver = new WatchdogAcpDriver(process.cwd());
		const done = driver.sendPrompt("hang", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(driver.finishNow("end_turn")).toBe(true);
		expect(driver.finishNow("end_turn")).toBe(false);
		await done;
		expect(sink.onTurnComplete).toHaveBeenCalledOnce();
		expect(sink.onError).not.toHaveBeenCalled();
		expect(driver.hasActiveTurn()).toBe(false);
		await driver.dispose();
	});
	it("finishTurn 在 sink 抛错时仍保证 onTurnFinished 与 run.done 收口不挂死", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "err-1" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const sink = makeSink({
			onTurnComplete: vi.fn(() => {
				throw new Error("sink boom");
			}),
		});
		const driver = new TestAcpDriver(process.cwd());
		await expect(driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink)).resolves.toBeUndefined();
		expect(driver.hasActiveTurn()).toBe(false);
		await driver.dispose();
	});

	it("启动期（resolveLaunchAsync 挂起尚未登记 active）调用 abort 阻止后续 spawn", async () => {
		let releaseLaunch!: () => void;
		class SlowLaunchAcpDriver extends TestAcpDriver {
			protected override resolveLaunchAsync(): Promise<{ file: string; args: string[] }> {
				return new Promise((resolve) => {
					releaseLaunch = () => resolve({ file: "fake-acp", args: [] });
				});
			}
		}
		const driver = new SlowLaunchAcpDriver(process.cwd());
		const sink = makeSink();
		const done = driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(typeof releaseLaunch).toBe("function"));
		await driver.abort();
		releaseLaunch();
		await done;
		expect(spawnMock).not.toHaveBeenCalled();
		expect(driver.hasActiveTurn()).toBe(false);
		await driver.dispose();
	});

	it("回合已取消或收口后，迟到的权限/问卷服务端请求直接返回 cancel 不再触发宿主回调", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "late-1" };
			if (msg.method === "session/prompt") return new Promise(() => {});
			return undefined;
		});
		spawnMock.mockReturnValueOnce(child);
		const onApprovalRequest = vi.fn();
		const onAskUserQuestions = vi.fn();
		const sink = makeSink({ supportsApproval: true, onApprovalRequest, onAskUserQuestions } as Partial<AgentEventSink>);
		const driver = new TestAcpDriver(process.cwd());
		const done = driver.sendPrompt("hi", undefined, sink as unknown as AgentEventSink);
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
		const abortPromise = driver.abort();
		// 取消窗口内引擎迟发权限与问卷请求
		child.emitJson({
			id: "late-perm",
			method: "session/request_permission",
			params: { sessionId: "late-1", toolCall: { title: "Bash" }, options: [{ optionId: "a", kind: "allow_once" }] },
		});
		child.emitJson({
			id: "late-elicit",
			method: "elicitation/create",
			params: { sessionId: "late-1", message: "q", requestedSchema: { type: "object", properties: {} } },
		});
		await abortPromise;
		await done;
		expect(onApprovalRequest).not.toHaveBeenCalled();
		expect(onAskUserQuestions).not.toHaveBeenCalled();
		await driver.dispose();
	});
});

describe("ACP 内核分层守卫", () => {
	/** 统计有效代码行数（排除空行、块注释与单行注释，避免为凑行数被迫删注释或挤单行）。 */
	const countEffectiveCodeLines = (src: string): number =>
		src
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.split(/\r?\n/)
			.filter((line) => {
				const trimmed = line.trim();
				return trimmed.length > 0 && !trimmed.startsWith("//");
			}).length;

	it("5 个核心文件有效代码行数在上限内且零具体引擎字面量", () => {
		const limits: Record<string, number> = {
			"acp-driver.ts": 1000,
			"acp-session-slot.ts": 600,
			"acp-turn-connection.ts": 600,
			"acp-flavor.ts": 300,
			"acp-fs-rpc.ts": 200,
		};
		for (const [file, limit] of Object.entries(limits)) {
			const src = readFileSync(new URL(`../../server/universal/acp/${file}`, import.meta.url), "utf8");
			const lineCount = countEffectiveCodeLines(src);
			expect(lineCount, `${file} 有效代码行数`).toBeLessThanOrEqual(limit);
			expect(src, `${file} 不得含具体引擎字面量`).not.toMatch(/codebuddy|agy|claude|codex|qoder/i);
		}
	});

	it("AcpSessionSlot.withIdleRequestHandler 支持嵌套重叠可重入并按栈正确恢复", async () => {
		const slot = new AcpSessionSlot();
		const baseHandler = vi.fn(async () => "base");
		const state = {
			connection: { isAlive: () => true, pendingRequestCount: 0, stop: vi.fn(async () => {}) } as any,
			initResult: {} as any,
			cwd: "/tmp",
			launchKey: "k",
			mcpKey: "[]",
			loadedSessionId: "",
			hasBoundSession: false,
			idleTimer: null,
			onUpdate: () => {},
			onRequest: baseHandler,
		};
		slot.attachPersistent(state);
		let releaseA!: () => void;
		let releaseB!: () => void;
		const handlerA = vi.fn(async () => "A");
		const handlerB = vi.fn(async () => "B");

		const runA = slot.withIdleRequestHandler(handlerA, () => new Promise<void>((r) => (releaseA = r)));
		expect(state.onRequest).toBe(handlerA);
		const runB = slot.withIdleRequestHandler(handlerB, () => new Promise<void>((r) => (releaseB = r)));
		expect(state.onRequest).toBe(handlerB);

		// A 先结束时不能覆盖仍在运行的 B
		releaseA();
		await runA;
		expect(state.onRequest).toBe(handlerB);

		// B 结束后正确恢复最初的 baseHandler，不残留已过期的 A
		releaseB();
		await runB;
		expect(state.onRequest).toBe(baseHandler);
	});
});
