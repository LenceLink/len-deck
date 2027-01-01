/**
 * 宿主命令总线四域迁移守卫（架构重构 10.2b）。
 *
 * 覆盖模型/Provider、文件/SCM/后台、终端/原生 CLI、设置/预设/DSH 四个迁移域：
 *   1. 各域认领与不认领边界；
 *   2. 工作区命令队列选项透传（make_dir / set_cwd 180s / set_workspace_roots）；
 *   3. send 回包与失败路径（SCM 回执、终端控制/粘贴回执、设置保存失败提示）。
 */
import { describe, expect, it, vi } from "vitest";
import type { HostCommandContext, HostWorkspaceCommandOptions } from "../../server/contracts/host-command-context.js";
import type { DispatchSession } from "../../server/engine-service.js";
import type { ClientMessage, ServerMessage } from "../../server/protocol.js";
import {
	BG_SERVER_HOST_COMMAND_HANDLERS,
	FILE_HOST_COMMAND_HANDLERS,
	SCM_HOST_COMMAND_HANDLERS,
	handleBgServerCommand,
	handleFileCommand,
	handleFileMessage,
	handleScmCommand,
	handleScmMessage,
	type FileCommandContext,
} from "../../server/routes/dispatch/dispatch-files.js";
import {
	MODEL_PROVIDER_HOST_COMMAND_HANDLERS,
	handleModelAndProviderMessage,
	handleModelProviderCommand,
} from "../../server/routes/dispatch/dispatch-models.js";
import {
	PRESET_AND_DSH_HOST_COMMAND_HANDLERS,
	SETTINGS_HOST_COMMAND_HANDLERS,
	handlePresetAndDshCommand,
	handlePresetAndDshMessage,
	handleSettingsCommand,
	handleSettingsMessage,
} from "../../server/routes/dispatch/dispatch-settings.js";
import {
	TERMINAL_HOST_COMMAND_HANDLERS,
	handleTerminalCommand,
	handleTerminalMessage,
} from "../../server/routes/dispatch/dispatch-terminal.js";
import { buildHostCommandContext, dispatchHostCommand } from "../../server/routes/dispatch/host-command-bus.js";

/** 构造最小域上下文：队列入队默认执行回调，方便断言选项与副作用。 */
function makeCtx<TSession extends { emitNotice: (...args: any[]) => void }>(
	session: TSession,
	overrides: Partial<HostCommandContext<TSession>> = {},
) {
	const emitNotice = vi.fn((level: "info" | "warning" | "error", text: string, textEn?: string) =>
		session.emitNotice(level, text, textEn),
	);
	const enqueueWorkspaceCommand = vi.fn(
		async (run: (signal: AbortSignal) => unknown, _options?: HostWorkspaceCommandOptions) =>
			run(new AbortController().signal),
	);
	// 测试假体只实现本用例触达的切片方法，统一按 unknown 转为域上下文。
	const ctx = {
		session,
		emitNotice,
		enqueueWorkspaceCommand,
		...overrides,
	} as unknown as HostCommandContext<TSession> & { __any?: never };
	return { ctx: ctx as unknown as HostCommandContext<any>, emitNotice, enqueueWorkspaceCommand };
}

