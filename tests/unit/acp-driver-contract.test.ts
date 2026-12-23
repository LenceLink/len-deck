import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, vi } from "vitest";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { ServerMessage, UiState } from "../../server/protocol.js";
import type { UniversalSession } from "../../server/universal/universal-session.js";

const { spawnMock, realSpawnRef } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	realSpawnRef: { current: null as null | ((...args: any[]) => any) },
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	realSpawnRef.current = actual.spawn;
	return { ...actual, spawn: spawnMock };
});

vi.mock("../../server/engine-cli.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/engine-cli.js")>();
	return {
		...actual,
		resolveEngineCliLaunch: vi.fn(() => ({ file: "fake-acp", args: [] })),
		probeEngineCliVersion: vi.fn(async () => ({ available: true, version: "1.0.0" })),
	};
});

vi.mock("../../server/universal/acp/launch.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/universal/acp/launch.js")>();
	const launch = { file: "fake-acp", args: [] };
	return {
		...actual,
		resolveAcpAdapterLaunch: vi.fn(() => launch),
		ensureAcpAdapterLaunch: vi.fn(async () => launch),
		hasAcpAdapterAvailable: vi.fn(() => true),
	};
});

vi.mock("../../server/domains/billion-context-proxy.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/domains/billion-context-proxy.js")>();
	return {
		...actual,
		buildClaudeBillionContextEnv: vi.fn(async () => ({ env: {}, port: 0 })),
		resolveBiliMcpScript: vi.fn(() => null),
	};
});

import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import { CodebuddyAcpDriver } from "../../server/universal/drivers/codebuddy-acp.js";
import { ClaudeAcpDriver } from "../../server/universal/drivers/claude-acp-driver.js";
import { CodexAcpDriver, setCodexPermissionMode } from "../../server/universal/drivers/codex-acp-driver.js";
import { QoderAcpDriver } from "../../server/universal/drivers/qoder-acp.js";
import { CursorAcpDriver } from "../../server/universal/drivers/cursor-acp.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { setClaudePermissionMode } from "../../server/universal/drivers/claude-code.js";
import { UniversalSession as UniversalSessionClass } from "../../server/universal/universal-session.js";
import {
	CONTRACT_APPROVAL_PROMPT,
	CONTRACT_BLOCK_PROMPT,
	CONTRACT_CRASH_PROMPT,
	CONTRACT_HANDSHAKE_TIMEOUT_PROMPT,
	CONTRACT_QUESTION_PROMPT,
	CONTRACT_SYMLINK_PROMPT,
	defineDriverContract,
	foldLatestState,
	type DriverContractHarness,
} from "../helpers/driver-contract.js";

type DriverName = "codebuddy" | "claude" | "codex" | "qoder" | "cursor" | "agy";

interface PendingServerRequest {
	kind: "permission" | "question";
	promptId: number;
}

interface FakeAcpState {
	driverName: DriverName;
	failNextInitialize: boolean;
	sessionSeq: number;
	serverReqSeq: number;
	pendingPromptIds: Set<number>;
	children: FakeAcpChild[];
}

type FakeAcpChild = EventEmitter & {
	stdin: PassThrough;
	stdout: PassThrough;
	stderr: PassThrough;
	kill: ReturnType<typeof vi.fn>;
	messages: any[];
	exitCode: number | null;
	killed: boolean;
	crash(): void;
};

