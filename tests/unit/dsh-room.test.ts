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
	lastEventAt?: number;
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
	isRoomReadOnly?: (convId?: string) => boolean;
	pendingQuestion: { id: string; conversationId?: string; questions: unknown[]; deadline?: number } | null = null;
	switchSessionCalls: string[] = [];
	promptCalls: Array<{ text: string; convId: string }> = [];
	abortCalls: Array<{ convId: string }> = [];
	editCalls: Array<{ messageId: string; text: string; convId: string }> = [];
	deleteCalls: Array<{ messageId: string; conversationId?: string; convId: string }> = [];
	revertCalls: Array<{ turnId: string; paths?: string[]; conversationId?: string; convId: string }> = [];
	setModelCalls: Array<{ modelId: string; convId: string }> = [];
	setThinkingCalls: Array<{ level: string; convId: string }> = [];
	permissionCalls: Array<{ preset: string; convId: string }> = [];
	removeQueuedCalls: Array<{ kind: string; text: string; convId: string }> = [];
	answerCalls: Array<{ id: string; answers: unknown[]; cancelled?: boolean; convId: string }> = [];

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

	buildRoomSnapshot(convId?: string, viewer?: { clientId: string; readOnly: boolean }): ServerMessage | null {
		const conv = convId ? this.convs.get(convId) : this.convs.get(this.activeId);
		if (!conv) return null;
		const pending = this.pendingQuestion;
		const state: any = {
			clientId: this.ownerClientId,
			cwd: conv.cwd,
			sessionId: conv.sessionId,
			conversationId: conv.id,
			rev: 1,
			messages: [...conv.messages],
			streamingMessage: null,
			isStreaming: conv.isStreaming,
			pendingQuestion: pending && pending.conversationId === conv.id ? pending : null,
			...(viewer && viewer.clientId !== this.ownerClientId
				? {
						sharedConversation: {
							owner: this.ownerClientId,
							conversationId: conv.id,
							readOnly: viewer.readOnly === true,
						},
					}
				: {}),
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
			case "question_retracted":
				return this.activeId || undefined;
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

	flushSnapshot(_forceFull?: boolean): void {
		const snap = this.buildRoomSnapshot(this.activeId);
		if (snap) this.emit(snap);
	}

	async switchConversation(id: string): Promise<void> {
		if (!this.convs.has(id) || id === this.activeId) return;
		this.activeId = id;
		this.onConversationSwitched?.(id);
	}

	async switchSession(path: string, sessionId?: string): Promise<void> {
		this.switchSessionCalls.push(`${path}|${sessionId ?? ""}`);
	}

	async prompt(text: string): Promise<void> {
		this.promptCalls.push({ text, convId: this.activeId });
	}

	async abort(): Promise<void> {
		this.abortCalls.push({ convId: this.activeId });
	}

	async editMessage(messageId: string, text: string): Promise<void> {
		this.editCalls.push({ messageId, text, convId: this.activeId });
	}

	async deleteMessage(messageId: string, conversationId?: string): Promise<void> {
		this.deleteCalls.push({ messageId, conversationId, convId: this.activeId });
	}

	async revertTurnFiles(turnId: string, paths?: string[], conversationId?: string): Promise<void> {
		this.revertCalls.push({ turnId, paths, conversationId, convId: this.activeId });
	}

	async setModel(modelId: string): Promise<void> {
		this.setModelCalls.push({ modelId, convId: this.activeId });
	}

	setThinking(level: string): void {
		this.setThinkingCalls.push({ level, convId: this.activeId });
	}

	readonly settings = {
		setPermissionPreset: async (preset: string): Promise<void> => {
			this.permissionCalls.push({ preset, convId: this.activeId });
		},
	};

	removeQueued(kind: "steer" | "followUp", text: string): boolean {
		this.removeQueuedCalls.push({ kind, text, convId: this.activeId });
		return true;
	}

	readonly interaction = {
		answerQuestion: async (id: string, answers: unknown[], cancelled?: boolean): Promise<void> => {
			this.answerCalls.push({ id, answers, cancelled, convId: this.activeId });
			if (this.pendingQuestion?.id === id) this.pendingQuestion = null;
		},
	};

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

	it("离线同 driverSessionId 冲突按新鲜度裁决：消息更多或更新时间更新的新副本替换旧 Room", () => {
		const convOld = makeConv({
			id: "dOld",
			sessionId: "sid-same",
			sessionFile: "/tmp/dsh-old.jsonl",
			messages: [{ id: "m1", role: "user" }],
			lastEventAt: 100,
		});
		const convNew = makeConv({
			id: "dNew",
			sessionId: "sid-same",
			sessionFile: "/tmp/dsh-new.jsonl",
			messages: [
				{ id: "m1", role: "user" },
				{ id: "m2", role: "assistant" },
				{ id: "m3", role: "user" },
			],
			lastEventAt: 50,
		});
		const oldSession = new FakeDshSession("C", "/workspace", convOld);
		const newSession = new FakeDshSession("D", "/workspace", convNew);
		const hub = new DshRoomHub(
			() =>
				new Map<string, DshRoomSessionLike>([
					["C", oldSession],
					["D", newSession],
				]),
			"dsh",
		);
		hub.registerConversation("C", convOld);
		const winner = hub.registerConversation("D", convNew);
		expect(winner?.meta.roomId).toBe("dNew");
		expect(hub.listRooms().map((r) => r.meta.roomId)).toEqual(["dNew"]);

		// 消息数相同但 lastEventAt（真实 DshConversation 字段）更新：新副本胜出
		const convTie = makeConv({
			id: "dTie",
			sessionId: "sid-same",
			sessionFile: "/tmp/dsh-tie.jsonl",
			messages: [
				{ id: "m1", role: "user" },
				{ id: "m2", role: "assistant" },
				{ id: "m3", role: "user" },
			],
			lastEventAt: 200,
		});
		const tieSession = new FakeDshSession("E", "/workspace", convTie);
		const hubTie = new DshRoomHub(
			() =>
				new Map<string, DshRoomSessionLike>([
					["D", newSession],
					["E", tieSession],
				]),
			"dsh",
		);
		hubTie.registerConversation("D", convNew);
		const tieWinner = hubTie.registerConversation("E", convTie);
		expect(tieWinner?.meta.roomId).toBe("dTie");
		expect(hubTie.listRooms().map((r) => r.meta.roomId)).toEqual(["dTie"]);

		// 新副本消息更少且更旧：复用既有 Room，不驱逐
		const convStale = makeConv({
			id: "dStale",
			sessionId: "sid-same",
			sessionFile: "/tmp/dsh-stale.jsonl",
			messages: [{ id: "m1", role: "user" }],
			lastEventAt: 10,
		});
		const staleSession = new FakeDshSession("F", "/workspace", convStale);
		const hubStale = new DshRoomHub(
			() =>
				new Map<string, DshRoomSessionLike>([
					["D", newSession],
					["F", staleSession],
				]),
			"dsh",
		);
		hubStale.registerConversation("D", convNew);
		const reused = hubStale.registerConversation("F", convStale);
		expect(reused?.meta.roomId).toBe("dNew");
		expect(hubStale.listRooms().map((r) => r.meta.roomId)).toEqual(["dNew"]);

		hub.dispose();
		hubTie.dispose();
		hubStale.dispose();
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

	it("只读观战端写操作被拦截并回执 notice，get_state 推 owner 快照，切 rw 后写操作转发 owner", async () => {
		const { service, a, b } = makeServicePair();
		const { sentB, sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		sentB.length = 0;
		const viewerFlush = vi.spyOn(b, "flushSnapshot");

		expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(true);
		expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
		expect(a.promptCalls).toHaveLength(0);
		sentB.length = 0;
		expect(service.dispatchSharedConversationMessage("B", { type: "abort" } as ClientMessage)).toBe(true);
		expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
		expect(a.abortCalls).toHaveLength(0);

		// ro 下 get_state 返回 owner 快照并标记只读，不触发 viewer 本地快照
		sentB.length = 0;
		expect(service.dispatchSharedConversationMessage("B", { type: "get_state" } as ClientMessage)).toBe(true);
		const roSnap = lastSnapshot(sentB);
		expect(roSnap.state.conversationId).toBe("cA1");
		expect(roSnap.state.sharedConversation).toEqual({ owner: "A", conversationId: "cA1", readOnly: true });
		expect(sentB.some((m) => m.type === "snapshot" && (m as any).state.conversationId === "cB1")).toBe(false);
		expect(viewerFlush).not.toHaveBeenCalled();

		// 切为 rw 后写操作转发到 ownerSession，而不是 viewer 本地会话
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);
		sentB.length = 0;
		expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(true);
		await new Promise((r) => setTimeout(r, 0));
		expect(a.promptCalls).toEqual([{ text: "hi", convId: "cA1" }]);
		expect(b.promptCalls).toHaveLength(0);
		expect(viewerFlush).not.toHaveBeenCalled();

		// rw 下 get_state 同样返回 owner 快照且 readOnly=false
		sentB.length = 0;
		expect(service.dispatchSharedConversationMessage("B", { type: "get_state" } as ClientMessage)).toBe(true);
		const rwSnap = lastSnapshot(sentB);
		expect(rwSnap.state.conversationId).toBe("cA1");
		expect(rwSnap.state.sharedConversation).toEqual({ owner: "A", conversationId: "cA1", readOnly: false });
		expect(viewerFlush).not.toHaveBeenCalled();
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
		await session.settings.setPermissionPreset?.("danger-full-access");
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

		// question_retracted 归属当前激活会话，实时镜像给观战端
		session.emit({ type: "question_retracted", id: "q1" });
		expect(onRoomFrame).toHaveBeenCalledTimes(2);
		expect(onRoomFrame).toHaveBeenLastCalledWith(
			"cA1",
			expect.objectContaining({ type: "question_retracted", id: "q1" }),
		);

		// 非会话级消息不镜像
		session.emit({ type: "notice", level: "info", text: "hello" });
		expect(onRoomFrame).toHaveBeenCalledTimes(2);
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
	it("rw 模式写操作完整转发到 ownerSession 对应会话（含切回目标会话），不落回 viewer 本地", async () => {
		const { service, a, b } = makeServicePair();
		const { sendB } = await attachBoth(service);
		// 房主额外会话并切离目标会话，验证转发前会切回 Room 对应会话
		a.convs.set("cA2", makeConv({ id: "cA2", sessionId: "sess-A2", sessionFile: "/tmp/dsh-room-a2.jsonl" }));
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);
		a.activeId = "cA2";

		const tick = () => new Promise((r) => setTimeout(r, 0));
		expect(
			service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hello", queue: true } as ClientMessage),
		).toBe(true);
		await tick();
		expect(a.activeId).toBe("cA1");
		expect(a.promptCalls).toEqual([{ text: "hello", convId: "cA1" }]);
		expect(b.promptCalls).toHaveLength(0);

		const ops: ClientMessage[] = [
			{ type: "abort" },
			{ type: "edit_message", messageId: "m1", text: "改" },
			{ type: "delete_message", messageId: "m2" },
			{ type: "revert_turn_files", turnId: "td-1", paths: ["a.ts"] },
			{ type: "queue_remove", kind: "followUp", text: "q", reqId: "req-7" },
			{ type: "set_model", modelId: "deepseek-chat" },
			{ type: "set_thinking", level: "high" },
			{ type: "dsh_permission_set", preset: "read-only" },
		];
		for (const op of ops) {
			expect(service.dispatchSharedConversationMessage("B", op)).toBe(true);
		}
		await tick();
		expect(a.abortCalls).toEqual([{ convId: "cA1" }]);
		expect(a.editCalls).toEqual([{ messageId: "m1", text: "改", convId: "cA1" }]);
		expect(a.deleteCalls).toEqual([{ messageId: "m2", conversationId: "cA1", convId: "cA1" }]);
		expect(a.revertCalls).toEqual([{ turnId: "td-1", paths: ["a.ts"], conversationId: "cA1", convId: "cA1" }]);
		expect(a.removeQueuedCalls).toEqual([{ kind: "followUp", text: "q", convId: "cA1" }]);
		expect(a.setModelCalls).toEqual([{ modelId: "deepseek-chat", convId: "cA1" }]);
		expect(a.setThinkingCalls).toEqual([{ level: "high", convId: "cA1" }]);
		expect(a.permissionCalls).toEqual([{ preset: "read-only", convId: "cA1" }]);
		expect(b.abortCalls).toHaveLength(0);
		expect(b.editCalls).toHaveLength(0);
		expect(b.deleteCalls).toHaveLength(0);
		expect(b.revertCalls).toHaveLength(0);
		expect(b.removeQueuedCalls).toHaveLength(0);
		expect(b.setModelCalls).toHaveLength(0);
		expect(b.setThinkingCalls).toHaveLength(0);
		expect(b.permissionCalls).toHaveLength(0);
		await service.disposeAll();
	});

	it("sharedConversationTarget 返回 owner 绑定，房主本人/失效 Room 返回 undefined 并清理 viewer", async () => {
		const { service, a } = makeServicePair();
		const { sendA, sendB } = await attachBoth(service);
		expect(service.sharedConversationTarget("B")).toBeUndefined();
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		const target = service.sharedConversationTarget("B");
		expect(target).toMatchObject({ conversationId: "cA1", ownerClientId: "A" });
		expect(target?.owner).toBe(a);

		// 房主本人附着自己的 Room 不算共享视图
		await service.attachRoom("A", { conversationId: "cA1", viewSeq: 3 }, sendA);
		expect(service.sharedConversationTarget("A")).toBeUndefined();

		// 目标会话消失：自动解除 viewer 附着
		a.convs.delete("cA1");
		expect(service.sharedConversationTarget("B")).toBeUndefined();
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(false);
		await service.disposeAll();
	});

	it("resolveSharedQuestion：ro 拒绝不转发，rw 校验 owner 待答问题归属后转发", async () => {
		const { service, a } = makeServicePair();
		const { sentB, sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		a.pendingQuestion = { id: "q1", conversationId: "cA1", questions: [] };
		sentB.length = 0;

		// ro：拒绝并回执，不落回本地也不调用 owner
		expect(service.resolveSharedQuestion("B", "q1", [{ id: "q1", selected: ["yes"] }])).toBe(true);
		expect(a.answerCalls).toHaveLength(0);
		expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);

		// rw：归属与 id 匹配才转发 ownerSession.answerQuestion
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);
		expect(service.resolveSharedQuestion("B", "q1", [{ id: "q1", selected: ["yes"] }], false, "reason")).toBe(true);
		await new Promise((r) => setTimeout(r, 0));
		expect(a.answerCalls).toHaveLength(1);
		expect(a.answerCalls[0]).toMatchObject({ id: "q1", cancelled: false, convId: "cA1" });
		expect(a.answerCalls[0]?.answers).toEqual([{ id: "q1", selected: ["yes"] }]);

		// id 不匹配或归属其他会话：不转发
		a.pendingQuestion = { id: "q2", conversationId: "cA1", questions: [] };
		expect(service.resolveSharedQuestion("B", "q1", [])).toBe(false);
		a.pendingQuestion = { id: "q1", conversationId: "cB1", questions: [] };
		expect(service.resolveSharedQuestion("B", "q1", [])).toBe(false);
		expect(a.answerCalls).toHaveLength(1);
		await service.disposeAll();
	});

	it("房主 question_retracted 实时镜像给观战端", async () => {
		const { service, a } = makeServicePair();
		const { sentB, sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		sentB.length = 0;
		a.pendingQuestion = { id: "q9", conversationId: "cA1", questions: [] };
		a.emit({ type: "question_retracted", id: "q9" });
		expect(sentB.some((m) => m.type === "question_retracted" && (m as { id?: string }).id === "q9")).toBe(true);
		await service.disposeAll();
	});

	it("历史降级前清理旧 viewer，disposeAll 后 recordViewSeq/decorateRoomFrame/hasRoom 不再重建 hub", async () => {
		const { service, b } = makeServicePair();
		const { sendB } = await attachBoth(service);
		await service.attachRoom("B", { conversationId: "cA1", viewSeq: 2 }, sendB);
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(true);

		// 无活跃 Room：按 sessionFile 降级前先解除旧 Room 附着
		expect(await service.attachRoom("B", { sessionFile: "/tmp/history.jsonl", sessionId: "sess-hist" }, sendB)).toBe(
			true,
		);
		expect(b.switchSessionCalls).toContain("/tmp/history.jsonl|sess-hist");
		expect(service.setRoomMode("B", "cA1", "rw")).toBe(false);

		await service.disposeAll();
		expect((service as any).roomHubStore).toBeUndefined();
		// disposeAll 后相关入口短路，不重建 DshRoomHub
		service.recordViewSeq("B", 99);
		const frame = { type: "snapshot", state: { conversationId: "cA1", messages: [] } } as unknown as ServerMessage;
		expect(service.decorateRoomFrame("B", frame)).toBe(frame);
		expect(service.hasRoom({ conversationId: "cA1" })).toBe(false);
		expect(service.listRooms()).toEqual([]);
		expect((service as any).roomHubStore).toBeUndefined();
	});
});

describe("DSH Room 快照与问答防卡死回归", () => {
	function makeRealConv(overrides: Partial<FakeConv> = {}): any {
		return {
			...makeConv(overrides),
			messageIds: new Set<string>(),
			queue: { steering: [], followUp: [] },
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			usageSeen: false,
			agentPreset: "default",
			presetLocked: false,
			permissionPreset: null,
			streaming: null,
			turnTiming: null,
			lastEventAt: 0,
			createdAt: 0,
			deltaSeq: 0,
			listed: true,
		};
	}

	it("DshClientSession.buildRoomSnapshot 注入 sharedConversation、按 conv.id 过滤 pendingQuestion 并使用 conv.cwd/sandbox", () => {
		const convA = makeRealConv({ id: "cA1", cwd: "/conv-a" });
		const convB = makeRealConv({ id: "cB1", sessionId: "sess-B", sessionFile: "/tmp/b.jsonl", cwd: "/conv-b" });
		const session = Object.assign(Object.create(DshClientSession.prototype), {
			clientId: "A",
			cwd: "/owner-cwd",
			roots: [],
			model: "deepseek-chat",
			modelProvider: "deepseek",
			modelDisplayName: "DS",
			modelVision: false,
			thinkingLevel: "high",
			dshSettings: { goalModeEnabled: true, defaultPermissionPreset: "workspace-write-never" },
			agentPresets: [],
			agentPresetDefault: "default",
			agentPresetsAvailable: false,
			permissionOptions: [],
			sandboxes: { getByCwd: (cwd: string) => (cwd === "/conv-b" ? { id: "sbx-b" } : null) },
			sessionDrafts: { get: () => null },
			markerSvc: { getActionSuggestions: () => null },
			version: 0,
			snapRev: 1,
			convs: new Map([
				["cA1", convA],
				["cB1", convB],
			]),
			activeId: "cA1",
			turnDiffsBySession: new Map(),
			guessSessionFile: () => undefined,
			getTurnDiffs: () => [],
			isDshConfigured: () => true,
			presetName: () => "Default",
			pendingQuestion: { id: "qB", conversationId: "cB1", questions: [] },
		});

		const snapB = DshClientSession.prototype.buildRoomSnapshot.call(session, "cB1", {
			clientId: "B",
			readOnly: true,
		}) as any;
		expect(snapB.state.conversationId).toBe("cB1");
		expect(snapB.state.cwd).toBe("/conv-b");
		expect(snapB.state.sandbox).toEqual({ id: "sbx-b" });
		expect(snapB.state.pendingQuestion?.id).toBe("qB");
		expect(snapB.state.sharedConversation).toEqual({ owner: "A", conversationId: "cB1", readOnly: true });

		const snapA = DshClientSession.prototype.buildRoomSnapshot.call(session, "cA1", {
			clientId: "B",
			readOnly: false,
		}) as any;
		expect(snapA.state.cwd).toBe("/conv-a");
		expect(snapA.state.sandbox).toBeNull();
		expect(snapA.state.pendingQuestion).toBeNull();
		expect(snapA.state.sharedConversation).toEqual({ owner: "A", conversationId: "cA1", readOnly: false });

		const own = DshClientSession.prototype.buildRoomSnapshot.call(session, "cA1") as any;
		expect(own.state.sharedConversation).toBeUndefined();
	});

	it("只读门禁按目标会话匹配，不误杀 viewer 自己其他本地会话", async () => {
		const root = mkdtempSync(join(tmpdir(), "dsh-room-scope-"));
		try {
			const service = new DshAgentService(root, join(root, "client-state.json"), root);
			const convA = makeConv({ id: "cA1" });
			const convB = makeConv({ id: "cB1", sessionId: "sess-B", sessionFile: "/tmp/dsh-room-b.jsonl" });
			const a = new FakeDshSession("A", "/workspace", convA);
			const b = new FakeDshSession("B", "/workspace", convB);
			const clients = (service as any).clients as Map<string, FakeDshSession>;
			clients.set("A", a);
			clients.set("B", b);
			const sentB: ServerMessage[] = [];
			const sendB = (m: ServerMessage) => sentB.push(m);
			await service.attach("A", () => {});
			await service.attach("B", sendB);
			await service.attachRoom("B", { conversationId: "cA1", viewSeq: 1 }, sendB);
			const rooms = (service as any).rooms;
			expect(rooms.isViewerReadOnly("B", "cA1")).toBe(true);
			expect(rooms.isViewerReadOnly("B", "cB1")).toBe(false);
			expect(rooms.isViewerReadOnly("B")).toBe(true);
			await service.disposeAll();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("answerQuestion 被只读门禁拒绝时关闭本地待答门并排空队列，不卡死投递", async () => {
		const emitted: ServerMessage[] = [];
		const conv = makeConv({ id: "cB1" });
		const runtimeAnswer = vi.fn().mockResolvedValue(undefined);
		const drainDelivery = vi.fn().mockResolvedValue(undefined);
		const session = Object.assign(Object.create(DshClientSession.prototype), {
			clientId: "B",
			cwd: "/workspace",
			disposed: false,
			convs: new Map([[conv.id, conv]]),
			activeId: "cB1",
			pendingQuestion: { id: "q1", conversationId: "cB1", questions: [] },
			rejectIfRoomReadOnly: () => true,
			drainDelivery,
			flushSnapshot: vi.fn(),
			emit: (msg: ServerMessage) => emitted.push(msg),
			runtime: { answerQuestion: runtimeAnswer },
		});
		await session.interaction.answerQuestion?.("q1", [], false);
		expect(session.pendingQuestion).toBeNull();
		expect(drainDelivery).toHaveBeenCalledWith(conv);
		expect(runtimeAnswer).not.toHaveBeenCalled();
	});
});
