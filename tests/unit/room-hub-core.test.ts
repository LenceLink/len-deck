import { describe, expect, it, vi } from "vitest";
import {
	RoomHubCore,
	type RoomHubCoreAdapter,
	type RoomHubCoreOptions,
	type RoomHubPayloadBase,
} from "../../server/domains/session-core/room-hub-core.js";
import type { ConversationOrigin, RoomAttachMode, ServerMessage, UiState } from "../../server/protocol.js";
import { fakeAgentService } from "../helpers/fake-session.js";

/** 测试用会话对象：携带冲突裁决所需的文件路径、流式态与新鲜度字段。 */
interface TestConv {
	id: string;
	sessionFile?: string;
	driverSessionId?: string;
	cwd?: string;
	origin?: ConversationOrigin;
	defaultAttachMode?: RoomAttachMode;
	streaming?: boolean;
	stale?: boolean;
	messages?: number;
	updatedAt?: number;
}

/** 测试用持有方：维护在线/销毁态与内存会话表。 */
interface TestOwner {
	id: string;
	online?: boolean;
	disposed?: boolean;
	convs: Map<string, TestConv>;
}

function makeOwner(id: string, convs: TestConv[], patch: Partial<TestOwner> = {}): TestOwner {
	return { id, online: true, disposed: false, convs: new Map(convs.map((c) => [c.id, c])), ...patch };
}

/** 构造带最小适配器的 RoomHubCore（引擎行为由 TestOwner / TestConv 字段驱动）。 */
function makeCore(
	owners: Map<string, TestOwner>,
	options: RoomHubCoreOptions<RoomHubPayloadBase> = {},
): RoomHubCore<RoomHubPayloadBase, TestConv> {
	const adapter: RoomHubCoreAdapter<RoomHubPayloadBase, TestConv> = {
		engine: "pi",
		listOwnerEntries: () => owners,
		getOwner: (ownerClientId) => owners.get(ownerClientId),
		listOwnerConversations: (owner) => [...(owner as TestOwner).convs.values()],
		findOwnerConversation: (owner, convId) => (owner as TestOwner).convs.get(convId),
		isOwnerDisposed: (owner) => (owner as TestOwner).disposed === true,
		isOwnerOnline: (owner) => (owner as TestOwner).online !== false,
		isConvStreaming: (_owner, conv) => conv.streaming === true,
		isConvTranscriptStale: (_owner, conv) => conv.stale === true,
		getConvFreshness: (_owner, conv) => ({ messageCount: conv.messages ?? 0, updatedAt: conv.updatedAt }),
		extractMeta: (_ownerClientId, conv) => {
			const origin = conv.origin ?? "user";
			return {
				convId: conv.id,
				origin,
				defaultAttachMode: conv.defaultAttachMode ?? "ro",
				cwd: conv.cwd ?? "/work",
				sessionFile: conv.sessionFile,
				driverSessionId: conv.driverSessionId,
			};
		},
	};
	return new RoomHubCore<RoomHubPayloadBase, TestConv>(adapter, options);
}

function snapshot(conversationId: string, patch: Partial<UiState> = {}): ServerMessage {
	return {
		type: "snapshot",
		state: {
			clientId: "client-test",
			cwd: "/work",
			sessionId: "sid-test",
			conversationId,
			rev: 1,
			messages: [],
			streamingMessage: null,
			isStreaming: false,
			model: null,
			thinkingLevel: "off",
			availableThinkingLevels: [],
			queue: { steering: [], followUp: [] },
			tools: [],
			version: 1,
			piConfigured: false,
			piAgentInstalled: false,
			stats: {
				totalMessages: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: 0, percent: null },
			},
			...patch,
		},
	};
}

