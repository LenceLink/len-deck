import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

import { AcpConnection } from "../../server/universal/acp/connection.js";
import { DEFAULT_ENGINE_IDLE_TIMEOUT_MIN, setEngineIdleTimeoutMin } from "../../server/domains/engine-idle-timeout.js";
import { QoderAcpDriver, parseQoderCliModelsOutput, probeQoderAcp } from "../../server/universal/drivers/qoder-acp.js";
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
		emitUpdate(update: Record<string, unknown>, sessionId = "sess-qoder") {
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
	workspace = mkdtempSync(join(tmpdir(), "pi-qoder-ws-"));
	spawnMock.mockReset();
	findNativeCliMock.mockReset().mockReturnValue(process.execPath);
	runProcessMock.mockReset().mockResolvedValue({ code: 1, stdout: "", stderr: "", timedOut: false, aborted: false });
	setEngineIdleTimeoutMin(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
});

afterEach(() => {
	setEngineIdleTimeoutMin(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
	rmSync(workspace, { recursive: true, force: true });
});

describe("Qoder ACP 驱动身份与启动", () => {
	it("声明 qoder-acp 身份与能力", () => {
		const driver = new QoderAcpDriver(workspace);
		expect(driver.id).toBe("qoder-acp");
		expect(driver.name).toBe("Qoder (ACP)");
		expect(driver.capabilities).toMatchObject({
			supportsTreeFork: true,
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
	});

	it("resolveLaunch 追加 --acp 与 extraArgs，并在 qodercli 缺失时回退 qoder", async () => {
		findNativeCliMock.mockImplementation((cmd: string) => (cmd === "qodercli" ? process.execPath : undefined));
		const driver = new QoderAcpDriver(workspace, { extraArgs: ["--foo", "bar"] });
		expect((driver as any).resolveLaunch(workspace)).toEqual({
			file: process.execPath,
			args: ["--acp", "--foo", "bar"],
		});

		findNativeCliMock.mockReset().mockImplementation((cmd: string) => (cmd === "qoder" ? process.execPath : undefined));
		expect((driver as any).resolveLaunch(workspace)).toEqual({
			file: process.execPath,
			args: ["--acp", "--foo", "bar"],
		});
		expect(findNativeCliMock.mock.calls.map((call) => call[0])).toEqual(["qodercli", "qoder"]);
	});

	it("probeQoderAcp 复用统一 CLI 版本探测（缺失时返回安装命令提示）", async () => {
		findNativeCliMock.mockReset().mockReturnValue(undefined);
		const result = await probeQoderAcp();
		expect(result.available).toBe(false);
		expect(result.error).toContain("@qoder-ai/qodercli");
	});
});

describe("Qoder ACP 会话初始化与鉴权重试", () => {
	it("session/new 返回 -32000 auth 时自动 authenticate 并重试成功", async () => {
		let newCalls = 0;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, authMethods: [{ id: "qoder-login", name: "Qoder Login" }] };
			}
			if (msg.method === "authenticate") return {};
			if (msg.method === "session/new") {
				newCalls++;
				if (newCalls === 1) {
					return { __rpcError: { code: -32000, message: "Authentication required" } };
				}
				return { sessionId: "sess-auth" };
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, sink);

		expect(sink.onError).not.toHaveBeenCalled();
		const auth = child.messages.find((m) => m.method === "authenticate");
		expect(auth?.params).toEqual({ methodId: "qoder-login" });
		expect(newCalls).toBe(2);
		// authenticate 必须发生在重试的 session/new 之前
		const authIndex = child.messages.findIndex((m) => m.method === "authenticate");
		const retryIndex = child.messages.findIndex(
			(m) => m.method === "session/new" && m.id > child.messages[authIndex].id,
		);
		expect(authIndex).toBeGreaterThan(-1);
		expect(retryIndex).toBeGreaterThan(authIndex);
	});

	it("authMethods 为空时明确报错且不调用 authenticate", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, authMethods: [] };
			if (msg.method === "session/new") {
				return { __rpcError: { code: -32000, message: "Authentication required" } };
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, sink);

		expect(sink.onError).toHaveBeenCalled();
		expect(String((sink.onError as any).mock.calls[0][0].message)).toContain("Authentication required");
		expect(child.messages.some((m) => m.method === "authenticate")).toBe(false);
	});

	it("onSessionInitialized 动态提取模型与模式，configureSession 下发 model/mode/thought_level", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-init",
					models: { availableModels: [{ modelId: "qoder-pro", name: "Qoder Pro" }] },
					modes: { availableModes: ["default", "acceptEdits", "bypassPermissions"] },
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.setModel("qoder-acp/qoder-pro");
		driver.setThinkingLevel("high");
		driver.setPermissionMode("default");
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();

		expect(await driver.listModels()).toEqual([
			{ id: "default", name: "Qoder default", provider: "qoder-acp" },
			{ id: "qoder-pro", name: "Qoder Pro", provider: "qoder-acp" },
		]);
		expect(driver.permissionModeOptions()).toEqual(["autoPick", "default", "acceptEdits", "bypassPermissions"]);

		expect(
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "model")?.params,
		).toEqual({
			sessionId: "sess-init",
			configId: "model",
			value: "qoder-pro",
		});
		expect(child.messages.find((m) => m.method === "session/set_model")?.params).toEqual({
			sessionId: "sess-init",
			modelId: "qoder-pro",
		});
		expect(child.messages.find((m) => m.method === "session/set_mode")?.params).toEqual({
			sessionId: "sess-init",
			modeId: "default",
		});
		expect(
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "reasoning_effort")
				?.params,
		).toEqual({
			sessionId: "sess-init",
			configId: "reasoning_effort",
			value: "high",
		});
	});
});

