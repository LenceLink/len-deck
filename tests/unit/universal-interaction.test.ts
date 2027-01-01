import { describe, expect, it, vi } from "vitest";
import { ApprovalCoordinator } from "../../server/domains/approval-coordinator.js";
import type { ServerMessage } from "../../server/protocol.js";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import {
	cancelPendingQuestions,
	emitQuestionQueue,
	enginePlanMode,
	getPendingApprovalForConv,
	getPendingQuestionForConv,
	permModeCtx,
	pushClaudePermission,
	requestApproval,
	requestQuestion,
	resolveQuestion,
	resolveQuestionLocal,
	resolveToolApproval,
	resolveToolApprovalLocal,
	setClaudePermissionMode,
	setEnginePlanMode,
	type UniversalInteractionHost,
} from "../../server/universal/universal-interaction.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function makeConv(overrides: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id: "conv-1",
		title: "测试会话",
		createdAt: 0,
		updatedAt: 0,
		messages: [],
		...overrides,
	} as unknown as UniversalConversation;
}

function makeInteractionHost(
	driverOverrides: Record<string, unknown> = {},
	hostOverrides: Partial<UniversalInteractionHost> = {},
): {
	host: UniversalInteractionHost;
	driver: BaseAgentDriver & {
		respondApproval: ReturnType<typeof vi.fn>;
		respondQuestion: ReturnType<typeof vi.fn>;
	};
	messages: ServerMessage[];
	convEvents: ServerMessage[];
} {
	const messages: ServerMessage[] = [];
	const convEvents: ServerMessage[] = [];
	const driver = {
		id: "claude-code",
		name: "Claude",
		respondApproval: vi.fn(),
		respondQuestion: vi.fn(async () => {}),
		...driverOverrides,
	} as unknown as BaseAgentDriver & {
		respondApproval: ReturnType<typeof vi.fn>;
		respondQuestion: ReturnType<typeof vi.fn>;
	};
	let attached = true;
	const approvalCoordinator = new ApprovalCoordinator<BaseAgentDriver | undefined>({
		getClientId: () => "client-1",
		hasAttachedClients: () => attached,
		send: (msg) => messages.push(msg),
		flushSnapshot: () => {},
		emitNotice: () => {},
	});
	const activeConv = makeConv();
	const host: UniversalInteractionHost = {
		engine: "claude-code",
		clientId: "client-1",
		driver,
		stateStore: undefined,
		activeConv,
		activeConvId: activeConv.id,
		turnConvId: null,
		cwd: "/ws",
		bgTurns: new Map(),
		planModePrevByConv: new Map(),
		approvalConvIds: new Map(),
		approvalCoordinator,
		pendingQuestions: new Map(),
		store: { queueWrite: vi.fn() },
		sinkCount: () => 1,
		send: (msg) => messages.push(msg),
		emitNotice: vi.fn(),
		settings: { pushClaudePermission: vi.fn() },
		isConvStreaming: vi.fn(() => false),
		emitConvEvent: (_cwd, _convId, msg) => convEvents.push(msg),
		convCwdFor: () => "/ws",
		pushSessionsForCwd: vi.fn(async () => {}),
		...hostOverrides,
	};
	// 通过闭包切换连接状态，验证无人可答审批的自动拒绝路径
	(host as UniversalInteractionHost & { setAttached?: (v: boolean) => void }).setAttached = (v: boolean) => {
		attached = v;
	};
	return { host, driver, messages, convEvents };
}