describe("模型 / Provider 域宿主命令迁移", () => {
	it("认领模型与 Provider 命令，不认领其他域命令", () => {
		const session = {
			emitNotice: vi.fn(),
			models: {
				listModels: vi.fn(async () => {}),
				setModel: vi.fn(async () => {}),
				setThinking: vi.fn(),
				listProviderKeys: vi.fn(),
			},
		};
		const { ctx } = makeCtx(session);
		expect(dispatchHostCommand({ type: "list_models" }, ctx, MODEL_PROVIDER_HOST_COMMAND_HANDLERS)).toBe(true);
		expect(session.models.listModels).toHaveBeenCalledTimes(1);
		expect(dispatchHostCommand({ type: "set_model", modelId: "m-1" }, ctx, MODEL_PROVIDER_HOST_COMMAND_HANDLERS)).toBe(
			true,
		);
		expect(session.models.setModel).toHaveBeenCalledWith("m-1");
		expect(
			dispatchHostCommand({ type: "set_thinking", level: "high" }, ctx, MODEL_PROVIDER_HOST_COMMAND_HANDLERS),
		).toBe(true);
		expect(session.models.setThinking).toHaveBeenCalledWith("high");
		expect(dispatchHostCommand({ type: "list_provider_keys" }, ctx, MODEL_PROVIDER_HOST_COMMAND_HANDLERS)).toBe(true);
		expect(session.models.listProviderKeys).toHaveBeenCalledTimes(1);

		for (const msg of [
			{ type: "list_files", path: "/work" },
			{ type: "set_cwd", path: "/work" },
			{ type: "get_settings" },
			{ type: "terminal_input", terminalId: "t", data: "x" },
		] as ClientMessage[]) {
			expect(dispatchHostCommand(msg, ctx, MODEL_PROVIDER_HOST_COMMAND_HANDLERS), `${msg.type} 不应被模型域认领`).toBe(
				false,
			);
		}
	});

	it("兼容包装保留原签名并通过总线派发", () => {
		const setModel = vi.fn(async () => {});
		const cs = { emitNotice: vi.fn(), models: { setModel } } as unknown as DispatchSession;
		expect(handleModelAndProviderMessage({ type: "set_model", modelId: "m-2" }, cs)).toBe(true);
		expect(setModel).toHaveBeenCalledWith("m-2");
		expect(handleModelAndProviderMessage({ type: "list_files", path: "/work" }, cs)).toBe(false);
		expect(
			handleModelProviderCommand({ type: "list_files", path: "/work" }, makeCtx({ emitNotice: vi.fn() }).ctx as any),
		).toBe(false);
	});
});