describe("Qoder ACP 权限模式", () => {
	it("autoPick 优先选 allow_once（禁选 allow_always），无允许项时返回 cancelled", async () => {
		let pendingId = "";
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-auto" };
			if (msg.method === "session/prompt") {
				pendingId = msg.id;
				c.emitJson({
					id: "perm-auto",
					method: "session/request_permission",
					params: {
						sessionId: "sess-auto",
						toolCall: { toolCallId: "t1", title: "bash", rawInput: { command: "ls" } },
						options: [
							{ optionId: "allow-always-1", kind: "allow_always", name: "Allow always" },
							{ optionId: "deny-1", kind: "reject_once", name: "Reject" },
							{ optionId: "allow-2", kind: "allow_once", name: "Allow once" },
						],
					},
				});
				c.emitJson({
					id: "perm-deny-only",
					method: "session/request_permission",
					params: {
						sessionId: "sess-auto",
						toolCall: { toolCallId: "t2", title: "bash", rawInput: { command: "rm" } },
						options: [{ optionId: "deny-1", kind: "reject_once", name: "Reject" }],
					},
				});
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink({ supportsApproval: true, onApprovalRequest: vi.fn() } as any);
		const driver = new QoderAcpDriver(workspace);
		const otherDriver = new QoderAcpDriver(workspace);
		otherDriver.setPermissionMode("default");
		// 并发实例隔离：otherDriver 切模式不得影响 driver 的 autoPick
		expect(driver.currentPermissionMode()).toBe("autoPick");
		const done = driver.sendPrompt("hi", undefined, sink);
		await vi.waitFor(() => expect(pendingId).not.toBe(""));

		const response = await child.waitForResponse("perm-auto");
		expect(response.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-2" } });
		const denyOnlyResp = await child.waitForResponse("perm-deny-only");
		expect(denyOnlyResp.result).toEqual({ outcome: { outcome: "cancelled" } });
		expect(sink.onApprovalRequest).not.toHaveBeenCalled();
		child.resolvePrompt?.();
		await done;
	});

	it("非 autoPick 走基类审批回调", async () => {
		let approvalId = "";
		let pendingId = "";
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-approval" };
			if (msg.method === "session/prompt") {
				pendingId = msg.id;
				c.emitJson({
					id: "perm-manual",
					method: "session/request_permission",
					params: {
						sessionId: "sess-approval",
						toolCall: { toolCallId: "t1", title: "bash", rawInput: { command: "rm -rf tmp" } },
						options: [
							{ optionId: "deny-1", kind: "reject_once", name: "Reject" },
							{ optionId: "allow-2", kind: "allow_once", name: "Allow once" },
						],
					},
				});
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink({
			supportsApproval: true,
			onApprovalRequest: vi.fn((reqId: string) => {
				approvalId = reqId;
			}),
		} as any);
		const driver = new QoderAcpDriver(workspace);
		driver.setPermissionMode("default");
		const done = driver.sendPrompt("hi", undefined, sink);
		await vi.waitFor(() => expect(approvalId).not.toBe(""));
		expect(await driver.respondApproval(approvalId, "approve")).toBe(true);
		const response = await child.waitForResponse("perm-manual");
		expect(response.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-2" } });
		expect(pendingId).not.toBe("");
		child.resolvePrompt?.();
		await done;
	});
});

describe("Qoder ACP 文件 RPC 与路径边界", () => {
	it("支持 fs/read_text_file（CRLF/line/limit）与 fs/write_text_file，越界、symlink+.. 与非法参数返回 -32602", async () => {
		writeFileSync(join(workspace, "notes.txt"), "one\r\ntwo\r\nthree\r\nfour", "utf8");
		const outsideDir = mkdtempSync(join(tmpdir(), "pi-qoder-outside-"));
		const outsideFile = join(outsideDir, "secret.txt");
		writeFileSync(outsideFile, "secret", "utf8");
		// 构造 symlink + .. 组合：workspace/a -> workspace/real/nested，workspace/x -> outsideFile
		mkdirSync(join(workspace, "real", "nested"), { recursive: true });
		symlinkSync(join(workspace, "real", "nested"), join(workspace, "a"));
		symlinkSync(outsideFile, join(workspace, "x"));
		try {
			let pendingId = "";
			const child = makeFakeChild((msg, c) => {
				if (msg.method === "initialize") return { protocolVersion: 1 };
				if (msg.method === "session/new") return { sessionId: "sess-fs" };
				if (msg.method === "session/prompt") {
					pendingId = msg.id;
					c.emitJson({ id: "read-1", method: "fs/read_text_file", params: { path: "notes.txt", line: 2, limit: 2 } });
					c.emitJson({
						id: "write-1",
						method: "fs/write_text_file",
						params: { path: "sub/out.txt", content: "written" },
					});
					c.emitJson({ id: "escape-1", method: "fs/read_text_file", params: { path: "../outside.txt" } });
					c.emitJson({ id: "escape-2", method: "fs/write_text_file", params: { path: outsideFile, content: "x" } });
					c.emitJson({ id: "escape-symlink", method: "fs/read_text_file", params: { path: "x" } });
					c.emitJson({
						id: "symlink-dotdot",
						method: "fs/write_text_file",
						params: { path: "a/../x", content: "safe" },
					});
					c.emitJson({ id: "bad-line", method: "fs/read_text_file", params: { path: "notes.txt", line: 0 } });
					return new Promise((resolve) => {
						c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
					});
				}
				return {};
			});
			spawnMock.mockReturnValue({ child, stop: vi.fn() });
			const sink = makeSink();
			const driver = new QoderAcpDriver(workspace);
			const done = driver.sendPrompt("hi", undefined, sink);
			await vi.waitFor(() => expect(pendingId).not.toBe(""));

			expect((await child.waitForResponse("read-1")).result).toEqual({ content: "two\nthree" });
			expect((await child.waitForResponse("write-1")).result).toEqual({});
			expect(readFileSync(join(workspace, "sub", "out.txt"), "utf8")).toBe("written");
			expect((await child.waitForResponse("escape-1")).error).toMatchObject({ code: -32602 });
			expect((await child.waitForResponse("escape-2")).error).toMatchObject({ code: -32602 });
			expect((await child.waitForResponse("escape-symlink")).error).toMatchObject({ code: -32602 });
			// a/../x 按 OS 真实解析应落到 workspace/real/x，绝不能覆写 workspace/x 指向的区外 outsideFile
			expect((await child.waitForResponse("symlink-dotdot")).result).toEqual({});
			expect(readFileSync(join(workspace, "real", "x"), "utf8")).toBe("safe");
			expect(readFileSync(outsideFile, "utf8")).toBe("secret");
			expect((await child.waitForResponse("bad-line")).error).toMatchObject({ code: -32602 });
			child.resolvePrompt?.();
			await done;
		} finally {
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});
});

describe("Qoder ACP 问卷与流式更新", () => {
	it("elicitation/create 问卷回调与流式更新事件正确桥接", async () => {
		let pendingId = "";
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-stream" };
			if (msg.method === "session/prompt") {
				pendingId = msg.id;
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } }, "sess-stream");
				c.emitUpdate(
					{
						sessionUpdate: "tool_call",
						toolCallId: "tool-1",
						title: "bash",
						rawInput: { command: "ls" },
						status: "in_progress",
					},
					"sess-stream",
				);
				c.emitUpdate(
					{
						sessionUpdate: "plan",
						entries: [{ content: "step 1", status: "in_progress", priority: "high" }],
					},
					"sess-stream",
				);
				c.emitUpdate(
					{
						sessionUpdate: "available_commands_update",
						availableCommands: [{ name: "compact", description: "Compact context" }],
					},
					"sess-stream",
				);
				c.emitUpdate(
					{
						sessionUpdate: "config_option_update",
						configOptions: [
							{ id: "model", options: [{ value: "qoder-max", name: "Qoder Max" }] },
							{
								id: "mode",
								options: [
									{ value: "default", name: "Default" },
									{ value: "plan", name: "Plan" },
								],
							},
						],
					},
					"sess-stream",
				);
				c.emitUpdate({ sessionUpdate: "current_mode_update", mode: "plan" }, "sess-stream");
				c.emitJson({
					id: "el-1",
					method: "elicitation/create",
					params: {
						message: "Pick one",
						requestedSchema: {
							type: "object",
							properties: {
								q1: {
									type: "string",
									title: "Choose",
									oneOf: [
										{ const: "yes", title: "Yes" },
										{ const: "no", title: "No" },
									],
								},
							},
						},
					},
				});
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const onAskUserQuestions = vi.fn().mockResolvedValue([{ id: "q1", selected: ["Yes"], custom: "" }]);
		const onPlanUpdate = vi.fn();
		const sink = makeSink({ onAskUserQuestions, onPlanUpdate } as any);
		const driver = new QoderAcpDriver(workspace);
		const done = driver.sendPrompt("hi", undefined, sink);
		await vi.waitFor(() => expect(pendingId).not.toBe(""));

		const elicitation = await child.waitForResponse("el-1");
		expect(elicitation.result).toEqual({ action: "accept", content: { q1: "yes" } });
		expect(onAskUserQuestions).toHaveBeenCalledOnce();
		expect(sink.onTextDelta).toHaveBeenCalledWith("hello");
		expect(sink.onToolStart).toHaveBeenCalledWith("tool-1", "bash", { command: "ls" });
		expect(onPlanUpdate).toHaveBeenCalledWith([{ content: "step 1", status: "in_progress", priority: "high" }]);
		expect(driver.handlesNativeSlashCommand("/compact")).toBe(true);
		expect((await driver.listModels()).map((model) => model.id)).toEqual(["default", "qoder-max"]);
		expect(driver.permissionModeOptions()).toEqual(["autoPick", "default", "plan"]);

		child.resolvePrompt?.();
		await done;
		expect(sink.onError).not.toHaveBeenCalled();
	});
});

describe("Qoder ACP 思考档位与配置联动", () => {
	it("解析 reasoning_effort 动态档位、none<->off 映射并广播 onThinkingLevelsChanged", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-think",
					configOptions: [
						{
							id: "reasoning_effort",
							category: "thought_level",
							options: [
								{ value: "none", name: "None" },
								{ value: "low", name: "Low" },
								{ value: "medium", name: "Medium" },
								{ value: "high", name: "High" },
								{ value: "max", name: "Max" },
							],
						},
					],
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const onThinkingLevelsChanged = vi.fn();
		const sink = makeSink({ onThinkingLevelsChanged } as any);
		const driver = new QoderAcpDriver(workspace);
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "medium", "high", "xhigh"]);

		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(onThinkingLevelsChanged).toHaveBeenCalledWith(["off", "low", "medium", "high", "max"]);
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "medium", "high", "max"]);

		// 显式设置 off 后，空闲保活态即时下发应映射为引擎原值 none
		driver.setThinkingLevel("off");
		await vi.waitFor(() => {
			const req = child.messages.find(
				(m) => m.method === "session/set_config_option" && m.params.configId === "reasoning_effort",
			);
			expect(req?.params).toEqual({ sessionId: "sess-think", configId: "reasoning_effort", value: "none" });
		});
		await driver.dispose();
	});

	it("当前档位不在新动态列表中时对齐到最接近可用档位", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-align",
					configOptions: [
						{
							id: "reasoning_effort",
							options: [{ value: "none" }, { value: "low" }, { value: "high" }],
						},
					],
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, makeSink());
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "high"]);
		// 默认 medium 不在列表中：优先 medium 不可用，其次首个非 off 项 low
		expect((driver as any).thinkingLevel).toBe("low");
		await driver.dispose();
	});

	it("configureSession 下发模型时同步返回的 configOptions 动态档位", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-model-sync" };
			if (msg.method === "session/set_config_option" && msg.params.configId === "model") {
				return {
					configOptions: [
						{
							id: "reasoning_effort",
							category: "thought_level",
							options: [{ value: "none" }, { value: "low" }, { value: "medium" }, { value: "high" }, { value: "max" }],
						},
					],
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const onThinkingLevelsChanged = vi.fn();
		const sink = makeSink({ onThinkingLevelsChanged } as any);
		const driver = new QoderAcpDriver(workspace);
		await driver.setModel("qoder-acp/qoder-pro");
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(onThinkingLevelsChanged).toHaveBeenCalledWith(["off", "low", "medium", "high", "max"]);
		expect(driver.getSupportedThinkingLevels("qoder-pro")).toEqual(["off", "low", "medium", "high", "max"]);
		await driver.dispose();
	});
});

