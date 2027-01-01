import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import { UniversalAgentService } from "../../server/universal/universal-service.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { ClientMessage, EngineId, ServerMessage, UiMessage } from "../../server/protocol.js";
import { UniversalRoomHub, type UniversalRoomSessionLike } from "../../server/universal/universal-room-hub.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

/** 取某客户端收到的最后一个快照/增量帧。 */
function lastSnapshot(frames: ServerMessage[]): Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }> {
	for (let i = frames.length - 1; i >= 0; i--) {
		const msg = frames[i];
		if (msg.type === "snapshot" || msg.type === "snapshot_delta") return msg;
	}
	throw new Error("no snapshot received");
}

/** 构造一个最小 pi 引擎假体（仅满足 MultiEngineBroker 挂载与切换需要）。 */
function makeFakePiService(): { service: EngineService; cs: DispatchSession } {
	let sink: ((msg: ServerMessage) => void) | null = null;
	const cs = {
		cwd: "/tmp",
		activeConversationId: () => "",
		flushSnapshot: () => {},
		pushSettings: () => {},
		models: { listModels: async () => {} },
		terminals: { listBgServers: async () => {} },
		pushProjects: async () => {},
		settings: { pushClaudePermission: () => {} },
		refreshSessions: async () => {},
		pushSessionsForCwd: async () => {},
	} as unknown as DispatchSession;
	const service = {
		attach: async (_clientId: string, nextSink: (msg: ServerMessage) => void) => {
			sink = nextSink;
			sink?.({
				type: "conversations",
				conversations: [],
				activeId: "",
			} as ServerMessage);
			return cs;
		},
		detach: () => {},
		get: () => cs,
		recordInterruptedRuns: () => {},
	} as unknown as EngineService;
	return { service, cs };
}

