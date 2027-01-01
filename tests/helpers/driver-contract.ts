/**
 * 驱动统一合约测试套件（参考 t3code adapterContract 思路）。
 * 通过真实 UniversalSession 驱动任意 BaseAgentDriver，覆盖 9 个场景：
 * singleTurn / multiTurn / abort / steer / approval / question /
 * crashRecovery / handshakeTimeout / symlinkCwd。
 * 未声明支持的场景按能力声明显式 skip 并打印原因，禁止静默跳过。
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { UniversalSession } from "../../server/universal/universal-session.js";
import type { QuestionAnswer, ServerMessage, UiMessage, UiPendingQuestion, UiState } from "../../server/protocol.js";

export const CONTRACT_WAIT_TIMEOUT_MS = 5000;
export const CONTRACT_BLOCK_PROMPT = "CONTRACT_BLOCK_UNTIL_INTERACTION";
export const CONTRACT_STEER_TEXT = "CONTRACT_STEER_TEXT";
export const CONTRACT_APPROVAL_PROMPT = "CONTRACT_TRIGGER_APPROVAL";
export const CONTRACT_QUESTION_PROMPT = "CONTRACT_TRIGGER_QUESTION";
export const CONTRACT_CRASH_PROMPT = "CONTRACT_TRIGGER_CRASH";
export const CONTRACT_HANDSHAKE_TIMEOUT_PROMPT = "CONTRACT_TRIGGER_HANDSHAKE_TIMEOUT";
export const CONTRACT_SYMLINK_PROMPT = "CONTRACT_SYMLINK_WORKSPACE_CHECK";

export type ContractCapabilitySupport = true | { unsupported: string };

export interface DriverContractCapabilities {
	multiTurn: ContractCapabilitySupport;
	abort: ContractCapabilitySupport;
	steer: ContractCapabilitySupport;
	approval: ContractCapabilitySupport;
	question: ContractCapabilitySupport;
	crashRecovery: ContractCapabilitySupport;
	/** 错误注入级：仅验证驱动侧握手超时抛错后的会话复位与恢复；不假设宿主层有硬超时计时器，无机制须声明 unsupported */
	handshakeTimeout: ContractCapabilitySupport;
	/** cwd 接线级：验证 symlink 工作目录下会话路径保持与普通回合可用；文件工具越界边界由工具单测另行覆盖 */
	symlinkCwd: ContractCapabilitySupport;
}

export interface DriverContractHarness {
	session: UniversalSession;
	getDriver(): BaseAgentDriver;
	/** 折叠 snapshot / snapshot_delta 后得到的最新完整 UiState */
	getLatestState(): UiState | undefined;
	/** 保留所有已发出的协议帧，用于断言 notice / approval / question 等 */
	getFrames(): ServerMessage[];
	/** 调用真实 session.prompt(text) */
	sendMessage(text: string): Promise<void>;
	/** 轮询等待 !session.isStreaming，超时显式抛错 */
	waitForIdle(timeoutMs?: number): Promise<void>;
	/** 调用 session.dispose() 并安全清理临时资源 */
	cleanup(): Promise<void>;
}

export interface DriverContractHooks {
	waitForPendingApproval?: (harness: DriverContractHarness) => Promise<string>;
	waitForPendingQuestion?: (harness: DriverContractHarness) => Promise<string>;
	triggerSteerText?: string;
	abortPromptText?: string;
	crashPromptText?: string;
	handshakeTimeoutPromptText?: string;
	beforeSteer?: (harness: DriverContractHarness) => Promise<void> | void;
}

export interface DriverContractHarnessContext {
	tempDir: string;
	workspaceDir: string;
	useSymlinkCwd?: boolean;
}

export interface DriverContractOptions {
	capabilities: DriverContractCapabilities;
	createHarness: (ctx: DriverContractHarnessContext) => Promise<DriverContractHarness>;
	hooks?: DriverContractHooks;
}

