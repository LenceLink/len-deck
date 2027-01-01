import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DurableAgentService } from "../../server/durable/durable-agent-service.js";
import { DEFAULT_DURABLE_CAPABILITIES } from "../../server/engine-capabilities.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ClientMessage, PromptAttachment, ServerMessage, UiState } from "../../server/protocol.js";

/** 取某客户端收到的最后一个快照/增量帧。 */
function lastSnapshot(frames: ServerMessage[]): Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }> {
	for (let i = frames.length - 1; i >= 0; i--) {
		const msg = frames[i];
		if (msg.type === "snapshot" || msg.type === "snapshot_delta") return msg;
	}
	throw new Error("no snapshot received");
}

function lastState(frames: ServerMessage[]): UiState {
	const frame = lastSnapshot(frames);
	if (frame.type !== "snapshot") throw new Error("expected snapshot");
	return frame.state;
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** 可人工控制流式事件、审批与问卷应答的驱动 */
class ControllableDriver extends MockAgentDriver {
	private static globalSessionSeq = 0;
	calls: Array<{ text: string; sink: AgentEventSink }> = [];
	approvals: Array<{
		requestId: string;
		decision: string;
		editedParams?: Record<string, unknown>;
		reason?: string;
	}> = [];
	questions: Array<{
		requestId: string;
		answers: unknown[];
		cancelled?: boolean;
		cancelReason?: string;
	}> = [];
	wasAborted = false;

	override async createSession(): Promise<string> {
		return `mock-session-${++ControllableDriver.globalSessionSeq}`;
	}

	override async sendPrompt(
		text: string,
		_attachments: PromptAttachment[] | undefined,
		sink: AgentEventSink,
	): Promise<void> {
		this.calls.push({ text, sink });
	}

	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): Promise<boolean> {
		this.approvals.push({ requestId, decision, editedParams, reason });
		return true;
	}

	override async respondQuestion(
		requestId: string,
		answers: Array<{ id: string; selected: string[]; custom?: string }>,
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<boolean> {
		this.questions.push({ requestId, answers, cancelled, cancelReason });
		return true;
	}

	override async abort(): Promise<void> {
		this.wasAborted = true;
	}
}

describe("Universal 跨端会话状态单源化", () => {
	let root: string;
	let drivers: ControllableDriver[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "universal-single-source-"));
		drivers = [];
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	function makeService(): UniversalAgentService {
		return new UniversalAgentService({
			cwd: root,
			dataDir: root,
			agentDir: root,
			engine: "agy-acp",
			driverFactory: (cwd) => {
				const drv = new ControllableDriver(cwd);
				drivers.push(drv);
				return drv;
			},
		});
	}

	function findCallDriver(text: string): { driver: ControllableDriver; sink: AgentEventSink } {
		for (const driver of drivers) {
			const call = driver.calls.find((c) => c.text === text);
			if (call) return { driver, sink: call.sink };
		}
		throw new Error(`no driver call for ${text}`);
	}

	it("DurableAgentService 继承 UniversalAgentService 并具备 Room 能力", async () => {
		const svc = new DurableAgentService({ cwd: root, dataDir: root });
		try {
			expect(svc).toBeInstanceOf(UniversalAgentService);
			expect(svc.getCapabilities()).toEqual(DEFAULT_DURABLE_CAPABILITIES);
			expect(typeof svc.hasRoom).toBe("function");
			expect(typeof svc.attachConversation).toBe("function");
			expect(typeof svc.dispatchSharedConversationMessage).toBe("function");

			const sentA: ServerMessage[] = [];
			const sentB: ServerMessage[] = [];
			const sendA = (m: ServerMessage) => sentA.push(m);
			const sendB = (m: ServerMessage) => sentB.push(m);
			const sessionA = (await svc.attach("durable-A", sendA)) as unknown as {
				newChat: () => Promise<boolean | void>;
				activeConversationId: () => string;
			};
			await sessionA.newChat();
			const convId = sessionA.activeConversationId();
			expect(convId).toBeTruthy();
			expect(svc.hasRoom({ conversationId: convId })).toBe(true);

			await svc.attach("durable-B", sendB);
			expect(await svc.attachConversation("durable-B", { conversationId: convId, viewSeq: 1 }, sendB)).toBe(true);
			expect(svc.dispatchSharedConversationMessage("durable-B", { type: "get_state" } as ClientMessage)).toBe(false);
		} finally {
			await svc.disposeAll();
		}
	});

	it("流式期间 B 端经单源投影一致呈现 messages/streamingMessage/plan/actionSuggestions/pending*/queue/turnDiffs", async () => {
		const service = makeService();
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sendA = (m: ServerMessage) => sentA.push(m);
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", sendA)) as any;
			await sessionA.newChat();
			const convId = sessionA.activeConversationId() as string;

			const promptA = sessionA.prompt("stream task");
			await waitFor(() => drivers.some((d) => d.calls.length > 0));
			const { driver: driverA, sink: sinkA } = findCallDriver("stream task");

			await service.attach("B", sendB);
			expect(await service.attachConversation("B", { conversationId: convId, viewSeq: 1 }, sendB)).toBe(true);

			sinkA.onThinkingDelta("分析中");
			sinkA.onTextDelta("流式回答");
			sinkA.onToolStart("c1", "read", { path: "a.txt" });
			sinkA.onToolEnd("c1", { output: "file-content" });

			sessionA.goals.updatePlan?.([{ id: "s1", title: "进行中步骤", status: "in_progress" }], "s1", convId);
			await sessionA.markerSvc.handleAssistantText(convId, "[[action:suggest:继续]]");
			await sessionA.markerSvc.flush(convId);

			sinkA.onQuestionRequest?.("q1", [{ id: "q1", question: "选择一项?" }]);
			sinkA.onApprovalRequest?.("a1", "bash", { command: "ls" });

			await sessionA.prompt("queued follow-up", undefined, true);
			// 直接注入 turnDiffs，验证单源切片能把它投影给对端
			const activeConv = sessionA.turn?.conv;
			expect(activeConv).toBeDefined();
			activeConv.turnDiffs = [
				{
					turnId: "td-1",
					createdAt: Date.now(),
					files: [
						{
							path: join(root, "a.txt"),
							displayPath: "a.txt",
							status: "modified",
							additions: 1,
							deletions: 0,
							patch: "diff",
						},
					],
				},
			];

			sessionA.flushSnapshot(true);
			const sessionB = (await service.get("B")) as any;
			sentB.length = 0;
			sessionB.flushSnapshot(true);
			const snap = lastState(sentB);
			expect(snap.isStreaming).toBe(true);
			expect(snap.sharedConversation).toEqual({ owner: "A", conversationId: convId });
			expect(
				snap.streamingMessage?.content.some(
					(b) => b.type === "text" && (b as { text?: string }).text?.includes("流式回答"),
				),
			).toBe(true);
			expect(snap.messages.some((m) => m.role === "toolResult" && m.toolCallId === "c1")).toBe(true);
			expect(snap.plan?.steps[0]?.title).toBe("进行中步骤");
			expect(snap.actionSuggestions?.some((a) => a.label === "继续")).toBe(true);
			expect(snap.pendingQuestion?.id).toBe("uq-q1");
			expect(snap.pendingApproval?.id).toBe("ua-a1");
			expect(snap.pendingApprovals?.some((a) => a.id === "ua-a1")).toBe(true);
			expect(snap.queue.followUp).toContain("queued follow-up");
			expect(snap.turnDiffs?.some((d) => d.turnId === "td-1")).toBe(true);

			// 收尾清理
			sinkA.onTurnComplete({});
			await promptA;
			expect(driverA.calls.length).toBe(1);
		} finally {
			await service.disposeAll();
		}
	});

	it("非流式期间 plan 与 actionSuggestions 单源共享，B 端清空后 A 端同步清空", async () => {
		const service = makeService();
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sendA = (m: ServerMessage) => sentA.push(m);
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", sendA)) as any;
			await sessionA.newChat();
			const convId = sessionA.activeConversationId() as string;

			const promptA = sessionA.prompt("finish task");
			await waitFor(() => drivers.some((d) => d.calls.length > 0));
			const { sink: sinkA } = findCallDriver("finish task");
			sinkA.onTextDelta("done");
			sinkA.onTurnComplete({});
			await promptA;
			await waitFor(() => !sessionA.isStreaming);

			// 非流式期写入单源状态
			sessionA.goals.updatePlan?.([{ id: "s1", title: "非流式计划", status: "in_progress" }], "s1", convId);
			await sessionA.markerSvc.handleAssistantText(convId, "[[action:suggest:非流式动作]]");
			await sessionA.markerSvc.flush(convId);

			await service.attach("B", sendB);
			expect(await service.attachConversation("B", { conversationId: convId, viewSeq: 2 }, sendB)).toBe(true);
			const sessionB = (await service.get("B")) as any;
			sentB.length = 0;
			sessionB.flushSnapshot(true);
			const snapB = lastState(sentB);
			expect(snapB.plan?.steps[0]?.title).toBe("非流式计划");
			expect(snapB.actionSuggestions?.some((a) => a.label === "非流式动作")).toBe(true);

			// B 端清空共享标记态后，A 端读取同一份单源数据也应为空，且必须收到新快照（先清空旧帧防假通过）
			sentA.length = 0;
			sessionB.markerSvc.clearActions(convId);
			expect(sessionA.markerSvc.getActionSuggestions(convId)).toBeNull();
			expect(sessionB.markerSvc.getActionSuggestions(convId)).toBeNull();
			await waitFor(() => {
				const frames = sentA.filter(
					(m): m is Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }> =>
						m.type === "snapshot" || m.type === "snapshot_delta",
				);
				const last = frames[frames.length - 1];
				return Boolean(last && last.state.actionSuggestions === null);
			}, 2000);
		} finally {
			await service.disposeAll();
		}
	});

	it("计划全部 done 后发起端立即 dispose，1.5s 后另一端仍收到 plan: null 清空通知", async () => {
		const service = makeService();
		const sentB: ServerMessage[] = [];
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", () => {})) as any;
			await sessionA.newChat();
			const convId = sessionA.activeConversationId() as string;
			await service.attach("B", sendB);
			expect(await service.attachConversation("B", { conversationId: convId, viewSeq: 3 }, sendB)).toBe(true);

			sessionA.goals.updatePlan?.([{ id: "s1", title: "完成步骤", status: "done" }], null, convId);
			// 发起端在 1.5s 自动清空前立刻关闭页签（触发 dispose）
			service.detach("A");
			sentB.length = 0;

			await waitFor(
				() => sentB.some((m) => m.type === "plan_updated" && m.conversationId === convId && m.plan === null),
				2500,
			);
			const sessionB = (await service.get("B")) as any;
			sentB.length = 0;
			sessionB.flushSnapshot(true);
			expect(lastState(sentB).plan).toBeNull();
		} finally {
			await service.disposeAll();
		}
	});

	it("跨端写门禁、审批/问卷/abort 转发，以及空闲会话下 B 端解锁 rw 正常接管执行", async () => {
		const service = makeService();
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sendA = (m: ServerMessage) => sentA.push(m);
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", sendA)) as any;
			await sessionA.newChat();
			const convId = sessionA.activeConversationId() as string;

			const promptA = sessionA.prompt("owner streaming");
			await waitFor(() => drivers.some((d) => d.calls.length > 0));
			const { driver: driverA, sink: sinkA } = findCallDriver("owner streaming");

			await service.attach("B", sendB);
			expect(await service.attachConversation("B", { conversationId: convId, viewSeq: 4 }, sendB)).toBe(true);
			const sessionB = (await service.get("B")) as any;

			// ro 下写操作与跨端审批/问卷转发均被拦截
			sentB.length = 0;
			expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "blocked" } as ClientMessage)).toBe(
				true,
			);
			expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
			expect(driverA.calls.length).toBe(1);

			sinkA.onApprovalRequest?.("req-a", "bash", { command: "ls" });
			sinkA.onQuestionRequest?.("req-q", [{ id: "q1", question: "是否继续?" }]);
			expect(sessionB.goals.resolveToolApproval?.("ua-req-a", "approve")).toBe(false);
			expect(sessionB.interaction.resolveQuestion?.("uq-req-q", [{ id: "q1", selected: ["继续"] }])).toBe(false);
			expect(driverA.approvals.length).toBe(0);
			expect(driverA.questions.length).toBe(0);

			// 解锁 rw 后审批/问卷/abort 均转发到正在运行的 A 端
			expect(service.setRoomMode("B", convId, "rw")).toBe(true);

			expect(sessionB.goals.resolveToolApproval?.("ua-req-a", "approve")).toBe(true);
			expect(driverA.approvals.some((a) => a.requestId === "req-a" && a.decision === "approve")).toBe(true);

			expect(sessionB.interaction.resolveQuestion?.("uq-req-q", [{ id: "q1", selected: ["继续"] }])).toBe(true);
			expect(driverA.questions.some((q) => q.requestId === "req-q" && JSON.stringify(q.answers).includes("继续"))).toBe(
				true,
			);

			await sessionB.abort();
			expect(driverA.wasAborted).toBe(true);
			expect(sessionA.isStreaming).toBe(false);
			await promptA;

			// 空闲会话：B 端解锁 rw 发消息由 B 端自己接管执行（不硬路由给原 owner A）
			expect(
				service.dispatchSharedConversationMessage("B", {
					type: "prompt",
					text: "idle-from-B",
				} as ClientMessage),
			).toBe(false);
			await sessionB.prompt("idle-from-B");
			await waitFor(() => drivers.some((d) => d.calls.some((c) => c.text === "idle-from-B")));
			const { driver: driverB, sink: sinkB } = findCallDriver("idle-from-B");
			expect(driverB).not.toBe(driverA);
			expect(sessionB.isStreaming).toBe(true);
			expect(sessionA.isStreaming).toBe(false);
			// 触发 Room 同步后归属自然切换到正在流式运行的 B
			service.hasRoom({ conversationId: convId });
			expect((service as any).roomHub.registry.getRoom(convId)?.payload?.ownerClientId).toBe("B");

			sinkB.onTurnComplete({});
			await waitFor(() => !sessionB.isStreaming);
		} finally {
			await service.disposeAll();
		}
	});

	it("跨会话同 ID 审批与问卷按 convId 精确路由，不误命中 Map 中更靠前的其他会话", async () => {
		const service = makeService();
		try {
			const sessionA = (await service.attach("A", () => {})) as any;
			const sessionC = (await service.attach("C", () => {})) as any;
			await sessionA.newChat();
			await sessionC.newChat();
			const convC = sessionC.activeConversationId() as string;

			const promptA = sessionA.prompt("turn-A");
			await waitFor(() => drivers.some((d) => d.calls.some((c) => c.text === "turn-A")));
			const { driver: driverA, sink: sinkA } = findCallDriver("turn-A");

			const promptC = sessionC.prompt("turn-C");
			await waitFor(() => drivers.some((d) => d.calls.some((c) => c.text === "turn-C")));
			const { driver: driverC, sink: sinkC } = findCallDriver("turn-C");

			// A 与 C 同时挂起相同 requestId（模拟多驱动实例自增序号碰撞）
			sinkA.onApprovalRequest?.("dup-1", "bash", { command: "echo A" });
			sinkC.onApprovalRequest?.("dup-1", "bash", { command: "echo C" });
			sinkA.onQuestionRequest?.("q-dup-1", [{ id: "q1", question: "A?" }]);
			sinkC.onQuestionRequest?.("q-dup-1", [{ id: "q1", question: "C?" }]);

			// B 附着 C 的会话并解锁 rw，提交审批与问卷应精确命中 C 而非排在 Map 前面的 A
			const sentB: ServerMessage[] = [];
			const sendB = (m: ServerMessage) => sentB.push(m);
			await service.attach("B", sendB);
			const attached = await service.attachConversation("B", { conversationId: convC, viewSeq: 5 }, sendB);
			expect(attached, JSON.stringify({ convA: sessionA.activeConversationId(), convC, sentB })).toBe(true);
			expect(service.setRoomMode("B", convC, "rw")).toBe(true);
			const sessionB = (await service.get("B")) as any;

			expect(sessionB.goals.resolveToolApproval?.("ua-dup-1", "approve")).toBe(true);
			expect(driverC.approvals.some((a) => a.requestId === "dup-1" && a.decision === "approve")).toBe(true);
			expect(driverA.approvals.length).toBe(0);

			expect(sessionB.interaction.resolveQuestion?.("uq-q-dup-1", [{ id: "q1", selected: ["yes-C"] }])).toBe(true);
			expect(driverC.questions.some((q) => q.requestId === "q-dup-1")).toBe(true);
			expect(driverA.questions.length).toBe(0);

			sinkA.onTurnComplete({});
			sinkC.onTurnComplete({});
			await Promise.all([promptA, promptC]);
		} finally {
			await service.disposeAll();
		}
	});

	it("回合期间其他端更新共享计划时，发起端回合结束不误删新计划", async () => {
		const service = makeService();
		try {
			const sessionA = (await service.attach("A", () => {})) as any;
			await sessionA.newChat();
			const convId = sessionA.activeConversationId() as string;

			const promptA = sessionA.prompt("no-plan-turn");
			await waitFor(() => drivers.some((d) => d.calls.some((c) => c.text === "no-plan-turn")));
			const { sink: sinkA } = findCallDriver("no-plan-turn");

			const sendB = () => {};
			await service.attach("B", sendB);
			expect(await service.attachConversation("B", { conversationId: convId, mode: "rw", viewSeq: 6 }, sendB)).toBe(
				true,
			);
			const sessionB = (await service.get("B")) as any;

			// A 未触碰 plan，但 B 在 A 回合期间写入了新计划
			sessionB.goals.updatePlan?.([{ id: "s1", title: "B 端新计划", status: "in_progress" }], "s1", convId);
			sinkA.onTurnComplete({});
			await promptA;
			await waitFor(() => !sessionA.isStreaming);

			// A 回合结束不应把 B 刚写入的共享计划当成跨轮陈旧计划误删
			const sentB: ServerMessage[] = [];
			sessionB.attachSink((m: ServerMessage) => sentB.push(m));
			sessionB.flushSnapshot(true);
			expect(lastState(sentB).plan?.steps[0]?.title).toBe("B 端新计划");
		} finally {
			await service.disposeAll();
		}
	});
});
