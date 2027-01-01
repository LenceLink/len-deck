import { describe, expect, it, vi } from "vitest";
import { GlobalRunningRegistry, type RunningSessionEvent } from "../../server/domains/running-registry.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { ConversationSummary, ElsewhereRunning, EngineId, ServerMessage } from "../../server/protocol.js";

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

/** 最小假引擎：attach 时保存 sink 并直报本地会话列表，供测试手动驱动引擎侧变更 */
function createFakeEngine(initialConvs: ConversationSummary[], initialActiveId: string) {
	let sink: ((msg: ServerMessage) => void) | null = null;
	let attachedClientId = "";
	const cs = {
		cwd: "/work/default",
		setCwd: vi.fn(async () => {}),
		newChat: vi.fn(async () => true),
		switchConversation: vi.fn(async () => {}),
		switchSession: vi.fn(async () => {}),
		flushSnapshot: vi.fn(),
		pushSettings: vi.fn(),
		models: { listModels: vi.fn(async () => {}) },
		pushProjects: vi.fn(async () => {}),
		settings: { pushClaudePermission: vi.fn() },
		refreshSessions: vi.fn(async () => {}),
	} as unknown as DispatchSession;
	const service = {
		attach: vi.fn(async (clientId: string, nextSink: (msg: ServerMessage) => void) => {
			attachedClientId = clientId;
			sink = nextSink;
			emitConversations(initialConvs, initialActiveId);
			return cs;
		}),
		detach: vi.fn((_clientId: string, targetSink: (msg: ServerMessage) => void) => {
			if (sink === targetSink) sink = null;
		}),
		get: vi.fn(() => cs),
	} as unknown as EngineService;
	const emitConversations = (
		conversations: ConversationSummary[],
		activeId: string,
		elsewhere?: ElsewhereRunning[],
	): void => {
		if (attachedClientId) {
			service.onEngineConversations?.(attachedClientId, conversations);
		}
		sink?.({ type: "conversations", conversations, activeId, ...(elsewhere ? { elsewhere } : {}) } as ServerMessage);
	};
	const disposeClient = (clientId: string): void => {
		service.onEngineClientDisposed?.(clientId);
	};
	return { service, emitConversations, disposeClient };
}

type FakeEngine = ReturnType<typeof createFakeEngine>;

function createBroker(opts: {
	clientId: string;
	engines: Map<EngineId, FakeEngine>;
	sent: ServerMessage[];
	runningRegistry?: GlobalRunningRegistry;
	sessionIndex?: UnifiedSessionIndex;
	isPiElsewhereEnabled?: () => boolean;
}): MultiEngineBroker {
	if (opts.runningRegistry) {
		for (const [engineId, eng] of opts.engines.entries()) {
			eng.service.onEngineConversations = (cid, conversations) => {
				opts.runningRegistry?.reportClientEngine(
					cid,
					engineId,
					conversations.map((c) => ({ ...c, engine: engineId })),
				);
			};
			eng.service.onEngineClientDisposed = (cid) => {
				opts.runningRegistry?.removeClient(cid, engineId);
			};
		}
	}
	return new MultiEngineBroker({
		clientId: opts.clientId,
		initialEngine: "pi",
		allEngines: Array.from(opts.engines.keys()),
		ensureEngine: (engine) => opts.engines.get(engine)!.service,
		probeEngine: async () => ({ installed: true }),
		send: (msg) => {
			opts.sent.push(msg);
		},
		sendShared: () => {},
		buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
		onEngineChanged: () => {},
		// 禁用后台预挂载：测试手动 attach，避免异步挂载打乱断言时序
		getHiddenEngines: () => ["durable", "dsh", "claude", "codex"],
		runningRegistry: opts.runningRegistry,
		sessionIndex: opts.sessionIndex,
		isPiElsewhereEnabled: opts.isPiElsewhereEnabled,
	});
}

function conversationFrames(sent: ServerMessage[]): ConversationSummary[][] {
	return sent
		.filter((msg): msg is Extract<ServerMessage, { type: "conversations" }> => msg.type === "conversations")
		.map((msg) => msg.conversations);
}

function lastConversationFrame(sent: ServerMessage[]): ConversationSummary[] {
	const frames = conversationFrames(sent);
	return frames[frames.length - 1] ?? [];
}

