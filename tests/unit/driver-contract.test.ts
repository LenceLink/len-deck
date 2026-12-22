/**
 * 驱动统一合约测试：
 * 1) ContractFakeDriver 在真实 UniversalSession 上跑通全部 9 项合约；
 * 2) 既有 MockAgentDriver 跑基础合约（multiTurn / symlinkCwd），未实现项显式 skip；
 * 3) validateContractCapabilities 能力声明校验元测试。
 */
import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { BaseAgentDriver, type AgentCapabilities, type AgentEventSink } from "../../server/universal/driver-base.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import type { PromptAttachment, QuestionAnswer, ServerMessage, UiQuestion } from "../../server/protocol.js";
import {
	CONTRACT_APPROVAL_PROMPT,
	CONTRACT_BLOCK_PROMPT,
	CONTRACT_CRASH_PROMPT,
	CONTRACT_HANDSHAKE_TIMEOUT_PROMPT,
	CONTRACT_QUESTION_PROMPT,
	defineDriverContract,
	foldLatestState,
	validateContractCapabilities,
	type ContractCapabilitySupport,
	type DriverContractCapabilities,
	type DriverContractHarness,
} from "../helpers/driver-contract.js";

/** 等待会话空闲：轮询 !session.isStreaming，超时显式抛错 */
async function waitForIdle(session: UniversalSession, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (session.isStreaming) {
		if (Date.now() >= deadline) throw new Error(`等待会话空闲超时（${timeoutMs}ms）`);
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
}

/**
 * 干净可控的合约假驱动：
 * - 普通 prompt 正常输出；阻塞 prompt 可被 abort 或 steerTurn 收敛；
 * - 支持审批/提问交互；可注入 EOF 崩溃与一次性 createSession 握手超时；
 * - 多轮复用 createSession 产出的会话 ID。
 */
class ContractFakeDriver extends BaseAgentDriver {
	readonly id = "contract-fake";
	readonly name = "Contract Fake Driver";
	readonly capabilities: AgentCapabilities = { supportsAskUser: true };
	private sessionCounter = 0;
	private currentSessionId: string | null = null;
	private aborted = false;
	private failNextCreateSession = false;
	private abortWaiter: (() => void) | null = null;
	private steerWaiter: ((text: string) => void) | null = null;
	private blockedReadyResolvers: Array<() => void> = [];
	private approvalWaiter: { requestId: string; resolve: (decision: "approve" | "edit" | "deny") => void } | null = null;
	private questionWaiter: {
		requestId: string;
		resolve: (answers: QuestionAnswer[], cancelled?: boolean) => void;
	} | null = null;

	/** 武装一次性 createSession 握手超时失败（下一次 createSession 抛错后自动解除） */
	armHandshakeTimeoutOnce(): void {
		this.failNextCreateSession = true;
	}
	async createSession(): Promise<string> {
		if (this.failNextCreateSession) {
			this.failNextCreateSession = false;
			throw new Error("握手超时：createSession 等待引擎就绪超时");
		}
		const id = `contract-session-${++this.sessionCounter}`;
		this.currentSessionId = id;
		return id;
	}
	async resumeSession(sessionId: string): Promise<void> {
		this.currentSessionId = sessionId;
	}
	async sendPrompt(prompt: string, _attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		this.aborted = false;
		if (prompt.includes(CONTRACT_CRASH_PROMPT)) {
			// 先输出部分 delta 再抛底层 EOF 崩溃，覆盖流式中途断连的收口与恢复路径
			sink.onTextDelta("崩溃前已输出的部分内容");
			throw new Error("模拟底层 EOF 崩溃：连接被对端重置");
		}
		if (prompt.includes(CONTRACT_BLOCK_PROMPT)) return this.runBlockedTurn(sink);
		if (prompt.includes(CONTRACT_APPROVAL_PROMPT)) return this.runApprovalTurn(sink);
		if (prompt.includes(CONTRACT_QUESTION_PROMPT)) return this.runQuestionTurn(sink);
		sink.onThinkingDelta("分析请求：");
		sink.onTextDelta(`模拟回复：已处理 ${prompt}`);
		sink.onTurnComplete({ model: "contract-model", usage: { inputTokens: 10, outputTokens: 5 } });
	}
	waitForBlockedTurn(): Promise<void> {
		if (this.abortWaiter || this.steerWaiter) return Promise.resolve();
		return new Promise<void>((resolve) => this.blockedReadyResolvers.push(resolve));
	}
	/** 阻塞轮：等待 abort 或 steerTurn 之一来收敛 */
	private async runBlockedTurn(sink: AgentEventSink): Promise<void> {
		sink.onThinkingDelta("等待交互...");
		await new Promise<void>((resolve) => {
			const done = () => {
				this.abortWaiter = null;
				this.steerWaiter = null;
				resolve();
			};
			this.abortWaiter = done;
			this.steerWaiter = (text: string) => {
				// 先回流插话用户消息，再输出回复并正常完成本轮
				sink.onUserMessageChunk?.(text);
				sink.onTextDelta(`插队内容已接收：${text}`);
				sink.onTurnComplete({ model: "contract-model", usage: { inputTokens: 10, outputTokens: 5 } });
				done();
			};
			// 等待者已就绪，唤醒 waitForBlockedTurn
			for (const ready of this.blockedReadyResolvers.splice(0)) ready();
		});
	}
	/** 审批轮：发起 onApprovalRequest 并阻塞等待 respondApproval 决策 */
	private async runApprovalTurn(sink: AgentEventSink): Promise<void> {
		const requestId = `req-approval-${Date.now()}`;
		sink.onThinkingDelta("需要工具审批...");
		const decision = await new Promise<"approve" | "edit" | "deny">((resolve) => {
			this.approvalWaiter = { requestId, resolve };
			sink.onApprovalRequest?.(requestId, "bash", { command: "echo contract-approval" });
		});
		this.approvalWaiter = null;
		if (this.aborted) return;
		if (decision !== "approve") {
			sink.onError(`审批未通过：${decision}`);
			return;
		}
		sink.onTextDelta("审批通过，工具执行完成");
		sink.onTurnComplete({ model: "contract-model" });
	}
	/** 提问轮：发起 onQuestionRequest 并阻塞等待 respondQuestion 答案 */
	private async runQuestionTurn(sink: AgentEventSink): Promise<void> {
		const requestId = `req-question-${Date.now()}`;
		const questions: UiQuestion[] = [
			{ id: "q1", question: "请选择方案", options: [{ label: "同意" }, { label: "拒绝" }] },
		];
		sink.onThinkingDelta("需要用户确认...");
		const result = await new Promise<{ answers: QuestionAnswer[]; cancelled?: boolean }>((resolve) => {
			this.questionWaiter = { requestId, resolve: (answers, cancelled) => resolve({ answers, cancelled }) };
			sink.onQuestionRequest?.(requestId, questions);
		});
		this.questionWaiter = null;
		if (this.aborted) return;
		if (result.cancelled || result.answers.length === 0) {
			sink.onError("问卷被取消或未返回答案");
			return;
		}
		sink.onTextDelta(`已收到问卷答案：${JSON.stringify(result.answers)}`);
		sink.onTurnComplete({ model: "contract-model" });
	}
	override async steerTurn(_sessionId: string, text: string): Promise<{ ok: boolean; reason?: string }> {
		const waiter = this.steerWaiter;
		if (!waiter) return { ok: false, reason: "当前没有等待插队的轮次" };
		this.steerWaiter = null;
		waiter(text);
		return { ok: true };
	}
	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		_editedParams?: Record<string, unknown>,
		_reason?: string,
	): Promise<boolean> {
		if (!this.approvalWaiter || this.approvalWaiter.requestId !== requestId) return false;
		this.approvalWaiter.resolve(decision);
		return true;
	}
	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		_cancelReason?: string,
	): Promise<boolean> {
		if (!this.questionWaiter || this.questionWaiter.requestId !== requestId) return false;
		this.questionWaiter.resolve(answers, cancelled);
		return true;
	}
	/** 释放所有阻塞中的等待者（abort 与 dispose 共用） */
	private releaseWaiters(): void {
		this.abortWaiter?.();
		this.approvalWaiter?.resolve("deny");
		this.approvalWaiter = null;
		this.questionWaiter?.resolve([], true);
		this.questionWaiter = null;
	}
	async abort(): Promise<void> {
		this.aborted = true;
		this.releaseWaiters();
	}
	dispose(): void {
		this.aborted = true;
		this.releaseWaiters();
	}
}