/** 构造可编程假 ACP stdio 子进程：按驱动方言模拟普通回合、审批、问卷、插队、崩溃与握手失败。 */
function makeFakeAcpChild(state: FakeAcpState): FakeAcpChild {
	let buffer = "";
	let closed = false;
	let sessionId = "";
	let pendingPromptId: number | undefined;
	const pendingServer = new Map<string, PendingServerRequest>();

	const finishClose = (code: number) => {
		if (closed) return;
		closed = true;
		if (pendingPromptId !== undefined) {
			state.pendingPromptIds.delete(pendingPromptId);
			pendingPromptId = undefined;
		}
		child.exitCode = code;
		child.emit("close", code);
		child.stdout.end();
		child.stderr.end();
	};

	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(() => {
			child.killed = true;
			finishClose(0);
			return true;
		}),
		messages: [] as any[],
		exitCode: null as number | null,
		killed: false,
		crash() {
			finishClose(1);
		},
	}) as FakeAcpChild;
	child.stdin.on("end", () => finishClose(0));

	function sendJson(payload: Record<string, unknown>): void {
		if (closed) return;
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
	}

	function emitUpdate(update: Record<string, unknown>, targetSessionId = sessionId): void {
		sendJson({ method: "session/update", params: { sessionId: targetSessionId || "sid", update } });
	}

	function respond(msg: any, result: unknown): void {
		if (msg.id === undefined) return;
		sendJson({ id: msg.id, result });
	}

	function respondError(msg: any, code: number, message: string): void {
		if (msg.id === undefined) return;
		sendJson({ id: msg.id, error: { code, message } });
	}

	function completePrompt(text?: string, targetSessionId = sessionId): void {
		if (pendingPromptId === undefined) return;
		const id = pendingPromptId;
		pendingPromptId = undefined;
		state.pendingPromptIds.delete(id);
		if (text) {
			emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, targetSessionId);
		}
		sendJson({
			id,
			result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
		});
	}

	function schedule(fn: () => void, ms = 0): void {
		const timer = setTimeout(fn, ms);
		timer.unref?.();
	}

	function initializeResult(): Record<string, unknown> {
		const base = {
			protocolVersion: 1,
			agentCapabilities: { loadSession: true, sessionCapabilities: { fork: true } },
		};
		// Claude ACP 通过 _meta.steering.supported 声明 _session/steering 能力
		return state.driverName === "claude" ? { ...base, _meta: { steering: { supported: true } } } : base;
	}

	function handleSteer(msg: any, kind: "codebuddy" | "claude"): void {
		if (pendingPromptId === undefined) {
			if (kind === "codebuddy") respond(msg, { steered: false, reason: "idle" });
			else respond(msg, { outcome: "promptRequired", reason: "当前会话已空闲" });
			return;
		}
		if (kind === "codebuddy") respond(msg, { steered: true });
		else respond(msg, { outcome: "injected" });
		// 等驱动把插话响应回流到宿主后，再结束原阻塞回合
		schedule(() => completePrompt("插队内容已接收"), 30);
	}

	function handlePrompt(msg: any): void {
		// AGY 并发 session/prompt steer：新 prompt 到达时旧的阻塞 prompt 立即返回，由新 prompt 接管收尾
		if (state.driverName === "agy" && pendingPromptId !== undefined) {
			const oldId = pendingPromptId;
			pendingPromptId = undefined;
			state.pendingPromptIds.delete(oldId);
			sendJson({
				id: oldId,
				result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
			});
		}
		const promptSid =
			typeof msg.params?.sessionId === "string" && msg.params.sessionId ? msg.params.sessionId : sessionId;
		sessionId = promptSid;
		const promptBlocks: any[] = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
		const text = promptBlocks.map((block) => (typeof block?.text === "string" ? block.text : "")).join("");
		pendingPromptId = msg.id;
		state.pendingPromptIds.add(msg.id);
		if (text.includes(CONTRACT_CRASH_PROMPT)) {
			emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "崩溃前已输出的部分内容" } });
			schedule(() => child.crash(), 5);
			return;
		}
		if (text.includes(CONTRACT_BLOCK_PROMPT)) {
			emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "等待交互..." } });
			return;
		}
		if (text.includes(CONTRACT_APPROVAL_PROMPT)) {
			emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "需要工具审批..." } });
			const reqId = `srv-perm-${++state.serverReqSeq}`;
			pendingServer.set(reqId, { kind: "permission", promptId: msg.id });
			sendJson({
				id: reqId,
				method: "session/request_permission",
				params: {
					sessionId,
					toolCall: {
						toolCallId: "call-approval-1",
						title: "bash",
						kind: "execute",
						rawInput: { command: "echo contract-approval" },
					},
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "allow-always", name: "Allow always", kind: "allow_always" },
					],
				},
			});
			return;
		}
		if (text.includes(CONTRACT_QUESTION_PROMPT)) {
			emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "需要用户确认..." } });
			const reqId = `srv-question-${++state.serverReqSeq}`;
			pendingServer.set(reqId, { kind: "question", promptId: msg.id });
			if (state.driverName === "codebuddy") {
				// CodeBuddy 用 AskUserQuestion 权限请求承载问卷
				sendJson({
					id: reqId,
					method: "session/request_permission",
					params: {
						sessionId,
						toolCall: {
							toolCallId: "call-ask-1",
							_meta: { "codebuddy.ai/toolName": "AskUserQuestion" },
							rawInput: {
								questions: [
									{
										question: "请选择方案",
										header: "方案",
										options: [{ label: "同意" }, { label: "拒绝" }],
									},
								],
							},
						},
						options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
					},
				});
			} else {
				sendJson({
					id: reqId,
					method: "elicitation/create",
					params: {
						sessionId,
						toolCallId: "call-elicit-1",
						mode: "form",
						message: "请选择方案",
						requestedSchema: {
							type: "object",
							properties: {
								question_0: {
									type: "string",
									title: "请选择方案",
									oneOf: [
										{ const: "A", title: "同意" },
										{ const: "B", title: "拒绝" },
									],
								},
							},
						},
					},
				});
			}
			return;
		}
		emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "分析请求：" } });
		const reply = text.includes(CONTRACT_SYMLINK_PROMPT) ? "已处理符号链接工作区检查" : `已处理：${text}`;
		completePrompt(reply);
	}

	function handleMessage(msg: any): void {
		if (msg.method !== undefined) {
			if (msg.method === "initialized") return;
			switch (msg.method) {
				case "initialize":
					if (state.failNextInitialize) {
						state.failNextInitialize = false;
						respondError(msg, -32000, "initialize handshake failed");
						return;
					}
					respond(msg, initializeResult());
					return;
				case "session/new":
					sessionId = `sess-${state.driverName}-${++state.sessionSeq}`;
					respond(msg, { sessionId, modes: { availableModes: ["default", "bypassPermissions"] } });
					return;
				case "session/load":
				case "session/resume": {
					const requested = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
					sessionId = requested || sessionId || `sess-${state.driverName}-${++state.sessionSeq}`;
					respond(msg, { sessionId });
					return;
				}
				case "session/set_mode":
				case "session/set_model":
				case "session/set_config_option":
				case "session/close":
				case "authenticate":
				case "_codebuddy.ai/resolveInterruption":
				case "session/cancel":
					respond(msg, {});
					return;
				case "session/prompt":
					handlePrompt(msg);
					return;
				case "session/steer":
					handleSteer(msg, "codebuddy");
					return;
				case "_session/steering":
					handleSteer(msg, "claude");
					return;
				default:
					respond(msg, {});
					return;
			}
		}
		if (msg.id === undefined) return;
		const pending = pendingServer.get(String(msg.id));
		if (!pending) return;
		pendingServer.delete(String(msg.id));
		schedule(() => completePrompt(pending.kind === "permission" ? "审批通过，工具执行完成" : "已收到问卷答案"), 5);
	}

	child.stdin.on("data", (chunk: Buffer) => {
		if (closed) return;
		buffer += chunk.toString();
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (line) {
				try {
					const msg = JSON.parse(line);
					child.messages.push(msg);
					handleMessage(msg);
				} catch {
					// 忽略非 JSON 噪声行
				}
			}
			index = buffer.indexOf("\n");
		}
	});

	state.children.push(child);
	return child;
}