describe("GlobalRunningRegistry 运行态事件", () => {
	it("流式开始/停流/消失分别产出 started 与 finished，且无变化不重复发事件", () => {
		const registry = new GlobalRunningRegistry();
		const events: RunningSessionEvent[] = [];
		registry.onRunEvent((event) => events.push(event));
		const running = makeConv("c1", {
			isStreaming: true,
			title: "跑起来了",
			cwd: "/work/a",
			sessionFile: "/work/a/sessions/s1.jsonl",
			sessionId: "sid-1",
		});

		registry.reportClientEngine("client-a", "dsh", [running]);
		expect(events.map((e) => e.kind)).toEqual(["started"]);
		expect(events[0]).toMatchObject({ clientId: "client-a", engine: "dsh" });
		expect(events[0].conversation.id).toBe("c1");

		// 同一条仍在列表里但已停流 → finished（带最新摘要，但明确标非流式）
		registry.reportClientEngine("client-a", "dsh", [{ ...running, isStreaming: false, title: "跑完了" }]);
		expect(events.map((e) => e.kind)).toEqual(["started", "finished"]);
		expect(events[1].conversation).toMatchObject({ id: "c1", title: "跑完了", isStreaming: false });

		// 状态未变化：不重复发事件
		registry.reportClientEngine("client-a", "dsh", [{ ...running, isStreaming: false, title: "跑完了" }]);
		expect(events).toHaveLength(2);

		// 重新开始 → started；随后整条从列表消失 → finished（回落上次快照摘要）
		registry.reportClientEngine("client-a", "dsh", [running]);
		registry.reportClientEngine("client-a", "dsh", []);
		expect(events.map((e) => e.kind)).toEqual(["started", "finished", "started", "finished"]);
		expect(events[3].conversation).toMatchObject({
			id: "c1",
			isStreaming: false,
			sessionFile: "/work/a/sessions/s1.jsonl",
		});
	});

	it("摘要关键字段变化只触发 onPeerChange，不产出 started/finished", () => {
		const registry = new GlobalRunningRegistry();
		const runEvents = vi.fn();
		const peerEvents = vi.fn();
		registry.onRunEvent(runEvents);
		registry.onPeerChange(peerEvents);
		const running = makeConv("c1", { isStreaming: true, title: "原标题" });

		registry.reportClientEngine("client-a", "durable", [running]);
		expect(runEvents).toHaveBeenCalledTimes(1);
		expect(peerEvents).toHaveBeenLastCalledWith("client-a", "durable");

		registry.reportClientEngine("client-a", "durable", [{ ...running, title: "改了标题", modified: 2000 }]);
		expect(runEvents).toHaveBeenCalledTimes(1);
		expect(peerEvents).toHaveBeenCalledTimes(2);

		// 完全没变化时不再广播 peer 变更，避免各端高频重绘
		registry.reportClientEngine("client-a", "durable", [{ ...running, title: "改了标题", modified: 2000 }]);
		expect(peerEvents).toHaveBeenCalledTimes(2);
	});

	it("客户端断线只清记录并通知重绘，绝不补发 finished", () => {
		const registry = new GlobalRunningRegistry();
		const runEvents = vi.fn();
		const peerEvents = vi.fn();
		registry.onRunEvent(runEvents);
		registry.onPeerChange(peerEvents);
		registry.reportClientEngine("client-a", "durable", [makeConv("d1", { isStreaming: true })]);
		runEvents.mockClear();
		peerEvents.mockClear();

		registry.removeClient("client-a");
		expect(runEvents).not.toHaveBeenCalled();
		expect(peerEvents).toHaveBeenCalledWith("client-a", "durable");
		expect(registry.listPeerRunning("client-b")).toEqual([]);

		// 未知客户端静默忽略
		registry.removeClient("client-x");
		expect(peerEvents).toHaveBeenCalledTimes(1);
	});

	it("过滤他端注入的 peer:/peerfile:/elsewhere: 条目，避免 A→注册表→B→注册表→A 循环回写", () => {
		const registry = new GlobalRunningRegistry();
		const runEvents = vi.fn();
		registry.onRunEvent(runEvents);

		registry.reportClientEngine("client-a", "pi", [
			makeConv("c1", { isStreaming: true, sessionId: "sid-1" }),
			makeConv("peer:client-b:c1", { isStreaming: true }),
			makeConv("peerfile:/work/b/s1.jsonl", { isStreaming: true }),
			makeConv("elsewhere:b:1", { isStreaming: true }),
			makeConv("c-idle", { isStreaming: false }),
		]);

		expect(runEvents.mock.calls.map((call) => call[0].conversation.id)).toEqual(["c1"]);
		expect(registry.listPeerRunning("client-b").map((c) => c.id)).toEqual(["sid-1"]);
	});
});

