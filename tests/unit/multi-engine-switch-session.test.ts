import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/engine-probe.js", () => ({
	ENGINE_PACKAGES: {},
	getCachedEngineStatuses: () => [],
	isEngineCachedInstalled: () => true,
	isEngineUninstalling: () => false,
	isEngineUpdating: () => false,
	probeAllEngines: vi.fn(async () => []),
	probeEngine: vi.fn(async () => ({ installed: true, version: "1.0.0" })),
	uninstallEngineBackground: vi.fn(),
	updateEngineBackground: vi.fn(),
}));

import { MultiEngineBroker } from "../../server/multi-engine.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { ClientMessage, ConversationSummary, EngineId, ServerMessage } from "../../server/protocol.js";
import { createWsEngineRoutes, type WsEngineRoutesDeps } from "../../server/routes/ws-engine-routes.js";
import { handleSessionLifecycleMessage } from "../../server/routes/dispatch/dispatch-sessions.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";

function makeConv(id: string, opts: Partial<ConversationSummary> = {}): ConversationSummary {
	return {
		id,
		title: id,
		cwd: "/work/default",
		messageCount: 1,
		isStreaming: false,
		isSubagent: false,
		modified: 1000,
		...opts,
	};
}

function createFakeEngine(initialCwd: string, initialConvs: ConversationSummary[], initialActiveId: string) {
	let sink: ((msg: ServerMessage) => void) | null = null;
	const cs: Partial<DispatchSession> & {
		cwd: string;
		setCwd: ReturnType<typeof vi.fn>;
		newChat: ReturnType<typeof vi.fn>;
		switchConversation: ReturnType<typeof vi.fn>;
		switchSession: ReturnType<typeof vi.fn>;
		flushSnapshot: ReturnType<typeof vi.fn>;
		pushSettings: ReturnType<typeof vi.fn>;
		models: { listModels: ReturnType<typeof vi.fn> };
		pushProjects: ReturnType<typeof vi.fn>;
		settings: { pushClaudePermission: ReturnType<typeof vi.fn> };
	} = {
		cwd: initialCwd,
		setCwd: vi.fn(async (next: string) => {
			cs.cwd = next;
		}),
		newChat: vi.fn(async () => true),
		switchConversation: vi.fn(async (_id: string) => {}),
		switchSession: vi.fn(async (_path: string, _sid?: string) => {}),
		flushSnapshot: vi.fn((_forceFull?: boolean) => {}),
		pushSettings: vi.fn(() => {}),
		models: { listModels: vi.fn(async () => {}) } as any,
		terminals: { listBgServers: vi.fn(async () => {}) } as any,
		pushProjects: vi.fn(async () => {}),
		refreshSessions: vi.fn(async () => {}),
		settings: { pushClaudePermission: vi.fn(() => {}) } as any,
		emitNotice: vi.fn(() => {}),
	};

	const emitConversations = (conversations: ConversationSummary[], activeId: string) => {
		sink?.({ type: "conversations", conversations, activeId });
	};

	const service: EngineService = {
		attach: vi.fn(async (_clientId, nextSink) => {
			sink = nextSink;
			emitConversations(initialConvs, initialActiveId);
			return cs as DispatchSession;
		}),
		detach: vi.fn(),
		get: vi.fn(() => cs as DispatchSession),
	} as unknown as EngineService;

	return { service, cs, emitConversations };
}

