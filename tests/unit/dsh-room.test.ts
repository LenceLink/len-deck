import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DshAgentService, DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import { DshRoomHub, type DshRoomSessionLike } from "../../server/dsh/dsh-room-hub.js";
import type { ClientMessage, ServerMessage } from "../../server/protocol.js";

interface FakeConv {
	id: string;
	sessionId: string;
	sessionFile?: string;
	cwd: string;
	title: string;
	isStreaming: boolean;
	messages: Array<{ id: string; role: string }>;
}

function makeConv(overrides: Partial<FakeConv> = {}): FakeConv {
	return {
		id: "cA1",
		sessionId: "sess-A",
		sessionFile: "/tmp/dsh-room-a.jsonl",
		cwd: "/workspace",
		title: "房主对话",
		isStreaming: false,
		messages: [],
		...overrides,
	};
}

/** 取某客户端收到的最后一个快照/增量帧。 */
function lastSnapshot(frames: ServerMessage[]): Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }> {
	for (let i = frames.length - 1; i >= 0; i--) {
		const msg = frames[i];
		if (msg.type === "snapshot" || msg.type === "snapshot_delta") return msg;
	}
	throw new Error("no snapshot received");
}

/** 最小 DSH 会话假体：实现 DshRoomSessionLike 及 DshAgentService 在 Room 流程里用到的宿主方法。 */
class FakeDshSession {
	readonly ownerClientId: string;
	cwd: string;
	disposed = false;
	convs = new Map<string, FakeConv>();
	activeId = "";
	sinks = new Set<(msg: ServerMessage) => void>();
	sentNotices: ServerMessage[] = [];
	onRoomFrame?: (convId: string, msg: ServerMessage) => void;
	onConversationSwitched?: (convId: string) => void;
	onDisposed?: () => void;
	isRoomReadOnly?: () => boolean;

	constructor(clientId: string, cwd: string, conv: FakeConv) {
		this.ownerClientId = clientId;
		this.cwd = cwd;
		this.convs.set(conv.id, conv);
		this.activeId = conv.id;
	}

	get currentCwd(): string {
		return this.cwd;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}

	activeConversationId(): string {
		return this.activeId;
	}

	sinkCount(): number {
		return this.sinks.size;
	}

	listRoomConversations(): FakeConv[] {
		return [...this.convs.values()];
	}

	findRoomConversation(id: string): FakeConv | undefined {
		return this.convs.get(id);
	}

	isConvStreamingLocal(convId: string): boolean {
		return Boolean(this.convs.get(convId)?.isStreaming);
	}

	buildRoomSnapshot(convId?: string): ServerMessage | null {
		const conv = convId ? this.convs.get(convId) : this.convs.get(this.activeId);
		if (!conv) return null;
		const state: any = {
			clientId: this.ownerClientId,
			cwd: conv.cwd,
			sessionId: conv.sessionId,
			conversationId: conv.id,
			rev: 1,
			messages: [...conv.messages],
			streamingMessage: null,
			isStreaming: conv.isStreaming,
		};
		return { type: "snapshot", state };
	}

	emit(msg: ServerMessage): void {
		for (const sink of [...this.sinks]) sink(msg);
		const convId = this.roomConvIdForFrame(msg);
		if (convId) this.onRoomFrame?.(convId, msg);
	}

	private roomConvIdForFrame(msg: ServerMessage): string | undefined {
		switch (msg.type) {
			case "snapshot":
				return msg.state.conversationId;
			case "snapshot_delta":
				return msg.conversationId;
			case "message_delta":
			case "tool_delta":
				return msg.conversationId;
			case "tool_status":
				return msg.conversationId;
			case "question_pending":
				return msg.conversationId;
			default:
				return undefined;
		}
	}

	attachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.add(send);
	}

	detachSink(send: (msg: ServerMessage) => void): void {
		this.sinks.delete(send);
	}

	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void {
		this.sentNotices.push({ type: "notice", level, text, textEn });
	}

	flushSnapshot(): void {
		const snap = this.buildRoomSnapshot(this.activeId);
		if (snap) this.emit(snap);
	}

	async switchConversation(id: string): Promise<void> {
		if (!this.convs.has(id) || id === this.activeId) return;
		this.activeId = id;
		this.onConversationSwitched?.(id);
	}

	streamingSummariesForRestart(): Array<{ title: string; cwd: string; sessionId: string; sessionFile?: string }> {
		return [];
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.onDisposed?.();
	}
}