describe("GlobalRunningRegistry.listPeerRunning", () => {
	it("按引擎 + 稳定会话键去重，局部 cN 撞车时换成稳定 id", () => {
		const registry = new GlobalRunningRegistry();
		const sharedFile = "/work/shared/sessions/s9.jsonl";
		registry.reportClientEngine("client-a", "pi", [
			makeConv("c1", { isStreaming: true, sessionFile: sharedFile, sessionId: "sid-a", title: "A 端", modified: 3000 }),
		]);
		registry.reportClientEngine("client-b", "durable", [
			makeConv("c1", {
				isStreaming: true,
				sessionFile: sharedFile,
				sessionId: "sid-b",
				title: "B 端同文件",
				modified: 2000,
			}),
			// 同一引擎同一会话文件的重复上报 → 只保留一条
			makeConv("c9", { isStreaming: true, sessionFile: sharedFile, title: "B 端同文件重复", modified: 1000 }),
			makeConv("c2", { isStreaming: true, title: "B 端新会话", modified: 1500 }),
		]);
		registry.reportClientEngine("client-c", "dsh", [
			makeConv("c2", { isStreaming: true, title: "C 端新会话", modified: 1200 }),
		]);

		const peers = registry.listPeerRunning("client-a");
		// client-a 自己被排除；两条 c2 分属不同引擎/客户端，id 必须带上持有方避免撞车
		expect(peers.map((c) => c.id)).toEqual(["sid-b", "peer:client-b:c2", "peer:client-c:c2"]);
		expect(peers[0]).toMatchObject({ engine: "durable", rowKind: "open", isStreaming: true });
		expect(peers[1]).toMatchObject({ engine: "durable", rowKind: "open", isStreaming: true });
		expect(peers[2]).toMatchObject({ engine: "dsh", rowKind: "open", isStreaming: true });
		// 一端的会话文件已被另一端占用时不再重复出行
		expect(peers.filter((c) => c.sessionFile === sharedFile)).toHaveLength(1);

		// uconv-* 自带全局唯一 id，不加客户端前缀
		registry.reportClientEngine("client-d", "dsh", [makeConv("uconv-7", { isStreaming: true })]);
		expect(registry.listPeerRunning("client-a").map((c) => c.id)).toContain("uconv-7");

		// filter 可按引擎裁剪
		expect(registry.listPeerRunning("client-a", (entry) => entry.engine === "dsh").map((c) => c.id)).toEqual([
			"peer:client-c:c2",
			"uconv-7",
		]);
	});
});

