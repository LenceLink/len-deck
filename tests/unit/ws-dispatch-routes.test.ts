import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchInlineMessage, type WsDispatchRoutesDeps } from "../../server/routes/ws-dispatch-routes.js";

function makeDeps(overrides: Partial<WsDispatchRoutesDeps> = {}) {
	const send = vi.fn();
	const sendShared = vi.fn();
	const service = {
		openSharedConversation: vi.fn(() => true),
		takeOverConversation: vi.fn(),
		navigateQuestion: vi.fn(),
		peekElsewhereQuestion: vi.fn(),
		setLocale: vi.fn(),
		recordInterruptedRuns: vi.fn(),
		scheduledConversationFile: vi.fn(),
	};
	const scheduler = { list: vi.fn(() => []) };
	const unifiedSessionIndex = { markUnreadKeys: vi.fn() };
	const deps: WsDispatchRoutesDeps = {
		send,
		sendShared,
		isClosed: () => false,
		service: () => service as any,
		scheduler: () => scheduler as any,
		unifiedSessionIndex: () => unifiedSessionIndex as any,
		supervisor: () => false,
		scheduleQuit: vi.fn(() => true),
		...overrides,
	};
	return { deps, send, sendShared, service, scheduler, unifiedSessionIndex };
}

function makeCs() {
	return {
		activeConversationId: vi.fn(() => "conv-1"),
		prompt: vi.fn(async () => {}),
		removeQueued: vi.fn(),
		sendQueuedNow: vi.fn(),
		saveDraft: vi.fn(),
		abort: vi.fn(async () => {}),
		abortBash: vi.fn(async () => {}),
		retryLast: vi.fn(async () => {}),
		flushSnapshot: vi.fn(),
		pushSlashCommands: vi.fn(),
		checkUpdate: vi.fn(async () => {}),
		checkUpdatesAll: vi.fn(async () => {}),
		checkPluginUpdates: vi.fn(async () => {}),
		getToolInfo: vi.fn(),
		getToolPrompt: vi.fn(),
	} as any;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("dispatchInlineMessage", () => {
	it("空 prompt 且无附件时忽略并提示", () => {
		const { deps, send } = makeDeps();
		const cs = makeCs();
		dispatchInlineMessage({ msg: { type: "prompt", text: "   " } as any, cs, clientId: "c" }, deps);
		expect(cs.prompt).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "warning" }));
	});

	it("targetConversationId 与当前会话不一致时取消发送", () => {
		const { deps, send } = makeDeps();
		const cs = makeCs();
		dispatchInlineMessage(
			{ msg: { type: "prompt", text: "hi", targetConversationId: "other" } as any, cs, clientId: "c" },
			deps,
		);
		expect(cs.prompt).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "warning" }));
	});

	it("正常 prompt 透传给当前会话，失败时回 error notice", async () => {
		const { deps, send } = makeDeps();
		const cs = makeCs();
		cs.prompt.mockRejectedValueOnce(new Error("boom"));
		dispatchInlineMessage({ msg: { type: "prompt", text: "hi" } as any, cs, clientId: "c" }, deps);
		// prompt() 新增 targetConversationOrTurnId / samplingOverrides 两个可选参数
		expect(cs.prompt).toHaveBeenCalledWith("hi", undefined, undefined, undefined);
		await vi.waitFor(() =>
			expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" })),
		);
	});

	it("open_shared_conversation 兼容入口：无 attachConversation 时回退 openSharedConversation（允许可写打开）", () => {
		const { deps, service, sendShared } = makeDeps();
		const cs = makeCs();
		dispatchInlineMessage(
			{ msg: { type: "open_shared_conversation", owner: "pi-delegate-1", id: "conv-1" } as any, cs, clientId: "c" },
			deps,
		);
		expect(service.openSharedConversation).toHaveBeenCalledWith("c", "pi-delegate-1", "conv-1", sendShared, {
			readOnly: false,
		});
	});

	it("open_shared_conversation 薄兼容入口：优先转调 attach_conversation（透传 owner 与只读态）", () => {
		const attachConversation = vi.fn(async () => true);
		const { deps, service, sendShared } = makeDeps();
		(service as any).attachConversation = attachConversation;
		dispatchInlineMessage(
			{
				msg: { type: "open_shared_conversation", owner: "pi-delegate-1", id: "conv-1", readOnly: true } as any,
				cs: makeCs(),
				clientId: "c",
			},
			deps,
		);
		expect(attachConversation).toHaveBeenCalledWith(
			"c",
			{ conversationId: "conv-1", owner: "pi-delegate-1", mode: "ro", viewSeq: undefined },
			sendShared,
		);
		expect(service.openSharedConversation).not.toHaveBeenCalled();
	});

	it("非 supervisor 的 restart_service 拒绝并说明原因", () => {
		const { deps, send } = makeDeps();
		const cs = makeCs();
		dispatchInlineMessage({ msg: { type: "restart_service" } as any, cs, clientId: "c" }, deps);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
		expect(deps.scheduleQuit).not.toHaveBeenCalled();
	});

	it("supervisor 的 restart_service 记录中断并延时退出", () => {
		vi.useFakeTimers();
		const { deps, send, service } = makeDeps({ supervisor: () => true });
		const cs = makeCs();
		dispatchInlineMessage({ msg: { type: "restart_service" } as any, cs, clientId: "c" }, deps);
		expect(service.recordInterruptedRuns).toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "info" }));
		vi.advanceTimersByTime(400);
		expect(deps.scheduleQuit).toHaveBeenCalled();
	});

	it("mark_session_read 调用 unifiedSessionIndex", () => {
		const { deps, unifiedSessionIndex } = makeDeps();
		dispatchInlineMessage(
			{ msg: { type: "mark_session_read", keys: ["a", "b"] } as any, cs: makeCs(), clientId: "c" },
			deps,
		);
		expect(unifiedSessionIndex.markUnreadKeys).toHaveBeenCalledWith(["a", "b"], false);
	});
});
