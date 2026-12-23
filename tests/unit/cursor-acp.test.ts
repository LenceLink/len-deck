import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, findNativeCliMock, runProcessMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	findNativeCliMock: vi.fn(),
	runProcessMock: vi.fn(),
}));
vi.mock("../../server/spawn-child.js", () => ({ spawnChildPiped: spawnMock, spawnChild: spawnMock }));
vi.mock("../../server/native-cli-discovery.js", () => ({ findNativeCliExecutable: findNativeCliMock }));
vi.mock("../../server/global-loader.js", () => ({ probeGlobalPackage: vi.fn().mockReturnValue({ installed: false }) }));
vi.mock("../../server/run-process.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/run-process.js")>();
	return { ...actual, runProcess: runProcessMock };
});

import { DEFAULT_ENGINE_IDLE_TIMEOUT_MIN, setEngineIdleTimeoutMin } from "../../server/domains/engine-idle-timeout.js";
import {
	CursorAcpDriver,
	parseCursorCliModelsOutput,
	probeCursorAcp,
} from "../../server/universal/drivers/cursor-acp.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

/** 假子进程：解析驱动写入 stdin 的 JSON-RPC，并把回调返回值写回 stdout。 */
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
		resolvePrompt: undefined as undefined | (() => void),
		emitJson(payload: Record<string, unknown>) {
			child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
		},
		emitUpdate(update: Record<string, unknown>, sessionId = "sess-cursor") {
			child.emitJson({ method: "session/update", params: { sessionId, update } });
		},
		/** 等待驱动把某条请求的结果/错误写回 stdin。 */
		async waitForResponse(id: string) {
			await vi.waitFor(() => {
				const found = child.messages.find((message) => message.id === id && message.method === undefined);
				if (!found) throw new Error(`response ${id} 尚未写回`);
			});
			return child.messages.find((message) => message.id === id && message.method === undefined);
		},
	});
	child.stdin.on("data", (chunk) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			child.messages.push(message);
			if (!onMessage) continue;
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
	});
	return child;
}

function makeSink(overrides: Partial<AgentEventSink> = {}): AgentEventSink {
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
	} as unknown as AgentEventSink;
}

let workspace = "";

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "pi-cursor-ws-"));
	spawnMock.mockReset();
	findNativeCliMock.mockReset().mockReturnValue(process.execPath);
	runProcessMock.mockReset().mockResolvedValue({ code: 1, stdout: "", stderr: "", timedOut: false, aborted: false });
	setEngineIdleTimeoutMin(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
});

afterEach(() => {
	setEngineIdleTimeoutMin(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
	rmSync(workspace, { recursive: true, force: true });
});

describe("Cursor ACP 驱动身份与启动", () => {
	it("声明 cursor-acp 身份与能力", () => {
		const driver = new CursorAcpDriver(workspace);
		expect(driver.id).toBe("cursor-acp");
		expect(driver.name).toBe("Cursor (ACP)");
		expect(driver.capabilities).toMatchObject({
			supportsTreeFork: false,
			supportsHistoryEdit: false,
			supportsToolPromptOverride: false,
			supportsModelSwitch: true,
			supportsThinkingLevels: true,
			supportsAskUser: true,
			nativeAskUser: true,
			supportsSubagents: true,
			mcpTransport: "http",
			systemPromptChannel: "turn-prefix",
			steerAsQueue: true,
		});
		expect(driver.getDefaultThinkingLevel()).toBe("medium");
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "medium", "high", "xhigh"]);
		expect(driver.currentPermissionMode()).toBe("autoPick");
		expect(driver.permissionModeOptions()).toEqual(["autoPick", "agent", "plan", "ask"]);
	});

	it("resolveLaunch 追加 acp 与 extraArgs，并在 agent 缺失时回退 cursor-agent", () => {
		findNativeCliMock.mockImplementation((cmd: string) => (cmd === "agent" ? process.execPath : undefined));
		const driver = new CursorAcpDriver(workspace, { extraArgs: ["--foo", "bar"] });
		expect((driver as any).resolveLaunch(workspace)).toEqual({
			file: process.execPath,
			args: ["acp", "--foo", "bar"],
		});

		findNativeCliMock
			.mockReset()
			.mockImplementation((cmd: string) => (cmd === "cursor-agent" ? process.execPath : undefined));
		expect((driver as any).resolveLaunch(workspace)).toEqual({
			file: process.execPath,
			args: ["acp", "--foo", "bar"],
		});
		expect(findNativeCliMock.mock.calls.map((call) => call[0])).toEqual(["agent", "cursor-agent"]);
	});

	it("probeCursorAcp 复用统一 CLI 版本探测（透传 executablePath 与缺失安装提示）", async () => {
		findNativeCliMock.mockReset().mockReturnValue(undefined);
		const missing = await probeCursorAcp();
		expect(missing.available).toBe(false);
		expect(missing.error).toContain("curl https://cursor.com/install");

		const cli = join(workspace, "fake-cursor-cli.js");
		writeFileSync(cli, "// fake cursor cli\n");
		runProcessMock.mockResolvedValueOnce({
			code: 0,
			stdout: "0.45.0\n",
			stderr: "",
			timedOut: false,
			aborted: false,
		});
		expect(await probeCursorAcp(cli)).toEqual({ available: true, version: "0.45.0" });
		expect(runProcessMock.mock.calls.at(-1)?.[0]).toMatchObject({
			args: expect.arrayContaining(["--version"]),
			timeoutMs: 15000,
		});
	});
});