let activeState: FakeAcpState | undefined;

beforeEach(() => {
	activeState = undefined;
	spawnMock.mockReset();
	spawnMock.mockImplementation((cmd: unknown, args: unknown, opts: unknown) => {
		if (String(cmd) === "fake-acp" && activeState) return makeFakeAcpChild(activeState);
		return realSpawnRef.current!(cmd, args, opts);
	});
});

async function waitForIdle(session: UniversalSession, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (session.isStreaming) {
		if (Date.now() >= deadline) throw new Error(`等待会话空闲超时（${timeoutMs}ms）`);
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
}

async function waitForCondition(cond: () => boolean, timeoutMs = 3000, label = "条件"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() >= deadline) throw new Error(`等待${label}超时（${timeoutMs}ms）`);
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
}

interface HarnessOptions {
	driverName: DriverName;
	tempDir: string;
	workspaceDir: string;
}

function buildDriver(opts: HarnessOptions): BaseAgentDriver {
	const { driverName, tempDir, workspaceDir } = opts;
	if (driverName === "codebuddy") {
		const driver = new CodebuddyAcpDriver(workspaceDir, {
			executablePath: "fake-acp",
			historyBaseDir: `${tempDir}/codebuddy-history`,
		});
		driver.setPermissionMode("default");
		return driver;
	}
	if (driverName === "claude") {
		setClaudePermissionMode("bypassPermissions");
		return new ClaudeAcpDriver(workspaceDir, { acpExecutablePath: "fake-acp", autoInstall: false });
	}
	if (driverName === "codex") {
		setCodexPermissionMode("agent");
		return new CodexAcpDriver(workspaceDir, { acpExecutablePath: "fake-acp", autoInstall: false });
	}
	if (driverName === "agy") {
		const driver = new AgyAcpDriver(workspaceDir, { executablePath: "fake-acp" });
		driver.setPermissionMode("default");
		return driver;
	}
	if (driverName === "cursor") {
		const driver = new CursorAcpDriver(workspaceDir, { executablePath: "fake-acp" });
		driver.setPermissionMode("default");
		return driver;
	}
	const driver = new QoderAcpDriver(workspaceDir, { executablePath: "fake-acp" });
	driver.setPermissionMode("default");
	return driver;
}

