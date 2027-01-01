import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentService } from "../../server/agent-service-daemon.js";
import { conversationHomeOf, registerConversationHome } from "../../server/conversation-identity.js";
import { PendingQuestion } from "../../server/pending-question.js";
import type { PageCallResult } from "../../server/browser-page-tool.js";
import { fakeAgentService, fakeClientSession } from "../helpers/fake-session.js";

const questions = [{ id: "q1", question: "继续？" }];

function holder(id: string, convId = "c1") {
	const cs = fakeClientSession() as any;
	const conv: any = {
		id: convId,
		title: "Moving",
		cwd: "/project",
		isSubagent: false,
		terminals: { rebindEmit: vi.fn() },
		session: { subscribe: vi.fn(() => vi.fn()) },
		toolStartTimes: new Map(),
		toolWatchdogs: new Map(),
		pendingApprovals: new Map(),
	};
	const other: any = { id: "c_other", title: "Other", cwd: "/project", isSubagent: false };
	Object.assign(cs, {
		clientId: id,
		cwd: "/project",
		disposed: false,
		activeId: "c_other",
		convs: new Map([
			[convId, conv],
			["c_other", other],
		]),
		pendingQuestions: new Map(),
		pendingPageCalls: new Map(),
		turnEndWaiters: new Map(),
		pluginModelKeys: new Map(),
		clearAllToolWatchdogs: vi.fn(),
		goalSvc: { notifyTakeover: vi.fn() },
		parentExecution: vi.fn(),
		emit: vi.fn(),
		questionsChanged: vi.fn(),
		settingsSvc: { current: {} },
		switchConversation: vi.fn().mockResolvedValue(undefined),
		bindSession: vi.fn().mockResolvedValue(undefined),
		pageSeq: 5,
	});
	return { cs, conv, other };
}

