import { describe, expect, it, vi } from "vitest";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { ConversationSummary, EngineId, ServerMessage } from "../../server/protocol.js";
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
		listModels: ReturnType<typeof vi.fn>;
		pushProjects: ReturnType<typeof vi.fn>;
		pushClaudePermission: ReturnType<typeof vi.fn>;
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
		listModels: vi.fn(async () => {}),
		pushProjects: vi.fn(async () => {}),
		pushClaudePermission: vi.fn(() => {}),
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
			listModels: vi.fn(async () => {}),
			pushProjects: vi.fn(async () => {}),
			pushClaudePermission: vi.fn(),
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