describe("Cursor CLI 模型输出解析", () => {
	it("覆盖 id - Name、Name (id)、裸 id、ANSI 清理、尾标签/前缀清理、过滤与去重", () => {
		const stdout = [
			"\u001b[1mAvailable models:\u001b[0m",
			"\u001b[36mModel ID\u001b[0m",
			"──────",
			"Tip: use arrow keys",
			"Use /model to switch",
			"Select a model",
			"Loading models...",
			"Not logged in. Run agent login",
			"Error: unauthorized",
			"* cursor-fast - Cursor Fast",
			"- cursor-pro - Cursor Pro (current)",
			"• cursor-max - Cursor Max (default)",
			"1. cursor-bare",
			"Cursor Named (cursor-paren)",
			"Weird (with space)",
			"cursor-dup - Duplicate",
			"cursor-pro - Duplicate (active)",
			"cursor-bare",
		].join("\n");
		expect(parseCursorCliModelsOutput(stdout)).toEqual([
			{ id: "cursor-fast", name: "Cursor Fast", provider: "cursor-acp" },
			{ id: "cursor-pro", name: "Cursor Pro", provider: "cursor-acp" },
			{ id: "cursor-max", name: "Cursor Max", provider: "cursor-acp" },
			{ id: "cursor-bare", name: "cursor-bare", provider: "cursor-acp" },
			{ id: "cursor-paren", name: "Cursor Named", provider: "cursor-acp" },
			{ id: "cursor-dup", name: "Duplicate", provider: "cursor-acp" },
		]);
	});

	it("空输入与纯噪声输出返回空列表", () => {
		expect(parseCursorCliModelsOutput("")).toEqual([]);
		expect(parseCursorCliModelsOutput("\nMODEL\n---\nTip: none\nauthentication required\n")).toEqual([]);
	});
});