describe("universal-interaction 协作者", () => {
	it("permModeCtx 实时读取 driver/stateStore，enginePlanMode 按当前权限模式判定", () => {
		const { host, driver } = makeInteractionHost({
			currentPermissionMode: vi.fn(() => "plan"),
		});
		expect(permModeCtx(host).driver).toBe(driver);
		expect(enginePlanMode(host)).toBe(true);
		driver.currentPermissionMode = vi.fn(() => "default");
		expect(enginePlanMode(host)).toBe(false);
	});

	it("pushClaudePermission 无权限模式清单时不推送，有清单时发送当前模式", () => {
		const { host, driver, messages } = makeInteractionHost({
			permissionModeOptions: vi.fn(() => []),
			currentPermissionMode: vi.fn(() => "default"),
		});
		pushClaudePermission(host);
		expect(messages).toEqual([]);

		driver.permissionModeOptions = vi.fn(() => ["default", "plan"]);
		pushClaudePermission(host);
		expect(messages).toContainEqual({ type: "claude_permission", modes: ["default", "plan"], current: "default" });
	});

	it("setClaudePermissionMode 未知模式告警且不落盘", async () => {
		const { host } = makeInteractionHost({
			permissionModeOptions: vi.fn(() => ["default", "plan"]),
		});
		await setClaudePermissionMode(host, "unknown-mode");
		expect(host.store.queueWrite).not.toHaveBeenCalled();
		expect(host.emitNotice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("未知权限模式"),
			expect.any(String),
		);
	});

	it("setEnginePlanMode 引擎不支持 plan 时给出告警，不修改状态", async () => {
		const { host } = makeInteractionHost({
			permissionModeOptions: vi.fn(() => ["default"]),
		});
		await setEnginePlanMode(host, true);
		expect(host.emitNotice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("没有计划模式"),
			expect.any(String),
		);
		expect(host.planModePrevByConv.size).toBe(0);
	});

	it("requestApproval 记录归属并可本地解析；expectedConvId 不匹配时拒绝", () => {
		const { host, driver } = makeInteractionHost();
		requestApproval(host, "req-1", "bash", { command: "ls" }, driver, { conversationId: "conv-1" });
		expect(host.approvalConvIds.get("req-1")).toBe("conv-1");
		expect(getPendingApprovalForConv(host, "conv-1")?.toolName).toBe("bash");

		expect(resolveToolApprovalLocal(host, "req-1", "approve", undefined, undefined, "conv-other")).toBe(false);
		expect(driver.respondApproval).not.toHaveBeenCalled();

		expect(resolveToolApprovalLocal(host, "req-1", "approve", undefined, undefined, "conv-1")).toBe(true);
		expect(driver.respondApproval).toHaveBeenCalledWith("req-1", "approve", undefined, undefined);
		expect(host.approvalConvIds.has("req-1")).toBe(false);
	});

	it("无人连接时审批自动拒绝并清理归属映射", () => {
		const { host, driver } = makeInteractionHost();
		host.sinkCount = () => 0;
		(host as UniversalInteractionHost & { setAttached?: (v: boolean) => void }).setAttached?.(false);
		requestApproval(host, "req-2", "write", {}, driver, { conversationId: "conv-1" });
		expect(driver.respondApproval).toHaveBeenCalledWith("req-2", "deny", undefined, "no attached client");
		expect(host.approvalConvIds.has("req-2")).toBe(false);
	});

	it("resolveToolApproval 本地未命中时委托同引擎对端会话", () => {
		const resolvePeerToolApproval = vi.fn(() => true);
		const { host } = makeInteractionHost({}, { resolvePeerToolApproval });
		expect(resolveToolApproval(host, "missing", "deny")).toBe(true);
		expect(resolvePeerToolApproval).toHaveBeenCalledWith("conv-1", "missing", "deny", undefined, undefined);
	});

	it("requestQuestion 在无连接时直接取消并回传驱动", async () => {
		const { host, driver } = makeInteractionHost({}, { sinkCount: () => 0 });
		requestQuestion(host, "q-1", [{ id: "q", question: "继续？" }], driver);
		expect(host.pendingQuestions.size).toBe(0);
		expect(driver.respondQuestion).toHaveBeenCalledWith("q-1", [], true, "no attached client");
	});

	it("requestQuestion 推送问卷并支持本地/跨端解析与归属校验", () => {
		const resolvePeerQuestion = vi.fn(() => false);
		const { host, driver, convEvents, messages } = makeInteractionHost({}, { resolvePeerQuestion });
		requestQuestion(host, "q-2", [{ id: "q", question: "继续？" }], driver, { conversationId: "conv-1" });
		expect(host.pendingQuestions.has("q-2")).toBe(true);
		expect(getPendingQuestionForConv(host, "conv-1")?.id).toBe("q-2");
		expect(convEvents.some((m) => m.type === "question_pending")).toBe(true);
		expect(messages.some((m) => m.type === "question_queue")).toBe(true);

		expect(resolveQuestionLocal(host, "q-2", [], false, undefined, "conv-other")).toBe(false);
		expect(host.pendingQuestions.has("q-2")).toBe(true);

		expect(resolveQuestion(host, "q-2", [], false)).toBe(true);
		expect(driver.respondQuestion).toHaveBeenCalledWith("q-2", [], false, undefined);
		expect(host.pendingQuestions.size).toBe(0);
		expect(convEvents.some((m) => m.type === "question_retracted")).toBe(true);

		// 本地已无该问卷：走对端转发
		expect(resolveQuestion(host, "q-2", [])).toBe(false);
		expect(resolvePeerQuestion).toHaveBeenCalledWith("conv-1", "q-2", [], undefined, undefined);
	});

	it("cancelPendingQuestions 只撤回匹配会话的问卷并保持其他会话问卷", () => {
		const { host, driver } = makeInteractionHost();
		requestQuestion(host, "q-a", [{ id: "a", question: "A" }], driver, { conversationId: "conv-1" });
		requestQuestion(host, "q-b", [{ id: "b", question: "B" }], driver, { conversationId: "conv-2" });
		cancelPendingQuestions(host, "aborted", "conv-1");
		expect(host.pendingQuestions.has("q-a")).toBe(false);
		expect(host.pendingQuestions.has("q-b")).toBe(true);
		expect(driver.respondQuestion).toHaveBeenCalledWith("q-a", [], true, "aborted");

		cancelPendingQuestions(host, "disposed");
		expect(host.pendingQuestions.size).toBe(0);
	});

	it("emitQuestionQueue 按创建时间升序推送当前挂起问卷", () => {
		const { host, driver, messages } = makeInteractionHost();
		requestQuestion(host, "q-late", [{ id: "late", question: "late" }], driver, { conversationId: "conv-1" });
		const entries = [...host.pendingQuestions.entries()];
		entries[0][1].createdAt = 100;
		requestQuestion(host, "q-early", [{ id: "early", question: "early" }], driver, { conversationId: "conv-1" });
		const second = host.pendingQuestions.get("q-early");
		if (second) second.createdAt = 1;
		messages.length = 0;
		emitQuestionQueue(host);
		const queueMsg = messages.find((m) => m.type === "question_queue");
		expect(queueMsg && "questions" in queueMsg ? queueMsg.questions.map((q) => q.id) : []).toEqual([
			"q-early",
			"q-late",
		]);
	});
});
