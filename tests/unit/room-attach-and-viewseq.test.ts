import { describe, expect, it, vi } from "vitest";
import { fakeAgentService } from "../helpers/fake-session.js";
import { shouldDropMessageDuringTransition } from "../../web/src/use-chat.js";
import type { WorkspaceTransitionState } from "../../web/src/chat/chat-types.js";
import type { ServerMessage } from "../../server/protocol.js";

/** 构造一条带完整会话字段的假会话（可选流式状态）。 */
function makeConv(opts: {
	id: string;
	sessionFile: string;
	sessionId?: string;
	isStreaming?: boolean;
	isSubagent?: boolean;
	cwd?: string;
}) {
	return {
		id: opts.id,
		title: `会话 ${opts.id}`,
		cwd: opts.cwd ?? "/tmp/room",
		independent: true,
		isSubagent: opts.isSubagent === true,
		session: {
			sessionFile: opts.sessionFile,
			sessionId: opts.sessionId ?? `sid-${opts.id}`,
			isStreaming: opts.isStreaming === true,
		},
	} as any;
}

/** 构造一个持有方假体（含 subscribeConversation 同步首帧能力）。 */
function makeOwnerSession(conv: any, opts: { streaming?: boolean } = {}) {
	let subscriber: ((msg: ServerMessage) => void) | null = null;
	const unsub = vi.fn();
	const session: any = {
		convs: new Map([[conv.id, conv]]),
		getConversation: (id: string) => (id === conv.id ? conv : undefined),
		allConversations: () => [conv],
		findConversationBySessionFile: (p: string) => (p === conv.session.sessionFile ? conv : undefined),
		conversationStreaming: () => opts.streaming === true,
		sinkCount: () => 1,
		activeConversationId: () => conv.id,
		subscribeConversation: (_conv: any, cb: (msg: ServerMessage) => void) => {
			subscriber = cb;
			// 模拟真实订阅：建立时同步推送一帧完整快照
			cb({ type: "snapshot", state: { clientId: "owner", isStreaming: opts.streaming === true, messages: [] } as any });
			return unsub;
		},
		prompt: vi.fn().mockResolvedValue(undefined),
		abortConversation: vi.fn().mockResolvedValue(undefined),
		flushSnapshot: vi.fn(),
	};
	return {
		session,
		unsub,
		pushSnapshot: (patch: { isStreaming?: boolean } = {}) =>
			subscriber?.({ type: "snapshot", state: { clientId: "owner", messages: [], ...patch } as any }),
		pushDelta: (patch: { isStreaming?: boolean } = {}) =>
			subscriber?.({
				type: "snapshot_delta",
				conversationId: conv.id,
				rev: 2,
				baseRev: 1,
				appended: [],
				state: { clientId: "owner", messages: [], ...patch } as any,
			} as any),
	};
}

/** 构造观战端（viewer）假体。 */
function makeViewerSession(opts: { convs?: any[] } = {}) {
	const convs = opts.convs ?? [];
	const map = new Map(convs.map((c) => [c.id, c]));
	const switchSession = vi.fn().mockResolvedValue(undefined);
	const switchConversation = vi.fn().mockResolvedValue(undefined);
	const flushSnapshot = vi.fn();
	return {
		session: {
			convs: map,
			getConversation: (id: string) => map.get(id),
			allConversations: () => [...map.values()],
			findConversationBySessionFile: () => undefined,
			conversationStreaming: () => false,
			sinkCount: () => 1,
			activeConversationId: () => "",
			switchSession,
			switchConversation,
			flushSnapshot,
			detachSink: vi.fn(),
		},
		switchSession,
		switchConversation,
		flushSnapshot,
	};
}

