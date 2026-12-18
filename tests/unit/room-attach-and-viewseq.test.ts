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

		// 流式结束后仍保持同屏：不会因 autoReleaseOnIdle 被踢回旧会话
		expect(service.sharedConversationTarget("viewer-phone")?.autoReleaseOnIdle).toBe(false);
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
