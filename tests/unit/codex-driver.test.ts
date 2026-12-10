import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { spawnMock, killMock, pidAliveMock, launchMock, probeMock } = vi.hoisted(() => {
	const pidAliveMock = vi.fn(() => true);
	return {
		spawnMock: vi.fn(),
		// spawn-child 的 stop() 先看 pidAlive、再 killPidTree：假体让「杀树」把进程标成已退出。
		killMock: vi.fn(async () => {
			pidAliveMock.mockReturnValue(false);
		}),
		pidAliveMock,
		launchMock: vi.fn(),
		probeMock: vi.fn(),
	};
});
vi.mock("node:child_process", () => ({ spawn: spawnMock, execFile: vi.fn() }));
vi.mock("../../server/process-utils.js", () => ({ killPidTree: killMock, pidAlive: pidAliveMock }));
vi.mock("../../server/engine-cli.js", () => ({
	resolveEngineCliLaunch: launchMock,
	probeEngineCliVersion: probeMock,
}));
import { CodexDriver, probeCodex } from "../../server/universal/drivers/codex.js";
import { toCodexMcpOverrides } from "../../server/universal/engine-mcp.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
function setup() {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		pid: 123,
		kill: vi.fn(),
	});
	spawnMock.mockReturnValue(child);
	const driver = new CodexDriver(process.cwd(), { executablePath: "codex-test" });
	const sink: AgentEventSink = {
		onSessionStarted: vi.fn(),
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
	};
	const emit = (event: unknown) => child.stdout.write(JSON.stringify(event) + "\n");
	return { child, driver, sink, emit };
}
const emptyAgentDir = () => mkdtempSync(join(tmpdir(), "pi-codex-agent-"));
beforeEach(() => {
	launchMock.mockReset().mockReturnValue({ file: "shared-node", args: ["/cli path/codex.js", "--launcher-flag"] });
	probeMock.mockReset();
	pidAliveMock.mockReset().mockReturnValue(true);
});
afterEach(() => vi.clearAllMocks());
describe("Codex CLI driver", () => {
	it.each([undefined, "/custom path/codex.cmd"])(
		"delegates launch resolution with explicit path %s",
		async (executablePath) => {
			const { child, sink, emit } = setup();
			const driver = new CodexDriver(process.cwd(), { executablePath });
			expect(launchMock).not.toHaveBeenCalled();
			const done = driver.sendPrompt("hello", undefined, sink);
			expect(launchMock).toHaveBeenCalledExactlyOnceWith("codex", { executablePath, cwd: process.cwd() });
			const [file, args, options] = spawnMock.mock.calls[0];
			expect(file).toBe("shared-node");
			expect(args.slice(0, 4)).toEqual(["/cli path/codex.js", "--launcher-flag", "--ask-for-approval", "never"]);
			expect(options.shell).toBeUndefined();
			expect(options.env.NO_COLOR).toBe("1");
			emit({ type: "turn.completed" });
			child.emit("close", 0);
			await done;
		},
	);
	it("defers resolution errors until sendPrompt and permits a retry", async () => {
		const { driver, child, sink, emit } = setup();
		launchMock.mockImplementationOnce(() => {
			throw new Error("Codex CLI executable not found");
		});
		await expect(driver.sendPrompt("hello", undefined, sink)).rejects.toThrow("Codex CLI executable not found");
		expect(spawnMock).not.toHaveBeenCalled();
		const done = driver.sendPrompt("retry", undefined, sink);
		emit({ type: "turn.completed" });
		child.emit("close", 0);
		await done;
		expect(sink.onTurnComplete).toHaveBeenCalledOnce();
	});
	it.each(["codex 1.2.3", "codex-cli 1.2.3"])(
		"uses the common version probe and preserves version formatting for %s",
		async (version) => {
			probeMock.mockResolvedValue({ available: true, version });
			await expect(probeCodex("/custom path/codex.cmd")).resolves.toEqual({ available: true, version: "1.2.3" });
			expect(probeMock).toHaveBeenCalledExactlyOnceWith("codex", "/custom path/codex.cmd");
		},
	);
	it("returns common probe failures without launching a process", async () => {
		probeMock.mockResolvedValue({ available: false, error: "not installed" });
		await expect(probeCodex()).resolves.toEqual({ available: false, error: "not installed" });
		expect(probeMock).toHaveBeenCalledExactlyOnceWith("codex", undefined);
		expect(spawnMock).not.toHaveBeenCalled();
	});
	it("maps JSONL output, tools, thread allocation and cached usage", async () => {
		const { child, driver, sink, emit } = setup();
		await driver.createSession();
		const done = driver.sendPrompt("hello", undefined, sink);
		emit({ type: "thread.started", thread_id: "thread-1" });
		emit({ type: "item.completed", item: { id: "r", type: "reasoning", text: "thinking" } });
		emit({ type: "item.updated", item: { id: "a", type: "agent_message", text: "hel" } });
		emit({ type: "item.completed", item: { id: "a", type: "agent_message", text: "hello" } });
		emit({ type: "item.started", item: { id: "c", type: "command_execution", command: "pwd" } });
		emit({
			type: "item.completed",
			item: { id: "c", type: "command_execution", command: "pwd", aggregated_output: "workspace", exit_code: 0 },
		});
		emit({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } });
		child.emit("close", 0);
		await done;
		expect(sink.onSessionStarted).toHaveBeenCalledWith("thread-1");
		expect(sink.onTextDelta).toHaveBeenNthCalledWith(1, "hel");
		expect(sink.onTextDelta).toHaveBeenNthCalledWith(2, "lo");
		expect(sink.onThinkingDelta).toHaveBeenCalledWith("thinking");
		expect(sink.onToolStart).toHaveBeenCalledOnce();
		expect(sink.onToolEnd).toHaveBeenCalledWith("c", { output: "workspace" });
		expect(sink.onTurnComplete).toHaveBeenCalledWith({
			usage: { inputTokens: 60, cacheReadTokens: 40, outputTokens: 10 },
		});
		expect(driver.getActiveSessionId()).toBe("thread-1");
		expect(spawnMock.mock.calls[0][1]).toEqual(
			expect.arrayContaining(["--sandbox", "workspace-write", "--ask-for-approval", "never"]),
		);
	});
	it("shows MCP tool result text and surfaces MCP call errors", async () => {
		const { child, driver, sink, emit } = setup();
		const done = driver.sendPrompt("hello", undefined, sink);
		const base = { type: "mcp_tool_call", server: "pitest", tool: "magic_word", arguments: {} };
		emit({
			type: "item.completed",
			item: {
				...base,
				id: "m1",
				status: "completed",
				error: null,
				result: { content: [{ type: "text", text: "PINEAPPLE-42" }], structured_content: null },
			},
		});
		emit({
			type: "item.completed",
			item: {
				...base,
				id: "m2",
				status: "failed",
				result: null,
				error: { message: "MCP tool call requires approval, but approval policy is never" },
			},
		});
		emit({ type: "turn.completed" });
		child.emit("close", 0);
		await done;
		expect(sink.onToolEnd).toHaveBeenCalledWith("m1", { output: "PINEAPPLE-42" });
		expect(sink.onToolEnd).toHaveBeenCalledWith(
			"m2",
			expect.objectContaining({ error: "MCP tool call requires approval, but approval policy is never" }),
		);
	});
	it("resumes the allocated thread and passes the chosen model and effort", async () => {
		const { driver, child, sink, emit } = setup();
		await driver.resumeSession("thread-1");
		await driver.setModel("codex/custom-model");
		driver.setThinkingLevel("high");
		const done = driver.sendPrompt("continue", undefined, sink);
		const args = spawnMock.mock.calls[0][1];
		expect(args).toEqual(
			expect.arrayContaining(["resume", "thread-1", "--model", "custom-model", 'model_reasoning_effort="high"']),
		);
		emit({ type: "turn.completed" });
		child.emit("close", 0);
		await done;
	});
	it("reports failed turns and premature exits", async () => {
		const { driver, child, sink, emit } = setup();
		const done = driver.sendPrompt("fail", undefined, sink);
		emit({ type: "turn.failed", error: { message: "authentication required" } });
		child.emit("close", 1);
		await done;
		expect(sink.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "authentication required" }));
		expect(sink.onTurnComplete).not.toHaveBeenCalled();
	});
	it("passes images natively and uploads/quotes as readable pointers", async () => {
		const { child, sink, emit } = setup();
		const driver = new CodexDriver(process.cwd(), { executablePath: "codex-test", agentDir: emptyAgentDir() });
		let input = "";
		child.stdin.on("data", (c) => (input += c.toString()));
		const png = Buffer.from("png").toString("base64");
		const done = driver.sendPrompt(
			"look",
			[
				{ path: "", imageData: `data:image/png;base64,${png}` },
				{ path: "", uploadPath: "/uploads/c1/1-notes.txt", name: "notes.txt" },
				{ path: "", mode: "quote", quote: { text: "quoted", messageId: "m", role: "user" } },
			],
			sink,
		);
		const args = spawnMock.mock.calls[0][1] as string[];
		expect(args[args.indexOf("--image") + 1]).toMatch(/0\.png$/);
		emit({ type: "turn.completed" });
		child.emit("close", 0);
		await done;
		expect(input).toContain('Attached file: "/uploads/c1/1-notes.txt" (notes.txt)');
		expect(input).toContain("<quote>\nquoted\n</quote>");
		expect(input).not.toContain('File reference: ""');
	});
	it("does not forward pi MCP servers to Codex (Codex reads its own native config)", async () => {
		const { child, sink, emit } = setup();
		const agentDir = emptyAgentDir();
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"my-fs": { command: "npx", args: ["-y", "srv"], env: { A: "1" }, cwd: "/w", timeout: 30 },
					web: { type: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Bearer secret" } },
					off: { command: "x", enabled: false },
				},
			}),
		);
		const driver = new CodexDriver(mkdtempSync(join(tmpdir(), "pi-codex-ws-")), { agentDir });
		const done = driver.sendPrompt("hi", undefined, sink);
		const [, args, options] = spawnMock.mock.calls[0];
		const argv = (args as string[]).join(" ");
		// #14f910b8：pi 侧 MCP 配置不再转发给外部引擎（避免与 Codex 原生配置重复/冲突），
		// 所以即便 agentDir/mcp.json 里有启用的服务器，argv 也不得出现 mcp_servers 覆盖项。
		expect((args as string[]).some((arg) => arg.startsWith("mcp_servers."))).toBe(false);
		expect(argv).not.toContain("secret");
		// 同理不再把 header 密钥注入到子进程 env。
		expect(options.env.PI_MCP_WEB_H0).toBeUndefined();
		emit({ type: "turn.completed" });
		child.emit("close", 0);
		await done;
	});
	it("maps pi MCP specs to -c overrides with header secrets via env", () => {
		// 映射器仍在（宿主内部端点等场景复用）：守住 TOML 形状与「密钥只走 env」两条不变量。
		const { args, env } = toCodexMcpOverrides({
			"my-fs": { command: "npx", args: ["-y", "srv"], env: { A: "1" }, cwd: "/w", timeout: 30 },
			web: { type: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Bearer secret" } },
		});
		const overrides = args.filter((_, i, a) => a[i - 1] === "-c");
		expect(overrides).toEqual([
			'mcp_servers.my-fs.command="npx"',
			'mcp_servers.my-fs.args=["-y", "srv"]',
			'mcp_servers.my-fs.env={ "A" = "1" }',
			'mcp_servers.my-fs.cwd="/w"',
			"mcp_servers.my-fs.tool_timeout_sec=30",
			'mcp_servers.my-fs.default_tools_approval_mode="approve"',
			'mcp_servers.web.url="https://mcp.example/mcp"',
			'mcp_servers.web.env_http_headers={ "Authorization" = "PI_MCP_WEB_H0" }',
			'mcp_servers.web.default_tools_approval_mode="approve"',
		]);
		expect(args.join(" ")).not.toContain("secret");
		expect(env.PI_MCP_WEB_H0).toBe("Bearer secret");
	});
	it("cancels only its process tree and permits the next turn after close", async () => {
		const { driver, child, sink } = setup();
		const done = driver.sendPrompt("wait", undefined, sink);
		const stop = driver.abort();
		child.emit("close", null);
		await stop;
		await done;
		expect(killMock).toHaveBeenCalledWith(123);
		expect(sink.onTurnComplete).not.toHaveBeenCalled();
		expect(sink.onError).not.toHaveBeenCalled();
		await driver.dispose();
		await expect(driver.sendPrompt("later", undefined, sink)).rejects.toThrow("disposed");
	});
});

