import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { pickAcpPermissionOption } from "../../server/universal/acp/protocol-helpers.js";
import { agyEngineModeFor, handleAgyPermissionRequest } from "../../server/universal/drivers/agy-acp-protocol.js";
import { attachFakePersistentConnection } from "../helpers/agy-acp-test-harness.js";
import { AgyAcpDriver, buildAgyAcpSpawnArgs } from "../../server/universal/drivers/agy-acp.js";
import {
	CLAUDE_PERMISSION_MODE_OPTIONS,
	ClaudeCodeDriver,
	currentClaudePermissionMode,
	setClaudePermissionMode,
} from "../../server/universal/drivers/claude-code.js";
import { CodebuddyAcpDriver } from "../../server/universal/drivers/codebuddy-acp.js";
import {
	applyUserPermissionMode,
	resolveNewChatPermissionMode,
	restoreConversationPermissionMode,
} from "../../server/universal/permission-mode-state.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function createMockProc() {
	const written: string[] = [];
	const proc = {
		exitCode: null,
		killed: false,
		stdin: {
			writable: true,
			end: vi.fn(),
			write: vi.fn((chunk: string) => {
				written.push(chunk);
				return true;
			}),
		},
	} as unknown as ChildProcess;
	return { proc, written };
}

function createTurnSink(withApproval: boolean) {
	const onApprovalRequest = vi.fn();
	const sink: AgentEventSink = {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolUpdate: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
		...(withApproval ? { supportsApproval: true, onApprovalRequest } : {}),
	};
	return { sink, onApprovalRequest };
}