const CAPABILITY_KEYS = "multiTurn abort steer approval question crashRecovery handshakeTimeout symlinkCwd".split(
	" ",
) as ReadonlyArray<keyof DriverContractCapabilities>;

/**
 * 校验能力声明：每项必须为 true 或 { unsupported: string }，且原因 trim 后非空。
 * 非法声明立即抛出明确错误，防止合约被静默跳过。
 */
export function validateContractCapabilities(capabilities: DriverContractCapabilities): void {
	if (!capabilities || typeof capabilities !== "object") throw new Error("驱动合约能力声明必须是对象");
	for (const key of CAPABILITY_KEYS) {
		const value: unknown = capabilities[key];
		if (value === true) continue;
		const reason =
			value && typeof value === "object" && "unsupported" in value
				? (value as { unsupported?: unknown }).unsupported
				: undefined;
		if (typeof reason === "string" && reason.trim().length > 0) continue;
		if (typeof reason === "string") throw new Error(`驱动合约能力 "${key}" 的 unsupported 原因不能为空`);
		throw new Error(`驱动合约能力 "${key}" 必须为 true 或 { unsupported: string }，实际为 ${JSON.stringify(value)}`);
	}
}

function textOfMessage(message: UiMessage): string {
	return message.content
		.map((block) => {
			if (block.type !== "text") return "";
			const text = (block as { text?: unknown }).text;
			return typeof text === "string" ? text : "";
		})
		.join("");
}

/** 折叠 snapshot / snapshot_delta 帧还原最新完整 UiState */
export function foldLatestState(frames: ServerMessage[]): UiState | undefined {
	let state: UiState | undefined;
	for (const frame of frames) {
		if (frame.type === "snapshot") state = frame.state;
		else if (frame.type === "snapshot_delta") {
			// baseRev 对不上说明中间漏帧，保持上一份状态等待下一次全量快照
			if (!state || state.conversationId !== frame.conversationId || state.rev !== frame.baseRev) continue;
			state = {
				...state,
				...frame.state,
				messages: frame.appended.length > 0 ? [...state.messages, ...frame.appended] : state.messages,
			};
		}
	}
	return state;
}

/** 有界轮询等待：确定性条件探测，避免写死魔数睡眠 */
async function waitForValue<T>(
	probe: () => T | undefined | null | false,
	timeoutMs: number,
	label: string,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value) return value;
		if (Date.now() >= deadline) throw new Error(`等待 ${label} 超时（${timeoutMs}ms）`);
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`等待 ${label} 超时（${timeoutMs}ms）`)), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** 后台发起 prompt：无论 resolve 还是 reject 都收敛为“错误值或 undefined”，避免未处理拒绝 */
function startPrompt(harness: DriverContractHarness, text: string): Promise<unknown> {
	return harness.sendMessage(text).then(
		() => undefined,
		(err: unknown) => err,
	);
}

async function waitForStreaming(harness: DriverContractHarness): Promise<void> {
	await waitForValue(
		() => (harness.session.isStreaming ? "streaming" : undefined),
		CONTRACT_WAIT_TIMEOUT_MS,
		"进入 isStreaming",
	);
}

/** 以最新 pending 帧为准等待挂起交互，遇到 resolved 帧或回退到快照字段 */
function waitForPendingFrame(
	harness: DriverContractHarness,
	pendingType: "tool_approval_pending" | "question_pending",
	resolvedType: "tool_approval_resolved" | "question_retracted",
	fallback: (state: UiState | undefined) => string | undefined,
	label: string,
): Promise<string> {
	return waitForValue(
		() => {
			const frames = harness.getFrames();
			for (let i = frames.length - 1; i >= 0; i--) {
				const frame = frames[i];
				if (frame.type === pendingType) return frame.id;
				if (frame.type === resolvedType) break;
			}
			return fallback(harness.getLatestState());
		},
		CONTRACT_WAIT_TIMEOUT_MS,
		label,
	);
}