describe("Cursor ACP 模型列表", () => {
	it("listModels 合并 auto + CLI 模型 + 会话模型并去重", async () => {
		findNativeCliMock.mockImplementation((cmd: string) => (cmd === "agent" ? process.execPath : undefined));
		runProcessMock.mockResolvedValueOnce({
			code: 0,
			stdout: ["auto - Auto Duplicate", "cursor-fast - Fast (current)", "cursor-shared - Shared CLI"].join("\n"),
			stderr: "",
			timedOut: false,
			aborted: false,
		});
		const driver = new CursorAcpDriver(workspace);
		expect(await driver.listModels()).toEqual([
			{ id: "auto", name: "Cursor Auto", provider: "cursor-acp" },
			{ id: "cursor-fast", name: "Fast", provider: "cursor-acp" },
			{ id: "cursor-shared", name: "Shared CLI", provider: "cursor-acp" },
		]);
		expect(runProcessMock).toHaveBeenCalledTimes(1);
		expect(runProcessMock.mock.calls[0][0]).toMatchObject({
			cmd: process.execPath,
			args: ["models"],
			cwd: workspace,
			timeoutMs: 5000,
		});

		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-models",
					models: {
						availableModels: [
							{ modelId: "cursor-session", name: "Session Model" },
							{ modelId: "cursor-shared", name: "Session Dup" },
							"cursor-fast",
						],
					},
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		await driver.sendPrompt("hi", undefined, makeSink());
		expect(await driver.listModels()).toEqual([
			{ id: "auto", name: "Cursor Auto", provider: "cursor-acp" },
			{ id: "cursor-fast", name: "Fast", provider: "cursor-acp" },
			{ id: "cursor-shared", name: "Shared CLI", provider: "cursor-acp" },
			{ id: "cursor-session", name: "Session Model", provider: "cursor-acp" },
		]);
		// 已有 CLI 缓存时不再拉起子进程
		expect(runProcessMock).toHaveBeenCalledTimes(1);
		await driver.dispose();
	});

	it("listModels 在 CLI 失败、超时、抛错或缺失时静默降级为默认模型", async () => {
		const driver = new CursorAcpDriver(workspace);
		runProcessMock.mockResolvedValueOnce({
			code: 1,
			stdout: "Should Ignore (ignored)\n",
			stderr: "not logged in",
			timedOut: false,
			aborted: false,
		});
		expect(await driver.listModels()).toEqual([{ id: "auto", name: "Cursor Auto", provider: "cursor-acp" }]);

		// 超时即使带输出也不更新缓存
		runProcessMock.mockResolvedValueOnce({
			code: 0,
			stdout: "Late (late-model)\n",
			stderr: "",
			timedOut: true,
			aborted: false,
		});
		expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["auto"]);

		runProcessMock.mockRejectedValueOnce(new Error("spawn failed"));
		expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["auto"]);

		findNativeCliMock.mockReturnValue(undefined);
		expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["auto"]);
	});

	it("30s 失败负缓存内不重试，forceRefresh 可强制刷新，TTL 过期后恢复自动重试", async () => {
		let now = 1_000_000;
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			findNativeCliMock.mockImplementation((cmd: string) => (cmd === "agent" ? process.execPath : undefined));
			runProcessMock.mockResolvedValueOnce({
				code: 1,
				stdout: "",
				stderr: "not logged in",
				timedOut: false,
				aborted: false,
			});
			const driver = new CursorAcpDriver(workspace);
			expect(await driver.listModels()).toEqual([{ id: "auto", name: "Cursor Auto", provider: "cursor-acp" }]);
			expect(runProcessMock).toHaveBeenCalledTimes(1);

			now += 29_999;
			expect(await driver.listModels()).toEqual([{ id: "auto", name: "Cursor Auto", provider: "cursor-acp" }]);
			expect(runProcessMock).toHaveBeenCalledTimes(1);

			runProcessMock.mockResolvedValueOnce({
				code: 0,
				stdout: "cursor-a - A\n",
				stderr: "",
				timedOut: false,
				aborted: false,
			});
			expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["auto", "cursor-a"]);
			expect(runProcessMock).toHaveBeenCalledTimes(2);

			runProcessMock.mockResolvedValueOnce({
				code: 1,
				stdout: "",
				stderr: "not logged in",
				timedOut: false,
				aborted: false,
			});
			const driver2 = new CursorAcpDriver(workspace);
			expect(await driver2.listModels()).toEqual([{ id: "auto", name: "Cursor Auto", provider: "cursor-acp" }]);
			expect(runProcessMock).toHaveBeenCalledTimes(3);

			now += 30_000;
			runProcessMock.mockResolvedValueOnce({
				code: 0,
				stdout: "cursor-b - B\n",
				stderr: "",
				timedOut: false,
				aborted: false,
			});
			expect((await driver2.listModels()).map((model) => model.id)).toEqual(["auto", "cursor-b"]);
			expect(runProcessMock).toHaveBeenCalledTimes(4);
		} finally {
			nowSpy.mockRestore();
		}
	});
});