describe("RoomHubCore：viewSeq 与帧装饰门控", () => {
	it("非单调模式原样覆盖 viewSeq；淘汰 Room 清 roomId/mode 并保留 viewSeq", () => {
		const owners = new Map([["A", makeOwner("A", [{ id: "c1" }, { id: "c2" }])]]);
		const hub = makeCore(owners, { requireViewerForDecoration: true });
		hub.registerConversation("A", owners.get("A")?.convs.get("c1"));
		hub.registerConversation("A", owners.get("A")?.convs.get("c2"));
		hub.recordViewSeq("V", 5);
		hub.recordViewSeq("V", 2);
		expect(hub.viewSeqOf("V")).toBe(2);

		hub.attachViewer("c1", "V", "ro", () => {}, 7, "auto-live");
		expect(hub.viewerOf("V")?.viewSeq).toBe(7);
		// 目标 Room 帧正常注入 viewSeq；另一 Room 帧不得注入
		const fresh = hub.decorateFrame("V", snapshot("c1"));
		expect((fresh as { state: Record<string, unknown> }).state.viewSeq).toBe(7);
		const stale = hub.decorateFrame("V", snapshot("c2"));
		expect((stale as { state: Record<string, unknown> }).state.viewSeq).toBeUndefined();
		// 未登记 Room 的本地帧不回落旧只读 Room
		const leak = hub.decorateFrame("V", snapshot("conv-history"));
		expect((leak as { state: Record<string, unknown> }).state.readOnly).toBeUndefined();
		expect((leak as { state: Record<string, unknown> }).state.origin).toBeUndefined();

		hub.registry.evictRoom("c1");
		expect(hub.viewerOf("V")).toEqual({ viewSeq: 7 });
	});

	it("单调模式取大且未传 viewSeq 时自动递增（Universal/DSH 语义）", () => {
		const owners = new Map([["A", makeOwner("A", [{ id: "c1" }])]]);
		const hub = makeCore(owners, { monotonicViewSeq: true, autoIncrementViewSeqOnAttach: true });
		hub.registerConversation("A", owners.get("A")?.convs.get("c1"));
		hub.recordViewSeq("V", 5);
		hub.recordViewSeq("V", 2);
		expect(hub.viewSeqOf("V")).toBe(5);
		// 未传 viewSeq 时在最近序号基础上递增
		hub.attachViewer("c1", "V", "rw", () => {});
		expect(hub.viewerOf("V")?.viewSeq).toBe(6);
		hub.attachViewer("c1", "V", "rw", () => {});
		expect(hub.viewerOf("V")?.viewSeq).toBe(7);
		// 显式传入旧序号不回退，传入更大序号则推进
		hub.attachViewer("c1", "V", "rw", () => {}, 1);
		expect(hub.viewerOf("V")?.viewSeq).toBe(7);
		hub.attachViewer("c1", "V", "rw", () => {}, 9);
		expect(hub.viewerOf("V")?.viewSeq).toBe(9);
	});
});

describe("RoomHubCore：auto-live 只读自动释放", () => {
	it("auto-live 在房主空闲且帧非流式时回落默认权限，manual 不被释放", () => {
		const owners = new Map([["A", makeOwner("A", [{ id: "c1", defaultAttachMode: "rw" }])]]);
		const hub = makeCore(owners, { autoReleaseLiveReadOnly: true });
		hub.registerConversation("A", owners.get("A")?.convs.get("c1"));
		hub.attachViewer("c1", "auto-v", "ro", () => {}, 1, "auto-live");
		hub.attachViewer("c1", "manual-v", "ro", () => {}, 1, "manual");
		const frame = hub.decorateFrame("auto-v", snapshot("c1", { isStreaming: false })) as {
			state: Record<string, unknown>;
		};
		expect(frame.state.readOnly).toBe(false);
		expect(hub.viewerOf("auto-v")?.mode).toBe("rw");
		expect(hub.viewerOf("auto-v")?.modeSource).toBe("default");
		const manualFrame = hub.decorateFrame("manual-v", snapshot("c1", { isStreaming: false })) as {
			state: Record<string, unknown>;
		};
		expect(manualFrame.state.readOnly).toBe(true);
		expect(hub.viewerOf("manual-v")?.mode).toBe("ro");
		expect(hub.viewerOf("manual-v")?.modeSource).toBe("manual");
	});
});