describe("文件 / SCM / 后台域宿主命令迁移", () => {
	it("文件域认领文件命令，不认领 SCM / 模型命令", () => {
		const session = {
			emitNotice: vi.fn(),
			files: {
				listFiles: vi.fn(async () => {}),
				makeDir: vi.fn(async () => {}),
			},
		};
		const { ctx, enqueueWorkspaceCommand } = makeCtx(session);
		expect(handleFileCommand({ type: "list_files", path: "/work" }, ctx)).toBe(true);
		expect(session.files.listFiles).toHaveBeenCalledWith("/work");
		expect(handleFileCommand({ type: "make_dir", path: "/work/sub" }, ctx)).toBe(true);
		expect(enqueueWorkspaceCommand).not.toHaveBeenCalled();
		expect(session.files.makeDir).toHaveBeenCalledWith("/work/sub", false);

		for (const msg of [
			{ type: "scm_status", reqId: 1 },
			{ type: "list_models" },
			{ type: "get_settings" },
		] as ClientMessage[]) {
			expect(handleFileCommand(msg, ctx), `${msg.type} 不应被文件域认领`).toBe(false);
		}
	});

	it("make_dir(setAsCwd) / set_cwd / set_workspace_roots 透传队列选项（set_cwd 180s）", async () => {
		const session = {
			emitNotice: vi.fn(),
			files: { makeDir: vi.fn(async () => {}) },
			setCwd: vi.fn(async () => {}),
			setWorkspaceRoots: vi.fn(async () => {}),
		};
		const { ctx, enqueueWorkspaceCommand } = makeCtx(session);

		expect(handleFileCommand({ type: "make_dir", path: "/work/new", setAsCwd: true }, ctx)).toBe(true);
		expect(handleFileCommand({ type: "set_cwd", path: "/work/project" }, ctx)).toBe(true);
		expect(handleFileCommand({ type: "set_workspace_roots", roots: ["/work/a", "/work/b"] }, ctx)).toBe(true);

		expect(enqueueWorkspaceCommand).toHaveBeenCalledTimes(3);
		expect(enqueueWorkspaceCommand.mock.calls[0][1]).toEqual({ label: "make_dir" });
		expect(enqueueWorkspaceCommand.mock.calls[1][1]).toEqual({ label: "set_cwd", timeoutMs: 180_000 });
		expect(enqueueWorkspaceCommand.mock.calls[2][1]).toEqual({ label: "set_workspace_roots" });
		await vi.waitFor(() => expect(session.setWorkspaceRoots).toHaveBeenCalledWith(["/work/a", "/work/b"]));
		expect(session.files.makeDir).toHaveBeenCalledWith("/work/new", true);
		expect(session.setCwd).toHaveBeenCalledWith("/work/project");
	});

	it("set_cwd 失败时捕获异常并 emitNotice 中英双语提示", async () => {
		const setCwd = vi.fn(async () => {
			throw new Error("ENOENT");
		});
		const session = { emitNotice: vi.fn(), setCwd };
		const ctx = buildHostCommandContext(session) as unknown as FileCommandContext;
		expect(handleFileCommand({ type: "set_cwd", path: "/work/gone" }, ctx)).toBe(true);
		await vi.waitFor(() =>
			expect(session.emitNotice).toHaveBeenCalledWith(
				"error",
				"切换工作目录失败：ENOENT",
				"Failed to switch workspace: ENOENT",
			),
		);
	});

	it("make_dir(setAsCwd) 失败时捕获异常并 emitNotice 中英双语提示", async () => {
		const makeDir = vi.fn(async () => {
			throw new Error("EACCES");
		});
		const session = { emitNotice: vi.fn(), files: { makeDir } };
		const ctx = buildHostCommandContext(session) as unknown as FileCommandContext;
		expect(handleFileCommand({ type: "make_dir", path: "/work/x", setAsCwd: true }, ctx)).toBe(true);
		await vi.waitFor(() =>
			expect(session.emitNotice).toHaveBeenCalledWith(
				"error",
				"创建目录失败：EACCES",
				"Failed to create directory: EACCES",
			),
		);
	});

	it("SCM 域认领自身命令，并通过 send 回执不支持 AI 提交信息", () => {
		const scmQuery = vi.fn(async () => {});
		const session = { emitNotice: vi.fn(), files: { scmQuery } };
		const { ctx } = makeCtx(session);
		expect(handleScmCommand({ type: "scm_status", reqId: 7 }, ctx)).toBe(true);
		expect(scmQuery).toHaveBeenCalledWith("status", 7);
		expect(handleScmCommand({ type: "list_files", path: "/work" }, ctx)).toBe(false);
		expect(dispatchHostCommand({ type: "list_bg_servers" }, ctx, SCM_HOST_COMMAND_HANDLERS)).toBe(false);

		const send = vi.fn();
		const wrapperSession = { emitNotice: vi.fn(), files: { scmQuery } } as unknown as DispatchSession;
		expect(handleScmMessage({ type: "scm_commitmsg", reqId: 9 }, wrapperSession, send)).toBe(true);
		expect(send).toHaveBeenCalledWith({
			type: "scm_data",
			reqId: 9,
			kind: "commitmsg",
			ok: false,
			error: "当前引擎不支持 AI 生成提交信息（请用 pi 引擎）/ AI commit messages need the pi engine",
		});

		// 支持生成提交信息时走会话能力，不回失败回执。
		const scmGenCommitMessage = vi.fn(async () => {});
		const okSend = vi.fn();
		expect(
			handleScmMessage(
				{ type: "scm_commitmsg", reqId: 10 },
				{ emitNotice: vi.fn(), files: { scmQuery, scmGenCommitMessage } } as unknown as DispatchSession,
				okSend,
			),
		).toBe(true);
		expect(scmGenCommitMessage).toHaveBeenCalledWith(10);
		expect(okSend).not.toHaveBeenCalled();
	});

	it("后台服务域认领自身命令并转发参数", () => {
		const session = {
			emitNotice: vi.fn(),
			terminals: {
				killBackgroundServer: vi.fn(async () => true),
				listBgServers: vi.fn(async () => {}),
				setBackgroundKeep: vi.fn(() => true),
			},
		};
		const { ctx } = makeCtx(session);
		expect(handleBgServerCommand({ type: "kill_background_server", port: 9000, taskId: "t-1" }, ctx)).toBe(true);
		expect(session.terminals.killBackgroundServer).toHaveBeenCalledWith(9000, "t-1");
		expect(handleBgServerCommand({ type: "list_bg_servers" }, ctx)).toBe(true);
		expect(session.terminals.listBgServers).toHaveBeenCalledTimes(1);
		expect(handleBgServerCommand({ type: "set_bg_keep", port: 9000, keep: false }, ctx)).toBe(true);
		expect(session.terminals.setBackgroundKeep).toHaveBeenCalledWith(9000, false);
		expect(dispatchHostCommand({ type: "list_files" }, ctx, BG_SERVER_HOST_COMMAND_HANDLERS)).toBe(false);
	});

	it("文件兼容包装保留沙盒优先认领顺序", () => {
		const destroy = vi.fn(async () => {});
		const cs = {
			emitNotice: vi.fn(),
			files: { listFiles: vi.fn(async () => {}) },
			sandbox: { destroy },
		} as unknown as DispatchSession;
		expect(handleFileMessage({ type: "list_files", path: "/work" }, cs)).toBe(true);
		expect(cs.files.listFiles).toHaveBeenCalledWith("/work");
		expect(handleFileMessage({ type: "scm_status", reqId: 1 }, cs)).toBe(false);
		expect(handleFileMessage({ type: "destroy_sandbox", path: "/sbx" }, cs)).toBe(true);
		expect(destroy).toHaveBeenCalledWith("/sbx");
		expect(FILE_HOST_COMMAND_HANDLERS).toHaveLength(1);
	});
});