describe("MultiEngineBroker 切换引擎行为", () => {
	it("在新建会话页面切换引擎时，保持原工作目录并调用 newChat 停留在新建会话页面", async () => {
		const pi = createFakeEngine(
			"/work/pi-dir",
			[makeConv("pi-blank", { messageCount: 0, cwd: "/work/pi-dir" })],
			"pi-blank",
		);
		const agy = createFakeEngine(
			"/work/agy-old",
			[makeConv("agy-1", { messageCount: 3, cwd: "/work/agy-old" })],
			"agy-1",
		);
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy-acp", agy],
		]);

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();
		await broker.switchActiveEngine("agy-acp", { fromNewChat: true, newChatCwd: "/work/pi-dir" });

		expect(agy.cs.setCwd).toHaveBeenCalledWith("/work/pi-dir");
		expect(agy.cs.cwd).toBe("/work/pi-dir");
		expect(agy.cs.newChat).toHaveBeenCalledTimes(1);
		expect(agy.cs.switchConversation).not.toHaveBeenCalled();
		expect(agy.cs.switchSession).not.toHaveBeenCalled();

		broker.dispose();
	});

	it("在非新建会话页面切换引擎时，若目标引擎停在空白新建会话，自动切回上一次非空会话（排除新建会话与子代理）", async () => {
		const pi = createFakeEngine("/work/pi-dir", [makeConv("pi-1", { messageCount: 2 })], "pi-1");
		const agy = createFakeEngine(
			"/work/agy-dir",
			[
				makeConv("agy-old", { messageCount: 5, modified: 1000 }),
				makeConv("agy-prev", { messageCount: 4, modified: 2000 }),
				makeConv("agy-sub", { messageCount: 6, modified: 9000, isSubagent: true }),
				makeConv("agy-blank", { messageCount: 0, modified: 9999 }),
			],
			"agy-prev",
		);
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy-acp", agy],
		]);

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();
		// 先切到 agy-acp，记录 agy-prev 为上次非空会话；随后模拟用户点了一次新对话（当前停在 agy-blank）
		await broker.switchActiveEngine("agy-acp");
		expect(agy.cs.switchConversation).not.toHaveBeenCalled();

		agy.emitConversations(
			[
				makeConv("agy-old", { messageCount: 5, modified: 1000 }),
				makeConv("agy-prev", { messageCount: 4, modified: 2000 }),
				makeConv("agy-sub", { messageCount: 6, modified: 9000, isSubagent: true }),
				makeConv("agy-blank", { messageCount: 0, modified: 9999 }),
			],
			"agy-blank",
		);

		// 切回 pi，再从 pi（非新建会话）切回 agy-acp：应自动切回 agy-prev，而不是停在 agy-blank 或子代理
		await broker.switchActiveEngine("pi");
		await broker.switchActiveEngine("agy-acp");

		expect(agy.cs.switchConversation).toHaveBeenCalledWith("agy-prev");
		expect(agy.cs.newChat).not.toHaveBeenCalled();

		broker.dispose();
	});

	it("在非新建会话页面切换引擎时，若目标引擎内存中无非空会话，则从 UnifiedSessionIndex 切到最近非空历史会话", async () => {
		const sessionIndex = new UnifiedSessionIndex();
		sessionIndex.syncEngineSessions("codex", "/work/codex-proj", [
			{
				path: "/sessions/codex-empty.json",
				sessionId: "codex-empty",
				name: "空会话",
				firstMessage: "",
				modified: 9000,
				messageCount: 0,
			},
			{
				path: "/sessions/codex-last.json",
				sessionId: "codex-last",
				name: "上次会话",
				firstMessage: "hi",
				modified: 5000,
				messageCount: 8,
			},
			{
				path: "/sessions/codex-older.json",
				sessionId: "codex-older",
				name: "更早会话",
				firstMessage: "old",
				modified: 3000,
				messageCount: 12,
			},
		]);

		const pi = createFakeEngine("/work/pi-dir", [makeConv("pi-1", { messageCount: 2 })], "pi-1");
		const codex = createFakeEngine("/work/codex-proj", [makeConv("codex-blank", { messageCount: 0 })], "codex-blank");
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["codex", codex],
		]);

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "codex"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex,
		});

		await broker.attachInitial();
		await broker.switchActiveEngine("codex");

		expect(codex.cs.switchConversation).not.toHaveBeenCalled();
		expect(codex.cs.switchSession).toHaveBeenCalledWith("/sessions/codex-last.json", "codex-last");

		broker.dispose();
	});

	it("在新建会话页面切换引擎时，屏蔽 attach 与 setCwd 期间的旧会话快照和 activeId，不先跳旧会话再跳回", async () => {
		const pi = createFakeEngine(
			"/work/pi-dir",
			[makeConv("pi-blank", { messageCount: 0, cwd: "/work/pi-dir" })],
			"pi-blank",
		);
		let agySink: ((msg: ServerMessage) => void) | null = null;
		const agyConvs = [makeConv("agy-old", { messageCount: 5, cwd: "/work/agy-old" })];
		const agyBlank = makeConv("agy-new", { messageCount: 0, cwd: "/work/pi-dir" });
		let agyActiveId = "agy-old";
		const agyCs = {
			cwd: "/work/agy-old",
			setCwd: vi.fn(async (next: string) => {
				agyCs.cwd = next;
				agySink?.({
					type: "snapshot",
					state: { conversationId: "agy-old", cwd: next, messages: [{ role: "user", content: "old" }] },
				} as unknown as ServerMessage);
			}),
			newChat: vi.fn(async () => {
				agyActiveId = "agy-new";
				agySink?.({ type: "conversations", conversations: [...agyConvs, agyBlank], activeId: "agy-new" });
				agySink?.({
					type: "snapshot",
					state: { conversationId: "agy-new", cwd: agyCs.cwd, messages: [] },
				} as unknown as ServerMessage);
				return true;
			}),
			switchConversation: vi.fn(async () => {}),
			switchSession: vi.fn(async () => {}),
			flushSnapshot: vi.fn(() => {
				agySink?.({
					type: "snapshot",
					state: { conversationId: agyActiveId, cwd: agyCs.cwd, messages: [] },
				} as unknown as ServerMessage);
			}),
			pushSettings: vi.fn(),
			models: { listModels: vi.fn(async () => {}) } as any,
			terminals: { listBgServers: vi.fn(async () => {}) } as any,
			pushProjects: vi.fn(async () => {}),
			settings: { pushClaudePermission: vi.fn() },
		};
		const agyService: EngineService = {
			attach: vi.fn(async (_clientId, nextSink) => {
				agySink = nextSink;
				nextSink({ type: "conversations", conversations: agyConvs, activeId: "agy-old" });
				nextSink({
					type: "snapshot",
					state: { conversationId: "agy-old", cwd: "/work/agy-old", messages: [{ role: "user", content: "old" }] },
				} as unknown as ServerMessage);
				return agyCs as unknown as DispatchSession;
			}),
			detach: vi.fn(),
			get: vi.fn(() => agyCs as unknown as DispatchSession),
		} as unknown as EngineService;

		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => (e === "pi" ? pi.service : agyService),
			probeEngine: async () => ({ installed: true }),
			send: (msg) => {
				sent.push(msg);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			onAfterActiveAttach: (_engine, cs) => {
				cs.flushSnapshot(true);
			},
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();
		sent.length = 0;

		await broker.switchActiveEngine("agy-acp", { fromNewChat: true, newChatCwd: "/work/pi-dir" });

		const snapshots = sent.filter((m) => m.type === "snapshot") as Array<{
			type: "snapshot";
			state: { conversationId: string };
		}>;
		const convFrames = sent.filter((m) => m.type === "conversations") as Array<{
			type: "conversations";
			activeId: string;
		}>;

		expect(snapshots.map((s) => s.state.conversationId)).toEqual(["agy-new"]);
		expect(convFrames.some((c) => c.activeId === "agy-old")).toBe(false);
		expect(convFrames.at(-1)?.activeId).toBe("agy-new");

		broker.dispose();
	});
});