describe("RoomHubCore：subscriberCount 与 viewer 清理", () => {
	it("subscriberCount 排除离线持有方与伪客户端，并计入附着 viewer", () => {
		const owners = new Map([
			["online-pc", makeOwner("online-pc", [{ id: "c-online" }])],
			["offline-pc", makeOwner("offline-pc", [{ id: "c-offline" }], { online: false })],
			["pi-delegate-1", makeOwner("pi-delegate-1", [{ id: "c-pseudo" }])],
		]);
		const hub = makeCore(owners);
		for (const [ownerId, owner] of owners) {
			hub.registerConversation(ownerId, owner.convs.values().next().value);
		}
		const online = hub.registry.getRoom("c-online");
		const offline = hub.registry.getRoom("c-offline");
		const pseudo = hub.registry.getRoom("c-pseudo");
		expect(online && hub.subscriberCount(online)).toBe(1);
		expect(offline && hub.subscriberCount(offline)).toBe(0);
		expect(pseudo && hub.subscriberCount(pseudo)).toBe(0);
		hub.attachViewer("c-online", "viewer-a", "ro", () => {}, 1);
		hub.attachViewer("c-pseudo", "viewer-b", "ro", () => {}, 2);
		expect(online && hub.subscriberCount(online)).toBe(2);
		expect(pseudo && hub.subscriberCount(pseudo)).toBe(1);
	});

	it("onOwnerDisposed / removeViewer / pruneViewers 正确清理 viewer 与超上限记录", () => {
		const owners = new Map([["A", makeOwner("A", [{ id: "c1" }])]]);
		const hub = makeCore(owners);
		hub.registerConversation("A", owners.get("A")?.convs.get("c1"));
		hub.attachViewer("c1", "V", "ro", () => {}, 4);
		owners.delete("A");
		hub.onOwnerDisposed("A");
		expect(hub.registry.getRoom("c1")).toBeUndefined();
		expect(hub.viewerOf("V")).toEqual({ viewSeq: 4 });
		hub.removeViewer("V");
		expect(hub.viewerOf("V")).toBeUndefined();

		// 超上限（512）淘汰最老的无 Room viewer 记录
		const empty = makeCore(new Map());
		for (let i = 0; i < 520; i++) empty.recordViewSeq(`client-${i}`, i + 1);
		expect(empty.viewSeqOf("client-0")).toBeUndefined();
		expect(empty.viewSeqOf("client-519")).toBe(520);
	});
});