describe("终端 / 原生 CLI 域宿主命令迁移", () => {
	it("认领终端命令并转发参数，不认领文件 / 模型命令", () => {
		const input = vi.fn();
		const attach = vi.fn();
		const tm = { input, attach };
		const session = {
			emitNotice: vi.fn(),
			terminals: {
				findTerminalManager: vi.fn(() => tm),
				getTerminalManager: vi.fn(() => tm),
				getTerminalCwd: vi.fn(() => "/work"),
			},
		};
		const { ctx } = makeCtx(session);
		expect(handleTerminalCommand({ type: "terminal_attach", terminalId: "t1", cols: 80, rows: 24 }, ctx)).toBe(true);
		expect(session.terminals.findTerminalManager).toHaveBeenCalledWith("t1", undefined, undefined);
		expect(attach).toHaveBeenCalledWith("t1", 80, 24);
		expect(handleTerminalCommand({ type: "terminal_input", terminalId: "t1", data: "ls\r" }, ctx)).toBe(true);
		expect(input).toHaveBeenCalledWith("t1", "ls\r");

		for (const msg of [
			{ type: "list_files", path: "/work" },
			{ type: "list_models" },
			{ type: "get_settings" },
		] as ClientMessage[]) {
			expect(dispatchHostCommand(msg, ctx, TERMINAL_HOST_COMMAND_HANDLERS), `${msg.type} 不应被终端域认领`).toBe(false);
		}
	});

	it("terminal_create 对不属于该对话的 CLI 终端回错误提示", () => {
		const send = vi.fn();
		const session = {
			emitNotice: vi.fn(),
			terminals: {
				getNativeCliConversation: vi.fn(() => undefined),
				getTerminalManager: vi.fn(() => ({ create: vi.fn() })),
				getUserTerminalManager: vi.fn(() => ({ create: vi.fn() })),
				getTerminalCwd: vi.fn(() => "/work"),
			},
		};
		const cs = session as unknown as DispatchSession;
		expect(
			handleTerminalMessage(
				{
					type: "terminal_create",
					ownerKind: "conversation",
					conversationId: "conv-1",
					terminalId: "cli-1",
					cwd: "/work",
					cols: 80,
					rows: 24,
				},
				cs,
				{ clientId: "cli-test", settings: {}, send },
			),
		).toBe(true);
		expect(send).toHaveBeenCalledWith({
			type: "notice",
			level: "error",
			text: "CLI 终端不属于该对话",
			textEn: "CLI terminal does not belong to this conversation",
		});
	});

	it("terminal_cli_control 成功与失败都回对应结果包", async () => {
		const send = vi.fn();
		const controlNativeCli = vi.fn(async () => {});
		const session = {
			emitNotice: vi.fn(),
			terminals: {
				getNativeCliConversation: vi.fn(() => ({ terminalId: "cli-1" })),
				controlNativeCli,
			},
		};
		const cs = session as unknown as DispatchSession;
		const context = { clientId: "cli-test", settings: {}, send };

		expect(
			handleTerminalMessage(
				{
					type: "terminal_cli_control",
					requestId: "req-1",
					terminalId: "cli-1",
					conversationId: "conv-1",
					ownerKind: "conversation",
					action: "detach",
				},
				cs,
				context,
			),
		).toBe(true);
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith({
				type: "terminal_cli_control_result",
				requestId: "req-1",
				terminalId: "cli-1",
				conversationId: "conv-1",
				ok: true,
			}),
		);
		expect(controlNativeCli).toHaveBeenCalledWith("conv-1", "cli-1", "detach");

		// 非法目标/动作走失败回执，不抛到外层。
		send.mockClear();
		handleTerminalMessage(
			{
				type: "terminal_cli_control",
				requestId: "bad\u0001",
				terminalId: "cli-1",
				conversationId: "conv-1",
				ownerKind: "conversation",
				action: "detach",
			},
			cs,
			context,
		);
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "terminal_cli_control_result",
					requestId: "bad\u0001",
					ok: false,
					error: "Invalid CLI control request ID",
				}),
			),
		);
	});

	it("terminal_cli_paste 找不到终端时回失败结果包", async () => {
		const send = vi.fn();
		const session = {
			emitNotice: vi.fn(),
			terminals: {
				findTerminalManager: vi.fn(() => undefined),
				getTerminalManager: vi.fn(() => undefined),
				getUserTerminalManager: vi.fn(() => undefined),
			},
		};
		const cs = session as unknown as DispatchSession;
		expect(
			handleTerminalMessage(
				{
					type: "terminal_cli_paste",
					requestId: "paste-1",
					terminalId: "cli-1",
					ownerKind: "client",
					data: "hello",
				},
				cs,
				{ clientId: "cli-test", settings: {}, send },
			),
		).toBe(true);
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith({
				type: "terminal_cli_paste_result",
				requestId: "paste-1",
				terminalId: "cli-1",
				ok: false,
				error: "Native CLI terminal not found or its process has exited",
			}),
		);
	});
});