describe("Qoder ACP 常驻保活与空闲态即时下发", () => {
	it("keepAlivePersistent 复用进程、hasLiveProcess 准确，空闲态即时下发并 dispose 发送 session/close", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-keep",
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
		const driver = new QoderAcpDriver(workspace);
		expect(driver.hasLiveProcess()).toBe(false);

		await driver.sendPrompt("one", undefined, makeSink());
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(driver.hasLiveProcess()).toBe(true);

		await driver.sendPrompt("two", undefined, makeSink());
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(child.messages.filter((m) => m.method === "initialize")).toHaveLength(1);
		expect(child.messages.filter((m) => m.method === "session/prompt")).toHaveLength(2);

		// 空闲保活态即时下发权限模式
		driver.setPermissionMode("bypassPermissions");
		await vi.waitFor(() => {
			const req = child.messages.find(
				(m) => m.method === "session/set_mode" && m.params.modeId === "bypassPermissions",
			);
			expect(req?.params).toEqual({ sessionId: "sess-keep", modeId: "bypassPermissions" });
		});

		// 空闲保活态即时下发思考档位（off -> none）
		driver.setThinkingLevel("off");
		await vi.waitFor(() => {
			const req = child.messages.find(
				(m) =>
					m.method === "session/set_config_option" &&
					m.params.configId === "reasoning_effort" &&
					m.params.value === "none",
			);
			expect(req?.params).toEqual({ sessionId: "sess-keep", configId: "reasoning_effort", value: "none" });
		});

		// 空闲保活态即时下发模型
		await driver.setModel("qoder-acp/qoder-pro");
		expect(
			child.messages.find(
				(m) =>
					m.method === "session/set_config_option" && m.params.configId === "model" && m.params.value === "qoder-pro",
			)?.params,
		).toEqual({ sessionId: "sess-keep", configId: "model", value: "qoder-pro" });

		await driver.dispose();
		expect(child.messages.find((m) => m.method === "session/close")?.params).toEqual({ sessionId: "sess-keep" });
		expect(driver.hasLiveProcess()).toBe(false);
	});

	it("空闲保活态 setModel 返回 configOptions 时同步动态档位", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-model" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			if (msg.method === "session/set_config_option" && msg.params.configId === "model") {
				return {
					configOptions: [
						{
							id: "reasoning_effort",
							category: "thought_level",
							options: [{ value: "none" }, { value: "low" }, { value: "medium" }, { value: "high" }],
						},
					],
				};
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, makeSink());
		await driver.setModel("qoder-acp/qoder-pro");
		expect(driver.getSupportedThinkingLevels("qoder-pro")).toEqual(["off", "low", "medium", "high"]);
		// 其他模型未学到动态档位时回退默认列表
		expect(driver.getSupportedThinkingLevels("other-model")).toEqual(["off", "low", "medium", "high", "xhigh"]);
		await driver.dispose();
	});

	it("流式进行中 setModel 不即时下发，避免强切模型", async () => {
		let resolvePrompt: (() => void) | undefined;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-busy" };
			if (msg.method === "session/prompt") {
				return new Promise((resolve) => {
					resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		const done = driver.sendPrompt("hi", undefined, makeSink());
		await vi.waitFor(() => expect(resolvePrompt).toBeTypeOf("function"));
		await driver.setModel("qoder-acp/qoder-pro");
		driver.setThinkingLevel("high");
		expect(child.messages.some((m) => m.method === "session/set_config_option" && m.params.configId === "model")).toBe(
			false,
		);
		expect(
			child.messages.some((m) => m.method === "session/set_config_option" && m.params.configId === "reasoning_effort"),
		).toBe(false);
		expect((driver as any).thinkingLevel).toBe("high");
		resolvePrompt?.();
		await done;
		await driver.dispose();
	});
});

describe("Qoder ACP session/resume 与 fork", () => {
	it("preferSessionResume 优先走 session/resume 而不调用 session/load", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } } };
			}
			if (msg.method === "session/resume") return { sessionId: "sess-resume" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.resumeSession("sess-resume");
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "session/load")).toBe(false);
		expect(child.messages.find((m) => m.method === "session/resume")?.params).toMatchObject({
			sessionId: "sess-resume",
			cwd: workspace,
		});
		await driver.dispose();
	});

	it("session/resume 返回 -32601 时回退 session/load 且回放期间不输出正文", async () => {
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") {
				return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } };
			}
			if (msg.method === "session/resume") {
				return { __rpcError: { code: -32601, message: "Method not found" } };
			}
			if (msg.method === "session/load") {
				c.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } },
					"sess-fallback",
				);
				return { sessionId: "sess-fallback" };
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.resumeSession("sess-fallback");
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(child.messages.filter((m) => m.method === "session/resume")).toHaveLength(1);
		expect(child.messages.find((m) => m.method === "session/load")?.params).toMatchObject({
			sessionId: "sess-fallback",
		});
		expect(sink.onTextDelta).not.toHaveBeenCalledWith("replayed");
		expect(driver.getActiveSessionId()).toBe("sess-fallback");
		await driver.dispose();
	});

	it("forkSession 调用 session/fork，遇 -32000 auth 自动 authenticate 重试一次", async () => {
		let forkCalls = 0;
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") {
				return {
					protocolVersion: 1,
					agentCapabilities: { sessionCapabilities: { fork: {} } },
					authMethods: [{ id: "qoder-login" }],
				};
			}
			if (msg.method === "authenticate") return {};
			if (msg.method === "session/fork") {
				forkCalls++;
				if (forkCalls === 1) {
					return { __rpcError: { code: -32000, message: "Authentication required" } };
				}
				return { sessionId: "sess-forked" };
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		expect(await driver.forkSession("sess-origin")).toBe("sess-forked");
		expect(forkCalls).toBe(2);
		expect(child.messages.find((m) => m.method === "authenticate")?.params).toEqual({ methodId: "qoder-login" });
		expect(
			child.messages.filter((m) => m.method === "session/fork").every((m) => m.params.sessionId === "sess-origin"),
		).toBe(true);
	});
});