describe("DSH 引擎 Room 多端同屏同步", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "dsh-room-"));
	});

	afterEach(() => {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch (err) {
			console.warn(`[dsh-room-test] 清理临时目录失败: ${(err as Error).message}`);
		}
	});

	function makeServicePair(convOverrides: Partial<FakeConv> = {}) {
		const service = new DshAgentService(root, join(root, "client-state.json"), root);
		const convA = makeConv(convOverrides);
		const convB = makeConv({ id: "cB1", sessionId: "sess-B", sessionFile: "/tmp/dsh-room-b.jsonl", title: "观战端" });
		const a = new FakeDshSession("A", "/workspace", convA);
		const b = new FakeDshSession("B", "/workspace", convB);
		// 测试注入假会话，避免真实拉起 DSH runtime
		const clients = (service as any).clients as Map<string, FakeDshSession>;
		clients.set("A", a);
		clients.set("B", b);
		return { service, a, b, convA, convB };
	}

	async function attachBoth(service: DshAgentService) {
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sendA = (m: ServerMessage) => sentA.push(m);
		const sendB = (m: ServerMessage) => sentB.push(m);
		await service.attach("A", sendA);
		await service.attach("B", sendB);
		return { sentA, sentB, sendA, sendB };
	}

	it("房间注册与 listRooms：登记活跃会话并支持多标识定位", async () => {
		const { service } = makeServicePair();
		await attachBoth(service);
		const rooms = service.listRooms();
		expect(rooms).toHaveLength(2);
		const roomA = rooms.find((r) => r.meta.roomId === "cA1");
		expect(roomA).toBeTruthy();
		expect(roomA!.meta).toMatchObject({
			engine: "dsh",
			origin: "user",
			defaultAttachMode: "ro",
			driverSessionId: "sess-A",
			sessionFile: "/tmp/dsh-room-a.jsonl",
			cwd: "/workspace",
		});
		expect(roomA!.payload).toEqual({ ownerClientId: "A", convId: "cA1" });
		expect(service.hasRoom({ conversationId: "cA1" })).toBe(true);
		expect(service.hasRoom({ roomId: "cA1" })).toBe(true);
		expect(service.hasRoom({ sessionId: "sess-A" })).toBe(true);
		expect(service.hasRoom({ sessionFile: "/tmp/dsh-room-a.jsonl" })).toBe(true);
		expect(service.hasRoom({ cwd: "/workspace" })).toBe(true);
		expect(service.hasRoom({ conversationId: "missing-room" })).toBe(false);
		await service.disposeAll();
	});

	it("子代理来源登记为 subagent 且默认附着模式为 ro", () => {
		const session = new FakeDshSession("A", "/workspace", makeConv());
		const hub = new DshRoomHub(() => new Map<string, DshRoomSessionLike>([["A", session]]), "dsh");
		const record = hub.registerConversation("A", {
			id: "cSub1",
			sessionId: "sess-sub",
			cwd: "/workspace",
			isSubagent: true,
			parentId: "cA1",
		});
		expect(record?.meta.origin).toBe("subagent");
		expect(record?.meta.parentId).toBe("cA1");
		expect(record?.meta.defaultAttachMode).toBe("ro");
		hub.dispose();
	});

	it("多端 attachRoom：默认只读 ro，setRoomMode 切 rw 后立即推送快照且 subscriberCount 正确", async () => {
		const { service, a } = makeServicePair();
		const { sentA, sentB, sendA, sendB } = await attachBoth(service);
		sentA.length = 0;
		sentB.length = 0;

		expect(await service.attachRoom("A", { conversationId: "cA1", viewSeq: 1 }, sendA)).toBe(true);
		const snapA1 = lastSnapshot(sentA);
		expect(snapA1.state.viewSeq).toBe(1);
		expect(snapA1.state.origin).toBe("user");
		expect(snapA1.state.readOnly).toBe(false);

		expect(await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB)).toBe(true);
		const snapB1 = lastSnapshot(sentB);
		expect(snapB1.state.viewSeq).toBe(2);
		expect(snapB1.state.origin).toBe("user");
		expect(snapB1.state.readOnly).toBe(true);
		expect(snapB1.state.subscriberCount).toBe(2);

		// 房主刷新快照时同样看到同屏 2 端
		sentA.length = 0;
		a.flushSnapshot();
		expect(lastSnapshot(sentA).state.subscriberCount).toBe(2);

		// 观战端切为可写：立即收到 readOnly=false 快照
		sentB.length = 0;
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);
		const snapB2 = lastSnapshot(sentB);
		expect(snapB2.state.readOnly).toBe(false);
		expect(snapB2.state.subscriberCount).toBe(2);

		// 切回只读仍可生效
		sentB.length = 0;
		expect(service.setRoomMode("B", "cA1", "ro")).toBe(true);
		expect(lastSnapshot(sentB).state.readOnly).toBe(true);

		await service.disposeAll();
	});

	it("decorateRoomFrame 注入 viewSeq/origin/readOnly/subscriberCount，旧会话在途帧不注入新 viewSeq", async () => {
		const { service } = makeServicePair();
		const { sendA, sendB } = await attachBoth(service);
		await service.attachRoom("A", { conversationId: "cA1", viewSeq: 1 }, sendA);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 7 }, sendB);

		const stale = service.decorateRoomFrame("B", {
			type: "snapshot",
			state: { conversationId: "conv-other", messages: [] },
		} as any) as any;
		expect(stale.state.viewSeq).toBeUndefined();

		const fresh = service.decorateRoomFrame("B", {
			type: "snapshot_delta",
			conversationId: "cA1",
			rev: 2,
			baseRev: 1,
			appended: [],
			state: { conversationId: "cA1", isStreaming: false },
		} as any) as any;
		expect(fresh.state.viewSeq).toBe(7);
		expect(fresh.state.origin).toBe("user");
		expect(fresh.state.readOnly).toBe(true);
		expect(fresh.state.subscriberCount).toBe(2);

		const withList = service.decorateRoomFrame("B", {
			type: "snapshot",
			state: {
				conversationId: "cA1",
				conversations: [{ id: "cA1", title: "房主对话" }],
			},
		} as any) as any;
		expect(withList.state.conversations[0]).toMatchObject({
			roomId: "cA1",
			origin: "user",
			subscriberCount: 2,
		});

		// recordRoomViewSeq 别名同样生效
		service.recordRoomViewSeq("B", 9);
		const seqFrame = service.decorateRoomFrame("B", {
			type: "snapshot",
			state: { conversationId: "cA1", messages: [] },
		} as any) as any;
		expect(seqFrame.state.viewSeq).toBe(9);
		await service.disposeAll();
	});

	it("房主流式事件（message_delta / snapshot_delta）镜像推送给附着端并带 Room 元数据", async () => {
		const { service, a } = makeServicePair();
		const { sentA, sentB, sendA, sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 5 }, sendB);
		sentA.length = 0;
		sentB.length = 0;

		a.emit({
			type: "message_delta",
			conversationId: "cA1",
			seq: 1,
			messageId: "m1",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "你好" },
		});
		expect(sentA.some((m) => m.type === "message_delta")).toBe(true);
		expect(sentB.some((m) => m.type === "message_delta")).toBe(true);

		a.emit({
			type: "snapshot_delta",
			conversationId: "cA1",
			rev: 3,
			baseRev: 2,
			appended: [],
			state: { conversationId: "cA1", isStreaming: true } as any,
		});
		const snapB = lastSnapshot(sentB);
		expect(snapB.state.viewSeq).toBe(5);
		expect(snapB.state.readOnly).toBe(true);
		expect(snapB.state.origin).toBe("user");
		expect(snapB.state.subscriberCount).toBe(2);
		expect(snapB.state.isStreaming).toBe(true);

		// 其他会话的帧不镜像给当前 Room 订阅端
		sentB.length = 0;
		a.emit({
			type: "message_delta",
			conversationId: "cB1",
			seq: 2,
			messageId: "m2",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "串会话" },
		});
		expect(sentB).toHaveLength(0);
		await service.disposeAll();
	});

	it("只读观战端写操作被拦截并回执 notice，切 rw 后放行", async () => {
		const { service } = makeServicePair();
		const { sentB, sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		sentB.length = 0;

		expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(true);
		expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
		sentB.length = 0;
		expect(service.dispatchSharedConversationMessage("B", { type: "abort" } as ClientMessage)).toBe(true);
		expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
		// 读类消息不被只读门禁拦截
		expect(service.dispatchSharedConversationMessage("B", { type: "get_state" } as ClientMessage)).toBe(false);

		// 切为 rw 后写操作放行
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);
		expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(false);
		await service.disposeAll();
	});

	it("DshClientSession 只读观战端 prompt / abort / 权限确认直接拒绝", async () => {
		const emitted: ServerMessage[] = [];
		const conv = makeConv();
		const session = Object.assign(Object.create(DshClientSession.prototype), {
			clientId: "B",
			cwd: "/workspace",
			disposed: false,
			convs: new Map([[conv.id, conv]]),
			activeId: conv.id,
			isRoomReadOnly: () => true,
			emit: (msg: ServerMessage) => emitted.push(msg),
		});
		await DshClientSession.prototype.prompt.call(session, "写操作");
		await DshClientSession.prototype.abort.call(session);
		await DshClientSession.prototype.setPermissionPreset.call(session, "danger-full-access");
		const errors = emitted.filter((m) => m.type === "notice" && m.level === "error");
		expect(errors).toHaveLength(3);
		expect(errors.map((m) => (m as { text?: string }).text).join("\n")).toContain("只读模式");
	});

	it("DshClientSession 补齐 Room 宿主方法且 emit 仅镜像会话级帧", () => {
		const conv = makeConv({ isStreaming: true });
		const onRoomFrame = vi.fn();
		const session = Object.assign(Object.create(DshClientSession.prototype), {
			clientId: "A",
			cwd: "/workspace",
			disposed: false,
			convs: new Map([[conv.id, conv]]),
			activeId: conv.id,
			sinks: new Set<(msg: ServerMessage) => void>(),
			onRoomFrame,
		});
		expect(session.ownerClientId).toBe("A");
		expect(session.currentCwd).toBe("/workspace");
		expect(session.isDisposed).toBe(false);
		expect(session.listRoomConversations()).toEqual([conv]);
		expect(session.findRoomConversation("cA1")).toBe(conv);
		expect(session.findRoomConversation("sess-A")).toBe(conv);
		expect(session.isConvStreamingLocal("cA1")).toBe(true);
		expect(session.isConvStreamingLocal("missing")).toBe(false);

		session.emit({
			type: "message_delta",
			conversationId: "cA1",
			seq: 1,
			messageId: "m1",
			usage: null,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
		});
		expect(onRoomFrame).toHaveBeenCalledTimes(1);
		expect(onRoomFrame).toHaveBeenCalledWith("cA1", expect.objectContaining({ type: "message_delta" }));

		// 非会话级消息不镜像
		session.emit({ type: "notice", level: "info", text: "hello" });
		expect(onRoomFrame).toHaveBeenCalledTimes(1);
	});

	it("detach / 切会话 / dispose 正确清理 viewer 与 Room 附着", async () => {
		const { service, a, b } = makeServicePair();
		const { sentA, sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);

		// 断连 detach：全部 sink 移除后退订，subscriberCount 回到 1
		service.detach("B", sendB);
		sentA.length = 0;
		a.flushSnapshot();
		expect(lastSnapshot(sentA).state.subscriberCount).toBe(1);
		expect(service.setRoomMode("B", "cA1", "ro")).toBe(false);

		// 重新附着后切会话：自动退订旧 Room
		await service.attach("B", sendB);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 3 }, sendB);
		b.convs.set("cB2", makeConv({ id: "cB2", sessionId: "sess-B2", sessionFile: "/tmp/dsh-room-b2.jsonl" }));
		await b.switchConversation("cB2");
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(false);

		// 重新附着后房主销毁：驱逐 Room 并清理观战端 viewer
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 4 }, sendB);
		await a.dispose();
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(false);
		expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(false);

		// detachRoom 别名直接清理 viewer
		await service.attachRoom("B", { conversationId: "cB1", viewSeq: 5 }, sendB);
		service.detachRoom("B");
		expect(service.setRoomMode("B", "cB1", "rw")).toBe(false);

		await service.disposeAll();
		expect((service as any).roomHubStore).toBeUndefined();
	});
});