describe("设置 / 预设 / DSH 域宿主命令迁移", () => {
	it("设置域认领设置命令，不认领其他域命令", () => {
		const refreshSettings = vi.fn();
		const session = { emitNotice: vi.fn(), settings: { refreshSettings } };
		const { ctx } = makeCtx(session);
		expect(handleSettingsCommand({ type: "get_settings" }, ctx)).toBe(true);
		expect(refreshSettings).toHaveBeenCalledTimes(1);
		for (const msg of [
			{ type: "list_files", path: "/work" },
			{ type: "list_models" },
			{ type: "apply_preset", name: "p" },
		] as ClientMessage[]) {
			expect(dispatchHostCommand(msg, ctx, SETTINGS_HOST_COMMAND_HANDLERS), `${msg.type} 不应被设置域认领`).toBe(false);
		}
	});

	it("set_settings 保存失败时通过 send 回双语错误提示，成功时不提示", async () => {
		const send = vi.fn();
		const failing = {
			emitNotice: vi.fn(),
			settings: { setSettings: vi.fn(() => Promise.reject(new Error("boom"))) },
		} as unknown as DispatchSession;
		expect(handleSettingsMessage({ type: "set_settings" } as ClientMessage, failing, send)).toBe(true);
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith({
				type: "notice",
				level: "error",
				text: "设置保存失败，修改未生效：boom",
				textEn: "Settings were not saved: boom",
			}),
		);

		const okSend = vi.fn();
		const ok = {
			emitNotice: vi.fn(),
			settings: { setSettings: vi.fn(() => undefined) },
		} as unknown as DispatchSession;
		expect(handleSettingsMessage({ type: "set_settings" } as ClientMessage, ok, okSend)).toBe(true);
		await Promise.resolve();
		expect(okSend).not.toHaveBeenCalled();
	});

	it("MCP OAuth 缺能力时回错误结果包", () => {
		const send = vi.fn();
		const cs = { emitNotice: vi.fn(), settings: {} } as unknown as DispatchSession;
		expect(
			handleSettingsMessage(
				{ type: "mcp_oauth_start", reqId: "3", name: "srv", scope: "global" } as ClientMessage,
				cs,
				send,
			),
		).toBe(true);
		expect(send).toHaveBeenCalledWith({
			type: "mcp_oauth_result",
			reqId: "3",
			status: "error",
			error: "MCP OAuth is unavailable in this session.",
		});
	});

	it("预设 / 审批 / DSH 域认领自身命令，不认领设置命令", () => {
		const applyPreset = vi.fn(async () => {});
		const session = { emitNotice: vi.fn(), settings: { applyPreset } };
		const { ctx } = makeCtx(session);
		expect(handlePresetAndDshCommand({ type: "apply_preset", name: "p1" }, ctx)).toBe(true);
		expect(applyPreset).toHaveBeenCalledWith("p1");
		for (const msg of [
			{ type: "get_settings" },
			{ type: "list_files", path: "/work" },
			{ type: "list_models" },
		] as ClientMessage[]) {
			expect(dispatchHostCommand(msg, ctx, PRESET_AND_DSH_HOST_COMMAND_HANDLERS), `${msg.type} 不应被预设域认领`).toBe(
				false,
			);
		}

		const wrapperCs = { emitNotice: vi.fn(), settings: { applyPreset } } as unknown as DispatchSession;
		expect(handlePresetAndDshMessage({ type: "apply_preset", name: "p2" }, wrapperCs)).toBe(true);
		expect(applyPreset).toHaveBeenCalledWith("p2");
		expect(handlePresetAndDshMessage({ type: "list_files", path: "/work" }, wrapperCs)).toBe(false);
	});
});