describe("Qoder ACP 模型列表与本地 Skills", () => {
	it("parseQoderCliModelsOutput 解析 Name (id) 与裸 id，跳过 MODEL 表头并按 id 去重", () => {
		const stdout = [
			"MODEL",
			"",
			"Auto (qoder-auto)",
			"  Custom Name (custom-model)  ",
			"plain-model",
			"Duplicate (custom-model)",
			"model",
		].join("\n");
		expect(parseQoderCliModelsOutput(stdout)).toEqual([
			{ id: "qoder-auto", name: "Auto", provider: "qoder-acp" },
			{ id: "custom-model", name: "Custom Name", provider: "qoder-acp" },
			{ id: "plain-model", name: "plain-model", provider: "qoder-acp" },
		]);
	});

	it("listModels 首次调用 --list-models 并缓存，forceRefresh 重新拉取", async () => {
		runProcessMock.mockResolvedValueOnce({
			code: 0,
			stdout: "MODEL\nAuto (qoder-auto)\nCustom (custom-model)\n",
			stderr: "",
			timedOut: false,
			aborted: false,
		});
		const driver = new QoderAcpDriver(workspace);
		const first = await driver.listModels();
		expect(first).toEqual([
			{ id: "default", name: "Qoder default", provider: "qoder-acp" },
			{ id: "qoder-auto", name: "Auto", provider: "qoder-acp" },
			{ id: "custom-model", name: "Custom", provider: "qoder-acp" },
		]);
		expect(runProcessMock).toHaveBeenCalledTimes(1);
		expect(runProcessMock.mock.calls[0][0]).toMatchObject({
			cmd: process.execPath,
			args: ["--list-models"],
			cwd: workspace,
			timeoutMs: 5000,
		});

		// 已缓存时不再拉起子进程
		await driver.listModels();
		expect(runProcessMock).toHaveBeenCalledTimes(1);

		runProcessMock.mockResolvedValueOnce({
			code: 0,
			stdout: "New (new-model)\n",
			stderr: "",
			timedOut: false,
			aborted: false,
		});
		const refreshed = await driver.listModels(true);
		expect(runProcessMock).toHaveBeenCalledTimes(2);
		expect(refreshed.map((model) => model.id)).toEqual(["default", "new-model"]);
	});

	it("listModels 并发调用共享 listModelsInFlight 去重", async () => {
		let resolveRun: ((value: any) => void) | undefined;
		runProcessMock.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRun = resolve;
				}),
		);
		const driver = new QoderAcpDriver(workspace);
		const first = driver.listModels();
		const second = driver.listModels();
		await vi.waitFor(() => expect(resolveRun).toBeTypeOf("function"));
		expect(runProcessMock).toHaveBeenCalledTimes(1);
		resolveRun?.({
			code: 0,
			stdout: "Model A (model-a)\n",
			stderr: "",
			timedOut: false,
			aborted: false,
		});
		const [r1, r2] = await Promise.all([first, second]);
		expect(runProcessMock).toHaveBeenCalledTimes(1);
		expect(r1.map((model) => model.id)).toEqual(["default", "model-a"]);
		expect(r2.map((model) => model.id)).toEqual(["default", "model-a"]);
	});

	it("listModels 失败、超时、抛错或 CLI 缺失时静默降级为默认模型", async () => {
		const driver = new QoderAcpDriver(workspace);
		runProcessMock.mockResolvedValueOnce({
			code: 1,
			stdout: "Should Ignore (ignored)\n",
			stderr: "not logged in",
			timedOut: false,
			aborted: false,
		});
		expect(await driver.listModels()).toEqual([{ id: "default", name: "Qoder default", provider: "qoder-acp" }]);

		// 超时即使带输出也不更新缓存
		runProcessMock.mockResolvedValueOnce({
			code: 0,
			stdout: "Late (late-model)\n",
			stderr: "",
			timedOut: true,
			aborted: false,
		});
		expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["default"]);

		runProcessMock.mockRejectedValueOnce(new Error("spawn failed"));
		expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["default"]);

		findNativeCliMock.mockReturnValue(undefined);
		expect((await driver.listModels(true)).map((model) => model.id)).toEqual(["default"]);
	});

	it("getSkills 发现工作区本地 skills", async () => {
		const skillDir = join(workspace, ".pi", "skills", "local-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: local-skill\ndescription: 本地技能说明\n---\n# body\n",
			"utf8",
		);
		const driver = new QoderAcpDriver(workspace, { agentDir: join(workspace, "agent") });
		const skills = await driver.getSkills();
		expect(skills).toContainEqual({
			name: "local-skill",
			description: "本地技能说明",
			filePath: join(skillDir, "SKILL.md"),
		});
	});
});