describe("Cursor ACP 会话配置与动态档位", () => {
	it("autoPick 按引擎声明模式映射为 agent / default / 首项", () => {
		const driver = new CursorAcpDriver(workspace);
		expect((driver as any).engineModeFor("autoPick")).toBe("agent");
		(driver as any).mergeDeclaredModes(["default", "plan"], true);
		expect((driver as any).engineModeFor("autoPick")).toBe("default");
		(driver as any).mergeDeclaredModes(["ask", "plan"], true);
		expect((driver as any).engineModeFor("autoPick")).toBe("ask");
		(driver as any).mergeDeclaredModes(["agent", "plan"], true);
		expect((driver as any).engineModeFor("autoPick")).toBe("agent");
		expect((driver as any).engineModeFor("plan")).toBe("plan");
	});

	it("configureSession 下发 model/mode/reasoning_effort，autoPick 映射为 default", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-config",
					modes: { availableModes: ["default", "plan"] },
					configOptions: [
						{
							id: "reasoning_effort",
							category: "thought_level",
							options: [{ value: "none" }, { value: "low" }, { value: "medium" }, { value: "high" }],
						},
					],
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new CursorAcpDriver(workspace);
		expect(driver.permissionModeOptions()).toEqual(["autoPick", "agent", "plan", "ask"]);
		await driver.setModel("cursor-acp/cursor-pro");
		driver.setThinkingLevel("high");
		await driver.sendPrompt("hi", undefined, makeSink());
		expect(driver.permissionModeOptions()).toEqual(["autoPick", "default", "plan"]);

		expect(
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "model")?.params,
		).toEqual({
			sessionId: "sess-config",
			configId: "model",
			value: "cursor-pro",
		});
		// set_config_option("model") 已成功时不冗余调用 session/set_model
		expect(child.messages.find((m) => m.method === "session/set_model")).toBeUndefined();
		expect(child.messages.find((m) => m.method === "session/set_mode")?.params).toEqual({
			sessionId: "sess-config",
			modeId: "default",
		});
		expect(
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "reasoning_effort")
				?.params,
		).toEqual({
			sessionId: "sess-config",
			configId: "reasoning_effort",
			value: "high",
		});
		await driver.dispose();
	});

	it("onCustomUpdate 同步 config_option_update / current_mode_update，动态学习 reasoning_effort 并归一化 none->off", async () => {
		let pendingId = "";
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-update" };
			if (msg.method === "session/prompt") {
				pendingId = msg.id;
				c.emitUpdate(
					{
						sessionUpdate: "config_option_update",
						configOptions: [
							{ id: "model", currentValue: "cursor-x", options: [{ value: "cursor-x", name: "Cursor X" }] },
							{ id: "mode", options: [{ value: "plan" }, { value: "ask" }] },
							{
								id: "reasoning_effort",
								category: "thought_level",
								options: [{ value: "none" }, { value: "low" }, { value: "high" }, { value: "max" }],
							},
						],
					},
					"sess-update",
				);
				c.emitUpdate({ sessionUpdate: "current_mode_update", mode: "ask" }, "sess-update");
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new CursorAcpDriver(workspace);
		driver.setPermissionMode("plan");
		const done = driver.sendPrompt("hi", undefined, makeSink());
		await vi.waitFor(() => expect(pendingId).not.toBe(""));
		await vi.waitFor(() => expect(driver.currentPermissionMode()).toBe("ask"));

		expect(driver.permissionModeOptions()).toEqual(["autoPick", "plan", "ask"]);
		expect((await driver.listModels()).map((model) => model.id)).toEqual(["auto", "cursor-x"]);
		// currentValue 应已同步到 driver 当前模型，无参查询与显式查 cursor-x 均命中动态思考档位
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "high", "max"]);
		expect(driver.getSupportedThinkingLevels("cursor-x")).toEqual(["off", "low", "high", "max"]);

		child.resolvePrompt?.();
		await done;
		// 空闲保活态即时下发思考档位：off 映射为引擎原值 none
		driver.setThinkingLevel("off");
		await vi.waitFor(() => {
			const req = child.messages.find(
				(m) =>
					m.method === "session/set_config_option" &&
					m.params.configId === "reasoning_effort" &&
					m.params.value === "none",
			);
			expect(req?.params).toEqual({ sessionId: "sess-update", configId: "reasoning_effort", value: "none" });
		});
		await driver.dispose();
	});

	it("空闲保活态即时下发权限模式/模型/思考档位，setModel 在 config option 不支持时回退 session/set_model", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-idle",
					modes: { availableModes: ["agent", "default", "plan"] },
					configOptions: [
						{
							id: "reasoning_effort",
							category: "thought_level",
							options: [{ value: "none" }, { value: "low" }, { value: "medium" }, { value: "high" }],
						},
					],
				};
			}
			if (msg.method === "session/set_config_option" && msg.params.configId === "model") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new CursorAcpDriver(workspace);
		expect(driver.hasLiveProcess()).toBe(false);
		await driver.sendPrompt("hi", undefined, makeSink());
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(driver.hasLiveProcess()).toBe(true);
		// 初始 autoPick 映射为 agent
		expect(child.messages.find((m) => m.method === "session/set_mode")?.params).toEqual({
			sessionId: "sess-idle",
			modeId: "agent",
		});

		// 空闲保活态即时下发权限模式
		driver.setPermissionMode("plan");
		await vi.waitFor(() => {
			const req = child.messages.find((m) => m.method === "session/set_mode" && m.params.modeId === "plan");
			expect(req?.params).toEqual({ sessionId: "sess-idle", modeId: "plan" });
		});
		const beforeAutoPickCount = child.messages.filter(
			(m) => m.method === "session/set_mode" && m.params.modeId === "agent",
		).length;
		driver.setPermissionMode("autoPick");
		await vi.waitFor(() => {
			const reqs = child.messages.filter((m) => m.method === "session/set_mode" && m.params.modeId === "agent");
			expect(reqs.length).toBe(beforeAutoPickCount + 1);
			expect(reqs[reqs.length - 1]?.params).toEqual({ sessionId: "sess-idle", modeId: "agent" });
		});

		// 空闲保活态即时下发模型：config option 不支持时回退 session/set_model
		await driver.setModel("cursor-acp/cursor-pro");
		expect(
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "model")?.params,
		).toEqual({
			sessionId: "sess-idle",
			configId: "model",
			value: "cursor-pro",
		});
		await vi.waitFor(() => {
			expect(child.messages.find((m) => m.method === "session/set_model")?.params).toEqual({
				sessionId: "sess-idle",
				modelId: "cursor-pro",
			});
		});

		// 空闲保活态即时下发思考档位：off -> none
		driver.setThinkingLevel("off");
		await vi.waitFor(() => {
			const req = child.messages.find(
				(m) =>
					m.method === "session/set_config_option" &&
					m.params.configId === "reasoning_effort" &&
					m.params.value === "none",
			);
			expect(req?.params).toEqual({ sessionId: "sess-idle", configId: "reasoning_effort", value: "none" });
		});
		await driver.dispose();
	});

	it("dispose 发送 session/close 并吞并失败安全退出", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-dispose" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			if (msg.method === "session/close") return { __rpcError: { code: -32601, message: "close unsupported" } };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new CursorAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, makeSink());
		expect(driver.hasLiveProcess()).toBe(true);
		await expect(driver.dispose()).resolves.toBeUndefined();
		expect(child.messages.find((m) => m.method === "session/close")?.params).toEqual({ sessionId: "sess-dispose" });
		expect(driver.hasLiveProcess()).toBe(false);
	});

	it("parseCursorCliModelsOutput 正确处理复杂 ANSI、斜杠/冒号/model-* ID 与 1) 列表前缀", () => {
		const out = [
			"\u001b]0;Cursor Models\u0007\u001b[?25hAvailable models:",
			"Model ID | Description",
			"1) \u001b[38:5:208manthropic/claude-4.5-sonnet\u001b[0m - Claude 4.5 Sonnet (current)",
			"2) model-4o - Model 4o",
			"3) models/gemini-2.5:high",
		].join("\n");
		expect(parseCursorCliModelsOutput(out)).toEqual([
			{ id: "anthropic/claude-4.5-sonnet", name: "Claude 4.5 Sonnet", provider: "cursor-acp" },
			{ id: "model-4o", name: "Model 4o", provider: "cursor-acp" },
			{ id: "models/gemini-2.5:high", name: "models/gemini-2.5:high", provider: "cursor-acp" },
		]);
	});

	it("configureSession 在可选配置 RPC 报错时降级不中断整轮对话", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-degrade" };
			if (msg.method === "session/set_config_option") {
				return { __rpcError: { code: -32000, message: "temporary error" } };
			}
			if (msg.method === "session/set_model") {
				return { __rpcError: { code: -32000, message: "set_model unavailable" } };
			}
			if (msg.method === "session/set_mode") {
				return { __rpcError: { code: -32000, message: "set_mode unavailable" } };
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new CursorAcpDriver(workspace);
		await driver.setModel("gpt-5.2-codex");
		driver.setThinkingLevel("high");
		const sink = makeSink();
		await driver.sendPrompt("hello", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(sink.onTurnComplete).toHaveBeenCalledTimes(1);
		await driver.dispose();
	});
});