/** 构造通用 harness 对象：折叠帧、等待空闲、清理资源 */
function makeHarness(
	session: UniversalSession,
	getDriver: () => BaseAgentDriver,
	frames: ServerMessage[],
	opts?: { beforeSend?: (text: string) => void; afterDispose?: () => Promise<void> },
): DriverContractHarness {
	let cleanedUp = false;
	return {
		session,
		getDriver,
		getLatestState: () => foldLatestState(frames),
		getFrames: () => frames,
		sendMessage: async (text: string) => {
			opts?.beforeSend?.(text);
			await session.prompt(text);
		},
		waitForIdle: (timeoutMs = 5000) => waitForIdle(session, timeoutMs),
		cleanup: async () => {
			if (cleanedUp) return;
			cleanedUp = true;
			session.dispose();
			if (opts?.afterDispose) await opts.afterDispose();
		},
	};
}

/** 构造绑定真实 UniversalSession 的 ContractFakeDriver 夹具 */
function createFakeHarness(
	tempDir: string,
	workspaceDir: string,
	clientId: string,
	steerDelaySec: number,
): DriverContractHarness {
	const driver = new ContractFakeDriver(workspaceDir);
	const frames: ServerMessage[] = [];
	const store = new UniversalSessionStore(tempDir, "contract-fake");
	// 通过真实 ClientStateStore 设置 agySteerDelaySec: 0，让 steer 提交走零延迟路径
	const stateStore = new ClientStateStore(join(tempDir, "client-state.json"));
	stateStore.saveSettings(clientId, { agySteerDelaySec: steerDelaySec });
	const session = new UniversalSession({
		clientId,
		cwd: workspaceDir,
		dataDir: tempDir,
		send: (msg) => frames.push(msg),
		store,
		stateStore,
		driver,
	});
	return makeHarness(session, () => driver, frames, {
		// 握手超时场景：发送标记消息前武装一次性 createSession 失败
		beforeSend: (text) => {
			if (text.includes(CONTRACT_HANDSHAKE_TIMEOUT_PROMPT)) driver.armHandshakeTimeoutOnce();
		},
		afterDispose: async () => {
			await store.flush();
			await stateStore.flush();
		},
	});
}

