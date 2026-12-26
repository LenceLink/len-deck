import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import type { ServerMessage } from "../../server/protocol.js";
import { handleSessionLifecycleMessage } from "../../server/dispatch-domain-handlers.js";
import type { DispatchSession } from "../../server/engine-service.js";

describe("universal engine session list identity", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-univ-list-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {}
	});

	it.each(["claude", "codex"])(
		"answers other-project history requests without switching the active %s conversation",
		async (engine) => {
			const cwd = join(dir, "current");
			const archive = join(dir, "archive");
			mkdirSync(cwd);
			mkdirSync(archive);
			const store = new UniversalSessionStore(join(dir, "data"), engine);
			for (let i = 0; i < 25; i++)
				await store.saveConversation(archive, {
					id: `archived-${i}`,
					title: `Archived ${i}`,
					createdAt: i,
					updatedAt: i,
					messages: [],
				});
			const sent: ServerMessage[] = [];
			const session = new UniversalSession({
				clientId: "history",
				cwd,
				dataDir: join(dir, "data"),
				agentDir: join(dir, "agent"),
				engine,
				send: (m) => sent.push(m),
				store,
				driver: new MockAgentDriver(cwd),
			});
			try {
				await session.prompt("current conversation");
				sent.length = 0;
				handleSessionLifecycleMessage(
					{ type: "list_sessions", path: archive, limit: 20 },
					session as unknown as DispatchSession,
				);
				const first = sent.find((m): m is Extract<ServerMessage, { type: "sessions" }> => m.type === "sessions")!;
				expect(first.cwd).toBe(archive);
				expect(first.sessions).toHaveLength(20);
				expect(first.hasMore).toBe(true);
				expect(first.sessions.every((row) => row.cwd === archive && row.sessionId?.startsWith("archived-"))).toBe(true);
				expect(sent.some((m) => m.type === "conversations")).toBe(false);
				expect(session.cwd).toBe(cwd);
				sent.length = 0;
				handleSessionLifecycleMessage(
					{ type: "list_sessions", path: archive, limit: 40 },
					session as unknown as DispatchSession,
				);
				expect(sent).toContainEqual(
					expect.objectContaining({ type: "sessions", cwd: archive, hasMore: false, sessions: expect.any(Array) }),
				);
				await session.pushSessionsForCwd(join(dir, "empty"));
				expect(sent).toContainEqual(
					expect.objectContaining({ type: "sessions", cwd: join(dir, "empty"), sessions: [] }),
				);
			} finally {
				session.dispose();
			}
		},
	);

	it("tags open conversations with their history id and history rows with their project", async () => {
		const cwd = join(dir, "ws");
		mkdirSync(cwd);
		const sent: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "list-client",
			cwd,
			agentDir: join(dir, "agent"),
			send: (m) => sent.push(m),
			store: new UniversalSessionStore(join(dir, "data")),
			driver: new MockAgentDriver(cwd),
		});
		await session.prompt("你好");
		sent.length = 0;
		await session.refreshSessions();

		const convs = sent.find((m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations");
		const sessions = sent.find((m): m is Extract<ServerMessage, { type: "sessions" }> => m.type === "sessions");
		expect(convs && sessions).toBeTruthy();
		expect(sessions!.cwd).toBe(cwd);
		const row = sessions!.sessions[0];
		expect(row.cwd).toBe(cwd);
		const open = convs!.conversations.find((c) => c.id === row.sessionId);
		expect(open?.sessionId).toBe(row.sessionId);
		expect(open?.sessionFile).toBe(row.sessionId);
		session.dispose();
	});

	/**
	 * 跨目录子代理必须连父会话一起下发：只带 isSubagent 不带 parentId 时，
	 * 客户端拿不到父行，只能把它当根行平铺在项目顶部（切目录后就不折叠了）。
	 */
	it("跨目录子代理下发时带上父会话行与 parentId（agy-<uuid> 父 id 也能映射）", async () => {
		const cwd = join(dir, "current");
		const other = join(dir, "other");
		mkdirSync(cwd);
		mkdirSync(other);
		const store = new UniversalSessionStore(join(dir, "data"));
		// 父会话在别的目录里，落盘后靠 driverSessionId 与 agy 的 uuid 对上
		await store.saveConversation(other, {
			id: "uconv-parent",
			title: "父会话",
			createdAt: 1,
			updatedAt: 2,
			messages: [],
			driverSessionId: "uuid-parent",
		});
		await store.saveConversation(other, {
			id: "subconv-child",
			title: "子代理",
			createdAt: 3,
			updatedAt: 4,
			messages: [],
			isSubagent: true,
			subagentType: "research",
			subagentParentId: "agy-uuid-parent",
		});
		const childConv = store.loadConversation(other, "subconv-child")!;
		const sent: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "cross-cwd",
			cwd,
			agentDir: join(dir, "agent"),
			send: (m) => sent.push(m),
			store,
			driver: new MockAgentDriver(cwd),
			// 模拟「同引擎另一个连接在别的目录里跑子代理」
			listPeerStreamingTurns: () => [{ cwd: other, conv: childConv }],
		});
		try {
			await session.refreshSessions();
			const push = sent.find((m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations");
			expect(push).toBeTruthy();
			const parent = push!.conversations.find((c) => c.id === "uconv-parent");
			const child = push!.conversations.find((c) => c.id === "subconv-child");
			expect(parent).toMatchObject({ cwd: other, rowKind: "open", isSubagent: false, sessionFile: "uconv-parent" });
			expect(child).toMatchObject({
				cwd: other,
				isSubagent: true,
				parentId: "uconv-parent",
				sessionFile: "subconv-child",
			});
		} finally {
			session.dispose();
		}
	});

	it("父会话找不到时不单独下发子代理行，避免孤儿根行", async () => {
		const cwd = join(dir, "current");
		const other = join(dir, "other");
		mkdirSync(cwd);
		mkdirSync(other);
		const store = new UniversalSessionStore(join(dir, "data"));
		await store.saveConversation(other, {
			id: "subconv-orphan",
			title: "孤儿",
			createdAt: 1,
			updatedAt: 2,
			messages: [],
			isSubagent: true,
			subagentParentId: "uconv-gone",
		});
		const orphanConv = store.loadConversation(other, "subconv-orphan")!;
		const sent: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "cross-cwd-orphan",
			cwd,
			agentDir: join(dir, "agent"),
			send: (m) => sent.push(m),
			store,
			driver: new MockAgentDriver(cwd),
			listPeerStreamingTurns: () => [{ cwd: other, conv: orphanConv }],
		});
		try {
			await session.refreshSessions();
			const push = sent.find((m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations");
			expect(push!.conversations.some((c) => c.id === "subconv-orphan")).toBe(false);
		} finally {
			session.dispose();
		}
	});

	it("deletes a session in another directory using cwdHint without switching active cwd", async () => {
		const cwd = join(dir, "current");
		const other = join(dir, "other-project");
		mkdirSync(cwd);
		mkdirSync(other);
		const store = new UniversalSessionStore(join(dir, "data"), "agy");
		await store.saveConversation(other, {
			id: "uconv-other-1",
			title: "Other Project Chat",
			createdAt: 1,
			updatedAt: 2,
			messages: [],
		});
		const sent: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId: "cross-cwd-delete",
			cwd,
			dataDir: join(dir, "data"),
			agentDir: join(dir, "agent"),
			engine: "agy",
			send: (m) => sent.push(m),
			store,
			driver: new MockAgentDriver(cwd),
		});
		try {
			await session.prompt("stay in current");
			sent.length = 0;

			// 未传 cwdHint 且 other 不在 recentProjects 时，不误删且提示定位失败
			await session.deleteSession("uconv-other-1");
			expect(store.loadConversation(other, "uconv-other-1")).not.toBeNull();
			expect(sent.some((m) => m.type === "notice")).toBe(true);

			// 传入 cwdHint 时，正确删除 other 目录会话并刷新 other 目录列表，同时保留当前 cwd
			sent.length = 0;
			await session.deleteSession("uconv-other-1", other);
			expect(store.loadConversation(other, "uconv-other-1")).toBeNull();
			expect(session.cwd).toBe(cwd);
			expect(sent).toContainEqual(expect.objectContaining({ type: "sessions", cwd: other, sessions: [] }));
		} finally {
			session.dispose();
		}
	});

	it("同目录观测到对端流式会话时：下发给本端前端标运行态，但 onLocalConversations 不回灌对端运行态", async () => {
		const cwd = join(dir, "shared-cwd");
		mkdirSync(cwd);
		const store = new UniversalSessionStore(join(dir, "data"), "agy");
		await store.saveConversation(cwd, {
			id: "uconv-peer-running",
			title: "Peer Running Chat",
			createdAt: 1,
			updatedAt: 2,
			messages: [],
		});
		const sent: ServerMessage[] = [];
		const reportedLocal: Array<Array<{ id: string; isStreaming?: boolean }>> = [];
		const fakePeer = {} as UniversalSession;
		const session = new UniversalSession({
			clientId: "observer-client",
			cwd,
			dataDir: join(dir, "data"),
			agentDir: join(dir, "agent"),
			engine: "agy",
			send: (m) => sent.push(m),
			store,
			driver: new MockAgentDriver(cwd),
			findStreamingPeer: (_cwd, convId) => (convId === "uconv-peer-running" ? fakePeer : undefined),
			onLocalConversations: (convs) => {
				reportedLocal.push(convs.map((c) => ({ id: c.id, isStreaming: c.isStreaming })));
			},
		});
		try {
			await session.refreshSessions();
			const push = sent.find((m): m is Extract<ServerMessage, { type: "conversations" }> => m.type === "conversations");
			expect(push?.conversations.find((c) => c.id === "uconv-peer-running")?.isStreaming).toBe(true);
			// 上报给 GlobalRunningRegistry 的纯本地列表必须标 isStreaming=false，防止观测端断线后残留鬼影
			const latestReported = reportedLocal.at(-1);
			expect(latestReported?.find((c) => c.id === "uconv-peer-running")?.isStreaming).toBe(false);
		} finally {
			session.dispose();
		}
	});
});