describe("ACP 基类与 Qoder 全量 Review 回归修复", () => {
	it("settleRequests 在服务端请求 handler 卡死时按超时返回，不永久挂起", async () => {
		const child = makeFakeChild();
		const spawned = { child: child as any, stop: vi.fn(async () => true) };
		const connection = new AcpConnection(
			child as any,
			spawned as any,
			"Test ACP",
			() => {},
			() => new Promise(() => {}),
		);
		child.emitJson({ id: "stuck-1", method: "fs/read_text_file", params: { path: "x" } });
		await vi.waitFor(() => expect((connection as any).requests.size).toBe(1));
		const startedAt = Date.now();
		await connection.settleRequests(50);
		expect(Date.now() - startedAt).toBeLessThan(1000);
		await connection.stop();
	});

	it("sendPrompt 启动阶段同步互斥，重入立即抛错", async () => {
		let releaseLaunch: (() => void) | undefined;
		const driver = new QoderAcpDriver(workspace);
		const originalResolve = (driver as any).resolveLaunch.bind(driver);
		(driver as any).resolveLaunchAsync = () =>
			new Promise((resolve) => {
				releaseLaunch = () => resolve(originalResolve(workspace));
			});
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-mutex" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const first = driver.sendPrompt("hi", undefined, makeSink());
		await vi.waitFor(() => expect(releaseLaunch).toBeTypeOf("function"));
		expect((driver as any).hasActiveTurn()).toBe(true);
		await expect(driver.sendPrompt("second", undefined, makeSink())).rejects.toThrow(/already running/);
		releaseLaunch?.();
		await first;
		expect((driver as any).hasActiveTurn()).toBe(false);
		await driver.dispose();
	});

	it("跨会话 sessionId 的更新通知被忽略，权限与问卷请求直接取消", async () => {
		let promptId = "";
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-current" };
			if (msg.method === "session/prompt") {
				promptId = msg.id;
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stale" } }, "sess-old");
				c.emitUpdate(
					{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fresh" } },
					"sess-current",
				);
				c.emitJson({
					id: "perm-old",
					method: "session/request_permission",
					params: {
						sessionId: "sess-old",
						toolCall: { toolCallId: "t1", title: "bash" },
						options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
					},
				});
				c.emitJson({
					id: "el-old",
					method: "elicitation/create",
					params: {
						sessionId: "sess-old",
						message: "old",
						requestedSchema: { type: "object", properties: {} },
					},
				});
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const onAskUserQuestions = vi.fn();
		const sink = makeSink({ supportsApproval: true, onApprovalRequest: vi.fn(), onAskUserQuestions } as any);
		const driver = new QoderAcpDriver(workspace);
		const done = driver.sendPrompt("hi", undefined, sink);
		await vi.waitFor(() => expect(promptId).not.toBe(""));
		expect((await child.waitForResponse("perm-old")).result).toEqual({ outcome: { outcome: "cancelled" } });
		expect((await child.waitForResponse("el-old")).result).toEqual({ action: "cancel" });
		expect(sink.onTextDelta).toHaveBeenCalledWith("fresh");
		expect(sink.onTextDelta).not.toHaveBeenCalledWith("stale");
		expect(sink.onApprovalRequest).not.toHaveBeenCalled();
		expect(onAskUserQuestions).not.toHaveBeenCalled();
		child.resolvePrompt?.();
		await done;
		expect(sink.onError).not.toHaveBeenCalled();
		await driver.dispose();
	});

	it("session/new 空 sessionId 报错并清理 active 状态", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "   " };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).toHaveBeenCalled();
		expect(String((sink.onError as any).mock.calls[0][0].message)).toContain("session/new returned no sessionId");
		expect((driver as any).active).toBeUndefined();
		expect((driver as any).hasActiveTurn()).toBe(false);
		await driver.dispose();
	});

	it("session/new 非认证类错误（仅含 auth 子串）不触发 authenticate", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, authMethods: [{ id: "qoder-login" }] };
			if (msg.method === "session/new") {
				return { __rpcError: { code: -32000, message: "authority policy rejected" } };
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "authenticate")).toBe(false);
		await driver.dispose();
	});

	it("显式切回 default 模型时 configureSession 仍下发 model=default 且不调用 session/set_model", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-default" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		await driver.setModel("qoder-acp/qoder-pro");
		await driver.setModel("default");
		await driver.sendPrompt("hi", undefined, makeSink());
		expect(
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "model")?.params,
		).toEqual({ sessionId: "sess-default", configId: "model", value: "default" });
		expect(child.messages.some((m) => m.method === "session/set_model")).toBe(false);
		await driver.dispose();
	});

	it("engineIdleTimeoutMin=0 时仍可永久保活且不设定时器", async () => {
		setEngineIdleTimeoutMin(0);
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-forever" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("one", undefined, makeSink());
		expect(driver.hasLiveProcess()).toBe(true);
		expect((driver as any).persistent?.idleTimer ?? null).toBeNull();
		expect((driver as any).persistent?.loadedSessionId).toBe("sess-forever");
		await driver.sendPrompt("two", undefined, makeSink());
		expect(spawnMock).toHaveBeenCalledTimes(1);
		await driver.dispose();
	});

	it("空闲态 abort() 不误清保活定时器与常驻连接", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-idle-abort" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, makeSink());
		const persistent = (driver as any).persistent;
		expect(persistent?.idleTimer).toBeTruthy();
		await driver.abort();
		expect((driver as any).persistent).toBe(persistent);
		expect(persistent?.idleTimer).toBeTruthy();
		expect(driver.hasLiveProcess()).toBe(true);
		await driver.dispose();
	});

	it("getPersistentAcpConnection 校验会话归属，不向旧会话下发配置", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-owner" };
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		await driver.sendPrompt("hi", undefined, makeSink());
		expect((driver as any).getPersistentAcpConnection()?.sessionId).toBe("sess-owner");
		(driver as any).sessionId = "sess-other";
		expect((driver as any).getPersistentAcpConnection()).toBeUndefined();
		const before = child.messages.length;
		await driver.setModel("qoder-acp/new-model");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(child.messages.slice(before).some((m) => m.method === "session/set_config_option")).toBe(false);
		await driver.dispose();
	});

	it("流式进行中 dispose() 提前标记取消，不触发 sink.onError", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-dispose" };
			if (msg.method === "session/prompt") return new Promise(() => {});
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const sink = makeSink();
		const driver = new QoderAcpDriver(workspace);
		const done = driver.sendPrompt("hi", undefined, sink);
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
		await driver.dispose();
		await done;
		expect(sink.onError).not.toHaveBeenCalled();
		expect(child.messages.some((m) => m.method === "session/close")).toBe(true);
	});

	it("拒绝工作区根目录、目录、FIFO 与符号链接写入", async () => {
		mkdirSync(join(workspace, "dir"));
		symlinkSync(join(workspace, "missing.txt"), join(workspace, "dangling.txt"));
		let hasFifo = false;
		if (process.platform !== "win32") {
			try {
				execFileSync("mkfifo", [join(workspace, "pipe")]);
				hasFifo = existsSync(join(workspace, "pipe"));
			} catch {
				hasFifo = false;
			}
		}
		let pendingId = "";
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "sess-reject" };
			if (msg.method === "session/prompt") {
				pendingId = msg.id;
				c.emitJson({ id: "root-read", method: "fs/read_text_file", params: { path: "." } });
				c.emitJson({ id: "root-write", method: "fs/write_text_file", params: { path: ".", content: "x" } });
				c.emitJson({ id: "dir-read", method: "fs/read_text_file", params: { path: "dir" } });
				c.emitJson({ id: "dir-write", method: "fs/write_text_file", params: { path: "dir", content: "x" } });
				c.emitJson({
					id: "symlink-write",
					method: "fs/write_text_file",
					params: { path: "dangling.txt", content: "x" },
				});
				if (hasFifo) {
					c.emitJson({ id: "fifo-read", method: "fs/read_text_file", params: { path: "pipe" } });
				}
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		const done = driver.sendPrompt("hi", undefined, makeSink());
		await vi.waitFor(() => expect(pendingId).not.toBe(""));
		for (const id of ["root-read", "root-write", "dir-read", "dir-write", "symlink-write"]) {
			expect((await child.waitForResponse(id)).error).toMatchObject({ code: -32602 });
		}
		if (hasFifo) {
			expect((await child.waitForResponse("fifo-read")).error).toMatchObject({ code: -32602 });
		}
		expect(existsSync(join(workspace, "missing.txt"))).toBe(false);
		child.resolvePrompt?.();
		await done;
		await driver.dispose();
	});

	it("parseQoderCliModelsOutput 清除 ANSI 并跳过表头/分隔线/错误行，括号内有空白不拆分", () => {
		const stdout = [
			"\u001b[1mAvailable models:\u001b[0m",
			"MODEL ID",
			"──────",
			"\u001b[32mPro (qoder-pro)\u001b[0m",
			"not logged in, run qoder login",
			"Error: network failed",
			"Weird (with space)",
		].join("\n");
		expect(parseQoderCliModelsOutput(stdout)).toEqual([
			{ id: "qoder-pro", name: "Pro", provider: "qoder-acp" },
			{ id: "Weird (with space)", name: "Weird (with space)", provider: "qoder-acp" },
		]);
	});

	it("listModels 失败负缓存 30s 内不重复拉起 CLI，过期后重试，forceRefresh 等待非 force 在途刷新", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
			runProcessMock.mockResolvedValueOnce({
				code: 1,
				stdout: "",
				stderr: "not logged in",
				timedOut: false,
				aborted: false,
			});
			const driver = new QoderAcpDriver(workspace);
			expect(await driver.listModels()).toEqual([{ id: "default", name: "Qoder default", provider: "qoder-acp" }]);
			expect(runProcessMock).toHaveBeenCalledTimes(1);
			expect(await driver.listModels()).toEqual([{ id: "default", name: "Qoder default", provider: "qoder-acp" }]);
			expect(runProcessMock).toHaveBeenCalledTimes(1);

			vi.setSystemTime(new Date("2026-01-01T00:00:31Z"));
			runProcessMock.mockResolvedValueOnce({
				code: 0,
				stdout: "Fresh (qoder-fresh)\n",
				stderr: "",
				timedOut: false,
				aborted: false,
			});
			expect((await driver.listModels()).map((model) => model.id)).toEqual(["default", "qoder-fresh"]);
			expect(runProcessMock).toHaveBeenCalledTimes(2);

			let resolveFirst: ((value: any) => void) | undefined;
			runProcessMock.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveFirst = resolve;
					}),
			);
			const driver2 = new QoderAcpDriver(workspace);
			const first = driver2.listModels();
			await vi.waitFor(() => expect(resolveFirst).toBeTypeOf("function"));
			runProcessMock.mockResolvedValueOnce({
				code: 0,
				stdout: "Second (second)\n",
				stderr: "",
				timedOut: false,
				aborted: false,
			});
			const forced = driver2.listModels(true);
			resolveFirst?.({ code: 0, stdout: "First (first)\n", stderr: "", timedOut: false, aborted: false });
			const [r1, r2] = await Promise.all([first, forced]);
			expect(runProcessMock).toHaveBeenCalledTimes(4);
			expect(r1.map((model) => model.id)).toEqual(["default", "first"]);
			expect(r2.map((model) => model.id)).toEqual(["default", "second"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("session/new 收敛覆盖模式声明，current_mode_update 仅非 autoPick 时同步", async () => {
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return { sessionId: "sess-modes", modes: { availableModes: ["default", "plan"] } };
			}
			if (msg.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "current_mode_update", mode: "plan" }, "sess-modes");
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		driver.setPermissionMode("bypassPermissions");
		const done = driver.sendPrompt("hi", undefined, makeSink());
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(driver.currentPermissionMode()).toBe("autoPick");
		child.resolvePrompt?.();
		await done;
		expect(driver.permissionModeOptions()).toEqual(["autoPick", "default", "plan"]);
		await driver.dispose();
	});

	it("非 autoPick 时 current_mode_update 同步 permissionMode", async () => {
		const child = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return { sessionId: "sess-mode-sync", modes: { availableModes: ["default", "plan"] } };
			}
			if (msg.method === "session/prompt") {
				c.emitUpdate({ sessionUpdate: "current_mode_update", mode: "plan" }, "sess-mode-sync");
				return new Promise((resolve) => {
					c.resolvePrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const driver = new QoderAcpDriver(workspace);
		driver.setPermissionMode("default");
		const done = driver.sendPrompt("hi", undefined, makeSink());
		await vi.waitFor(() => expect(child.messages.some((m) => m.method === "session/prompt")).toBe(true));
		expect(driver.currentPermissionMode()).toBe("plan");
		child.resolvePrompt?.();
		await done;
		await driver.dispose();
	});

	it("session/new 声明的思考档位按 model.currentValue 缓存，配置结束统一通知一次", async () => {
		const child = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return {
					sessionId: "sess-owner-model",
					configOptions: [
						{ id: "model", currentValue: "qoder-a", options: ["qoder-a", "qoder-b"] },
						{
							id: "reasoning_effort",
							category: "thought_level",
							options: [{ value: "none" }, { value: "low" }, { value: "high" }],
						},
					],
				};
			}
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return {};
		});
		spawnMock.mockReturnValue({ child, stop: vi.fn() });
		const onThinkingLevelsChanged = vi.fn();
		const sink = makeSink({ onThinkingLevelsChanged } as any);
		const driver = new QoderAcpDriver(workspace);
		await driver.setModel("qoder-acp/qoder-b");
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.onError).not.toHaveBeenCalled();
		expect(driver.getSupportedThinkingLevels("qoder-a")).toEqual(["off", "low", "high"]);
		expect(driver.getSupportedThinkingLevels("qoder-b")).toEqual(["off", "low", "medium", "high", "xhigh"]);
		expect(onThinkingLevelsChanged).toHaveBeenCalledTimes(1);
		expect(onThinkingLevelsChanged).toHaveBeenCalledWith(["off", "low", "medium", "high", "xhigh"]);
		await driver.dispose();
	});
});