describe("宿主命令总线上下文选项透传", () => {
	it("未接线 send / nativeCliPaste 时保持 undefined", () => {
		const session = { emitNotice: vi.fn() };
		const ctx = buildHostCommandContext(session);
		expect(ctx.send).toBeUndefined();
		expect(ctx.nativeCliPaste).toBeUndefined();
	});

	it("enqueueWorkspaceCommand 把 label / timeoutMs 透传给工作区命令队列", async () => {
		const session = { emitNotice: vi.fn() };
		const ctx = buildHostCommandContext(session);
		const pending = ctx.enqueueWorkspaceCommand(() => new Promise<void>(() => {}), {
			label: "set_cwd",
			timeoutMs: 20,
		});
		await expect(pending).rejects.toThrow("Workspace command timed out after 20ms (set_cwd)");
	});

	it("文件域队列选项经真实总线透传（set_cwd 180s）", async () => {
		const session = { emitNotice: vi.fn(), setCwd: vi.fn(async () => {}) };
		const ctx = buildHostCommandContext(session) as unknown as FileCommandContext;
		// 用超短超时验证选项确实到达 runWorkspaceCommand：若未透传则走默认 60s，测试会超时失败。
		const wrapped: FileCommandContext = {
			...ctx,
			enqueueWorkspaceCommand: vi.fn(async (run, opts) => {
				expect(opts).toEqual({ label: "set_cwd", timeoutMs: 180_000 });
				return run(new AbortController().signal);
			}),
		};
		expect(handleFileCommand({ type: "set_cwd", path: "/work" }, wrapped)).toBe(true);
		await vi.waitFor(() => expect(session.setCwd).toHaveBeenCalledWith("/work"));
	});

	it("set_settings 透传上传/提示词/队列/piElsewhereEnabled 10 项字段且捕获同步抛错", () => {
		const received: Record<string, unknown>[] = [];
		const sent: unknown[] = [];
		const session = {
			emitNotice: vi.fn(),
			settings: {
				setSettings: vi.fn((patch: Record<string, unknown>) => {
					received.push(patch);
				}),
			},
		};
		const { ctx } = makeCtx(session, { send: (m) => sent.push(m) });
		expect(
			handleSettingsCommand(
				{
					type: "set_settings",
					chatUploadMaxMb: 20,
					workspaceUploadMaxMb: 50,
					folderUploadMaxMb: 100,
					scmCommitMsgPromptMode: "replace",
					scmCommitMsgPrompt: "custom scm",
					planModePromptMode: "append",
					planModePrompt: "custom plan",
					steeringMode: "all",
					followUpMode: "one-at-a-time",
					piElsewhereEnabled: true,
				} as ClientMessage,
				ctx,
			),
		).toBe(true);
		expect(received[0]).toMatchObject({
			chatUploadMaxMb: 20,
			workspaceUploadMaxMb: 50,
			folderUploadMaxMb: 100,
			scmCommitMsgPromptMode: "replace",
			scmCommitMsgPrompt: "custom scm",
			planModePromptMode: "append",
			planModePrompt: "custom plan",
			steeringMode: "all",
			followUpMode: "one-at-a-time",
			piElsewhereEnabled: true,
		});

		// 同步抛错也必须被本地 catch 回告前端而非直接抛出
		session.settings.setSettings = vi.fn(() => {
			throw new Error("sync disk full");
		});
		expect(handleSettingsCommand({ type: "set_settings", chatUploadMaxMb: 5 } as ClientMessage, ctx)).toBe(true);
		expect(sent).toContainEqual(
			expect.objectContaining({
				type: "notice",
				level: "error",
				text: expect.stringContaining("sync disk full"),
			}),
		);
	});

	it("make_dir(setAsCwd=false) 失败同样通过 emitNotice 回告双语错误", async () => {
		const session = {
			emitNotice: vi.fn(),
			files: {
				makeDir: vi.fn(async () => {
					throw new Error("EACCES");
				}),
			},
		};
		const { ctx } = makeCtx(session);
		expect(handleFileCommand({ type: "make_dir", path: "/denied", setAsCwd: false }, ctx)).toBe(true);
		await vi.waitFor(() =>
			expect(session.emitNotice).toHaveBeenCalledWith(
				"error",
				"创建目录失败：EACCES",
				"Failed to create directory: EACCES",
			),
		);
	});

	it("terminal_input 降级分支按 ownerKind=client 优先路由到 getUserTerminalManager 且 paste 安全处理 null 拒绝", async () => {
		const userTm = { input: vi.fn() };
		const convTm = { input: vi.fn() };
		const sent: unknown[] = [];
		const session = {
			emitNotice: vi.fn(),
			terminals: {
				getUserTerminalManager: vi.fn(() => userTm),
				getTerminalManager: vi.fn(() => convTm),
			},
		};
		const { ctx } = makeCtx(session, {
			send: (m) => sent.push(m),
			nativeCliPaste: {
				clientId: "c1",
				dataDir: "/tmp",
				settings: {} as any,
				send: (m) => sent.push(m),
				materializeAttachments: vi.fn(() => Promise.reject(null)),
			},
		});
		expect(
			handleTerminalCommand(
				{ type: "terminal_input", terminalId: "t1", ownerKind: "client", data: "ls\n" } as ClientMessage,
				ctx,
			),
		).toBe(true);
		expect(userTm.input).toHaveBeenCalledWith("t1", "ls\n");
		expect(convTm.input).not.toHaveBeenCalled();

		// terminal_cli_paste 遇非 Error/null 拒绝不发生二次异常，正常回执 ok: false
		(session.terminals as any).getTerminalManager = vi.fn(() => ({
			captureNativeCliPasteTarget: vi.fn(() => ({
				cwd: "/work",
				signal: new AbortController().signal,
				paste: vi.fn(),
			})),
		}));
		expect(
			handleTerminalCommand(
				{ type: "terminal_cli_paste", requestId: "req-null", terminalId: "t2", data: "hi" } as ClientMessage,
				ctx,
			),
		).toBe(true);
		await vi.waitFor(() =>
			expect(sent).toContainEqual(
				expect.objectContaining({
					type: "terminal_cli_paste_result",
					requestId: "req-null",
					ok: false,
					error: "unknown error",
				}),
			),
		);
	});
});