function buildDefaultAnswers(pending: UiPendingQuestion | undefined): QuestionAnswer[] {
	if (!pending || pending.questions.length === 0) return [{ id: "q1", selected: ["A"] }];
	return pending.questions.map((question) => {
		const label = question.options?.[0]?.label;
		return label ? { id: question.id, selected: [label] } : { id: question.id, selected: [], custom: "确认" };
	});
}

function findPendingQuestion(harness: DriverContractHarness, id: string): UiPendingQuestion | undefined {
	const state = harness.getLatestState();
	if (state?.pendingQuestion?.id === id) return state.pendingQuestion;
	const frames = harness.getFrames();
	for (let i = frames.length - 1; i >= 0; i--) {
		const frame = frames[i];
		if (frame.type === "question_pending" && frame.id === id) return { id: frame.id, questions: frame.questions };
	}
	return undefined;
}

function assistantMessages(harness: DriverContractHarness): UiMessage[] {
	return (harness.getLatestState()?.messages ?? []).filter((message) => message.role === "assistant");
}

function expectAssistantText(harness: DriverContractHarness): void {
	expect(assistantMessages(harness).some((message) => textOfMessage(message).trim().length > 0)).toBe(true);
}

// 错误收口：要求 error notice 或错误消息标记（runner 外层 catch 先 finalizeTurn，握手超时仅落错误消息）
async function expectErrorThenRecover(
	harness: DriverContractHarness,
	triggerText: string,
	recoveryText: string,
): Promise<void> {
	await harness.sendMessage(triggerText);
	await harness.waitForIdle();
	expect(harness.session.isStreaming).toBe(false);
	const hasErrorNotice = harness.getFrames().some((frame) => frame.type === "notice" && frame.level === "error");
	const crashMessages = harness.getLatestState()?.messages ?? [];
	const hasErrorMark = crashMessages.some(
		(m) => m.stopReason === "error" || Boolean(m.errorMessage) || m.isError === true,
	);
	expect(hasErrorNotice || hasErrorMark).toBe(true);
	await harness.sendMessage(recoveryText);
	await harness.waitForIdle();
	const assistants = (harness.getLatestState()?.messages ?? []).filter((m) => m.role === "assistant");
	const last = assistants[assistants.length - 1];
	expect(last).toBeDefined();
	expect(last!.stopReason ?? "").not.toBe("error");
	expect(textOfMessage(last!).trim().length).toBeGreaterThan(0);
}

async function runSingleTurn(harness: DriverContractHarness): Promise<void> {
	await harness.sendMessage("合约单轮消息");
	await harness.waitForIdle();
	expect(harness.session.isStreaming).toBe(false);
	expectAssistantText(harness);
}

async function runMultiTurn(harness: DriverContractHarness): Promise<void> {
	await harness.sendMessage("多轮第一轮");
	await harness.waitForIdle();
	const firstSessionId = harness.session.activeConv.driverSessionId;
	expect(firstSessionId).toBeTruthy();
	await harness.sendMessage("多轮第二轮");
	await harness.waitForIdle();
	expect(harness.session.activeConv.driverSessionId).toBe(firstSessionId);
	const messages = harness.getLatestState()?.messages ?? [];
	const userTexts = messages.filter((message) => message.role === "user").map(textOfMessage);
	expect(userTexts).toContain("多轮第一轮");
	expect(userTexts).toContain("多轮第二轮");
	const assistantTextCount = assistantMessages(harness).filter((m) => textOfMessage(m).trim().length > 0).length;
	expect(assistantTextCount).toBeGreaterThanOrEqual(2);
}

async function runAbort(harness: DriverContractHarness, hooks: DriverContractHooks): Promise<void> {
	const promptSettled = startPrompt(harness, hooks.abortPromptText ?? CONTRACT_BLOCK_PROMPT);
	await waitForStreaming(harness);
	await harness.session.abort();
	await harness.waitForIdle();
	expect(harness.session.isStreaming).toBe(false);
	expect(await withTimeout(promptSettled, CONTRACT_WAIT_TIMEOUT_MS, "中断后原 prompt 收敛")).toBeUndefined();
	// 中断后新一轮必须能正常完成
	await harness.sendMessage("中断后的恢复消息");
	await harness.waitForIdle();
	expectAssistantText(harness);
}

