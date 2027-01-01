import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { bootstrapUnifiedSessionIndex } from "../../server/unified-sessions-bootstrap.js";
import { GlobalRunningRegistry } from "../../server/domains/running-registry.js";
import { buildEngineHandoffPrompt } from "../../server/engine-handoff.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { ConversationSummary, EngineId, ServerMessage } from "../../server/protocol.js";

describe("UnifiedSessionIndex", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-unified-idx-"));
	});

	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {}
	});

	it("persists cross-engine sessions, resolves owners, and supports unified rename/pin/delete", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/a", [
			{
				path: "/pi/1.jsonl",
				sessionId: "pi-1",
				cwd: "/proj/a",
				firstMessage: "hi pi",
				modified: 100,
				messageCount: 2,
				pinned: false,
			},
		]);
		idx.syncEngineSessions("claude", "/proj/a", [
			{
				path: "cl-1",
				sessionId: "cl-1",
				cwd: "/proj/a",
				firstMessage: "hi claude",
				modified: 200,
				messageCount: 4,
				pinned: true,
			},
		]);
		idx.syncEngineSessions("dsh", "/proj/b", [
			{
				path: "/dsh/1/session.jsonl",
				sessionId: "dsh-1",
				cwd: "/proj/b",
				firstMessage: "hi dsh",
				modified: 300,
				messageCount: 3,
			},
		]);

		const listA = idx.listSessions("/proj/a");
		expect(listA.sessions.map((s) => s.sessionId)).toEqual(["cl-1", "pi-1"]);
		expect(idx.resolveEngine("cl-1")).toBe("claude");
		expect(idx.resolveEngine("/pi/1.jsonl")).toBe("pi");
		expect(idx.getKnownEnginesForProject("/proj/a").sort()).toEqual(["claude", "pi"]);

		expect(idx.renameSession("cl-1", "Renamed Claude", "claude")).toBe(true);
		expect(idx.pinSession("/pi/1.jsonl", true, "pi")).toBe(true);
		await idx.flush();

		// 重载验证持久化
		const reloaded = new UnifiedSessionIndex(dir);
		const reloadedA = reloaded.listSessions("/proj/a");
		expect(reloadedA.sessions.find((s) => s.sessionId === "cl-1")?.name).toBe("Renamed Claude");
		expect(reloadedA.sessions.find((s) => s.sessionId === "pi-1")?.pinned).toBe(true);

		// 批量清理项目 /proj/a（保留 /proj/b）
		const removed = reloaded.removeProjectSessions("/proj/a");
		expect(removed.removed).toBe(2);
		expect(reloaded.listSessions("/proj/a").sessions).toEqual([]);
		expect(reloaded.listSessions("/proj/b").sessions).toHaveLength(1);
	});

	it("routes delete_session / rename_session via UnifiedSessionIndex even before background attach", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("claude", "/work", [
			{
				path: "cl-remote-1",
				sessionId: "cl-remote-1",
				cwd: "/work",
				firstMessage: "hi",
				modified: 123,
				messageCount: 1,
			},
		]);

		const makeSvc = () => {
			const cs = {
				cwd: "/work",
				deleteSession: vi.fn().mockResolvedValue(undefined),
				renameSession: vi.fn().mockResolvedValue(undefined),
				deleteProjectSessions: vi.fn().mockResolvedValue(undefined),
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc();
		const claude = makeSvc();
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});

		const routedRename = await broker.routeMessage({ type: "rename_session", path: "cl-remote-1", name: "New Title" });
		expect(routedRename.targetCs).toBe(claude.cs);
		expect(idx.listSessions("/work").sessions[0]?.name).toBe("New Title");

		const routedDelete = await broker.routeMessage({ type: "delete_session", path: "cl-remote-1" });
		expect(routedDelete.targetCs).toBe(claude.cs);
		expect(idx.listSessions("/work").sessions).toEqual([]);
	});

	it("aggregates cross-engine search_sessions and fast-serves list_sessions from UnifiedSessionIndex", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/x", [
			{
				path: "/pi/x1.jsonl",
				sessionId: "x1",
				cwd: "/proj/x",
				displayName: "Deploy Pipeline",
				firstMessage: "setup deploy",
				modified: 100,
				messageCount: 3,
			},
		]);
		idx.syncEngineSessions("dsh", "/proj/y", [
			{
				path: "/dsh/y1/session.jsonl",
				sessionId: "y1",
				cwd: "/proj/y",
				displayName: "Deploy Notes",
				firstMessage: "dsh deploy",
				modified: 200,
				messageCount: 2,
			},
		]);

		expect(
			idx
				.getKnownProjects()
				.map((p) => p.path)
				.sort(),
		).toEqual(["/proj/x", "/proj/y"]);
		expect(idx.searchSessions("deploy").map((r) => r.sessionId)).toEqual(["y1", "x1"]);

		const makeSvc = (engine: EngineId) => {
			let sink: ((m: ServerMessage) => void) | undefined;
			const cs = {
				cwd: "/proj/x",
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
				searchSessions: vi.fn(async (_q: string, reqId: number) => {
					sink?.({
						type: "session_search_results",
						reqId,
						query: "deploy",
						ok: true,
						results:
							engine === "pi"
								? [
										{
											path: "/pi/x1.jsonl",
											sessionId: "x1",
											cwd: "/proj/x",
											firstMessage: "setup deploy",
											modified: 100,
											messageCount: 3,
											anchors: [{ role: "user", timestamp: 100 }],
										},
									]
								: [
										{
											path: "cl-x2",
											sessionId: "cl-x2",
											cwd: "/proj/x",
											firstMessage: "claude deploy",
											modified: 300,
											messageCount: 5,
											anchors: [{ role: "assistant", timestamp: 300 }],
										},
									],
					});
				}),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async (_cid: string, send: (m: ServerMessage) => void) => {
					sink = send;
					return cs;
				}),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc("pi");
		const claude = makeSvc("claude");
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: (m) => void sent.push(m),
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});

		await broker.attachInitial();
		await vi.waitFor(() => expect(claude.service.attach).toHaveBeenCalled());

		await broker.routeMessage({ type: "list_sessions", path: "/proj/x" });
		expect(sent).toContainEqual(
			expect.objectContaining({
				type: "sessions",
				cwd: "/proj/x",
				sessions: expect.arrayContaining([expect.objectContaining({ sessionId: "x1", engine: "pi" })]),
			}),
		);

		await broker.routeMessage({ type: "search_sessions", reqId: 7, query: "deploy" });
		const searchFrame = sent.find(
			(m): m is Extract<ServerMessage, { type: "session_search_results" }> =>
				m.type === "session_search_results" && m.reqId === 7,
		);
		expect(searchFrame).toBeDefined();
		expect(searchFrame!.results.map((r) => r.sessionId)).toEqual(["cl-x2", "y1", "x1"]);
		expect(searchFrame!.results.find((r) => r.sessionId === "x1")?.anchors).toHaveLength(1);
	});

	it("bootstraps existing universal & dsh histories asynchronously without overwriting live entries", async () => {
		const dataDir = join(dir, "data");
		const uDir = join(dataDir, "universal-sessions", "claude", "hash1");
		const dshDir = join(dataDir, "dsh-sessions", "dsh-old-1");
		mkdirSync(uDir, { recursive: true });
		mkdirSync(dshDir, { recursive: true });

		writeFileSync(
			join(uDir, "cl-old-1.json"),
			JSON.stringify({
				id: "cl-old-1",
				engine: "claude",
				cwd: "/legacy/proj",
				title: "Legacy Claude",
				createdAt: 100,
				updatedAt: 200,
				messages: [{ role: "user", content: [{ type: "text", text: "legacy question" }] }],
			}),
		);
		writeFileSync(join(dshDir, "session.jsonl"), JSON.stringify({ cwd: "/legacy/proj", title: "Legacy DSH" }) + "\n");

		const idx = new UnifiedSessionIndex(dataDir);
		await bootstrapUnifiedSessionIndex(idx, { dataDir });

		const listed = idx.listSessions("/legacy/proj").sessions;
		expect(listed.map((s) => s.sessionId).sort()).toEqual(["cl-old-1", "dsh-old-1"]);
		expect(idx.resolveEngine("cl-old-1")).toBe("claude");
	});

	it("builds cross-engine handoff context and injects it once into the next prompt", async () => {
		const handoffText = buildEngineHandoffPrompt(
			[
				{ id: "1", role: "user", content: [{ type: "text", text: "Help me refactor auth" }], timestamp: 1 },
				{ id: "2", role: "assistant", content: [{ type: "text", text: "Sure, let's check token.ts" }], timestamp: 2 },
			],
			"pi",
		);
		expect(handoffText).toContain("[Cross-engine handoff from pi]");
		expect(handoffText).toContain("Help me refactor auth");

		const makeSvc = (engine: EngineId) => {
			const cs = {
				cwd: "/proj/handoff",
				activeConversationId: () => `${engine}-c1`,
				getMessagesOfConversation: () =>
					engine === "pi"
						? [{ id: "1", role: "user", content: [{ type: "text", text: "Context from Pi" }], timestamp: 1 }]
						: [],
				setCwd: vi.fn().mockResolvedValue(undefined),
				newChat: vi.fn().mockResolvedValue(true),
				setEngineActive: vi.fn(),
				pushSettings: vi.fn(),
				models: { listModels: vi.fn().mockResolvedValue(undefined) },
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc("pi");
		const claude = makeSvc("claude");
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: (m) => void sent.push(m),
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
		});

		await broker.attachInitial();
		await broker.switchActiveEngine("claude", { handoff: true });
		expect(claude.cs.newChat).toHaveBeenCalled();

		const firstPrompt = await broker.routeMessage({ type: "prompt", text: "Continue here" });
		expect(firstPrompt.rewrittenMsg).toBeDefined();
		expect((firstPrompt.rewrittenMsg as { text: string }).text).toContain("Context from Pi");
		expect((firstPrompt.rewrittenMsg as { text: string }).text).toContain("Continue here");

		// 第二次 prompt 不再重复注入
		const secondPrompt = await broker.routeMessage({ type: "prompt", text: "Next question" });
		expect(secondPrompt.rewrittenMsg).toBeUndefined();
	});

	it("tracks unread state independently in UnifiedSessionIndex and supports force stop-and-delete", async () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/u", [
			{
				path: "/pi/u1.jsonl",
				sessionId: "u1",
				cwd: "/proj/u",
				firstMessage: "bg task",
				modified: 100,
				messageCount: 2,
			},
		]);

		// 后台会话运行 -> 结束，自动标未读
		idx.syncEngineConversations(
			"pi",
			[
				{ id: "c-active", title: "Active", cwd: "/proj/u", messageCount: 1, isStreaming: false, isSubagent: false },
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 2,
					isStreaming: true,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-active",
		);
		expect(idx.listSessions("/proj/u").sessions[0]?.unread).toBeUndefined();

		idx.syncEngineConversations(
			"pi",
			[
				{ id: "c-active", title: "Active", cwd: "/proj/u", messageCount: 1, isStreaming: false, isSubagent: false },
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 3,
					isStreaming: false,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-active",
		);
		expect(idx.listSessions("/proj/u").sessions[0]?.unread).toBe(true);

		// 激活该会话后，自动清除未读
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 3,
					isStreaming: false,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-bg",
		);
		expect(idx.listSessions("/proj/u").sessions[0]?.unread).toBeUndefined();

		// 若再次在运行中，force: true 会先 dismissConversation(id, true, true) 再 deleteSession
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-bg",
					title: "BG",
					cwd: "/proj/u",
					messageCount: 3,
					isStreaming: true,
					isSubagent: false,
					sessionFile: "/pi/u1.jsonl",
					sessionId: "u1",
				},
			],
			"c-active",
		);

		const piCs = {
			cwd: "/proj/u",
			dismissConversation: vi.fn().mockResolvedValue(undefined),
			deleteSession: vi.fn().mockResolvedValue(undefined),
		} as unknown as DispatchSession;
		const piSvc = {
			attach: vi.fn(async () => piCs),
			detach: vi.fn(),
		} as unknown as EngineService;

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi"],
			ensureEngine: () => piSvc,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});
		await broker.attachInitial();

		await broker.routeMessage({ type: "delete_session", path: "/pi/u1.jsonl", force: true });
		expect(piCs.dismissConversation).toHaveBeenCalledWith("c-bg", true, true);
		expect(piCs.deleteSession).toHaveBeenCalledWith("/pi/u1.jsonl");
		expect(idx.listSessions("/proj/u").sessions).toEqual([]);
	});

	it("skips hidden engines during background pre-mount", async () => {
		const makeSvc = () => {
			const cs = {
				cwd: "/work",
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async () => cs),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc();
		const claude = makeSvc();
		const agyQuick = makeSvc();
		const probeEngine = vi.fn(async () => ({ installed: true }));

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude", "agy-quick"],
			ensureEngine: (e) => (e === "claude" ? claude.service : e === "agy-quick" ? agyQuick.service : pi.service),
			probeEngine,
			getHiddenEngines: () => ["agy-quick"],
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
		});

		await broker.attachInitial();
		await (broker as unknown as { bgMountPromise: Promise<void> | null }).bgMountPromise;

		expect(pi.service.attach).toHaveBeenCalledTimes(1);
		expect(claude.service.attach).toHaveBeenCalledTimes(1);
		expect(agyQuick.service.attach).not.toHaveBeenCalled();
		expect(probeEngine).toHaveBeenCalledWith("claude");
		expect(probeEngine).not.toHaveBeenCalledWith("agy-quick");
	});

	it("mounts agy-acp in background when agy is hidden and active engine is agy-quick", async () => {
		const makeSvc = () => ({
			service: {
				attach: vi.fn(async () => ({
					cwd: "/work",
					refreshSessions: vi.fn().mockResolvedValue(undefined),
					pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
					pushProjects: vi.fn().mockResolvedValue(undefined),
				})),
				detach: vi.fn(),
			} as unknown as EngineService,
		});
		const agy = makeSvc();
		const agyAcp = makeSvc();
		const agyQuick = makeSvc();
		const probeEngine = vi.fn(async () => ({ installed: true }));

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "agy-quick",
			allEngines: ["agy", "agy-acp", "agy-quick"],
			ensureEngine: (e) => (e === "agy" ? agy.service : e === "agy-acp" ? agyAcp.service : agyQuick.service),
			probeEngine,
			getHiddenEngines: () => ["agy"],
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
		});

		await broker.attachInitial();
		await (broker as unknown as { bgMountPromise: Promise<void> | null }).bgMountPromise;

		expect(agyQuick.service.attach).toHaveBeenCalledTimes(1);
		expect(agyAcp.service.attach).toHaveBeenCalledTimes(1);
		expect(agy.service.attach).not.toHaveBeenCalled();
		expect(probeEngine).toHaveBeenCalledWith("agy-acp");
		expect(probeEngine).not.toHaveBeenCalledWith("agy");
	});

	it("delegates agy sessions to agy-acp when agy is hidden and active engine is agy-quick", async () => {
		const idx = new UnifiedSessionIndex();
		idx.syncEngineSessions("agy", "/work", [
			{
				path: "agy-1",
				sessionId: "agy-1",
				modified: 100,
				messageCount: 2,
				firstMessage: "OpenSpec Skill",
			},
		]);
		const sent: ServerMessage[] = [];
		const makeSvc = () => ({
			service: {
				attach: vi.fn(async () => ({
					cwd: "/work",
					refreshSessions: vi.fn().mockResolvedValue(undefined),
					pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
					pushProjects: vi.fn().mockResolvedValue(undefined),
				})),
				detach: vi.fn(),
			} as unknown as EngineService,
		});
		const agy = makeSvc();
		const agyAcp = makeSvc();
		const agyQuick = makeSvc();

		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "agy-quick",
			allEngines: ["agy", "agy-acp", "agy-quick"],
			ensureEngine: (e) => (e === "agy" ? agy.service : e === "agy-acp" ? agyAcp.service : agyQuick.service),
			probeEngine: async () => ({ installed: true }),
			getHiddenEngines: () => ["agy"],
			sessionIndex: idx,
			send: (m) => {
				sent.push(m);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
		});

		await broker.attachInitial();
		await broker.routeMessage({ type: "list_sessions", path: "/work" });

		const sessionsMsg = sent.find((m) => m.type === "sessions") as
			Extract<ServerMessage, { type: "sessions" }> | undefined;
		expect(sessionsMsg).toBeDefined();
		expect(sessionsMsg!.sessions.map((s) => ({ id: s.sessionId, engine: s.engine }))).toEqual([
			{ id: "agy-1", engine: "agy-acp" },
		]);
		expect(broker.resolveSessionEngine("agy-1", "agy-1")).toBe("agy-acp");
	});

	it("marks the target engine active conversation as read when switching engines", async () => {
		const idx = new UnifiedSessionIndex();
		const unreadHistory: string[][] = [];
		idx.setUnreadBroadcaster((keys) => unreadHistory.push(keys));
		idx.syncEngineSessions("claude", "/work", [
			{
				path: "/claude/s1.jsonl",
				sessionId: "s1",
				modified: 100,
				messageCount: 2,
				firstMessage: "hi",
			},
		]);

		let claudeSink: ((msg: ServerMessage) => void) | null = null;
		const makeSvc = (isClaude = false) => {
			const cs = {
				cwd: "/work",
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async (_cid: string, sink: (msg: ServerMessage) => void) => {
					if (isClaude) claudeSink = sink;
					return cs;
				}),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const pi = makeSvc(false);
		const claude = makeSvc(true);
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "pi",
			allEngines: ["pi", "claude"],
			ensureEngine: (e) => (e === "claude" ? claude.service : pi.service),
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});

		await broker.attachInitial();
		await (broker as unknown as { bgMountPromise: Promise<void> | null }).bgMountPromise;

		claudeSink!({
			type: "conversations",
			activeId: "c-claude",
			conversations: [
				{
					id: "c-claude",
					title: "Claude",
					cwd: "/work",
					messageCount: 1,
					isStreaming: true,
					isSubagent: false,
					sessionFile: "/claude/s1.jsonl",
					sessionId: "s1",
				},
			],
		});
		claudeSink!({
			type: "conversations",
			activeId: "c-claude",
			conversations: [
				{
					id: "c-claude",
					title: "Claude",
					cwd: "/work",
					messageCount: 2,
					isStreaming: false,
					isSubagent: false,
					sessionFile: "/claude/s1.jsonl",
					sessionId: "s1",
				},
			],
		});
		expect(idx.listUnreadKeys()).toEqual(["/claude/s1.jsonl", "s1"]);

		await broker.switchActiveEngine("claude");
		expect(idx.listUnreadKeys()).toEqual([]);
		expect(unreadHistory.at(-1)).toEqual([]);
	});

	it("persists pending unread when conversation finishes before syncEngineSessions and migrates on sync", async () => {
		const idx = new UnifiedSessionIndex(dir);
		const broadcasts: string[][] = [];
		idx.setUnreadBroadcaster((keys) => broadcasts.push(keys));

		// 先收到 conversations（尚未同步 sessions 历史条目，如新会话或先推 conversations 后推 sessions）
		idx.syncEngineConversations(
			"agy-acp",
			[
				{
					id: "c-active",
					title: "Active",
					cwd: "/work",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "uconv-active",
				},
				{
					id: "uconv-bg-1",
					title: "BG",
					cwd: "/work",
					messageCount: 1,
					isStreaming: true,
					isSubagent: false,
					sessionId: "uconv-bg-1",
				},
			],
			"c-active",
			true,
			"client-1",
		);
		idx.syncEngineConversations(
			"agy-acp",
			[
				{
					id: "c-active",
					title: "Active",
					cwd: "/work",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "uconv-active",
				},
				{
					id: "uconv-bg-1",
					title: "BG",
					cwd: "/work",
					messageCount: 2,
					isStreaming: false,
					isSubagent: false,
					sessionId: "uconv-bg-1",
				},
			],
			"c-active",
			true,
			"client-1",
		);

		expect(idx.listUnreadKeys()).toContain("uconv-bg-1");
		expect(broadcasts.at(-1)).toContain("uconv-bg-1");

		// 持久化重载后（模拟刷新/重启）仍保留未读
		await idx.flush();
		const reloaded = new UnifiedSessionIndex(dir);
		expect(reloaded.listUnreadKeys()).toContain("uconv-bg-1");

		// 后续 sessions 历史入库后自动迁移到 entry.unread
		reloaded.syncEngineSessions("agy-acp", "/work", [
			{
				path: "uconv-bg-1",
				sessionId: "uconv-bg-1",
				cwd: "/work",
				firstMessage: "bg task",
				modified: 500,
				messageCount: 2,
			},
		]);
		expect(reloaded.listSessions("/work").sessions[0]?.unread).toBe(true);
		expect(reloaded.listUnreadKeys()).toEqual(["uconv-bg-1"]);

		// 通过非路径 sessionId 清除已读也能准确命中
		expect(reloaded.markUnreadKeys(["uconv-bg-1"], false)).toBe(true);
		expect(reloaded.listUnreadKeys()).toEqual([]);
	});

	it("marks cross-directory streaming task unread when it disappears on finish without multi-client interference", () => {
		const idx = new UnifiedSessionIndex();

		// client-1 正在看 /proj/a，同时后台 /proj/b 的 externalRunning 正在流式运行
		idx.syncEngineConversations(
			"claude",
			[
				{
					id: "conv-a",
					title: "A",
					cwd: "/proj/a",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "conv-a",
				},
				{
					id: "conv-b",
					title: "B",
					cwd: "/proj/b",
					messageCount: 1,
					isStreaming: true,
					isSubagent: false,
					sessionId: "conv-b",
				},
			],
			"conv-a",
			true,
			"client-1",
		);

		// client-2 查看另一个项目 /proj/c，不应误把 client-1 的运行中任务标为未读
		idx.syncEngineConversations(
			"claude",
			[
				{
					id: "conv-c",
					title: "C",
					cwd: "/proj/c",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "conv-c",
				},
			],
			"conv-c",
			true,
			"client-2",
		);
		expect(idx.listUnreadKeys()).toEqual([]);

		// client-1 的后台任务 conv-b 跑完后直接从 conversations 列表中消失 → 标为未读
		idx.syncEngineConversations(
			"claude",
			[
				{
					id: "conv-a",
					title: "A",
					cwd: "/proj/a",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "conv-a",
				},
			],
			"conv-a",
			true,
			"client-1",
		);
		expect(idx.listUnreadKeys()).toContain("conv-b");

		// 删除该会话时同步清除 pendingUnread
		expect(idx.removeSession("conv-b", "claude")).toBe(true);
		expect(idx.listUnreadKeys()).toEqual([]);
	});

	it("clears previous unread when a background conversation starts streaming again", () => {
		const idx = new UnifiedSessionIndex();
		idx.syncEngineSessions("pi", "/work", [
			{
				path: "/pi/bg.jsonl",
				sessionId: "sid-bg",
				cwd: "/work",
				firstMessage: "bg",
				modified: 100,
				messageCount: 2,
			},
		]);
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-active",
					title: "Active",
					cwd: "/work",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "sid-act",
				},
				{
					id: "c-bg",
					title: "BG",
					cwd: "/work",
					messageCount: 2,
					isStreaming: true,
					isSubagent: false,
					sessionId: "sid-bg",
					sessionFile: "/pi/bg.jsonl",
				},
			],
			"c-active",
			true,
			"client-1",
		);
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-active",
					title: "Active",
					cwd: "/work",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "sid-act",
				},
				{
					id: "c-bg",
					title: "BG",
					cwd: "/work",
					messageCount: 3,
					isStreaming: false,
					isSubagent: false,
					sessionId: "sid-bg",
					sessionFile: "/pi/bg.jsonl",
				},
			],
			"c-active",
			true,
			"client-1",
		);
		expect(idx.listUnreadKeys()).toEqual(["/pi/bg.jsonl", "sid-bg"]);

		// 再次开始流式运行时清除旧未读
		idx.syncEngineConversations(
			"pi",
			[
				{
					id: "c-active",
					title: "Active",
					cwd: "/work",
					messageCount: 1,
					isStreaming: false,
					isSubagent: false,
					sessionId: "sid-act",
				},
				{
					id: "c-bg",
					title: "BG",
					cwd: "/work",
					messageCount: 4,
					isStreaming: true,
					isSubagent: false,
					sessionId: "sid-bg",
					sessionFile: "/pi/bg.jsonl",
				},
			],
			"c-active",
			true,
			"client-1",
		);
		expect(idx.listUnreadKeys()).toEqual([]);
	});

	it("attachRunningRegistry：显式 finished 只在无人查看时标未读，退订后不再响应", () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/proj/r", [
			{
				path: "/pi/r1.jsonl",
				sessionId: "r1",
				cwd: "/proj/r",
				firstMessage: "run",
				modified: 100,
				messageCount: 2,
			},
		]);
		const registry = new GlobalRunningRegistry();
		const off = idx.attachRunningRegistry(registry);

		const running: ConversationSummary = {
			id: "c1",
			title: "R",
			cwd: "/proj/r",
			messageCount: 1,
			isStreaming: true,
			isSubagent: false,
			sessionFile: "/pi/r1.jsonl",
			sessionId: "r1",
		};
		const stopped: ConversationSummary = { ...running, messageCount: 2, isStreaming: false };

		// 无人查看：显式 finished 直接标未读（不依赖 conversations 帧顺序）
		registry.reportClientEngine("client-a", "pi", [running]);
		registry.reportClientEngine("client-a", "pi", [stopped]);
		expect(idx.listUnreadKeys()).toEqual(["/pi/r1.jsonl", "r1"]);

		// 任一客户端正在查看该会话：finished 不标未读
		idx.markUnreadKeys(["/pi/r1.jsonl"], false);
		expect(idx.listUnreadKeys()).toEqual([]);
		idx.syncEngineConversations("pi", [stopped], "c1", true, "client-view");
		registry.reportClientEngine("client-a", "pi", [running]);
		registry.reportClientEngine("client-a", "pi", [stopped]);
		expect(idx.listUnreadKeys()).toEqual([]);

		// 退订后不再消费显式事件
		off();
		registry.reportClientEngine("client-a", "pi", [running]);
		registry.reportClientEngine("client-a", "pi", [stopped]);
		expect(idx.listUnreadKeys()).toEqual([]);
	});

	it("attachRunningRegistry：显式 finished 早于 sessions 入库时先挂起 pendingUnread，随后自动迁移", async () => {
		const idx = new UnifiedSessionIndex(dir);
		const registry = new GlobalRunningRegistry();
		idx.attachRunningRegistry(registry);
		const running: ConversationSummary = {
			id: "uconv-bg-1",
			title: "BG",
			cwd: "/work",
			messageCount: 1,
			isStreaming: true,
			isSubagent: false,
			sessionId: "uconv-bg-1",
		};

		registry.reportClientEngine("client-b", "agy-acp", [running]);
		registry.reportClientEngine("client-b", "agy-acp", [{ ...running, messageCount: 2, isStreaming: false }]);
		expect(idx.listUnreadKeys()).toEqual(["uconv-bg-1"]);

		// 会话此时还没落盘到历史条目：未读必须持久化为 pendingUnread
		await idx.flush();
		const reloaded = new UnifiedSessionIndex(dir);
		expect(reloaded.listUnreadKeys()).toEqual(["uconv-bg-1"]);

		// 历史条目入库后自动迁移成正式 unread
		reloaded.syncEngineSessions("agy-acp", "/work", [
			{
				path: "uconv-bg-1",
				sessionId: "uconv-bg-1",
				cwd: "/work",
				firstMessage: "bg task",
				modified: 500,
				messageCount: 2,
			},
		]);
		expect(reloaded.listSessions("/work").sessions[0]?.unread).toBe(true);
		expect(reloaded.listUnreadKeys()).toEqual(["uconv-bg-1"]);
	});

	it("attachRunningRegistry：显式 started 清除已有未读，且挂接后 conversations 帧不再反推未读", () => {
		const idx = new UnifiedSessionIndex(dir);
		idx.syncEngineSessions("pi", "/work", [
			{
				path: "/pi/bg.jsonl",
				sessionId: "sid-bg",
				cwd: "/work",
				firstMessage: "bg",
				modified: 100,
				messageCount: 2,
			},
		]);
		const registry = new GlobalRunningRegistry();
		idx.attachRunningRegistry(registry);
		const running: ConversationSummary = {
			id: "c-bg",
			title: "BG",
			cwd: "/work",
			messageCount: 2,
			isStreaming: true,
			isSubagent: false,
			sessionFile: "/pi/bg.jsonl",
			sessionId: "sid-bg",
		};
		const stopped: ConversationSummary = { ...running, messageCount: 3, isStreaming: false };

		registry.reportClientEngine("client-1", "pi", [running]);
		registry.reportClientEngine("client-1", "pi", [stopped]);
		expect(idx.listUnreadKeys()).toEqual(["/pi/bg.jsonl", "sid-bg"]);

		// 再次开始运行：显式 started 立即清除上一轮未读
		registry.reportClientEngine("client-1", "pi", [running]);
		expect(idx.listUnreadKeys()).toEqual([]);

		// 挂接注册表后，同样的前后帧对比不再触发任何未读变更（单源，绝不双重触发）
		idx.syncEngineConversations("pi", [running], "c-other", true, "client-1");
		idx.syncEngineConversations("pi", [stopped], "c-other", true, "client-1");
		expect(idx.listUnreadKeys()).toEqual([]);

		// 但显式 finished 依然生效：说明不是把标注能力整体关死
		registry.reportClientEngine("client-1", "pi", [stopped]);
		expect(idx.listUnreadKeys()).toEqual(["/pi/bg.jsonl", "sid-bg"]);
	});

	it("同一原生 agy 会话被多个引擎重复索引时，对外只保留一条且优先活动引擎", () => {
		const idx = new UnifiedSessionIndex(dir);
		// agy / agy-acp / agy-quick 共用同一会话目录，三者都会列出同一份 `agy-*` 原生会话
		const native = {
			path: "agy-dup-1",
			sessionId: "agy-dup-1",
			cwd: "/proj/native",
			firstMessage: "native agy",
			modified: 100,
			messageCount: 578,
		};
		idx.syncEngineSessions("agy", "/proj/native", [native]);
		idx.syncEngineSessions("agy-acp", "/proj/native", [native]);
		idx.syncEngineSessions("agy-quick", "/proj/native", [native]);

		// 不传活动引擎：保持旧行为（各引擎条目原样返回，由调用方自行决定）
		expect(idx.listSessions("/proj/native").sessions.map((s) => s.engine)).toEqual(["agy", "agy-acp", "agy-quick"]);

		// 传活动引擎：折叠成一条，且 engine 落在活动引擎上（否则客户端「当前」徽标永远不亮）
		const preferred = idx.listSessions("/proj/native", undefined, "agy-acp");
		expect(preferred.sessions).toHaveLength(1);
		expect(preferred.sessions[0].engine).toBe("agy-acp");

		// 活动引擎自己没有该条目时，保留先入条目，不能把会话弄丢
		const fallback = idx.listSessions("/proj/native", undefined, "pi");
		expect(fallback.sessions).toHaveLength(1);
		expect(fallback.sessions[0].engine).toBe("agy");

		// 不同会话（不同身份）不会被误折叠
		idx.syncEngineSessions("agy-acp", "/proj/native", [
			native,
			{ ...native, path: "agy-dup-2", sessionId: "agy-dup-2" },
		]);
		expect(idx.listSessions("/proj/native", undefined, "agy-acp").sessions).toHaveLength(2);

		// 全局搜索同样按身份折叠，并优先活动引擎（否则同一会话在搜索结果里显示 2~3 次）
		expect(idx.searchSessions("native").map((r) => r.engine)).toEqual(["agy", "agy-acp", "agy-quick", "agy-acp"]);
		const searched = idx.searchSessions("native", undefined, "agy-acp");
		expect(searched.map((r) => r.sessionId)).toEqual(["agy-dup-1", "agy-dup-2"]);
		expect(searched.map((r) => r.engine)).toEqual(["agy-acp", "agy-acp"]);
	});

	it("全局搜索合并时按会话身份去重，并优先活动引擎的归属", async () => {
		const idx = new UnifiedSessionIndex(dir);
		const native = {
			path: "agy-dup-1",
			sessionId: "agy-dup-1",
			cwd: "/proj/native",
			firstMessage: "native agy",
			modified: 100,
			messageCount: 578,
		};
		// 索引里已经有三个引擎重复写入的同一份原生会话
		idx.syncEngineSessions("agy", "/proj/native", [native]);
		idx.syncEngineSessions("agy-acp", "/proj/native", [native]);
		idx.syncEngineSessions("agy-quick", "/proj/native", [native]);

		let acpSink: ((m: ServerMessage) => void) | undefined;
		let quickSink: ((m: ServerMessage) => void) | undefined;
		const makeSvc = (engine: EngineId, anchors: { role: string; timestamp: number }[]) => {
			const cs = {
				cwd: "/proj/native",
				refreshSessions: vi.fn().mockResolvedValue(undefined),
				pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
				pushProjects: vi.fn().mockResolvedValue(undefined),
				flushSnapshot: vi.fn(),
				searchSessions: vi.fn(async (_q: string, reqId: number) => {
					const sink = engine === "agy-acp" ? acpSink : quickSink;
					sink?.({
						type: "session_search_results",
						reqId,
						query: "native",
						ok: true,
						results: [{ ...native, anchors }],
					});
				}),
			} as unknown as DispatchSession;
			const service = {
				attach: vi.fn(async (_cid: string, send: (m: ServerMessage) => void) => {
					if (engine === "agy-acp") acpSink = send;
					else quickSink = send;
					return cs;
				}),
				detach: vi.fn(),
			} as unknown as EngineService;
			return { cs, service };
		};

		const acp = makeSvc("agy-acp", []);
		const quick = makeSvc("agy-quick", [{ role: "user", timestamp: 100 }]);
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c1",
			initialEngine: "agy-acp",
			allEngines: ["agy-acp", "agy-quick"],
			ensureEngine: (e) => (e === "agy-quick" ? quick.service : acp.service),
			probeEngine: async () => ({ installed: true }),
			send: (m) => void sent.push(m),
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", clientId: "c1", serverVersion: "1.0.0", engine }) as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: idx,
		});

		await broker.attachInitial();
		await vi.waitFor(() => expect(quick.service.attach).toHaveBeenCalled());

		await broker.routeMessage({ type: "search_sessions", reqId: 11, query: "native" });
		const frame = sent.find(
			(m): m is Extract<ServerMessage, { type: "session_search_results" }> =>
				m.type === "session_search_results" && m.reqId === 11,
		);
		expect(frame).toBeDefined();
		// 同一会话只出现一条，归属活动引擎，锚点从兄弟引擎那份合并过来
		expect(frame!.results).toHaveLength(1);
		expect(frame!.results[0].engine).toBe("agy-acp");
		expect(frame!.results[0].anchors).toHaveLength(1);
		expect(broker.resolveSessionEngine("agy-dup-1")).toBe("agy-acp");

		// 兄弟引擎随后同步会话列表也不能把归属改回自己
		quickSink?.({ type: "sessions", cwd: "/proj/native", sessions: [native] } as ServerMessage);
		expect(broker.resolveSessionEngine("agy-dup-1")).toBe("agy-acp");
	});

	it("外部 pi-delegate 回合结束后自动补录索引，并按 cwd 防抖推送给同项目在线前端", async () => {
		vi.useFakeTimers();
		try {
			const idx = new UnifiedSessionIndex();
			const registry = new GlobalRunningRegistry();
			idx.attachRunningRegistry(registry);

			const makePeerBroker = (clientId: string, cwd: string) => {
				const sent: ServerMessage[] = [];
				const cs = {
					cwd,
					refreshSessions: vi.fn().mockResolvedValue(undefined),
					pushSessionsForCwd: vi.fn().mockResolvedValue(undefined),
					pushProjects: vi.fn().mockResolvedValue(undefined),
					flushSnapshot: vi.fn(),
				} as unknown as DispatchSession;
				const service = {
					attach: vi.fn(async () => cs),
					detach: vi.fn(),
				} as unknown as EngineService;
				const broker = new MultiEngineBroker({
					clientId,
					initialEngine: "agy-quick",
					allEngines: ["agy-quick"],
					ensureEngine: () => service,
					probeEngine: async () => ({ installed: true }),
					send: (m) => void sent.push(m),
					sendShared: () => {},
					buildReady: (engine) => ({ type: "ready", clientId, serverVersion: "1.0.0", engine }) as ServerMessage,
					onEngineChanged: () => {},
					sessionIndex: idx,
					runningRegistry: registry,
				});
				return { broker, sent };
			};

			const sameCwdPeer = makePeerBroker("mobile-1", "/proj/lbrain");
			const otherCwdPeer = makePeerBroker("desktop-2", "/proj/other");
			await sameCwdPeer.broker.attachInitial();
			await otherCwdPeer.broker.attachInitial();
			await vi.advanceTimersByTimeAsync(10);
			sameCwdPeer.sent.length = 0;
			otherCwdPeer.sent.length = 0;

			// 模拟两路并发 pi-delegate 短任务：开始流式 -> 先后结束
			const conv1: ConversationSummary = {
				id: "c1",
				title: "任务一",
				cwd: "/proj/lbrain",
				messageCount: 2,
				isStreaming: true,
				isSubagent: false,
				sessionId: "sid-pi-1",
				sessionFile: "/pi/sessions/sid-pi-1.jsonl",
				modified: 1000,
			};
			const conv2: ConversationSummary = {
				id: "c2",
				title: "任务二",
				cwd: "/proj/lbrain",
				messageCount: 2,
				isStreaming: true,
				isSubagent: false,
				sessionId: "sid-pi-2",
				sessionFile: "/pi/sessions/sid-pi-2.jsonl",
				modified: 2000,
			};
			// 临时会话与子代理不应被补录进顶层历史
			const ephemeralConv: ConversationSummary = {
				id: "c3",
				title: "随手问",
				cwd: "/proj/lbrain",
				messageCount: 2,
				isStreaming: true,
				isSubagent: false,
				isEphemeral: true,
				sessionId: "sid-ephemeral",
				sessionFile: "/pi/sessions/sid-ephemeral.jsonl",
				modified: 3000,
			};
			const subagentConv: ConversationSummary = {
				id: "c4",
				title: "子代理",
				cwd: "/proj/lbrain",
				messageCount: 2,
				isStreaming: true,
				isSubagent: true,
				sessionId: "sid-sub",
				sessionFile: "/pi/sessions/sid-sub.jsonl",
				modified: 4000,
			};

			registry.reportClientEngine("pi-delegate-1", "pi", [conv1, ephemeralConv, subagentConv]);
			registry.reportClientEngine("pi-delegate-2", "pi", [conv2]);

			// 两路任务在防抖窗口内先后结束
			registry.reportClientEngine("pi-delegate-1", "pi", [
				{ ...conv1, isStreaming: false },
				{ ...ephemeralConv, isStreaming: false },
				{ ...subagentConv, isStreaming: false },
			]);
			await vi.advanceTimersByTimeAsync(100);
			registry.reportClientEngine("pi-delegate-2", "pi", [{ ...conv2, isStreaming: false }]);

			// 防抖尚未到期，不应提前发 sessions 帧
			expect(sameCwdPeer.sent.filter((m) => m.type === "sessions")).toHaveLength(0);

			// 推进防抖窗口到期：同项目在线端合并收到 1 帧 sessions，含两路正常会话，不含临时/子代理
			await vi.advanceTimersByTimeAsync(360);
			const sessionFrames = sameCwdPeer.sent.filter(
				(m): m is Extract<ServerMessage, { type: "sessions" }> => m.type === "sessions",
			);
			expect(sessionFrames).toHaveLength(1);
			expect(sessionFrames[0].cwd).toBe("/proj/lbrain");
			expect(sessionFrames[0].sessions.map((s) => s.sessionId)).toEqual(["sid-pi-2", "sid-pi-1"]);
			expect(sessionFrames[0].sessions.every((s) => s.engine === "pi")).toBe(true);

			// 其他项目在线端不受打扰
			expect(otherCwdPeer.sent.filter((m) => m.type === "sessions")).toHaveLength(0);

			// dispose 取消尚未触发的防抖定时器
			const conv3: ConversationSummary = {
				id: "c5",
				title: "断开后不推送",
				cwd: "/proj/lbrain",
				messageCount: 2,
				isStreaming: true,
				isSubagent: false,
				sessionId: "sid-pi-3",
				sessionFile: "/pi/sessions/sid-pi-3.jsonl",
				modified: 5000,
			};
			registry.reportClientEngine("pi-delegate-3", "pi", [conv3]);
			registry.reportClientEngine("pi-delegate-3", "pi", [{ ...conv3, isStreaming: false }]);
			sameCwdPeer.broker.dispose();
			otherCwdPeer.broker.dispose();
			await vi.advanceTimersByTimeAsync(400);
			expect(sameCwdPeer.sent.filter((m) => m.type === "sessions")).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