describe("MultiEngineBroker 跨客户端运行态接入", () => {
	function setup() {
		const registry = new GlobalRunningRegistry();
		const sentA: ServerMessage[] = [];
		const sentB: ServerMessage[] = [];
		let elsewhereEnabled = false;
		const piA = createFakeEngine([makeConv("a-pi-1", { cwd: "/work/a" })], "a-pi-1");
		const durableA = createFakeEngine([], "");
		const piB = createFakeEngine(
			[makeConv("b-1", { cwd: "/work/b", isStreaming: true, sessionFile: "/work/b/sessions/b-1.jsonl" })],
			"b-1",
		);
		const brokerA = createBroker({
			clientId: "client-a",
			engines: new Map<EngineId, FakeEngine>([
				["pi", piA],
				["durable", durableA],
			]),
			sent: sentA,
			runningRegistry: registry,
			isPiElsewhereEnabled: () => elsewhereEnabled,
		});
		const brokerB = createBroker({
			clientId: "client-b",
			engines: new Map<EngineId, FakeEngine>([["pi", piB]]),
			sent: sentB,
			runningRegistry: registry,
			isPiElsewhereEnabled: () => elsewhereEnabled,
		});
		return {
			registry,
			sentA,
			sentB,
			piA,
			durableA,
			piB,
			brokerA,
			brokerB,
			setElsewhereEnabled: (next: boolean) => {
				elsewhereEnabled = next;
			},
		};
	}

	it("对端 durable 开始/结束流式运行时自动向另一客户端推送合并后的运行中条目", async () => {
		const ctx = setup();
		await ctx.brokerB.attachInitial();
		await ctx.brokerA.ensureAttached("durable");
		ctx.sentB.length = 0;

		const running = makeConv("c1", {
			isStreaming: true,
			title: "A 端 durable 跑着",
			cwd: "/work/a",
			sessionFile: "/work/a/sessions/s1.jsonl",
			sessionId: "a-sid-1",
		});
		ctx.durableA.emitConversations([running], "c1");

		const mergedRunning = lastConversationFrame(ctx.sentB);
		expect(mergedRunning.map((c) => c.id)).toContain("a-sid-1");
		expect(mergedRunning.find((c) => c.id === "a-sid-1")).toMatchObject({
			engine: "durable",
			isStreaming: true,
			rowKind: "open",
			title: "A 端 durable 跑着",
		});

		// 对端停流 → 注册表发 finished → 另一客户端自动撤掉该转圈条目
		ctx.durableA.emitConversations([{ ...running, isStreaming: false }], "c1");
		expect(lastConversationFrame(ctx.sentB).map((c) => c.id)).not.toContain("a-sid-1");

		ctx.brokerA.dispose();
		ctx.brokerB.dispose();
	});

	it("与本地会话或 elsewhere 运行中条目重复时不重复追加", async () => {
		const registry = new GlobalRunningRegistry();
		const sharedFile = "/work/a/sessions/s1.jsonl";
		const durableA = createFakeEngine([], "");
		const brokerA = createBroker({
			clientId: "client-a",
			engines: new Map<EngineId, FakeEngine>([["durable", durableA]]),
			sent: [],
			runningRegistry: registry,
		});
		// B 本地已有一条同会话文件的会话，且 elsewhere 里也有同一文件 → peer 条目必须被覆盖判断吃掉
		const piB = createFakeEngine(
			[makeConv("b-local", { cwd: "/work/a", isStreaming: true, sessionFile: sharedFile })],
			"b-local",
		);
		const sentB: ServerMessage[] = [];
		const brokerB = createBroker({
			clientId: "client-b",
			engines: new Map<EngineId, FakeEngine>([["pi", piB]]),
			sent: sentB,
			runningRegistry: registry,
		});
		await brokerB.attachInitial();
		await brokerA.ensureAttached("durable");
		piB.emitConversations(
			[makeConv("b-local", { cwd: "/work/a", isStreaming: true, sessionFile: sharedFile })],
			"b-local",
			[{ title: "他端 elsewhere", cwd: "/work/a", isStreaming: true, sessionFile: "/work/a/sessions/s2.jsonl" }],
		);
		sentB.length = 0;

		durableA.emitConversations(
			[
				makeConv("c1", { isStreaming: true, cwd: "/work/a", sessionFile: sharedFile, sessionId: "a-sid-1" }),
				makeConv("c2", {
					isStreaming: true,
					cwd: "/work/a",
					sessionFile: "/work/a/sessions/s2.jsonl",
					sessionId: "a-sid-2",
				}),
				makeConv("c3", {
					isStreaming: true,
					cwd: "/work/a",
					sessionFile: "/work/a/sessions/s3.jsonl",
					sessionId: "a-sid-3",
				}),
			],
			"c1",
		);

		const ids = lastConversationFrame(sentB).map((c) => c.id);
		// c1 被本地同文件会话覆盖、c2 被 elsewhere 同文件覆盖，只有 c3 需要补转圈标记
		expect(ids).toEqual(expect.arrayContaining(["b-local", "a-sid-3"]));
		expect(ids).not.toContain("a-sid-1");
		expect(ids).not.toContain("a-sid-2");

		brokerA.dispose();
		brokerB.dispose();
	});

	it("piElsewhereEnabled 开启时跳过 pi 的 peer 条目，durable 仍照常补齐", async () => {
		const ctx = setup();
		await ctx.brokerB.attachInitial();
		await ctx.brokerA.ensureAttached("pi");
		await ctx.brokerA.ensureAttached("durable");
		ctx.sentB.length = 0;

		const piRunning = makeConv("a-pi-run", {
			isStreaming: true,
			cwd: "/work/a",
			sessionFile: "/work/a/sessions/pi-run.jsonl",
			sessionId: "a-pi-sid",
		});
		ctx.piA.emitConversations([piRunning], "a-pi-run");
		expect(lastConversationFrame(ctx.sentB).map((c) => c.id)).toContain("a-pi-sid");

		// 打开独占 elsewhere 模式后，pi 的跨端条目交给 elsewhere 机制，注册表不再补
		ctx.setElsewhereEnabled(true);
		ctx.piA.emitConversations([{ ...piRunning, title: "改了标题" }], "a-pi-run");
		const idsUnderExclusive = lastConversationFrame(ctx.sentB).map((c) => c.id);
		expect(idsUnderExclusive).not.toContain("a-pi-sid");

		const durableRunning = makeConv("c1", {
			isStreaming: true,
			cwd: "/work/a",
			sessionFile: "/work/a/sessions/s1.jsonl",
			sessionId: "a-sid-1",
		});
		ctx.durableA.emitConversations([durableRunning], "c1");
		expect(lastConversationFrame(ctx.sentB).map((c) => c.id)).toContain("a-sid-1");

		ctx.brokerA.dispose();
		ctx.brokerB.dispose();
	});

	it("WS dispose 退订对端推送但保留引擎运行态，引擎会话销毁才清注册表；断线后引擎完结可标服务端未读", async () => {
		const ctx = setup();
		await ctx.brokerB.attachInitial();
		await ctx.brokerA.ensureAttached("durable");
		expect(ctx.registry.listPeerRunning("client-a").map((c) => c.id)).toEqual(["peer:client-b:b-1"]);

		// WS 断线（brokerB.dispose）：退订 onPeerChange，但不清除引擎运行态快照
		ctx.brokerB.dispose();
		expect(ctx.registry.listPeerRunning("client-a").map((c) => c.id)).toEqual(["peer:client-b:b-1"]);

		// 引擎侧真正销毁 client-b 的会话实例时，才清除其运行态快照
		ctx.piB.disposeClient("client-b");
		expect(ctx.registry.listPeerRunning("client-a")).toEqual([]);

		// 已退订：其他客户端继续上报也不会再触发已销毁 broker 的推送
		ctx.sentB.length = 0;
		const before = ctx.sentA.length;
		ctx.durableA.emitConversations([makeConv("c1", { isStreaming: true, cwd: "/work/a", sessionId: "a-sid-1" })], "c1");
		expect(ctx.sentB).toHaveLength(0);
		expect(ctx.sentA.length).toBeGreaterThan(before);

		ctx.brokerA.dispose();
	});

	it("客户端 WS 掉线后引擎继续跑完回合，服务端仍触发 finished 并标记未读", async () => {
		const registry = new GlobalRunningRegistry();
		const sessionIndex = new UnifiedSessionIndex();
		sessionIndex.attachRunningRegistry(registry);

		const durableA = createFakeEngine([], "");
		const piA = createFakeEngine([], "");
		const brokerA = createBroker({
			clientId: "client-a",
			engines: new Map<EngineId, FakeEngine>([
				["pi", piA],
				["durable", durableA],
			]),
			sent: [],
			runningRegistry: registry,
			sessionIndex,
		});
		await brokerA.attachInitial();
		await brokerA.ensureAttached("durable");

		const running = makeConv("c1", {
			isStreaming: true,
			title: "后台继续跑",
			cwd: "/work/a",
			sessionId: "a-sid-offline",
		});
		durableA.emitConversations([running], "c1");
		expect(sessionIndex.listUnreadKeys()).toEqual([]);

		// 客户端 WS 断线：清除 activeKeys，但引擎继续运行
		brokerA.dispose();

		// 引擎在无 WS sink 状态下完成回合，直报 isStreaming: false
		durableA.emitConversations([{ ...running, isStreaming: false }], "c1");
		expect(sessionIndex.listUnreadKeys().length).toBeGreaterThan(0);
	});

	it("本端已打开但空闲的同会话条目被对端运行态就地翻为 isStreaming，且不产生重复行", async () => {
		const registry = new GlobalRunningRegistry();
		const sharedFile = "/work/a/sessions/s1.jsonl";
		const idleB = makeConv("b-idle", {
			cwd: "/work/a",
			isStreaming: false,
			sessionFile: sharedFile,
			sessionId: "a-sid-1",
		});
		const piB = createFakeEngine([idleB], "b-idle");
		const sentB: ServerMessage[] = [];
		const brokerB = createBroker({
			clientId: "client-b",
			engines: new Map<EngineId, FakeEngine>([["pi", piB]]),
			sent: sentB,
			runningRegistry: registry,
		});
		const durableA = createFakeEngine([], "");
		const brokerA = createBroker({
			clientId: "client-a",
			engines: new Map<EngineId, FakeEngine>([["durable", durableA]]),
			sent: [],
			runningRegistry: registry,
		});
		await brokerB.attachInitial();
		await brokerA.ensureAttached("durable");

		// B 端本地这条会话属于 pi 引擎且处于空闲态
		expect(lastConversationFrame(sentB).find((c) => c.sessionId === "a-sid-1")?.isStreaming).toBe(false);

		// A 端 durable 在同一会话文件上开始流式运行
		durableA.emitConversations(
			[
				makeConv("c1", {
					isStreaming: true,
					cwd: "/work/a",
					sessionFile: sharedFile,
					sessionId: "a-sid-1",
					title: "对端跑着",
				}),
			],
			"c1",
		);

		const rows = lastConversationFrame(sentB).filter((c) => c.sessionId === "a-sid-1");
		// 就地翻成运行态：仍只有一条，id / 引擎沿用本端条目
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id: "b-idle", engine: "pi", isStreaming: true });

		// 对端停流后回到本端空闲态，不留粘滞的运行标记
		durableA.emitConversations([], "c1");
		expect(lastConversationFrame(sentB).find((c) => c.sessionId === "a-sid-1")?.isStreaming).toBe(false);

		brokerA.dispose();
		brokerB.dispose();
	});

	it("无 sessionFile 的对端运行条目不误标本端空闲历史会话，并按稳定 id 追加", async () => {
		const registry = new GlobalRunningRegistry();
		// 模拟 universal 会话：双方都没有 sessionFile，只能靠 id / sessionId 匹配
		const idleNew = makeConv("local-new", { cwd: "/work/a", rowKind: "history", modified: 2000 });
		const idleOld = makeConv("local-old", { cwd: "/work/a", rowKind: "history", modified: 1000 });
		const piB = createFakeEngine([idleNew, idleOld], "local-new");
		const sentB: ServerMessage[] = [];
		const brokerB = createBroker({
			clientId: "client-b",
			engines: new Map<EngineId, FakeEngine>([["pi", piB]]),
			sent: sentB,
			runningRegistry: registry,
		});
		const durableA = createFakeEngine([], "");
		const brokerA = createBroker({
			clientId: "client-a",
			engines: new Map<EngineId, FakeEngine>([["durable", durableA]]),
			sent: [],
			runningRegistry: registry,
		});
		await brokerB.attachInitial();
		await brokerA.ensureAttached("durable");

		durableA.emitConversations(
			[
				makeConv("a-run", {
					isStreaming: true,
					cwd: "/work/a",
					sessionId: "a-run-sid",
					title: "对端任务",
				}),
			],
			"a-run",
		);

		const frame = lastConversationFrame(sentB);
		// 本端两条空闲历史会话都不能被误翻成运行中
		expect(frame.find((c) => c.id === "local-old")).toMatchObject({ isStreaming: false, rowKind: "history" });
		expect(frame.find((c) => c.id === "local-new")).toMatchObject({ isStreaming: false, rowKind: "history" });
		// 对端运行条目应按稳定 id 追加展示
		expect(frame.find((c) => c.id === "a-run-sid")).toMatchObject({ isStreaming: true, engine: "durable" });

		brokerA.dispose();
		brokerB.dispose();
	});
});