describe("attach_conversation / set_room_mode 与 viewSeq 透传", () => {
	it("附着 pi-delegate-* 活跃会话：默认只读、透传 origin/viewSeq/subscriberCount，且不自动踢回", async () => {
		const conv = makeConv({ id: "conv-d1", sessionFile: "/tmp/room/delegate-1.jsonl", sessionId: "sid-d1" });
		const owner = makeOwnerSession(conv, { streaming: true });
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("pi-delegate-1", owner.session);
		service.clients.set("viewer-phone", viewer.session);

		const sent: ServerMessage[] = [];
		const ok = await service.attachConversation(
			"viewer-phone",
			{ conversationId: "conv-d1", viewSeq: 7 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(true);

		const first = sent.find((m) => m.type === "snapshot") as any;
		expect(first).toBeDefined();
		expect(first.state.origin).toBe("delegate");
		expect(first.state.readOnly).toBe(true);
		expect(first.state.viewSeq).toBe(7);
		expect(first.state.subscriberCount).toBeGreaterThanOrEqual(1);
		expect(first.state.sharedConversation).toEqual({
			owner: "pi-delegate-1",
			conversationId: "conv-d1",
			readOnly: true,
		});

		// 流式结束后仍保持同屏：不再有 autoReleaseOnIdle 自动踢回旧会话的分支
		owner.pushSnapshot({ isStreaming: false });
		expect(service.sharedConversationTarget("viewer-phone")).toBeDefined();
		expect(viewer.switchSession).not.toHaveBeenCalled();

		// 增量帧同样透传 viewSeq 与只读态
		owner.pushDelta({ isStreaming: false });
		const delta = sent.filter((m) => m.type === "snapshot_delta").pop() as any;
		expect(delta?.state.viewSeq).toBe(7);
		expect(delta?.state.readOnly).toBe(true);
	});

	it("普通跨端活跃会话默认 rw；set_room_mode 可在 ro ↔ rw 间切换并立即推送最新快照", async () => {
		const conv = makeConv({ id: "conv-u1", sessionFile: "/tmp/room/user-1.jsonl" });
		const owner = makeOwnerSession(conv, { streaming: false });
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("owner-pc", owner.session);
		service.clients.set("viewer-phone", viewer.session);

		const sent: ServerMessage[] = [];
		const ok = await service.attachConversation(
			"viewer-phone",
			{ conversationId: "conv-u1", viewSeq: 3 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(true);
		let lastSnapshot = () => sent.filter((m) => m.type === "snapshot").pop() as any;
		expect(lastSnapshot().state.origin).toBe("user");
		expect(lastSnapshot().state.readOnly).toBe(false);
		expect(lastSnapshot().state.viewSeq).toBe(3);

		// 切为只读
		expect(service.setRoomMode("viewer-phone", "conv-u1", "ro")).toBe(true);
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(true);
		expect(lastSnapshot().state.readOnly).toBe(true);
		expect(service.roomHub.registry.getRoom("conv-u1")?.subscribers.get("viewer-phone")?.mode).toBe("ro");

		// 再切回可写
		expect(service.setRoomMode("viewer-phone", "conv-u1", "rw")).toBe(true);
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(false);
		expect(lastSnapshot().state.readOnly).toBe(false);
		expect(service.roomHub.registry.getRoom("conv-u1")?.subscribers.get("viewer-phone")?.mode).toBe("rw");
	});

	it("ro 拦截写操作但放行 set_room_mode 与 ownerKind=client 终端", async () => {
		const conv = makeConv({ id: "conv-d2", sessionFile: "/tmp/room/delegate-2.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("pi-delegate-2", owner.session);
		service.clients.set("viewer-phone", viewer.session);
		const sent: ServerMessage[] = [];
		await service.attachConversation("viewer-phone", { conversationId: "conv-d2", viewSeq: 1 }, (m: ServerMessage) =>
			sent.push(m),
		);
		// 默认 delegate 为 ro
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(true);

		// 写操作被拦截并给出明确 notice
		expect(service.dispatchSharedConversationMessage("viewer-phone", { type: "prompt", text: "hi" })).toBe(true);
		expect(owner.session.prompt).not.toHaveBeenCalled();
		expect(sent.some((m) => m.type === "notice" && m.level === "error")).toBe(true);

		// set_room_mode 属 attach 类：不被 ro 门禁拦截，交回客户端自身分发
		expect(
			service.dispatchSharedConversationMessage("viewer-phone", {
				type: "set_room_mode",
				roomId: "conv-d2",
				mode: "rw",
			}),
		).toBe(false);

		// ownerKind=client 的用户终端归 ClientView 私有：永远放行
		expect(
			service.dispatchSharedConversationMessage("viewer-phone", {
				type: "terminal_input",
				ownerKind: "client",
				terminalId: "t1",
				data: "x",
			}),
		).toBe(false);
	});

	it("附着自己的会话：直接切换并回传 readOnly:false / origin / viewSeq", async () => {
		const conv = makeConv({ id: "conv-own", sessionFile: "/tmp/room/own.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession({ convs: [conv] });
		const service = fakeAgentService() as any;
		service.clients.set("viewer-self", viewer.session);
		const sent: ServerMessage[] = [];
		const ok = await service.attachConversation(
			"viewer-self",
			{ conversationId: "conv-own", viewSeq: 11 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(true);
		expect(viewer.switchConversation).toHaveBeenCalledWith("conv-own");
		const decorated = service.decorateRoomFrame("viewer-self", {
			type: "snapshot",
			state: { conversationId: "conv-own", messages: [] } as any,
		} as any) as any;
		expect(decorated.state.viewSeq).toBe(11);
		expect(decorated.state.origin).toBe("user");
		expect(decorated.state.readOnly).toBe(false);
		expect(decorated.state.subscriberCount).toBeGreaterThanOrEqual(1);
	});

	it("无活跃 Room 时按 sessionFile 降级打开历史转录；完全不可用时回传 error notice", async () => {
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("viewer-phone", viewer.session);
		const sent: ServerMessage[] = [];
		const ok = await service.attachConversation(
			"viewer-phone",
			{ sessionFile: "/tmp/room/history.jsonl", viewSeq: 2 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(true);
		expect(viewer.switchSession).toHaveBeenCalledWith("/tmp/room/history.jsonl", undefined);

		const sent2: ServerMessage[] = [];
		const missing = await service.attachConversation(
			"viewer-phone",
			{ conversationId: "conv-missing" },
			(m: ServerMessage) => sent2.push(m),
		);
		expect(missing).toBe(false);
		expect(sent2.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
	});
});

describe("P0-1 只读 Room 状态不泄漏到普通/历史会话", () => {
	it("解绑时清理 roomId/mode（保留 viewSeq），未登记会话不再回落旧只读 Room", async () => {
		const conv = makeConv({ id: "conv-d3", sessionFile: "/tmp/room/delegate-3.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("pi-delegate-3", owner.session);
		service.clients.set("viewer-phone", viewer.session);
		const sent: ServerMessage[] = [];
		await service.attachConversation("viewer-phone", { conversationId: "conv-d3", viewSeq: 5 }, (m: ServerMessage) =>
			sent.push(m),
		);

		// 附着中：目标 Room 帧正常带只读态与 viewSeq
		const attached = service.decorateRoomFrame("viewer-phone", {
			type: "snapshot",
			state: { conversationId: "conv-d3", messages: [] },
		} as any) as any;
		expect(attached.state.readOnly).toBe(true);
		expect(attached.state.origin).toBe("delegate");
		expect(attached.state.viewSeq).toBe(5);

		// 普通/历史会话（未登记 Room）：不得回落旧只读 Room 的 origin / readOnly
		const leak = service.decorateRoomFrame("viewer-phone", {
			type: "snapshot",
			state: { conversationId: "conv-history", messages: [] },
		} as any) as any;
		expect(leak.state.readOnly).toBeUndefined();
		expect(leak.state.origin).toBeUndefined();

		// 解绑：清掉 roomId/mode，但保留 viewSeq 供后续帧淘汰
		service.closeSharedConversation("viewer-phone");
		expect(service.roomHub.viewerOf("viewer-phone")).toEqual({ viewSeq: 5 });
		expect(service.roomHub.registry.getRoom("conv-d3").subscribers.has("viewer-phone")).toBe(false);
		const after = service.decorateRoomFrame("viewer-phone", {
			type: "snapshot",
			state: { conversationId: "conv-d3", messages: [] },
		} as any) as any;
		expect(after.state.readOnly).toBe(false);
	});
});

describe("P0-2 viewSeq 路由后写入与旧会话帧门控", () => {
	it("旧会话在途帧不注入新 viewSeq，目标会话帧正常注入", async () => {
		const convOld = makeConv({ id: "conv-old", sessionFile: "/tmp/room/old.jsonl" });
		const convNew = makeConv({ id: "conv-new", sessionFile: "/tmp/room/new.jsonl" });
		const ownerOld = makeOwnerSession(convOld);
		const ownerNew = makeOwnerSession(convNew);
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("owner-a", ownerOld.session);
		service.clients.set("owner-b", ownerNew.session);
		service.clients.set("viewer-phone", viewer.session);
		const sent: ServerMessage[] = [];
		await service.attachConversation("viewer-phone", { conversationId: "conv-new", viewSeq: 9 }, (m: ServerMessage) =>
			sent.push(m),
		);

		// 旧会话的在途增量：不得打上新 viewSeq（否则会提前终结前端过渡）
		const stale = service.decorateRoomFrame("viewer-phone", {
			type: "snapshot_delta",
			conversationId: "conv-old",
			rev: 2,
			baseRev: 1,
			appended: [],
			state: { conversationId: "conv-old" },
		} as any) as any;
		expect(stale.state.viewSeq).toBeUndefined();

		// 目标会话的帧照常注入新 viewSeq
		const fresh = service.decorateRoomFrame("viewer-phone", {
			type: "snapshot",
			state: { conversationId: "conv-new", messages: [] },
		} as any) as any;
		expect(fresh.state.viewSeq).toBe(9);

		// 共享帧（带 sharedConversation）仍按附着 Room 注入 viewSeq
		const shared = service.decorateRoomFrame("viewer-phone", {
			type: "snapshot",
			state: {
				conversationId: "conv-new",
				sharedConversation: { owner: "owner-b", conversationId: "conv-new" },
				messages: [],
			},
		} as any) as any;
		expect(shared.state.viewSeq).toBe(9);
	});

	it("attach_conversation 未命中目标时不提前写入新 viewSeq", async () => {
		const conv = makeConv({ id: "conv-u9", sessionFile: "/tmp/room/user-9.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("owner-pc", owner.session);
		service.clients.set("viewer-phone", viewer.session);
		await service.attachConversation("viewer-phone", { conversationId: "conv-u9", viewSeq: 4 }, () => {});
		expect(service.roomHub.viewSeqOf("viewer-phone")).toBe(4);

		const sent: ServerMessage[] = [];
		const ok = await service.attachConversation(
			"viewer-phone",
			{ conversationId: "conv-missing", viewSeq: 12 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(false);
		expect(service.roomHub.viewSeqOf("viewer-phone")).toBe(4);
	});
});

describe("P0-3 断连与宿主销毁清理幽灵 subscriber", () => {
	it("sinkCount 归零与 releaseSharedClient 均解除 Room 附着，subscriberCount 回落", async () => {
		const conv = makeConv({ id: "conv-u2", sessionFile: "/tmp/room/user-2.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession();
		let viewerSinks = 1;
		viewer.session.sinkCount = () => viewerSinks;
		const service = fakeAgentService() as any;
		service.offlineEvictTtlMs = 0;
		service.clients.set("owner-pc", owner.session);
		service.clients.set("viewer-phone", viewer.session);
		const send = () => {};
		await service.attachConversation("viewer-phone", { conversationId: "conv-u2", viewSeq: 2 }, send);
		const room = service.roomHub.registry.getRoom("conv-u2");
		expect(room.subscribers.has("viewer-phone")).toBe(true);
		expect(service.roomHub.subscriberCount(room)).toBe(2);

		// 连接断开（sinkCount 归零）：同步 detach viewer，避免幽灵 subscriber
		viewerSinks = 0;
		service.detach("viewer-phone", send);
		expect(service.roomHub.registry.getRoom("conv-u2").subscribers.has("viewer-phone")).toBe(false);
		expect(service.roomHub.viewerOf("viewer-phone")?.roomId).toBeUndefined();
		expect(service.roomHub.subscriberCount(service.roomHub.registry.getRoom("conv-u2"))).toBe(1);

		// 持有方离线（sinkCount 0）不计入 subscriberCount（对齐 Universal）
		owner.session.sinkCount = () => 0;
		expect(service.roomHub.subscriberCount(service.roomHub.registry.getRoom("conv-u2"))).toBe(0);

		// 宿主销毁：无 sharedViewers 绑定的客户端也要清理 viewer
		const ownConv = makeConv({ id: "conv-own2", sessionFile: "/tmp/room/own2.jsonl" });
		const self = makeViewerSession({ convs: [ownConv] });
		(self.session as any).clientId = "viewer-self2";
		service.clients.set("viewer-self2", self.session);
		await service.attachConversation("viewer-self2", { conversationId: "conv-own2", viewSeq: 3 }, () => {});
		expect(service.roomHub.registry.getRoom("conv-own2").subscribers.has("viewer-self2")).toBe(true);
		service.releaseSharedClient(self.session);
		expect(service.roomHub.registry.getRoom("conv-own2").subscribers.has("viewer-self2")).toBe(false);
		expect(service.roomHub.viewerOf("viewer-self2")?.roomId).toBeUndefined();
	});
});

describe("P1-1 / P1-3 模式沿用与 setRoomMode 命中语义", () => {
	it("同一 Room 已解锁的可写模式在重复 attach 时不被重置", async () => {
		const conv = makeConv({ id: "conv-d4", sessionFile: "/tmp/room/delegate-4.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("pi-delegate-4", owner.session);
		service.clients.set("viewer-phone", viewer.session);
		const sent: ServerMessage[] = [];
		await service.attachConversation("viewer-phone", { conversationId: "conv-d4", viewSeq: 1 }, (m: ServerMessage) =>
			sent.push(m),
		);
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(true);
		expect(service.setRoomMode("viewer-phone", "conv-d4", "rw")).toBe(true);
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(false);

		// 未显式传 mode 的重复 attach：沿用已选择的 rw，而不是回落到 delegate 默认 ro
		sent.length = 0;
		const ok = await service.attachConversation(
			"viewer-phone",
			{ conversationId: "conv-d4", viewSeq: 2 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(true);
		expect(service.sharedConversationTarget("viewer-phone")?.readOnly).toBe(false);
		const snap = sent.filter((m) => m.type === "snapshot").pop() as any;
		expect(snap.state.readOnly).toBe(false);
	});

	it("setRoomMode 未命中 Room 或未订阅时返回 false", async () => {
		const conv = makeConv({ id: "conv-d5", sessionFile: "/tmp/room/delegate-5.jsonl" });
		const owner = makeOwnerSession(conv);
		const viewer = makeViewerSession();
		const service = fakeAgentService() as any;
		service.clients.set("pi-delegate-5", owner.session);
		service.clients.set("viewer-phone", viewer.session);
		expect(service.setRoomMode("viewer-phone", "conv-not-exist", "ro")).toBe(false);

		await service.attachConversation("viewer-phone", { conversationId: "conv-d5", viewSeq: 1 }, () => {});
		expect(service.setRoomMode("viewer-phone", "conv-d5", "rw")).toBe(true);
		// 解绑后该客户端不再订阅该 Room：未命中订阅者应返回 false
		service.closeSharedConversation("viewer-phone");
		expect(service.setRoomMode("viewer-phone", "conv-d5", "ro")).toBe(false);
	});
});

describe("transition-drop：expectedViewSeq 硬规则与旧帧兼容", () => {
	function transition(patch: Partial<WorkspaceTransitionState>): WorkspaceTransitionState {
		return {
			kind: "conversation",
			target: "conv-target",
			phase: "fs",
			progress: 35,
			text: "",
			textEn: "",
			startedAt: 1,
			...patch,
		};
	}
	const snapshot = (state: Record<string, unknown>) => ({ type: "snapshot", state: { messages: [], ...state } }) as any;

	it("带 expectedViewSeq 时：旧 viewSeq 帧丢弃，目标及更新 viewSeq 首帧放行（彻底避免 peer 首帧误丢）", () => {
		const tr = transition({ expectedViewSeq: 5 });
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-old", viewSeq: 4 }))).toBe(true);
		// 目标 viewSeq 首帧：即使 conversationId/sessionFile 与 target 不同也必须放行
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "peer-conv", viewSeq: 5 }))).toBe(false);
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "peer-conv", viewSeq: 6 }))).toBe(false);
		// snapshot_delta 带 viewSeq 时同样按序号判定
		const delta = (viewSeq: number) =>
			({
				type: "snapshot_delta",
				conversationId: "peer-conv",
				rev: 2,
				baseRev: 1,
				appended: [],
				state: { viewSeq },
			}) as any;
		expect(shouldDropMessageDuringTransition(tr, delta(4))).toBe(true);
		expect(shouldDropMessageDuringTransition(tr, delta(5))).toBe(false);
	});

	it("无 viewSeq 帧向后兼容既有 conversationId / sessionFile 匹配逻辑", () => {
		const tr = transition({ expectedViewSeq: 5 });
		// 未带 viewSeq 的旧引擎快照：降级按 conversationId 匹配
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-old" }))).toBe(true);
		expect(shouldDropMessageDuringTransition(tr, snapshot({ conversationId: "conv-target" }))).toBe(false);
		// 目标为 sessionFile 时，归一化路径匹配即放行
		const fileTr = transition({ target: "/tmp/room/target.jsonl", expectedViewSeq: 5 });
		expect(
			shouldDropMessageDuringTransition(
				fileTr,
				snapshot({ conversationId: "conv-x", sessionFile: "/tmp/room/target.jsonl" }),
			),
		).toBe(false);
		// 无 expectedViewSeq 的旧过渡：完全沿用旧逻辑
		const legacy = transition({});
		expect(shouldDropMessageDuringTransition(legacy, snapshot({ conversationId: "conv-old", viewSeq: 1 }))).toBe(true);
		expect(shouldDropMessageDuringTransition(legacy, snapshot({ conversationId: "conv-target", viewSeq: 1 }))).toBe(
			false,
		);
	});
});
