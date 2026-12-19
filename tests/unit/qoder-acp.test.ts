import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, findNativeCliMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	findNativeCliMock: vi.fn(),
}));
vi.mock("../../server/spawn-child.js", () => ({ spawnChildPiped: spawnMock, spawnChild: spawnMock }));
vi.mock("../../server/native-cli-discovery.js", () => ({ findNativeCliExecutable: findNativeCliMock }));
vi.mock("../../server/global-loader.js", () => ({ probeGlobalPackage: vi.fn().mockReturnValue({ installed: false }) }));

import { QoderAcpDriver, probeQoderAcp } from "../../server/universal/drivers/qoder-acp.js";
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
	// 权限模式是模块级全局状态，每个用例前重置为默认 autoPick。
	new QoderAcpDriver(workspace).setPermissionMode("autoPick");
});

afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});

describe("Qoder ACP 驱动身份与启动", () => {
	it("声明 qoder-acp 身份与能力", () => {
		const driver = new QoderAcpDriver(workspace);
		expect(driver.id).toBe("qoder-acp");
		expect(driver.name).toBe("Qoder (ACP)");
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
			child.messages.find((m) => m.method === "session/set_config_option" && m.params.configId === "thought_level")
				?.params,
		).toEqual({
			sessionId: "sess-init",
			configId: "thought_level",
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
				c.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
				c.emitUpdate({
					sessionUpdate: "tool_call",
					toolCallId: "tool-1",
					title: "bash",
					rawInput: { command: "ls" },
					status: "in_progress",
				});
				c.emitUpdate({
					sessionUpdate: "plan",
					entries: [{ content: "step 1", status: "in_progress", priority: "high" }],
				});
				c.emitUpdate({
					sessionUpdate: "available_commands_update",
					availableCommands: [{ name: "compact", description: "Compact context" }],
				});
				c.emitUpdate({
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
				});
				c.emitUpdate({ sessionUpdate: "current_mode_update", mode: "plan" });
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