describe("RoomHubCore：同 sessionFile / driverSessionId 冲突新鲜度裁决", () => {
	it("离线旧 Room 被消息数更多或更新时间更新的新副本替换", () => {
		const owners = new Map<string, TestOwner>();
		const hub = makeCore(owners);
		const oldOwner = makeOwner(
			"delegate-old",
			[{ id: "conv-old", sessionFile: "/tmp/same.jsonl", messages: 2, updatedAt: 100 }],
			{ online: false },
		);
		owners.set(oldOwner.id, oldOwner);
		hub.registerConversation(oldOwner.id, oldOwner.convs.get("conv-old"));

		const moreOwner = makeOwner(
			"delegate-new",
			[{ id: "conv-new", sessionFile: "/tmp/same.jsonl", messages: 5, updatedAt: 50 }],
			{ online: false },
		);
		owners.set(moreOwner.id, moreOwner);
		const winner = hub.registerConversation(moreOwner.id, moreOwner.convs.get("conv-new"));
		expect(winner?.meta.roomId).toBe("conv-new");
		expect(hub.registry.getRoom("conv-old")).toBeUndefined();
		expect(hub.registry.findBySessionFile("/tmp/same.jsonl")?.meta.roomId).toBe("conv-new");

		// 消息数相同但 updatedAt 更新：新副本胜出
		const tieOwner = makeOwner(
			"delegate-tie",
			[{ id: "conv-tie", sessionFile: "/tmp/same.jsonl", messages: 5, updatedAt: 200 }],
			{ online: false },
		);
		owners.set(tieOwner.id, tieOwner);
		const tieWinner = hub.registerConversation(tieOwner.id, tieOwner.convs.get("conv-tie"));
		expect(tieWinner?.meta.roomId).toBe("conv-tie");
		expect(hub.registry.getRoom("conv-new")).toBeUndefined();
	});

	it("旧副本磁盘陈旧且新副本未陈旧时替换；driverSessionId 冲突同样按新鲜度裁决", () => {
		const owners = new Map<string, TestOwner>();
		const hub = makeCore(owners);
		const oldOwner = makeOwner(
			"A",
			[{ id: "c-old", sessionFile: "/tmp/stale.jsonl", messages: 10, updatedAt: 999, stale: true }],
			{ online: false },
		);
		owners.set("A", oldOwner);
		hub.registerConversation("A", oldOwner.convs.get("c-old"));
		const freshOwner = makeOwner(
			"B",
			[{ id: "c-fresh", sessionFile: "/tmp/stale.jsonl", messages: 1, updatedAt: 1, stale: false }],
			{ online: false },
		);
		owners.set("B", freshOwner);
		const winner = hub.registerConversation("B", freshOwner.convs.get("c-fresh"));
		expect(winner?.meta.roomId).toBe("c-fresh");
		expect(hub.registry.getRoom("c-old")).toBeUndefined();

		// driverSessionId 冲突：离线旧 Room 被消息更多的同 driver 会话替换
		const dOld = makeOwner("C", [{ id: "d-old", driverSessionId: "sid-1", messages: 1 }], { online: false });
		owners.set("C", dOld);
		hub.registerConversation("C", dOld.convs.get("d-old"));
		const dNew = makeOwner("D", [{ id: "d-new", driverSessionId: "sid-1", messages: 3 }], { online: false });
		owners.set("D", dNew);
		const dWinner = hub.registerConversation("D", dNew.convs.get("d-new"));
		expect(dWinner?.meta.roomId).toBe("d-new");
		expect(hub.registry.getRoom("d-old")).toBeUndefined();

		// 反向陈旧分支（P0-1）：旧未陈旧、新已陈旧时，即便新持有方在线且消息更多也不得驱逐旧 Room
		const freshOld = makeOwner(
			"E",
			[{ id: "c-fresh-old", sessionFile: "/tmp/no-evict.jsonl", messages: 1, updatedAt: 1, stale: false }],
			{ online: false },
		);
		owners.set("E", freshOld);
		hub.registerConversation("E", freshOld.convs.get("c-fresh-old"));
		const staleNew = makeOwner(
			"F",
			[{ id: "c-stale-new", sessionFile: "/tmp/no-evict.jsonl", messages: 99, updatedAt: 999, stale: true }],
			{ online: true },
		);
		owners.set("F", staleNew);
		const keptFresh = hub.registerConversation("F", staleNew.convs.get("c-stale-new"));
		expect(keptFresh?.meta.roomId).toBe("c-fresh-old");
		expect(hub.registry.getRoom("c-stale-new")).toBeUndefined();

		// 既有 Room 元数据更新冲突（P1-2）：首次无 sessionFile，后续落盘时裁决并驱逐离线陈旧占用 Room
		const oldHolder = makeOwner(
			"G",
			[{ id: "c-holder", sessionFile: "/tmp/late-bind.jsonl", messages: 1, updatedAt: 10, stale: true }],
			{ online: false },
		);
		const lateConv = { id: "c-late", messages: 3, updatedAt: 50, stale: false } as TestConv;
		const lateOwner = makeOwner("H", [lateConv], { online: true });
		owners.set("G", oldHolder);
		owners.set("H", lateOwner);
		hub.registerConversation("G", oldHolder.convs.get("c-holder"));
		hub.registerConversation("H", lateConv);
		lateConv.sessionFile = "/tmp/late-bind.jsonl";
		hub.registerConversation("H", lateConv);
		expect(hub.registry.getRoom("c-holder")).toBeUndefined();
		expect(hub.registry.findBySessionFile("/tmp/late-bind.jsonl")?.meta.roomId).toBe("c-late");
	});

	it("旧会话流式生成中不被抢占；旧在线且非流式时复用旧 Room；新会话流式则接管", () => {
		const owners = new Map<string, TestOwner>();
		const hub = makeCore(owners);
		const streamingOld = makeOwner("A", [
			{ id: "c-streaming", sessionFile: "/tmp/live.jsonl", streaming: true, messages: 1 },
		]);
		owners.set("A", streamingOld);
		hub.registerConversation("A", streamingOld.convs.get("c-streaming"));
		const challenger = makeOwner("B", [{ id: "c-challenger", sessionFile: "/tmp/live.jsonl", messages: 99 }], {
			online: false,
		});
		owners.set("B", challenger);
		const kept = hub.registerConversation("B", challenger.convs.get("c-challenger"));
		expect(kept?.meta.roomId).toBe("c-streaming");
		expect(hub.registry.getRoom("c-challenger")).toBeUndefined();

		// 旧持有方在线且非流式：其余情况复用旧 Room，防止同文件双写
		const onlineOld = makeOwner("C", [{ id: "c-online", sessionFile: "/tmp/online.jsonl", messages: 1 }]);
		owners.set("C", onlineOld);
		hub.registerConversation("C", onlineOld.convs.get("c-online"));
		const onlineNew = makeOwner("D", [{ id: "c-newer", sessionFile: "/tmp/online.jsonl", messages: 9 }]);
		owners.set("D", onlineNew);
		const reused = hub.registerConversation("D", onlineNew.convs.get("c-newer"));
		expect(reused?.meta.roomId).toBe("c-online");

		// 新会话正在流式生成：驱逐旧 Room 由新会话接管
		const idleOld = makeOwner("E", [{ id: "c-idle", sessionFile: "/tmp/takeover.jsonl", messages: 10 }], {
			online: false,
		});
		owners.set("E", idleOld);
		hub.registerConversation("E", idleOld.convs.get("c-idle"));
		const liveNew = makeOwner("F", [
			{ id: "c-takeover", sessionFile: "/tmp/takeover.jsonl", streaming: true, messages: 1 },
		]);
		owners.set("F", liveNew);
		const takeover = hub.registerConversation("F", liveNew.convs.get("c-takeover"));
		expect(takeover?.meta.roomId).toBe("c-takeover");
		expect(hub.registry.getRoom("c-idle")).toBeUndefined();
	});
});

