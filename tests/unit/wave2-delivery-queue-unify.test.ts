import { describe, expect, it, vi } from "vitest";
import { ConversationDelivery } from "../../server/conversation-delivery.js";
import { fakeClientSession } from "../helpers/fake-session.js";

describe("wave2 · 主题 2E 待发队列收口至单源投影与撤回（C-04 / C-10）", () => {
	it("C-04/C-10: 压缩期停泊在 ConversationDelivery 的 user-prompt 可被投影且可被 cancelQueuedPrompt 精准撤回", async () => {
		const delivery = new ConversationDelivery();
		delivery.park({ tag: "user-prompt:压缩后继续", kind: "user-prompt", text: "压缩后继续", createdAt: 1 });
		delivery.park({ tag: "subagent-notice", kind: "subagent-notice", text: "内部通知", createdAt: 2 });

		const conv = {
			id: "c1",
			runtime: {},
			session: {},
			queueSteering: [],
			queueFollowUp: ["sdk-queued"],
			queuedSteeringEntries: [],
			queuedFollowUpEntries: [],
			delivery,
			promptInFlight: false,
		} as any;

		const flushSnapshot = vi.fn();
		const emit = vi.fn();
		const session = fakeClientSession({
			activeId: "c1",
			convs: new Map([["c1", conv]]),
			flushSnapshot,
			emit,
		}) as any;

		// 投影包含停泊的 user-prompt，但不泄漏内部 subagent-notice
		expect(session.parkedUserPrompts(conv)).toEqual(["压缩后继续"]);

		// 撤回压缩期停泊的 user-prompt 返回 true，且不影响 subagent-notice
		const cancelled = await session.removeQueued("followUp", "压缩后继续", undefined, undefined, conv);
		expect(cancelled).toBe(true);
		expect(session.parkedUserPrompts(conv)).toEqual([]);
		expect(delivery.hasKind("subagent-notice")).toBe(true);
		expect(flushSnapshot).toHaveBeenCalled();
	});

	it("C-04/C-10: 审查期 deferredPrompts 同样纳入 parkedUserPrompts 投影与 cancelQueuedPrompt 撤回", async () => {
		const conv = {
			id: "c2",
			runtime: {},
			session: {},
			queueSteering: [],
			queueFollowUp: [],
			queuedSteeringEntries: [],
			queuedFollowUpEntries: [],
			deferredPrompts: ["审查完发这条", "第二条"],
			promptInFlight: false,
		} as any;

		const session = fakeClientSession({
			activeId: "c2",
			convs: new Map([["c2", conv]]),
			flushSnapshot: vi.fn(),
			emit: vi.fn(),
		}) as any;

		expect(session.parkedUserPrompts(conv)).toEqual(["审查完发这条", "第二条"]);
		const ok = await session.removeQueued("followUp", "审查完发这条", undefined, undefined, conv);
		expect(ok).toBe(true);
		expect(session.parkedUserPrompts(conv)).toEqual(["第二条"]);
	});
});
