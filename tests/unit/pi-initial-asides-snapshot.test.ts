import { describe, expect, it, vi } from "vitest";
import { fakeClientSession } from "../helpers/fake-session.js";

function makeSessionFixture(pendingInitialAsides = 0) {
	const flushSnapshot = vi.fn();
	const scheduleSnapshot = vi.fn();
	const viewerPush = vi.fn();
	const conv: any = {
		id: "conv-1",
		cwd: "/tmp/test-pi-asides",
		title: "Test",
		session: {
			sessionId: "sid-1",
			isStreaming: true,
			agent: { state: { messages: [] } },
			sessionManager: { getBranch: () => [] },
		},
		pendingInitialAsides,
		queueSteering: [],
		queueFollowUp: [],
		queuedSteeringEntries: [],
		queuedFollowUpEntries: [],
		turnUserMessageCount: 0,
	};
	const cs: any = fakeClientSession({
		activeId: conv.id,
		convs: new Map([[conv.id, conv]]),
		flushSnapshot,
		scheduleSnapshot,
		emit: vi.fn(),
		emitRun: vi.fn(),
		emitConversations: vi.fn(),
		notificationTurn: vi.fn(() => ({})),
		bindOrStartWorkspaceSnapshotForUserMessage: vi.fn(),
		resolveLatestUserMessageMeta: vi.fn(() => ({})),
		turnDiffDataDir: vi.fn(() => "/tmp/test-pi-asides"),
		conversationViewers: new Map([[conv, new Set([viewerPush])]]),
		settingsSvc: {
			current: {},
			hasPendingReload: () => false,
			consumePendingReload: () => false,
		},
		goalSvc: { onAgentEnd: vi.fn() },
		notifyTurnEnd: vi.fn(),
		schedulePiBiliCacheRefresh: vi.fn(),
		triggerSoftCapCompactionIfExceeded: vi.fn(async () => false),
		markerSvc: { handleAssistantText: vi.fn() },
		conversationSettingsTargets: new Map(),
	});
	return { cs, conv, flushSnapshot, scheduleSnapshot, viewerPush };
}

describe("pi 引擎带附件首帧快照防撕裂", () => {
	it("单附件场景：user 落账时暂缓 flushSnapshot，待 custom 附件 message_end 后一次性推送", () => {
		const { cs, conv, flushSnapshot, scheduleSnapshot, viewerPush } = makeSessionFixture(1);

		cs.onEvent(conv, { type: "agent_start" });
		cs.onEvent(conv, { type: "turn_start" });
		cs.onEvent(conv, {
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "测试" }], timestamp: 1000 },
		});
		cs.onEvent(conv, {
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "测试" }], timestamp: 1000 },
		});
		// 附件尚未落账前不得 flush，也不得推半成品给 viewer
		expect(flushSnapshot).toHaveBeenCalledTimes(0);
		expect(viewerPush).toHaveBeenCalledTimes(0);
		expect(scheduleSnapshot).toHaveBeenCalled();

		cs.onEvent(conv, {
			type: "message_start",
			message: { role: "custom", customType: "file", content: [], display: true, timestamp: 1001 },
		});
		expect(flushSnapshot).toHaveBeenCalledTimes(0);

		cs.onEvent(conv, {
			type: "message_end",
			message: { role: "custom", customType: "file", content: [], display: true, timestamp: 1001 },
		});
		// 附件落账完成后立即合并推送首帧
		expect(conv.pendingInitialAsides).toBe(0);
		expect(flushSnapshot).toHaveBeenCalledTimes(1);
		expect(viewerPush).toHaveBeenCalledTimes(1);
	});

	it("多附件场景：需等全部待落账 custom 消息结束后才 flushSnapshot", () => {
		const { cs, conv, flushSnapshot } = makeSessionFixture(2);

		cs.onEvent(conv, {
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "测试" }], timestamp: 2000 },
		});
		expect(flushSnapshot).toHaveBeenCalledTimes(0);

		cs.onEvent(conv, {
			type: "message_end",
			message: { role: "custom", customType: "parallel-work-reminder", content: [], display: false, timestamp: 2001 },
		});
		expect(conv.pendingInitialAsides).toBe(1);
		expect(flushSnapshot).toHaveBeenCalledTimes(0);

		cs.onEvent(conv, {
			type: "message_end",
			message: { role: "custom", customType: "file", content: [], display: true, timestamp: 2002 },
		});
		expect(conv.pendingInitialAsides).toBe(0);
		expect(flushSnapshot).toHaveBeenCalledTimes(1);
	});

	it("无附件场景：message_start(user) 不发缺 user 的半成品，message_end(user) 立即 flushSnapshot", () => {
		const { cs, conv, flushSnapshot } = makeSessionFixture(0);

		cs.onEvent(conv, {
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "纯文本" }], timestamp: 3000 },
		});
		expect(flushSnapshot).toHaveBeenCalledTimes(0);

		cs.onEvent(conv, {
			type: "message_end",
			message: { role: "user", content: [{ type: "text", text: "纯文本" }], timestamp: 3000 },
		});
		expect(flushSnapshot).toHaveBeenCalledTimes(1);
	});

	it("异常兜底：未等到 custom 即触发 agent_end 时清零计数并立刻 flushSnapshot", () => {
		const { cs, conv, flushSnapshot } = makeSessionFixture(2);

		cs.onEvent(conv, { type: "agent_end", messages: [], willRetry: false });
		expect(conv.pendingInitialAsides).toBe(0);
		expect(flushSnapshot).toHaveBeenCalledTimes(1);
	});
});