describe("Pi attachConversation：命中磁盘陈旧离线他端 Room 时驱逐并回落磁盘加载", () => {
	it("离线他端 Room 的转录已陈旧时驱逐 Room，并用 room.meta 的 sessionFile/sessionId 重载", async () => {
		const conv = {
			id: "conv-stale",
			cwd: "/tmp/room",
			independent: true,
			isSubagent: false,
			session: { sessionFile: "/tmp/room/stale.jsonl", sessionId: "sid-stale", isStreaming: false },
		};
		const ownerSession = {
			convs: new Map([[conv.id, conv]]),
			getConversation: (id: string) => (id === conv.id ? conv : undefined),
			allConversations: () => [conv],
			conversationStreaming: () => false,
			sinkCount: () => 0,
			isConversationTranscriptStale: (id: string) => id === conv.id,
		};
		const switchSession = vi.fn().mockResolvedValue(undefined);
		const viewerSession = {
			convs: new Map(),
			getConversation: () => undefined,
			allConversations: () => [],
			conversationStreaming: () => false,
			sinkCount: () => 1,
			activeConversationId: () => "",
			switchSession,
			switchConversation: vi.fn().mockResolvedValue(undefined),
			flushSnapshot: vi.fn(),
		};
		const service = fakeAgentService();
		service.clients.set("pi-delegate-stale", ownerSession);
		service.clients.set("viewer-phone", viewerSession);
		const closeOther = vi.fn();
		// 另一观战端正绑定着旧房主的陈旧会话，驱逐时必须同步解除其 sharedViewers 绑定
		service.sharedViewers.set("viewer-other", {
			owner: ownerSession,
			conversation: conv,
			ownerClientId: "pi-delegate-stale",
			conversationId: conv.id,
			readOnly: true,
			send: vi.fn(),
			close: closeOther,
		});
		const sent: ServerMessage[] = [];
		const ok = await service.attachConversation(
			"viewer-phone",
			{ conversationId: "conv-stale", viewSeq: 3 },
			(m: ServerMessage) => sent.push(m),
		);
		expect(ok).toBe(true);
		expect(service.roomHub.registry.getRoom("conv-stale")).toBeUndefined();
		expect(service.sharedViewers.has("viewer-other")).toBe(false);
		expect(closeOther).toHaveBeenCalledTimes(1);
		expect(service.roomHub.viewSeqOf("viewer-phone")).toBe(3);
		expect(switchSession).toHaveBeenCalledWith("/tmp/room/stale.jsonl", "sid-stale");
		// 不应把陈旧内存快照推给观战端
		expect(sent.some((m) => m.type === "snapshot")).toBe(false);
	});

	it("房主会话处于忙碌态（如压缩/非空闲）时不驱逐陈旧 Room，防止双写", async () => {
		const conv = {
			id: "conv-busy-stale",
			cwd: "/tmp/room",
			independent: true,
			isSubagent: false,
			session: { sessionFile: "/tmp/room/busy.jsonl", sessionId: "sid-busy", isStreaming: false },
		};
		const ownerSession = {
			convs: new Map([[conv.id, conv]]),
			getConversation: (id: string) => (id === conv.id ? conv : undefined),
			allConversations: () => [conv],
			conversationStreaming: () => false,
			isConversationBusy: (id: string) => id === conv.id,
			sinkCount: () => 0,
			isConversationTranscriptStale: (id: string) => id === conv.id,
			subscribeConversation: () => () => {},
			flushSnapshotTo: vi.fn(),
			snapshotFor: vi.fn().mockReturnValue({ type: "snapshot", state: { conversationId: conv.id, messages: [] } }),
		};
		const switchSession = vi.fn().mockResolvedValue(undefined);
		const viewerSession = {
			convs: new Map(),
			getConversation: () => undefined,
			allConversations: () => [],
			conversationStreaming: () => false,
			sinkCount: () => 1,
			activeConversationId: () => "",
			switchSession,
			switchConversation: vi.fn().mockResolvedValue(undefined),
			flushSnapshot: vi.fn(),
		};
		const service = fakeAgentService();
		service.clients.set("pi-delegate-busy", ownerSession);
		service.clients.set("viewer-phone", viewerSession);
		await service.attachConversation("viewer-phone", { conversationId: "conv-busy-stale", viewSeq: 4 }, () => {});
		expect(service.roomHub.registry.getRoom("conv-busy-stale")).toBeDefined();
		expect(switchSession).not.toHaveBeenCalled();
	});

	it("直接降级打开全进程无活跃 Room 的历史转录前，先解绑旧共享对话与旧 Room 附着并让首帧携带新 viewSeq", async () => {
		const oldConv = {
			id: "conv-old-shared",
			cwd: "/tmp/room",
			independent: true,
			isSubagent: false,
			session: { sessionFile: "/tmp/room/old.jsonl", sessionId: "sid-old", isStreaming: false },
		};
		const ownerSession = {
			convs: new Map([[oldConv.id, oldConv]]),
			getConversation: (id: string) => (id === oldConv.id ? oldConv : undefined),
			allConversations: () => [oldConv],
			conversationStreaming: () => false,
			sinkCount: () => 1,
		};
		const closeOld = vi.fn();
		const service = fakeAgentService();
		service.clients.set("owner-pc", ownerSession);
		service.roomHub.registerConversation("owner-pc", oldConv);
		service.roomHub.attachViewer("conv-old-shared", "viewer-phone", "ro", () => {}, 2, "manual");
		service.sharedViewers.set("viewer-phone", {
			owner: ownerSession,
			conversation: oldConv,
			ownerClientId: "owner-pc",
			conversationId: "conv-old-shared",
			readOnly: true,
			send: vi.fn(),
			close: closeOld,
		});

		let decoratedDuringSwitch: Record<string, unknown> | undefined;
		const viewerSession = {
			convs: new Map(),
			getConversation: () => undefined,
			allConversations: () => [],
			conversationStreaming: () => false,
			sinkCount: () => 1,
			activeConversationId: () => "",
			switchSession: vi.fn().mockImplementation(async () => {
				// 模拟 switchSession 期间向前端推送新会话首帧，经 decorateFrame 装饰
				const frame = service.roomHub.decorateFrame("viewer-phone", {
					type: "snapshot",
					state: { conversationId: "conv-history-new", messages: [] },
				} as any);
				decoratedDuringSwitch = (frame as any).state;
			}),
			switchConversation: vi.fn().mockResolvedValue(undefined),
			flushSnapshot: vi.fn(),
		};
		service.clients.set("viewer-phone", viewerSession);

		const ok = await service.attachConversation(
			"viewer-phone",
			{ sessionFile: "/tmp/room/history.jsonl", sessionId: "sid-history", viewSeq: 9 },
			() => {},
		);
		expect(ok).toBe(true);
		expect(closeOld).toHaveBeenCalledTimes(1);
		expect(service.sharedViewers.has("viewer-phone")).toBe(false);
		expect(decoratedDuringSwitch?.viewSeq).toBe(9);
	});
});