describe("Universal 全局会话 Room（阶段 3）", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "universal-room-"));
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
			driverFactory: (cwd) => new MockAgentDriver(cwd),
		});
	}

	it("A/B 两客户端附着同一 Universal 会话：snapshot 带 viewSeq/origin/readOnly/subscriberCount=2，B 退订后回到 1", async () => {
		const service = makeService();
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sendA = (m: ServerMessage) => sentA.push(m);
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", sendA)) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
				flushSnapshot: (force?: boolean) => void;
			};
			await sessionA.newChat();
			const convId = sessionA.activeConversationId();
			expect(convId).toBeTruthy();

			// B 先建立自己的会话（挂在同一引擎服务下）
			await service.attach("B", sendB);
			sentA.length = 0;
			sentB.length = 0;

			const okA = await service.attachConversation("A", { conversationId: convId, viewSeq: 1 }, sendA);
			expect(okA).toBe(true);
			const snapA1 = lastSnapshot(sentA);
			expect(snapA1.state.viewSeq).toBe(1);
			expect(snapA1.state.origin).toBe("user");
			expect(snapA1.state.readOnly).toBe(false);

			const okB = await service.attachConversation("B", { conversationId: convId, viewSeq: 2 }, sendB);
			expect(okB).toBe(true);
			const snapB = lastSnapshot(sentB);
			expect(snapB.state.viewSeq).toBe(2);
			expect(snapB.state.origin).toBe("user");
			expect(snapB.state.readOnly).toBe(true);
			expect(snapB.state.subscriberCount).toBe(2);

			// A 侧刷新快照时同样看到同屏 2 端
			sentA.length = 0;
			sessionA.flushSnapshot(true);
			expect(lastSnapshot(sentA).state.subscriberCount).toBe(2);

			// B 退订后 subscriberCount 回到 1，且不残留幽灵订阅者
			service.detach("B", sendB);
			sentA.length = 0;
			sessionA.flushSnapshot(true);
			expect(lastSnapshot(sentA).state.subscriberCount).toBe(1);
		} finally {
			await service.disposeAll();
		}
	});

	it("subagent 会话默认 origin=subagent、readOnly=true，写操作被拒；setRoomMode('rw') 后恢复可写", async () => {
		const service = makeService();
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sendA = (m: ServerMessage) => sentA.push(m);
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", sendA)) as unknown as {
				newChat: () => Promise<boolean>;
				spawnSubagent: (prompt: string, type: string, cwd: string) => Promise<{ convId: string }>;
			};
			await sessionA.newChat();
			const { convId: subId } = await sessionA.spawnSubagent("子代理任务", "general", root);
			expect(subId).toBeTruthy();

			await service.attach("B", sendB);
			sentB.length = 0;
			const ok = await service.attachConversation("B", { conversationId: subId, viewSeq: 4 }, sendB);
			expect(ok).toBe(true);
			const snap = lastSnapshot(sentB);
			expect(snap.state.origin).toBe("subagent");
			expect(snap.state.readOnly).toBe(true);
			expect(snap.state.viewSeq).toBe(4);
			expect(snap.state.subscriberCount).toBeGreaterThanOrEqual(1);

			// ro 下写操作被拒并回执错误 notice；read / attach 类消息正常放行
			sentB.length = 0;
			expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(
				true,
			);
			expect(sentB.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
			expect(service.dispatchSharedConversationMessage("B", { type: "get_state" } as ClientMessage)).toBe(false);
			expect(
				service.dispatchSharedConversationMessage("B", {
					type: "set_room_mode",
					roomId: subId,
					mode: "rw",
				} as ClientMessage),
			).toBe(false);
			expect(service.dispatchSharedConversationMessage("B", { type: "abort" } as ClientMessage)).toBe(true);

			// 解锁为 rw 后推送 readOnly=false 快照，写操作恢复放行
			sentB.length = 0;
			expect(service.setRoomMode("B", subId, "rw")).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(false);
			expect(service.dispatchSharedConversationMessage("B", { type: "prompt", text: "hi" } as ClientMessage)).toBe(
				false,
			);
		} finally {
			await service.disposeAll();
		}
	});

	it("MultiEngineBroker 将 attach_conversation / set_room_mode 路由到 Universal 引擎", async () => {
		const universal = makeService();
		const pi = makeFakePiService();
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (engine) => (engine === "pi" ? pi.service : universal),
			probeEngine: async () => ({ installed: true }),
			send: (msg) => {
				sent.push(msg);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: new UnifiedSessionIndex(),
			// 仅暴露已实例化引擎，避免后台预挂载打乱断言时序
			activeEngineServices: () => [
				{ engine: "pi" as EngineId, service: pi.service },
				{ engine: "agy-acp" as EngineId, service: universal },
			],
			getHiddenEngines: () => [
				"dsh",
				"claude",
				"codex",
				"agy",
				"agy-quick",
				"codebuddy-acp",
				"qoder-acp",
				"cursor-acp",
				"durable",
			],
		});
		try {
			// 另一客户端在 Universal 引擎创建活跃会话
			const ownerSession = (await universal.attach("owner", () => {})) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
			};
			await ownerSession.newChat();
			const convId = ownerSession.activeConversationId();

			await broker.attachInitial();
			const routeAttach = await broker.routeMessage({
				type: "attach_conversation",
				conversationId: convId,
				viewSeq: 9,
			} as ClientMessage);
			expect(routeAttach.handled).toBe(false);
			expect(broker.getActiveEngine()).toBe("agy-acp");
			expect(routeAttach.targetService).toBe(universal);

			sent.length = 0;
			const ok = await routeAttach.targetService!.attachConversation!(
				"c1",
				{ conversationId: convId, viewSeq: 9 },
				(m) => sent.push(m),
			);
			expect(ok).toBe(true);
			const snap = lastSnapshot(sent);
			expect(snap.state.viewSeq).toBe(9);
			expect(snap.state.origin).toBe("user");
			expect(snap.state.readOnly).toBe(true);

			const routeMode = await broker.routeMessage({
				type: "set_room_mode",
				roomId: convId,
				mode: "rw",
			} as ClientMessage);
			expect(routeMode.targetService).toBe(universal);
			sent.length = 0;
			expect(routeMode.targetService!.setRoomMode!("c1", convId, "rw")).toBe(true);
			expect(lastSnapshot(sent).state.readOnly).toBe(false);
			sent.length = 0;
			expect(routeMode.targetService!.setRoomMode!("c1", convId, "ro")).toBe(true);
			expect(lastSnapshot(sent).state.readOnly).toBe(true);
		} finally {
			broker.dispose();
			await universal.disposeAll();
		}
	});

	it("P0-2：旧会话在途帧不被注入新 viewSeq", async () => {
		const service = makeService();
		const sentB: ServerMessage[] = [];
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", () => {})) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
			};
			await sessionA.newChat();
			const convId = sessionA.activeConversationId();
			await service.attach("B", sendB);
			const ok = await service.attachConversation("B", { conversationId: convId, viewSeq: 4 }, sendB);
			expect(ok).toBe(true);

			// 旧会话（其他 conversationId）的在途帧：不得打上新 viewSeq
			const stale = service.decorateRoomFrame("B", {
				type: "snapshot",
				state: { conversationId: "conv-other", messages: [] },
			} as any) as any;
			expect(stale.state.viewSeq).toBeUndefined();

			// 目标会话帧正常注入 viewSeq
			const fresh = service.decorateRoomFrame("B", {
				type: "snapshot",
				state: { conversationId: convId, messages: [] },
			} as any) as any;
			expect(fresh.state.viewSeq).toBe(4);
		} finally {
			await service.disposeAll();
		}
	});

	it("P1-1：同一 Room 已解锁的可写模式在重复 attach 时不被重置", async () => {
		const service = makeService();
		const sentB: ServerMessage[] = [];
		const sendB = (m: ServerMessage) => sentB.push(m);
		try {
			const sessionA = (await service.attach("A", () => {})) as unknown as {
				newChat: () => Promise<boolean>;
				spawnSubagent: (prompt: string, type: string, cwd: string) => Promise<{ convId: string }>;
			};
			await sessionA.newChat();
			const { convId: subId } = await sessionA.spawnSubagent("子代理任务", "general", root);
			await service.attach("B", sendB);
			expect(await service.attachConversation("B", { conversationId: subId, viewSeq: 1 }, sendB)).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(true);
			expect(service.setRoomMode("B", subId, "rw")).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(false);

			// 重复 attach 未显式传 mode：沿用已选择的 rw，不回落 subagent 默认 ro
			sentB.length = 0;
			expect(await service.attachConversation("B", { conversationId: subId, viewSeq: 2 }, sendB)).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(false);
		} finally {
			await service.disposeAll();
		}
	});

	it("P1-3：setRoomMode 未命中 Room / 未订阅时返回 false", async () => {
		const service = makeService();
		try {
			await service.attach("A", () => {});
			expect(service.setRoomMode("A", "missing-room", "ro")).toBe(false);
			// 已登记 Room 但 A 未订阅：同样返回 false
			const sessionB = (await service.attach("B", () => {})) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
			};
			await sessionB.newChat();
			const convId = sessionB.activeConversationId();
			expect(service.setRoomMode("A", convId, "ro")).toBe(false);
		} finally {
			await service.disposeAll();
		}
	});

	it("B 经 switch_conversation 观看对端流式会话时自动登记为只读订阅者，setRoomMode 可切换且不被快照重置", async () => {
		const pending: Array<{ sink: { onTurnComplete: () => void } }> = [];
		const service = new UniversalAgentService({
			cwd: root,
			dataDir: root,
			agentDir: root,
			engine: "agy-acp",
			driverFactory: (cwd) => {
				const drv = new MockAgentDriver(cwd);
				// 挂起 sendPrompt，模拟对端会话持续流式运行
				drv.sendPrompt = async (_text, _attachments, sink) => {
					pending.push({ sink });
				};
				return drv;
			},
		});
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		const sentC: ServerMessage[] = [];
		try {
			const sessionA = (await service.attach("A", (m) => sentA.push(m))) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
				prompt: (text: string) => Promise<void>;
			};
			await sessionA.newChat();
			const convId = sessionA.activeConversationId();
			const pA = sessionA.prompt("owner task");
			for (let i = 0; i < 100 && pending.length === 0; i++) {
				await new Promise((r) => setTimeout(r, 0));
			}
			expect(pending).toHaveLength(1);

			const sessionB = (await service.attach("B", (m) => sentB.push(m))) as unknown as {
				switchConversation: (id: string) => Promise<void>;
				flushSnapshot: (force?: boolean) => void;
			};
			sentB.length = 0;
			await sessionB.switchConversation(convId);
			const snapB1 = lastSnapshot(sentB);
			expect(snapB1.state.sharedConversation).toEqual({ owner: "A", conversationId: convId });
			expect(snapB1.state.readOnly).toBe(true);
			expect((service as any).roomHub.registry.getRoom(convId)?.subscribers.get("B")?.mode).toBe("ro");

			// 切换为可写后生效，后续快照不会把已解锁的 rw 重置回 ro
			sentB.length = 0;
			expect(service.setRoomMode("B", convId, "rw")).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(false);
			expect((service as any).roomHub.registry.getRoom(convId)?.subscribers.get("B")?.mode).toBe("rw");
			sentB.length = 0;
			sessionB.flushSnapshot(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(false);

			// 再切回只读仍可正常生效
			sentB.length = 0;
			expect(service.setRoomMode("B", convId, "ro")).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(true);

			// 新客户端 attach_conversation 附着同一流式会话默认只读
			await service.attach("C", (m) => sentC.push(m));
			sentC.length = 0;
			expect(await service.attachConversation("C", { conversationId: convId, viewSeq: 5 }, (m) => sentC.push(m))).toBe(
				true,
			);
			expect(lastSnapshot(sentC).state.readOnly).toBe(true);

			pending[0]?.sink.onTurnComplete();
			await pA;
		} finally {
			await service.disposeAll();
		}
	});

	it("Room 订阅者与 viewers 脱节或漏登记时，ensurePeerRoomViewer 与 setRoomMode 可自愈补挂", async () => {
		const pending: Array<{ sink: { onTurnComplete: () => void } }> = [];
		const service = new UniversalAgentService({
			cwd: root,
			dataDir: root,
			agentDir: root,
			engine: "agy-acp",
			driverFactory: (cwd) => {
				const drv = new MockAgentDriver(cwd);
				drv.sendPrompt = async (_text, _attachments, sink) => {
					pending.push({ sink });
				};
				return drv;
			},
		});
		const sentB: ServerMessage[] = [];
		try {
			const sessionA = (await service.attach("A", () => {})) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
				prompt: (text: string) => Promise<void>;
			};
			await sessionA.newChat();
			const convId = sessionA.activeConversationId();
			const pA = sessionA.prompt("owner task");
			for (let i = 0; i < 100 && pending.length === 0; i++) {
				await new Promise((r) => setTimeout(r, 0));
			}
			expect(pending).toHaveLength(1);

			const sessionB = (await service.attach("B", (m) => sentB.push(m))) as unknown as {
				switchConversation: (id: string) => Promise<void>;
				flushSnapshot: (force?: boolean) => void;
			};
			await sessionB.switchConversation(convId);

			// 模拟 Room 被驱逐重建导致 subscribers 丢失但 viewers 仍有残留
			const hub = (service as any).roomHub;
			hub.registry.evictRoom(convId);
			sentB.length = 0;
			sessionB.flushSnapshot(true);
			expect(hub.registry.getRoom(convId)?.subscribers.get("B")?.mode).toBe("ro");
			expect(lastSnapshot(sentB).state.readOnly).toBe(true);

			// 模拟 B 正查看目标会话但从 subscribers 中漏登记，直接点 setRoomMode("ro") 可自愈补挂
			hub.registry.getRoom(convId)?.subscribers.delete("B");
			sentB.length = 0;
			expect(service.setRoomMode("B", convId, "ro")).toBe(true);
			expect(hub.registry.getRoom(convId)?.subscribers.get("B")?.mode).toBe("ro");
			expect(lastSnapshot(sentB).state.readOnly).toBe(true);

			// 双向切回 rw 依然生效
			sentB.length = 0;
			expect(service.setRoomMode("B", convId, "rw")).toBe(true);
			expect(lastSnapshot(sentB).state.readOnly).toBe(false);

			pending[0]?.sink.onTurnComplete();
			await pA;
		} finally {
			await service.disposeAll();
		}
	});
});