async function runSteer(harness: DriverContractHarness, hooks: DriverContractHooks): Promise<void> {
	const steerText = hooks.triggerSteerText ?? CONTRACT_STEER_TEXT;
	const promptSettled = startPrompt(harness, CONTRACT_BLOCK_PROMPT);
	await waitForStreaming(harness);
	await hooks.beforeSteer?.(harness);
	const steerSettled = startPrompt(harness, steerText);
	// 以驱动经 onUserMessageChunk 回流或最终输出包含插队文本作为“收到 steerTurn”的观测证据
	await waitForValue(
		() => {
			const state = harness.getLatestState();
			if (!state) return undefined;
			return state.messages.some((message) => textOfMessage(message).includes(steerText))
				? "steer-observed"
				: undefined;
		},
		CONTRACT_WAIT_TIMEOUT_MS,
		"驱动确认收到插队消息",
	);
	await harness.waitForIdle();
	expect(await withTimeout(promptSettled, CONTRACT_WAIT_TIMEOUT_MS, "插队后原回合收敛")).toBeUndefined();
	expect(await withTimeout(steerSettled, CONTRACT_WAIT_TIMEOUT_MS, "插队消息投递收敛")).toBeUndefined();
	const fallbackNotice = harness
		.getFrames()
		.some((frame) => frame.type === "notice" && frame.level === "warning" && /(插话|插队|steer)/i.test(frame.text));
	expect(fallbackNotice).toBe(false);
	expectAssistantText(harness);
}

async function runApproval(harness: DriverContractHarness, hooks: DriverContractHooks): Promise<void> {
	const promptSettled = startPrompt(harness, CONTRACT_APPROVAL_PROMPT);
	const approvalId = await (hooks.waitForPendingApproval?.(harness) ??
		waitForPendingFrame(
			harness,
			"tool_approval_pending",
			"tool_approval_resolved",
			(s) => s?.pendingApproval?.id,
			"待处理审批",
		));
	expect(approvalId).toBeTruthy();
	expect(harness.session.goals?.resolveToolApproval?.(approvalId, "approve")).toBe(true);
	await harness.waitForIdle();
	expect(await withTimeout(promptSettled, CONTRACT_WAIT_TIMEOUT_MS, "审批后回合收敛")).toBeUndefined();
	const state = harness.getLatestState();
	expect(state?.pendingApproval ?? null).toBeNull();
	expect((state?.pendingApprovals ?? []).length).toBe(0);
	expectAssistantText(harness);
	expect(harness.getFrames().some((frame) => frame.type === "tool_approval_resolved" && frame.id === approvalId)).toBe(
		true,
	);
}

async function runQuestion(harness: DriverContractHarness, hooks: DriverContractHooks): Promise<void> {
	const promptSettled = startPrompt(harness, CONTRACT_QUESTION_PROMPT);
	const questionId = await (hooks.waitForPendingQuestion?.(harness) ??
		waitForPendingFrame(
			harness,
			"question_pending",
			"question_retracted",
			(s) => s?.pendingQuestion?.id,
			"待处理提问",
		));
	expect(questionId).toBeTruthy();
	const answers = buildDefaultAnswers(findPendingQuestion(harness, questionId));
	expect(harness.session.interaction.resolveQuestion?.(questionId, answers)).toBe(true);
	await harness.waitForIdle();
	expect(await withTimeout(promptSettled, CONTRACT_WAIT_TIMEOUT_MS, "提问应答后回合收敛")).toBeUndefined();
	expect(harness.getLatestState()?.pendingQuestion ?? null).toBeNull();
	expectAssistantText(harness);
	expect(harness.getFrames().some((frame) => frame.type === "question_retracted" && frame.id === questionId)).toBe(
		true,
	);
}