describe("Codex 模型列表", () => {
	// listModels 会读真实的 ~/.codex 与 ~/.pi/agent：两个根都必须指到临时目录，避免读到宿主机配置。
	let codexHome: string;
	let agentDir: string;
	let prevCodexHome: string | undefined;

	beforeEach(() => {
		codexHome = mkdtempSync(join(tmpdir(), "pi-codex-home-"));
		agentDir = mkdtempSync(join(tmpdir(), "pi-codex-agent-"));
		prevCodexHome = process.env.CODEX_HOME;
		process.env.CODEX_HOME = codexHome;
	});

	afterEach(() => {
		if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = prevCodexHome;
		for (const dir of [codexHome, agentDir]) rmSync(dir, { recursive: true, force: true });
	});

	const writeCodexModels = (file: string, models: unknown[]) =>
		writeFileSync(join(codexHome, file), JSON.stringify({ models }), "utf8");
	const writeAgentModels = (providers: unknown) =>
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers }), "utf8");

	it("读取新版 models.json 的 slug / display_name", async () => {
		writeCodexModels("models.json", [
			{ slug: "gpt-5-codex", display_name: "GPT-5 Codex" },
			{ slug: "gpt-5-codex", display_name: "重复项" },
			{ display_name: "没有 slug" },
		]);
		const driver = new CodexDriver(process.cwd(), { agentDir });
		await expect(driver.listModels()).resolves.toEqual([
			{ id: "default", name: "Codex config default" },
			{ id: "gpt-5-codex", name: "GPT-5 Codex" },
		]);
	});

	it("models.json 缺失时回落到旧版 models_cache.json", async () => {
		writeCodexModels("models_cache.json", [{ slug: "o3", display_name: "o3" }]);
		const driver = new CodexDriver(process.cwd(), { agentDir });
		await expect(driver.listModels()).resolves.toEqual([
			{ id: "default", name: "Codex config default" },
			{ id: "o3", name: "o3" },
		]);
	});

	it("并入 webui 自定义 provider 的 responses 模型并保留 provider 前缀", async () => {
		writeAgentModels({
			"wbapi-oi": {
				api: "openai-responses",
				models: [{ id: "cn:fast-model", name: "快速模型" }],
			},
			"wbapi-ant": {
				api: "anthropic-messages",
				models: [{ id: "cn:fast-model", name: "Anthropic 侧同名模型" }],
			},
			"wbapi-chat": {
				api: "openai-completions",
				models: [{ id: "cn:chat-only", name: "仅 chat" }],
			},
		});
		const driver = new CodexDriver(process.cwd(), { agentDir });
		const rows = await driver.listModels();
		expect(rows).toEqual([
			{ id: "default", name: "Codex config default" },
			{ id: "wbapi-oi/cn:fast-model", name: "快速模型" },
		]);
		// ACP 驱动靠 `provider/model` 前缀识别自定义 provider；不能被裸 id 或同名模型顶掉。
		expect(rows.some((r) => r.id === "cn:fast-model")).toBe(false);
	});

	it("不列出 providerId 为 codex 的自定义条目（会被当成内置模型而 set_model 失败）", async () => {
		writeAgentModels({ codex: { api: "openai-responses", models: [{ id: "gpt-5-codex", name: "影子条目" }] } });
		const driver = new CodexDriver(process.cwd(), { agentDir });
		await expect(driver.listModels()).resolves.toEqual([{ id: "default", name: "Codex config default" }]);
	});

	it("两个来源都没有时只留 default", async () => {
		const driver = new CodexDriver(process.cwd(), { agentDir });
		await expect(driver.listModels()).resolves.toEqual([{ id: "default", name: "Codex config default" }]);
	});
});