/** 构造绑定真实 UniversalSession + 既有 MockAgentDriver 的夹具 */
function createMockHarness(tempDir: string, workspaceDir: string, clientId: string): DriverContractHarness {
	const driver = new MockAgentDriver(workspaceDir);
	const frames: ServerMessage[] = [];
	const store = new UniversalSessionStore(tempDir, "mock");
	const session = new UniversalSession({
		clientId,
		cwd: workspaceDir,
		dataDir: tempDir,
		send: (msg) => frames.push(msg),
		store,
		driver,
	});
	return makeHarness(session, () => driver, frames, { afterDispose: () => store.flush() });
}

defineDriverContract("ContractFakeDriver (全能力)", {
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
	hooks: {
		beforeSteer: async (harness) => {
			// 零延迟设置须真实生效，且等待阻塞轮就绪后再触发 steerTurn
			expect(harness.session.resolveAgySteerSettings().delayMs).toBe(0);
			const driver = harness.getDriver();
			if (driver instanceof ContractFakeDriver) await driver.waitForBlockedTurn();
		},
	},
	createHarness: async ({ tempDir, workspaceDir }) =>
		createFakeHarness(tempDir, workspaceDir, "contract-fake-client", 0),
});

defineDriverContract("MockAgentDriver (内置基线)", {
	capabilities: {
		multiTurn: true,
		abort: { unsupported: "MockAgentDriver.sendPrompt 同步瞬时完成，无真实阻塞可供中断" },
		steer: { unsupported: "MockAgentDriver 未实现 steerTurn，流式中发送不会走插队路径" },
		approval: { unsupported: "MockAgentDriver 不发起 onApprovalRequest，无审批交互通道" },
		question: { unsupported: "MockAgentDriver 不发起 onQuestionRequest，无提问交互通道" },
		crashRecovery: { unsupported: "MockAgentDriver 正常路径不抛错，无 EOF/崩溃注入点" },
		handshakeTimeout: { unsupported: "MockAgentDriver.createSession 立即返回会话 ID，无握手超时机制" },
		symlinkCwd: true,
	},
	createHarness: async ({ tempDir, workspaceDir }) => createMockHarness(tempDir, workspaceDir, "mock-contract-client"),
});

describe("driver-contract 能力校验元测试", () => {
	const validCapabilities = (): DriverContractCapabilities => ({
		multiTurn: true,
		abort: true,
		steer: true,
		approval: true,
		question: true,
		crashRecovery: true,
		handshakeTimeout: true,
		symlinkCwd: true,
	});
	it("对空字符串、纯空白与非法能力值抛出明确错误", () => {
		expect(() => validateContractCapabilities({ ...validCapabilities(), multiTurn: { unsupported: "" } })).toThrow(
			/multiTurn/,
		);
		expect(() => validateContractCapabilities({ ...validCapabilities(), abort: { unsupported: "   " } })).toThrow(
			/abort/,
		);
		expect(() =>
			validateContractCapabilities({ ...validCapabilities(), steer: false as unknown as ContractCapabilitySupport }),
		).toThrow(/steer/);
		expect(() =>
			validateContractCapabilities({
				...validCapabilities(),
				approval: { unsupported: 123 } as unknown as ContractCapabilitySupport,
			}),
		).toThrow(/approval/);
		expect(() =>
			validateContractCapabilities({ ...validCapabilities(), question: null as unknown as ContractCapabilitySupport }),
		).toThrow(/question/);
	});
	it("对完整合法能力对象放行", () => {
		expect(() => validateContractCapabilities(validCapabilities())).not.toThrow();
		expect(() =>
			validateContractCapabilities({ ...validCapabilities(), steer: { unsupported: "驱动未实现 steerTurn" } }),
		).not.toThrow();
	});
});