async function runSymlinkCwd(harness: DriverContractHarness, workspaceDir: string): Promise<void> {
	expect(harness.session.cwd).toBe(workspaceDir);
	await harness.sendMessage(CONTRACT_SYMLINK_PROMPT);
	await harness.waitForIdle();
	expect(harness.session.isStreaming).toBe(false);
	expectAssistantText(harness);
}

/**
 * 注册一组驱动合约用例：describe(`驱动合约: ${name}`)。
 * 每次用例使用独立 mkdtemp 临时目录，并在 afterEach 调用 cleanup() 与删除临时目录。
 */
export function defineDriverContract(name: string, options: DriverContractOptions): void {
	validateContractCapabilities(options.capabilities);
	const hooks = options.hooks ?? {};
	describe(`驱动合约: ${name}`, () => {
		let tempDir: string | null = null;
		let activeHarness: DriverContractHarness | null = null;
		const setup = async (useSymlinkCwd: boolean): Promise<{ harness: DriverContractHarness; workspaceDir: string }> => {
			tempDir = mkdtempSync(join(tmpdir(), "driver-contract-"));
			const workspaceDir = join(tempDir, useSymlinkCwd ? "link-workspace" : "workspace");
			if (useSymlinkCwd) {
				const realDir = join(tempDir, "real-workspace");
				mkdirSync(realDir, { recursive: true });
				symlinkSync(realDir, workspaceDir, "dir");
			} else {
				mkdirSync(workspaceDir, { recursive: true });
			}
			activeHarness = await options.createHarness({ tempDir, workspaceDir, useSymlinkCwd });
			return { harness: activeHarness, workspaceDir };
		};
		const registerScenario = (
			key: keyof DriverContractCapabilities,
			scenario: string,
			run: (harness: DriverContractHarness, workspaceDir: string) => Promise<void>,
			useSymlinkCwd = false,
		): void => {
			const support = options.capabilities[key];
			if (support !== true) {
				it.skip(`[${name}] ${scenario} (unsupported: ${support.unsupported})`, () => {});
				return;
			}
			it(`[${name}] ${scenario}`, async () => {
				const { harness, workspaceDir } = await setup(useSymlinkCwd);
				await run(harness, workspaceDir);
			});
		};
		afterEach(async () => {
			const harness = activeHarness;
			const dir = tempDir;
			activeHarness = null;
			tempDir = null;
			let cleanupError: unknown;
			if (harness) {
				try {
					await harness.cleanup();
				} catch (err) {
					cleanupError = err;
				}
			}
			if (dir && existsSync(dir)) {
				try {
					rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
				} catch {
					// 临时目录清理失败不覆盖主断言错误
				}
			}
			if (cleanupError) throw cleanupError;
		});
		it(`[${name}] singleTurn`, async () => {
			const { harness } = await setup(false);
			await runSingleTurn(harness);
		});
		registerScenario("multiTurn", "multiTurn", (harness) => runMultiTurn(harness));
		registerScenario("abort", "abort", (harness) => runAbort(harness, hooks));
		registerScenario("steer", "steer", (harness) => runSteer(harness, hooks));
		registerScenario("approval", "approval", (harness) => runApproval(harness, hooks));
		registerScenario("question", "question", (harness) => runQuestion(harness, hooks));
		registerScenario("crashRecovery", "crashRecovery", (harness) =>
			expectErrorThenRecover(harness, hooks.crashPromptText ?? CONTRACT_CRASH_PROMPT, "崩溃后的恢复消息"),
		);
		registerScenario("handshakeTimeout", "handshakeTimeout", (harness) =>
			expectErrorThenRecover(
				harness,
				hooks.handshakeTimeoutPromptText ?? CONTRACT_HANDSHAKE_TIMEOUT_PROMPT,
				"握手超时后的恢复消息",
			),
		);
		registerScenario("symlinkCwd", "symlinkCwd", (harness, workspaceDir) => runSymlinkCwd(harness, workspaceDir), true);
	});
}