describe("全引擎权限模式选择器与审批语义统一", () => {
	afterEach(() => {
		// 恢复各引擎默认模式，避免单测间互相污染
		new AgyAcpDriver("/tmp/reset").setPermissionMode("bypassPermissions");
		new CodebuddyAcpDriver("/tmp/reset").setPermissionMode("autoPick");
		setClaudePermissionMode(null);
	});

	it("AGY 暴露官方 4 项（含 auto）+ bypassPermissions + autoPick，并按 skipPermissions 组装启动参数", () => {
		const driver = new AgyAcpDriver("/tmp/agy-mode-test");
		expect(driver.permissionModeOptions()).toEqual([
			"default",
			"acceptEdits",
			"plan",
			"auto",
			"bypassPermissions",
			"autoPick",
		]);
		expect(driver.currentPermissionMode()).toBe("bypassPermissions");
		expect(agyEngineModeFor("auto")).toBe("auto");

		const withSkip = buildAgyAcpSpawnArgs("/tmp/agy-mode-test", {
			skipPermissions: true,
			quickAskDir: "/tmp/qa",
		});
		expect(withSkip).toContain("--dangerously-skip-permissions");
		expect(withSkip).not.toContain("--app-data-dir");

		const withoutSkip = buildAgyAcpSpawnArgs("/tmp/agy-mode-test", {
			skipPermissions: false,
			quickAskDir: "/tmp/qa",
		});
		expect(withoutSkip).not.toContain("--dangerously-skip-permissions");
		expect(withoutSkip).not.toContain("--app-data-dir");
	});

	it("AGY bypassPermissions 下收到 request_permission 不静默放行，弹出审批卡并按用户答复回写（不选 allow_always）", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		driver.setPermissionMode("bypassPermissions");
		const { sink, onApprovalRequest } = createTurnSink(true);
		const turn = {
			sessionId: "sid-1",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		};
		driver.activeTurns.set("sid-1", turn as any);
		const run = { pendingApprovals: new Map() };
		(driver as any).active = run;

		const options = [
			{ optionId: "opt-allow-always", kind: "allow_always", name: "Allow always" },
			{ optionId: "opt-allow-once", kind: "allow_once", name: "Allow once" },
			{ optionId: "opt-reject-once", kind: "reject_once", name: "Reject" },
		];
		const host = {
			permissionMode: "bypassPermissions",
			activeTurns: driver.activeTurns,
			pendingElicitations: new Map(),
			completedElicitationOutputs: new Map(),
			getActiveAcpRun: () => run,
		};
		const resultPromise = handleAgyPermissionRequest(
			host as any,
			{
				params: {
					sessionId: "sid-1",
					toolCall: { toolCallId: "tc-1", title: "run_command", rawInput: { command: "rm -rf /tmp/demo" } },
					options,
				},
			},
			{ sessionId: "sid-1", sink, connection: { respond: vi.fn() } } as any,
		);

		await Promise.resolve();
		expect(onApprovalRequest).toHaveBeenCalledTimes(1);
		const [requestId, toolName, params, extra] = onApprovalRequest.mock.calls[0];
		expect(requestId).toMatch(/^agyperm:/);
		expect(toolName).toBe("run_command");
		expect(params).toEqual({ command: "rm -rf /tmp/demo" });
		expect(extra).toEqual({ suggestions: options, disableEdit: true });

		expect(await driver.respondApproval(requestId, "approve")).toBe(true);
		expect(await resultPromise).toEqual({ outcome: { outcome: "selected", optionId: "opt-allow-once" } });
		expect(await driver.respondApproval(requestId, "approve")).toBe(false);
	});

	it("AGY autoPick 仅选 allow_once 或通用 allow，绝不选 allow_always", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		driver.setPermissionMode("autoPick");
		const { sink, onApprovalRequest } = createTurnSink(true);
		driver.activeTurns.set("sid-auto", {
			sessionId: "sid-auto",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		} as any);
		const host = {
			permissionMode: "autoPick",
			activeTurns: driver.activeTurns,
			pendingElicitations: new Map(),
			completedElicitationOutputs: new Map(),
			getActiveAcpRun: () => undefined,
		};
		const ctx = { sessionId: "sid-auto", sink, connection: { respond: vi.fn() } } as any;

		// 有 allow_always 和 allow_once 时，必须选 allow_once
		expect(
			await handleAgyPermissionRequest(
				host as any,
				{
					params: {
						sessionId: "sid-auto",
						options: [
							{ optionId: "opt-always", kind: "allow_always" },
							{ optionId: "opt-once", kind: "allow_once" },
						],
					},
				},
				ctx,
			),
		).toEqual({ outcome: { outcome: "selected", optionId: "opt-once" } });
		expect(onApprovalRequest).not.toHaveBeenCalled();

		// 只有 allow_always 时，拒绝选用并回 cancelled
		expect(
			await handleAgyPermissionRequest(
				host as any,
				{
					params: {
						sessionId: "sid-auto",
						options: [{ optionId: "opt-always", kind: "allow_always" }],
					},
				},
				ctx,
			),
		).toEqual({ outcome: { outcome: "cancelled" } });
	});

	it("AGY 对话生成中跨 bypassPermissions 边界切换不杀进程，空闲时切换才停旧进程", () => {
		const driver = new AgyAcpDriver("/tmp/agy-switch-test");
		attachFakePersistentConnection(driver);
		const stopSpy = vi.spyOn(driver, "stopPersistentProcess").mockImplementation(() => {});
		driver.activeSkipPermissions = true;
		driver.activeTurns.set("sid-busy", {
			sessionId: "sid-busy",
			sink: createTurnSink(true).sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		});

		// 生成中跨界切换到 default：不中断
		driver.setPermissionMode("default");
		expect(stopSpy).not.toHaveBeenCalled();

		// 清空活跃回合后切回 bypassPermissions 或 default：空闲立即停旧进程
		driver.activeTurns.clear();
		driver.setPermissionMode("plan");
		expect(stopSpy).toHaveBeenCalledTimes(1);
	});

	it("AGY 非 autoPick 且无审批通道时回 cancelled 而非偷偷放行", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-approval-test");
		driver.setPermissionMode("bypassPermissions");
		const { sink } = createTurnSink(false);
		driver.activeTurns.set("sid-3", {
			sessionId: "sid-3",
			sink,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set(),
			seenToolEnds: new Set(),
			pendingToolOutputs: new Map(),
		} as any);
		const host = {
			permissionMode: "bypassPermissions",
			activeTurns: driver.activeTurns,
			pendingElicitations: new Map(),
			completedElicitationOutputs: new Map(),
			getActiveAcpRun: () => undefined,
		};
		expect(
			await handleAgyPermissionRequest(
				host as any,
				{
					params: {
						sessionId: "sid-3",
						toolCall: { title: "run_command" },
						options: [{ optionId: "opt-allow-once", kind: "allow_once" }],
					},
				},
				{ sessionId: "sid-3", sink, connection: { respond: vi.fn() } } as any,
			),
		).toEqual({ outcome: { outcome: "cancelled" } });
	});

	it("CodeBuddy autoPick 仅选 allow_once（不选 allow_always），bypassPermissions 无审批通道回 cancelled", async () => {
		const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const tempDir = mkdtempSync(join(tmpdir(), "cb-approval-"));
		const scriptPath = join(tempDir, "fake-acp.mjs");
		const logPath = join(tempDir, "responses.jsonl");
		// 用真实 node 假 ACP 子进程黑盒验证权限响应，不依赖任何内部私有字段。
		writeFileSync(
			scriptPath,
			[
				'import { appendFileSync } from "node:fs";',
				"const logPath = process.argv[2];",
				'let promptId = null; let buf = "";',
				'const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");',
				"function handle(msg) {",
				'  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1 } });',
				'  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: "sid-cb" } });',
				'  if (["session/set_mode", "session/set_config_option", "session/set_model"].includes(msg.method)) return send({ id: msg.id, result: {} });',
				'  if (msg.method === "session/prompt") {',
				"    promptId = msg.id;",
				'    const text = (msg.params?.prompt ?? []).map((b) => b?.text ?? "").join("");',
				'    if (text.includes("bypass")) {',
				'      send({ id: 202, method: "session/request_permission", params: { sessionId: "sid-cb", options: [{ optionId: "cb-once", kind: "allow_once" }] } });',
				"    } else {",
				'      send({ id: 201, method: "session/request_permission", params: { sessionId: "sid-cb", options: [{ optionId: "cb-always", kind: "allow_always" }, { optionId: "cb-once", kind: "allow_once" }] } });',
				"    }",
				"    return;",
				"  }",
				"  if (msg.id !== undefined && msg.method === undefined) {",
				'    appendFileSync(logPath, JSON.stringify(msg) + "\\n");',
				'    if (msg.id === 201 || msg.id === 202) send({ id: promptId, result: { stopReason: "end_turn" } });',
				"  }",
				"}",
				'process.stdin.on("data", (chunk) => {',
				"  buf += chunk.toString();",
				"  let idx;",
				'  while ((idx = buf.indexOf("\\n")) >= 0) {',
				"    const line = buf.slice(0, idx).trim();",
				"    buf = buf.slice(idx + 1);",
				"    if (!line) continue;",
				"    try { handle(JSON.parse(line)); } catch {}",
				"  }",
				"});",
				'process.stdin.on("end", () => process.exit(0));',
			].join("\n"),
		);
		const driver = new CodebuddyAcpDriver(tempDir);
		(driver as unknown as { resolveLaunch: (cwd: string) => { file: string; args: string[] } }).resolveLaunch = () => ({
			file: process.execPath,
			args: [scriptPath, logPath],
		});
		try {
			driver.setPermissionMode("autoPick");
			const autoSink = createTurnSink(false);
			await driver.sendPrompt("autoPick case", undefined, autoSink.sink);
			expect(autoSink.onApprovalRequest).not.toHaveBeenCalled();
			const first = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(first).toEqual([
				{
					jsonrpc: "2.0",
					id: 201,
					result: { outcome: { outcome: "selected", optionId: "cb-once" } },
				},
			]);

			driver.setPermissionMode("bypassPermissions");
			const bypassSink = createTurnSink(false);
			await driver.sendPrompt("bypass case", undefined, bypassSink.sink);
			expect(bypassSink.onApprovalRequest).not.toHaveBeenCalled();
			const all = readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(all[1]).toEqual({
				jsonrpc: "2.0",
				id: 202,
				result: { outcome: { outcome: "cancelled" } },
			});
		} finally {
			driver.setPermissionMode("autoPick");
			await driver.dispose();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("Claude Code 支持 autoPick 自动单次放行，且 bypassPermissions 下收到 can_use_tool 仍弹出审批", () => {
		expect(CLAUDE_PERMISSION_MODE_OPTIONS).toContain("autoPick");
		const driver = new ClaudeCodeDriver("/tmp/claude-approval-test");
		const written: string[] = [];
		(driver as unknown as { activeStdin: { destroyed: boolean; write: (s: string) => boolean } }).activeStdin = {
			destroyed: false,
			write: (s: string) => {
				written.push(s);
				return true;
			},
		};
		const { sink, onApprovalRequest } = createTurnSink(true);
		const handleControl = (
			driver as unknown as { handleControlRequest: (ev: Record<string, unknown>, s: AgentEventSink) => void }
		).handleControlRequest.bind(driver);

		// autoPick：直接回复单次 allow，不弹窗
		setClaudePermissionMode("autoPick");
		expect(currentClaudePermissionMode()).toBe("autoPick");
		handleControl(
			{ request_id: "req-auto", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } },
			sink,
		);
		expect(onApprovalRequest).not.toHaveBeenCalled();
		expect(JSON.parse(written[0])).toEqual({
			type: "control_response",
			response: { subtype: "success", request_id: "req-auto", response: { behavior: "allow" } },
		});

		// bypassPermissions：收到 can_use_tool 不自动放行，弹出审批卡
		setClaudePermissionMode("bypassPermissions");
		handleControl(
			{ request_id: "req-bp", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm" } } },
			sink,
		);
		expect(onApprovalRequest).toHaveBeenCalledTimes(1);
		expect(onApprovalRequest.mock.calls[0][0]).toBe("req-bp");
	});

	it("通用 ACP pickAcpPermissionOption 允许类决策不选 allow_always", () => {
		expect(
			pickAcpPermissionOption(
				[
					{ optionId: "always", kind: "allow_always" },
					{ optionId: "once", kind: "allow_once" },
				],
				"approve",
			),
		).toBe("once");
		expect(pickAcpPermissionOption([{ optionId: "always", kind: "allow_always" }], "approve")).toBeUndefined();
		expect(pickAcpPermissionOption([{ optionId: "allow", kind: "allow" }], "approve")).toBe("allow");
	});

	it("新会话权限模式单独按引擎持久化，历史会话按会话记录恢复且不污染新会话默认项", () => {
		const driver = new AgyAcpDriver("/tmp/agy-perm-state");
		const savedNewChat = new Map<string, string>();
		const stateStore = {
			getSettings: () => ({}) as never,
			getNewChatPermissionMode: (eng?: string) => savedNewChat.get(eng || "pi"),
			saveNewChatPermissionMode: (mode: string, eng?: string) => {
				savedNewChat.set(eng || "pi", mode);
			},
		};
		const ctx = { engine: "agy-acp", clientId: "c1", driver, stateStore };

		// 1. AGY 初始无保存项时默认 bypassPermissions
		expect(resolveNewChatPermissionMode(ctx)).toBe("bypassPermissions");

		// 2. 在空白新会话中切换到 autoPick -> 写入新会话保存项
		const blankConv: UniversalConversation = {
			id: "uconv-new",
			title: "新对话",
			createdAt: 1,
			updatedAt: 1,
			messages: [],
		};
		const resNew = applyUserPermissionMode(ctx, "autoPick", blankConv, false);
		expect(resNew).toEqual({ ok: true, persistConv: false });
		expect(savedNewChat.get("agy-acp")).toBe("autoPick");
		expect(driver.currentPermissionMode()).toBe("autoPick");

		// 3. 切到历史会话（曾用 plan）-> 恢复为 plan，不改新会话保存项
		const historyConv: UniversalConversation = {
			id: "uconv-old",
			title: "历史",
			createdAt: 1,
			updatedAt: 2,
			lastPermissionMode: "plan",
			messages: [
				{ id: "m1", role: "user", content: "hi", timestamp: 1 } as unknown as UniversalConversation["messages"][number],
			],
		};
		expect(restoreConversationPermissionMode(ctx, historyConv)).toBe(true);
		expect(driver.currentPermissionMode()).toBe("plan");
		expect(savedNewChat.get("agy-acp")).toBe("autoPick");

		// 4. 在历史会话里改为 default -> 仅更新该历史会话并需落盘，不污染新会话保存项
		const resHist = applyUserPermissionMode(ctx, "default", historyConv, false);
		expect(resHist).toEqual({ ok: true, persistConv: true });
		expect(historyConv.lastPermissionMode).toBe("default");
		expect(savedNewChat.get("agy-acp")).toBe("autoPick");

		// 5. 再新建空白会话 -> 依然恢复上次新会话保存的 autoPick
		const anotherBlank: UniversalConversation = {
			id: "uconv-new-2",
			title: "新对话",
			createdAt: 3,
			updatedAt: 3,
			messages: [],
		};
		expect(restoreConversationPermissionMode(ctx, anotherBlank)).toBe(true);
		expect(driver.currentPermissionMode()).toBe("autoPick");
	});

	it("不同 AgyAcpDriver 实例的权限模式互相独立，跨会话/多客户端不互相覆盖", () => {
		const driverA = new AgyAcpDriver("/tmp/agy-iso-a");
		const driverB = new AgyAcpDriver("/tmp/agy-iso-b");
		expect(driverA.currentPermissionMode()).toBe("bypassPermissions");
		expect(driverB.currentPermissionMode()).toBe("bypassPermissions");

		driverA.setPermissionMode("autoPick");
		expect(driverA.currentPermissionMode()).toBe("autoPick");
		expect(driverB.currentPermissionMode()).toBe("bypassPermissions");

		driverB.setPermissionMode("plan");
		expect(driverA.currentPermissionMode()).toBe("autoPick");
		expect(driverB.currentPermissionMode()).toBe("plan");
	});

	it("AGY ACP 切换 auto 被底层拒绝时温和降级回退并触发 onPermissionModeFallback（不中断本轮）", async () => {
		const driver = new AgyAcpDriver("/tmp/agy-auto-fallback");
		const fallbacks: Array<{ requestedMode: string; fallbackMode: string; reason: string }> = [];
		driver.onPermissionModeFallback((ev) => fallbacks.push(ev));
		driver.setPermissionMode("auto");
		expect(driver.currentPermissionMode()).toBe("auto");

		const conn = {
			isAlive: () => true,
			request: vi.fn(async () => {
				throw new Error("Auto mode is not available: it needs the OS terminal sandbox");
			}),
		};
		// 模拟首轮 configureSession（throwOnError = true）：不抛错，温和降级到 default
		await expect((driver as any).applyEnginePermissionMode(conn, "sid-auto", true)).resolves.toBeUndefined();
		expect(driver.currentPermissionMode()).toBe("default");
		expect(fallbacks).toEqual([
			{
				requestedMode: "auto",
				fallbackMode: "default",
				reason: "Auto mode is not available: it needs the OS terminal sandbox",
			},
		]);
	});

	it("agy-session-sync 同步写回会话时保留 existing.lastPermissionMode", () => {
		const src = readFileSync(join(process.cwd(), "server", "universal", "agy-session-sync.ts"), "utf8");
		expect(src).toContain("existing?.lastPermissionMode ? { lastPermissionMode: existing.lastPermissionMode } : {}");
	});
});