/** 构造最小 UniversalConversation 假体。 */
function makeUniversalConv(id: string, patch: Partial<UniversalConversation> = {}): UniversalConversation {
	return { id, title: id, createdAt: 1, updatedAt: 1, messages: [], ...patch };
}

/** 构造指定条数的消息列表（用于新鲜度 messageCount 比较）。 */
function makeUiMessages(count: number): UiMessage[] {
	return Array.from({ length: count }, (_, i) => ({ id: `m${i}`, role: "user", content: [] }));
}

/** 构造最小 UniversalRoomSessionLike 假体（默认在线、未销毁、非流式）。 */
function makeFakeRoomSession(
	ownerClientId: string,
	convs: UniversalConversation[],
	patch: { disposed?: boolean; sinkCount?: number; cwd?: string } = {},
): UniversalRoomSessionLike {
	const map = new Map(convs.map((c) => [c.id, c]));
	return {
		ownerClientId,
		currentCwd: patch.cwd ?? "/tmp",
		isDisposed: patch.disposed ?? false,
		activeConversationId: () => convs[0]?.id ?? "",
		sinkCount: () => patch.sinkCount ?? 1,
		listRoomConversations: () => [...map.values()],
		findRoomConversation: (id) => map.get(id),
		isConvStreamingLocal: () => false,
	};
}