function seedPending(source: any, conv: any) {
	const request = new PendingQuestion(questions, "c1", "user", 0);
	source.registerQuestion(request);
	let resolvePage!: (r: PageCallResult) => void;
	const pagePromise = new Promise<PageCallResult>((resolve) => {
		resolvePage = resolve;
	});
	const oldTimer = setTimeout(() => {}, 60_000);
	source.pendingPageCalls.set("p-1", {
		resolve: resolvePage,
		timer: oldTimer,
		conversationId: "c1",
		req: { op: "pages" },
		timeoutMs: 60_000,
	});
	const approval = {
		resolve: vi.fn(),
		toolCallId: "call-1",
		toolName: "bash",
		params: {},
		conversationId: "c1",
		createdAt: Date.now(),
	};
	conv.pendingApprovals.set("appr-old", approval);
	registerConversationHome(conv, source);
	return { request, pagePromise, approval };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("会话过户回滚：挂起交互与 home 映射恢复", () => {
	it("回滚到仍持有对话的来源页时，恢复问卷/页面调用/审批与 home 注册", async () => {
		vi.useFakeTimers();
		const { cs: source, conv } = holder("source");
		const { cs: target } = holder("target");
		const { request, pagePromise, approval } = seedPending(source, conv);

		const prepared = await source.prepareTakeoverConversations(["c1"]);
		expect(prepared.ok).toBe(true);
		const payload = prepared.payload;
		// prepare 已把挂起项从来源页摘走打包进 payload
		expect(source.pendingQuestions.size).toBe(0);
		expect(source.pendingPageCalls.size).toBe(0);
		expect(conv.pendingApprovals.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);

		const service = fakeAgentService();
		const where = await (AgentService.prototype as any).returnTakeoverPayload.call(service, source, target, payload);
		expect(where).toBe("source");
		expect(source.switchConversation).toHaveBeenCalledWith("c1");
		expect(source.bindSession).toHaveBeenCalledTimes(1);

		// 挂起问卷 / 审批 / 页面调用完整恢复
		expect(source.pendingQuestions.get(request.id)).toBe(request);
		expect(typeof request.onSettled).toBe("function");
		expect(conv.pendingApprovals.size).toBe(1);
		const [approvalId, entry] = [...conv.pendingApprovals.entries()][0] as [string, any];
		expect(entry).toBe(approval);
		expect(entry.id).toBe(approvalId);
		expect(approvalId).not.toBe("appr-old");
		expect(source.pendingPageCalls.size).toBe(1);
		const [pageId, pending] = [...source.pendingPageCalls.entries()][0] as [string, any];
		expect(pageId).not.toBe("p-1");
		expect(pending.conversationId).toBe("c1");
		expect(pending.req.op).toBe("pages");
		expect(vi.getTimerCount()).toBe(1);

		// 重建的 timer 仍能让页面调用正常兑现
		source.interaction.resolvePageCall?.(pageId, true, { ok: 1 });
		const pageResult = await pagePromise;
		expect(pageResult).toEqual({ ok: true, result: { ok: 1 } });
		expect(vi.getTimerCount()).toBe(0);

		// home 映射回到来源页，且挂起项重新对外广播
		expect(conversationHomeOf(conv)).toBe(source);
		expect(source.emit).toHaveBeenCalledWith(expect.objectContaining({ type: "page_request", op: "pages" }));
		expect(source.emit).toHaveBeenCalledWith(
			expect.objectContaining({ type: "tool_approval_pending", toolCallId: "call-1" }),
		);
	});

	it("目标页部分接管后失败：清理目标侧残留并恢复来源页挂起项与 home", async () => {
		vi.useFakeTimers();
		const { cs: source, conv } = holder("source");
		const { cs: target } = holder("target");
		const { request, pagePromise, approval } = seedPending(source, conv);

		const prepared = await source.prepareTakeoverConversations(["c1"]);
		expect(prepared.ok).toBe(true);
		const payload = prepared.payload;

		// 模拟目标页已部分接管：conv 进 map、home 改登记到目标页，挂起项也重建了一部分
		target.convs.set("c1", conv);
		registerConversationHome(conv, target);
		target.registerQuestion(request);
		const targetPageTimer = setTimeout(() => {}, 60_000);
		target.pendingPageCalls.set("p-99", {
			resolve: (payload.pageCalls[0] as any).resolve,
			timer: targetPageTimer,
			conversationId: "c1",
			req: { op: "pages" },
			timeoutMs: 60_000,
		});
		const targetApprovalId = "appr-target";
		Object.assign(approval, { id: targetApprovalId, conversationId: "c1" });
		conv.pendingApprovals.set(targetApprovalId, approval);

		const service = fakeAgentService();
		const where = await (AgentService.prototype as any).returnTakeoverPayload.call(service, source, target, payload);
		expect(where).toBe("source");

		// 目标页残留被清理，未兑现的 Promise 没有被误 settle
		expect(target.convs.has("c1")).toBe(false);
		expect(target.pendingQuestions.size).toBe(0);
		expect(target.pendingPageCalls.size).toBe(0);
		expect(conv.pendingApprovals.has(targetApprovalId)).toBe(false);
		expect(target.emit).toHaveBeenCalledWith({ type: "tool_approval_resolved", id: targetApprovalId });

		// 来源页挂起项与 home 完整恢复，且只剩来源页重建的一个 timer
		expect(source.pendingQuestions.get(request.id)).toBe(request);
		expect(conv.pendingApprovals.size).toBe(1);
		expect(source.pendingPageCalls.size).toBe(1);
		expect(conversationHomeOf(conv)).toBe(source);
		expect(vi.getTimerCount()).toBe(1);
		source.interaction.resolvePageCall?.([...source.pendingPageCalls.keys()][0], true, { ok: true });
		const pageResult = await pagePromise;
		expect(pageResult).toEqual({ ok: true, result: { ok: true } });
	});

	it("reclaim 不抹掉仍归来源页的 home 映射", async () => {
		const { cs: source, conv } = holder("source");
		const { cs: target } = holder("target");
		registerConversationHome(conv, source);
		target.convs.set("c1", conv);

		target.reclaimTakeoverConvs({
			convs: [conv],
			questions: [],
			pageCalls: [],
			approvals: [],
		} as any);

		expect(target.convs.has("c1")).toBe(false);
		expect(conversationHomeOf(conv)).toBe(source);
	});

	it("成功接管后 commit 不会抹掉目标页刚登记的 home", async () => {
		vi.useFakeTimers();
		const { cs: source, conv } = holder("source");
		const { cs: target } = holder("target");
		target.convs.delete("c1");

		const prepared = await source.prepareTakeoverConversations(["c1"]);
		expect(prepared.ok).toBe(true);
		const payload = prepared.payload;
		const mainId = target.insertTakeoverConvs(payload);
		expect(mainId).toBe("c1");
		expect(conversationHomeOf(conv)).toBe(target);

		source.commitTakeoverRemoval(payload);
		expect(source.convs.has("c1")).toBe(false);
		expect(conversationHomeOf(conv)).toBe(target);
	});
});