function createAcpHarness(opts: HarnessOptions): DriverContractHarness {
	const state: FakeAcpState = {
		driverName: opts.driverName,
		failNextInitialize: false,
		sessionSeq: 0,
		serverReqSeq: 0,
		pendingPromptIds: new Set(),
		children: [],
	};
	activeState = state;
	const driver = buildDriver(opts);
	const frames: ServerMessage[] = [];
	const store = new UniversalSessionStore(opts.tempDir, opts.driverName);
	const stateStore = new ClientStateStore(`${opts.tempDir}/client-state.json`);
	const clientId = `contract-${opts.driverName}`;
	// 插队提交延迟设为 0，让 steer 场景走即时提交路径
	stateStore.saveSettings(clientId, { agySteerDelaySec: 0 });
	const session = new UniversalSessionClass({
		clientId,
		cwd: opts.workspaceDir,
		dataDir: opts.tempDir,
		send: (msg) => frames.push(msg),
		store,
		stateStore,
		driver,
	});
	let cleanedUp = false;
	return {
		session,
		getDriver: () => driver,
		getLatestState: (): UiState | undefined => foldLatestState(frames),
		getFrames: () => frames,
		sendMessage: async (text: string) => {
			// 握手超时场景：在标记消息发出前武装一次性 initialize 失败
			if (text.includes(CONTRACT_HANDSHAKE_TIMEOUT_PROMPT)) state.failNextInitialize = true;
			await session.prompt(text);
		},
		waitForIdle: (timeoutMs = 5000) => waitForIdle(session, timeoutMs),
		cleanup: async () => {
			if (cleanedUp) return;
			cleanedUp = true;
			// 先销毁驱动再销毁会话，避免会话销毁时把仍存活的驱动归还全局闲置池
			await Promise.resolve(driver.dispose()).catch(() => undefined);
			session.dispose();
			await store.flush();
			await stateStore.flush();
			if (opts.driverName === "codebuddy") (driver as CodebuddyAcpDriver).setPermissionMode("autoPick");
			if (opts.driverName === "claude") setClaudePermissionMode(null);
			if (opts.driverName === "codex") setCodexPermissionMode(null);
		},
	};
}

const sharedHooks = {
	beforeSteer: async () => {
		// 等假子进程真正收到阻塞 session/prompt 后再发插队请求，避免握手阶段提前判定空闲
		await waitForCondition(
			() => Boolean(activeState && activeState.pendingPromptIds.size > 0),
			3000,
			"阻塞回合到达假子进程",
		);
	},
};

defineDriverContract("CodebuddyAcpDriver (ACP)", {
	capabilities: {
		multiTurn: true,
		abort: true,
		steer: true,
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	},
	hooks: sharedHooks,
	createHarness: async ({ tempDir, workspaceDir }) =>
		createAcpHarness({ driverName: "codebuddy", tempDir, workspaceDir }),
});

defineDriverContract("ClaudeAcpDriver (ACP)", {
	capabilities: {
		multiTurn: true,
		abort: true,
		steer: true,
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	},
	hooks: sharedHooks,
	createHarness: async ({ tempDir, workspaceDir }) => createAcpHarness({ driverName: "claude", tempDir, workspaceDir }),
});

defineDriverContract("CodexAcpDriver (ACP)", {
	capabilities: {
		multiTurn: true,
		abort: true,
		steer: { unsupported: "Codex ACP 驱动未实现 steerTurn 且不声明 _session/steering 能力，流式中发送走宿主降级路径" },
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	},
	createHarness: async ({ tempDir, workspaceDir }) => createAcpHarness({ driverName: "codex", tempDir, workspaceDir }),
});

defineDriverContract("QoderAcpDriver (ACP)", {
	capabilities: {
		multiTurn: true,
		abort: true,
		steer: { unsupported: "Qoder ACP 声明 steerAsQueue=true，流式中发送由宿主排队而非中途插队" },
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	},
	createHarness: async ({ tempDir, workspaceDir }) => createAcpHarness({ driverName: "qoder", tempDir, workspaceDir }),
});

defineDriverContract("CursorAcpDriver (ACP)", {
	capabilities: {
		multiTurn: true,
		abort: true,
		steer: { unsupported: "Cursor ACP 声明 steerAsQueue=true，流式中发送由宿主排队而非中途插队" },
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	},
	createHarness: async ({ tempDir, workspaceDir }) => createAcpHarness({ driverName: "cursor", tempDir, workspaceDir }),
});

defineDriverContract("AgyAcpDriver (ACP)", {
	capabilities: {
		multiTurn: true,
		abort: true,
		steer: true,
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	},
	hooks: sharedHooks,
	createHarness: async ({ tempDir, workspaceDir }) => createAcpHarness({ driverName: "agy", tempDir, workspaceDir }),
});