describe("UniversalRoomHub（基于 RoomHubCore 的薄适配器）", () => {
	it("离线同 driverSessionId 冲突：新副本更鲜时替换旧 Room，旧副本更鲜时保留旧 Room", () => {
		const sessions = new Map<string, UniversalRoomSessionLike>();
		const hub = new UniversalRoomHub(() => sessions, "agy-acp");
		try {
			// 旧持有方离线（sinkCount=0），消息 2 条、updatedAt=100
			const oldConv = makeUniversalConv("conv-old", {
				driverSessionId: "drv-1",
				updatedAt: 100,
				messages: makeUiMessages(2),
			});
			sessions.set("owner-old", makeFakeRoomSession("owner-old", [oldConv], { sinkCount: 0 }));
			hub.registerConversation("owner-old", oldConv);
			expect(hub.registry.getRoom("conv-old")).toBeTruthy();

			// 新副本同样离线但消息更多（更鲜）：驱逐旧 Room 并接管 driverSessionId 索引
			const freshConv = makeUniversalConv("conv-new", {
				driverSessionId: "drv-1",
				updatedAt: 50,
				messages: makeUiMessages(5),
			});
			sessions.set("owner-new", makeFakeRoomSession("owner-new", [freshConv], { sinkCount: 0 }));
			const winner = hub.registerConversation("owner-new", freshConv);
			expect(winner?.meta.roomId).toBe("conv-new");
			expect(hub.registry.getRoom("conv-old")).toBeUndefined();
			expect(hub.registry.getRoom("conv-new")?.payload?.ownerClientId).toBe("owner-new");

			// 反向：新副本消息更少（旧副本更鲜）时复用旧 Room，不新建
			const staleConv = makeUniversalConv("conv-stale", {
				driverSessionId: "drv-1",
				updatedAt: 200,
				messages: makeUiMessages(1),
			});
			sessions.set("owner-stale", makeFakeRoomSession("owner-stale", [staleConv], { sinkCount: 0 }));
			const reused = hub.registerConversation("owner-stale", staleConv);
			expect(reused?.meta.roomId).toBe("conv-new");
			expect(hub.registry.getRoom("conv-stale")).toBeUndefined();
		} finally {
			hub.dispose();
		}
	});

	it("离线同 driverSessionId 且消息数相同：按 updatedAt 较新者替换", () => {
		const sessions = new Map<string, UniversalRoomSessionLike>();
		const hub = new UniversalRoomHub(() => sessions, "agy-acp");
		try {
			const oldConv = makeUniversalConv("conv-old", {
				driverSessionId: "drv-2",
				updatedAt: 100,
				messages: makeUiMessages(2),
			});
			sessions.set("owner-old", makeFakeRoomSession("owner-old", [oldConv], { sinkCount: 0 }));
			hub.registerConversation("owner-old", oldConv);

			const newerConv = makeUniversalConv("conv-newer", {
				driverSessionId: "drv-2",
				updatedAt: 200,
				messages: makeUiMessages(2),
			});
			sessions.set("owner-newer", makeFakeRoomSession("owner-newer", [newerConv], { sinkCount: 0 }));
			const winner = hub.registerConversation("owner-newer", newerConv);
			expect(winner?.meta.roomId).toBe("conv-newer");
			expect(hub.registry.getRoom("conv-old")).toBeUndefined();
		} finally {
			hub.dispose();
		}
	});

	it("onOwnerDisposed 驱逐房主 Room 并清理 viewer 附着，removeViewer 彻底移除 viewer 记录", () => {
		const sessions = new Map<string, UniversalRoomSessionLike>();
		const hub = new UniversalRoomHub(() => sessions, "agy-acp");
		try {
			const conv = makeUniversalConv("conv-a");
			sessions.set("owner-a", makeFakeRoomSession("owner-a", [conv]));
			hub.registerConversation("owner-a", conv);
			hub.attachViewer("conv-a", "viewer-v", "ro", () => {}, 4);
			expect(hub.viewerOf("viewer-v")?.roomId).toBe("conv-a");

			// 房主会话销毁（从宿主表移除）：驱逐其 Room，viewer 仅保留 viewSeq
			sessions.delete("owner-a");
			hub.onOwnerDisposed("owner-a");
			expect(hub.registry.getRoom("conv-a")).toBeUndefined();
			expect(hub.viewerOf("viewer-v")).toEqual({ viewSeq: 4 });

			hub.removeViewer("viewer-v");
			expect(hub.viewerOf("viewer-v")).toBeUndefined();
			expect(hub.viewSeqOf("viewer-v")).toBeUndefined();
		} finally {
			hub.dispose();
		}
	});

	it("显式传入 sessionCwd 时作为 cwd 兜底，未传时回落到持有方 currentCwd", () => {
		const sessions = new Map<string, UniversalRoomSessionLike>();
		const hub = new UniversalRoomHub(() => sessions, "agy-acp");
		try {
			const convWithExplicit = makeUniversalConv("conv-explicit");
			sessions.set("owner-a", makeFakeRoomSession("owner-a", [convWithExplicit], { cwd: "/from-session" }));
			hub.registerConversation("owner-a", convWithExplicit, "/explicit-cwd");
			expect(hub.registry.getRoom("conv-explicit")?.meta.cwd).toBe("/explicit-cwd");

			const convFallback = makeUniversalConv("conv-fallback");
			sessions.set("owner-b", makeFakeRoomSession("owner-b", [convFallback], { cwd: "/from-session" }));
			hub.registerConversation("owner-b", convFallback);
			expect(hub.registry.getRoom("conv-fallback")?.meta.cwd).toBe("/from-session");
		} finally {
			hub.dispose();
		}
	});

	it("客户端会话 dispose（detach 无 sink）后其持有的 Room 被清理", async () => {
		const dir = mkdtempSync(join(tmpdir(), "universal-room-dispose-"));
		const service = new UniversalAgentService({
			cwd: dir,
			dataDir: dir,
			agentDir: dir,
			engine: "agy-acp",
			driverFactory: (cwd) => new MockAgentDriver(cwd),
		});
		try {
			const sessionA = (await service.attach("A", () => {})) as unknown as {
				newChat: () => Promise<boolean>;
				activeConversationId: () => string;
			};
			await sessionA.newChat();
			const convId = sessionA.activeConversationId();
			expect(service.hasRoom({ conversationId: convId })).toBe(true);
			// 无 sink 的 detach 会销毁客户端会话，触发 onOwnerDisposed 清理其 Room
			service.detach("A");
			expect((service as any).roomHub.registry.getRoom(convId)).toBeUndefined();
			expect(service.hasRoom({ conversationId: convId })).toBe(false);
		} finally {
			await service.disposeAll();
			await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});
});