describe("MultiEngineBroker 新建会话全局默认引擎绑定", () => {
	it("new_chat 优先切到全局默认引擎，不跟随当前查看的历史会话引擎", async () => {
		const pi = createFakeEngine("/work/pi-dir", [makeConv("pi-1", { messageCount: 2, cwd: "/work/pi-dir" })], "pi-1");
		const agy = createFakeEngine(
			"/work/agy-old",
			[makeConv("agy-1", { messageCount: 3, cwd: "/work/agy-old" })],
			"agy-1",
		);
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy-acp", agy],
		]);
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "agy-acp",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			getDefaultEngine: () => "pi",
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();
		expect(broker.getActiveEngine()).toBe("agy-acp");

		const msg = { type: "new_chat" } as ClientMessage;
		const routed = await broker.routeMessage(msg);

		expect(broker.getActiveEngine()).toBe("pi");
		expect(routed.handled).toBe(false);
		expect(routed.targetCs).toBe(pi.cs);
		expect(routed.targetService).toBe(pi.service);
		expect(agy.cs.newChat).not.toHaveBeenCalled();

		handleSessionLifecycleMessage(msg, routed.targetCs!, () => {});
		await vi.waitFor(() => expect(pi.cs.newChat).toHaveBeenCalledTimes(1));
		expect(agy.cs.newChat).not.toHaveBeenCalled();

		broker.dispose();
	});

	it("open_shared_conversation 从其他引擎强制切回 pi 并下发 ready/模型设置", async () => {
		const pi = createFakeEngine("/work/pi-dir", [makeConv("pi-1", { messageCount: 2 })], "pi-1");
		const agy = createFakeEngine(
			"/work/agy-old",
			[makeConv("agy-1", { messageCount: 3, cwd: "/work/agy-old" })],
			"agy-1",
		);
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy-acp", agy],
		]);
		const sent: ServerMessage[] = [];
		const onEngineChanged = vi.fn();
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "agy-acp",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: (msg) => {
				sent.push(msg);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged,
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();
		expect(broker.getActiveEngine()).toBe("agy-acp");
		sent.length = 0;

		const routed = await broker.routeMessage({
			type: "open_shared_conversation",
			owner: "pi-delegate-1",
			id: "c1",
		} as ClientMessage);

		expect(broker.getActiveEngine()).toBe("pi");
		expect(onEngineChanged).toHaveBeenCalledWith("pi");
		expect(routed.handled).toBe(false);
		expect(routed.targetCs).toBe(pi.cs);
		expect(routed.targetService).toBe(pi.service);
		expect(sent.some((m) => m.type === "ready" && (m as any).engine === "pi")).toBe(true);
		expect(pi.cs.pushSettings).toHaveBeenCalled();
		expect(pi.cs.models.listModels).toHaveBeenCalled();
		expect(agy.cs.switchConversation).not.toHaveBeenCalled();

		broker.dispose();
	});

	it("未设置全局默认引擎（返回 undefined）时，new_chat 兜底沿用当前 activeEngine", async () => {
		const pi = createFakeEngine("/work/pi-dir", [makeConv("pi-1", { messageCount: 2 })], "pi-1");
		const agy = createFakeEngine(
			"/work/agy-old",
			[makeConv("agy-1", { messageCount: 3, cwd: "/work/agy-old" })],
			"agy-1",
		);
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy-acp", agy],
		]);
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "agy-acp",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			getDefaultEngine: () => undefined,
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();

		const msg = { type: "new_chat" } as ClientMessage;
		const routed = await broker.routeMessage(msg);

		expect(broker.getActiveEngine()).toBe("agy-acp");
		expect(routed.handled).toBe(false);
		expect(routed.targetCs).toBe(agy.cs);

		handleSessionLifecycleMessage(msg, routed.targetCs!, () => {});
		await vi.waitFor(() => expect(agy.cs.newChat).toHaveBeenCalledTimes(1));
		expect(pi.cs.newChat).not.toHaveBeenCalled();

		broker.dispose();
	});

	it("空白新会话页 switch_engine(fromNewChat) 触发 onDefaultEngineSelected；历史会话切换不触发", async () => {
		const pi = createFakeEngine(
			"/work/pi-dir",
			[makeConv("pi-blank", { messageCount: 0, cwd: "/work/pi-dir" })],
			"pi-blank",
		);
		const agy = createFakeEngine(
			"/work/agy-old",
			[makeConv("agy-1", { messageCount: 3, cwd: "/work/agy-old" })],
			"agy-1",
		);
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy-acp", agy],
		]);
		const onDefaultEngineSelected = vi.fn();
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			onDefaultEngineSelected,
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();

		let attachGen = 1;
		const routes = createWsEngineRoutes({
			clientId: () => "c1",
			isClosed: () => false,
			broker: () => broker,
			ensureEngine: (e) => engines.get(e)!.service,
			resolveClientEngine: () => broker.getActiveEngine(),
			setClientEngine: () => {},
			send: () => {},
			sendShared: () => {},
			buildReady: () => ({ type: "ready" }) as unknown as ServerMessage,
			nextAttachGen: () => ++attachGen,
			getAttachGen: () => attachGen,
			setAttachDone: () => {},
			drainPending: () => [],
			dispatch: () => {},
			pluginMgr: () => ({ ensureLoaded: vi.fn(async () => []), epoch: 1, panelGroups: () => [] }) as any,
			managed: () => false,
			managedRefusal: () => null,
			broadcastEngineStatuses: () => {},
		} satisfies WsEngineRoutesDeps);

		await routes.handleSwitchEngine({ type: "switch_engine", engine: "agy-acp", fromNewChat: true });
		expect(broker.getActiveEngine()).toBe("agy-acp");
		expect(onDefaultEngineSelected).toHaveBeenCalledTimes(1);
		expect(onDefaultEngineSelected).toHaveBeenCalledWith("agy-acp");

		// 带 handoff 的引擎切换不应改写全局默认引擎
		await routes.handleSwitchEngine({ type: "switch_engine", engine: "pi", handoff: true, fromNewChat: true });
		expect(broker.getActiveEngine()).toBe("pi");
		expect(onDefaultEngineSelected).toHaveBeenCalledTimes(1);

		// 历史会话 switch_conversation 切到 agy-acp 不触发全局默认引擎绑定
		onDefaultEngineSelected.mockClear();
		const routed = await broker.routeMessage({ type: "switch_conversation", id: "agy-1" } as ClientMessage);
		expect(routed.handled).toBe(false);
		expect(broker.getActiveEngine()).toBe("agy-acp");
		expect(onDefaultEngineSelected).not.toHaveBeenCalled();

		broker.dispose();
	});

	it("隐藏 agy 时，后台预挂载保留同组 agy-acp 并将 agy 历史会话委托给 agy-acp 路由", async () => {
		const sessionIndex = new UnifiedSessionIndex();
		sessionIndex.syncEngineSessions("agy", "/work/demo", [
			{
				path: "/sessions/agy-1.json",
				sessionId: "agy-s1",
				name: "AGY 历史",
				firstMessage: "hi",
				modified: 2000,
				messageCount: 2,
			},
		]);
		const pi = createFakeEngine("/work/demo", [makeConv("pi-1", { cwd: "/work/demo" })], "pi-1");
		const agy = createFakeEngine("/work/demo", [], "");
		const agyAcp = createFakeEngine("/work/demo", [], "");
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy", agy],
			["agy-acp", agyAcp],
		]);
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: (msg) => {
				sent.push(msg);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			getHiddenEngines: () => ["agy"],
			sessionIndex,
		});

		await broker.attachInitial();
		// 等待后台预挂载完成（使用 waitFor 避免低核主机固定延时抖动）
		await vi.waitFor(() => expect(agyAcp.service.attach).toHaveBeenCalledTimes(1));
		expect(agy.service.attach).not.toHaveBeenCalled();

		// resolveSessionEngine 将隐藏的 agy 会话委托至 agy-acp
		expect(broker.resolveSessionEngine("/sessions/agy-1.json", "agy-s1")).toBe("agy-acp");

		// switch_session 自动路由到 agy-acp 而非被隐藏的 agy
		const routed = await broker.routeMessage({
			type: "switch_session",
			path: "/sessions/agy-1.json",
			sessionId: "agy-s1",
		} as ClientMessage);
		expect(routed.handled).toBe(false);
		expect(broker.getActiveEngine()).toBe("agy-acp");
		expect(routed.targetCs).toBe(agyAcp.cs);

		broker.dispose();
	});

	it("默认隐藏 agy-acp 时，不将 agy-acp 历史反向委托为 agy，路由与删除保持原引擎", async () => {
		const sessionIndex = new UnifiedSessionIndex();
		sessionIndex.syncEngineSessions("agy-acp", "/work/demo", [
			{
				path: "/sessions/acp-1.json",
				sessionId: "acp-s1",
				name: "ACP 历史",
				firstMessage: "hi",
				modified: 3000,
				messageCount: 2,
			},
		]);
		const pi = createFakeEngine("/work/demo", [makeConv("pi-1", { cwd: "/work/demo" })], "pi-1");
		const agy = createFakeEngine("/work/demo", [], "");
		const agyAcp = createFakeEngine("/work/demo", [], "");
		const engines = new Map<EngineId, ReturnType<typeof createFakeEngine>>([
			["pi", pi],
			["agy", agy],
			["agy-acp", agyAcp],
		]);
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "agy", "agy-acp"],
			ensureEngine: (e) => engines.get(e)!.service,
			probeEngine: async () => ({ installed: true }),
			send: (msg) => {
				sent.push(msg);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			getHiddenEngines: () => ["agy-acp", "agy-quick"],
			sessionIndex,
		});

		await broker.attachInitial();
		await vi.waitFor(() => expect(agy.service.attach).toHaveBeenCalledTimes(1));
		expect(agyAcp.service.attach).not.toHaveBeenCalled();

		// agy-acp 隐藏时不反向委托给 agy
		expect(broker.resolveSessionEngine("/sessions/acp-1.json", "acp-s1")).toBe("agy-acp");
		expect(broker.resolveSessionEngine("/sessions/acp-1.json", "acp-s1", "agy-acp")).toBe("agy-acp");

		// list_sessions 推送的 agy-acp 历史保留 engine="agy-acp"，不被重标为 agy
		await broker.routeMessage({ type: "list_sessions", path: "/work/demo" } as ClientMessage);
		const sessionsFrame = [...sent]
			.reverse()
			.find((m): m is Extract<ServerMessage, { type: "sessions" }> => m.type === "sessions");
		expect(sessionsFrame?.sessions.find((s) => s.sessionId === "acp-s1")?.engine).toBe("agy-acp");

		// delete_session 按真实 engine="agy-acp" 命中索引并路由到 agy-acp
		const deleted = await broker.routeMessage({
			type: "delete_session",
			path: "/sessions/acp-1.json",
			engine: "agy-acp",
		} as ClientMessage);
		expect(deleted.handled).toBe(false);
		expect(deleted.targetCs).toBe(agyAcp.cs);
		expect(sessionIndex.listSessions("/work/demo").sessions.some((s) => s.sessionId === "acp-s1")).toBe(false);

		broker.dispose();
	});
});
