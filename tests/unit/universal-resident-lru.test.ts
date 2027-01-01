import { mkdtempSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import { resetUniversalStoreCacheForTests } from "../../server/universal/session-store.js";
import { MAX_RESIDENT_CONVERSATIONS } from "../../server/universal/universal-session.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import { ClientStateStore } from "../../server/client-state.js";

function makeConversation(id: string, cwd: string, updatedAt: number, text: string): UniversalConversation {
	return {
		id,
		engine: "mock",
		title: `会话 ${id}`,
		createdAt: updatedAt - 1000,
		updatedAt,
		cwd,
		messages: [
			{
				id: `u-${id}`,
				role: "user",
				timestamp: updatedAt - 500,
				content: [{ type: "text", text }],
			},
			{
				id: `a-${id}`,
				role: "assistant",
				timestamp: updatedAt,
				content: [{ type: "text", text: `reply:${text}` }],
			},
		],
	};
}

describe("UniversalSession 冷启动单会话按需加载与 LRU 淘汰", () => {
	let root: string;
	let dirA: string;
	let dirB: string;
	let store: UniversalSessionStore;
	let stateStore: ClientStateStore;
	let sessions: UniversalSession[];

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "universal-lru-"));
		dirA = join(root, "proj-a");
		dirB = join(root, "proj-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		store = new UniversalSessionStore(root, "mock");
		stateStore = new ClientStateStore(join(root, "client-state.json"));
		sessions = [];

		const baseTs = 1_700_000_000_000;
		for (let i = 1; i <= 12; i++) {
			const id = `conv-a-${String(i).padStart(2, "0")}`;
			await store.saveConversation(dirA, makeConversation(id, dirA, baseTs + i * 1000, `msg-a-${i}`));
		}
		for (let i = 1; i <= 12; i++) {
			const id = `conv-b-${String(i).padStart(2, "0")}`;
			await store.saveConversation(dirB, makeConversation(id, dirB, baseTs + i * 1000, `msg-b-${i}`));
		}
		await store.flush();
	});

	afterEach(async () => {
		for (const s of sessions) s.dispose();
		resetUniversalStoreCacheForTests();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	function createSession(
		cwd: string,
		opts?: {
			initialConvId?: string;
			driverFactory?: (dir: string) => MockAgentDriver;
		},
	): UniversalSession {
		const factory = opts?.driverFactory ?? ((dir: string) => new MockAgentDriver(dir));
		const s = new UniversalSession({
			clientId: "lru-test",
			cwd,
			dataDir: root,
			agentDir: root,
			engine: "mock",
			store,
			stateStore,
			driver: factory(cwd),
			driverFactory: factory,
			initialConvId: opts?.initialConvId,
			send: () => {},
		});
		sessions.push(s);
		return s;
	}

	it("冷启动仅按需加载最新 1 条会话，不调用全量 listConversations", () => {
		const listFullSpy = vi.spyOn(store, "listConversations");
		const listSummarySpy = vi.spyOn(store, "listConversationSummaries");

		const s = createSession(dirA);
		expect(listFullSpy).not.toHaveBeenCalled();
		expect(listSummarySpy).toHaveBeenCalledWith(dirA);
		expect(s.conversations.size).toBe(1);
		expect(s.activeConversationId()).toBe("conv-a-12");
		expect(s.conversations.get("conv-a-12")?.messages.length).toBe(2);
	});

	it("传入 initialConvId 时直接单文件加载，连摘要列表都不必扫描", () => {
		const listFullSpy = vi.spyOn(store, "listConversations");
		const listSummarySpy = vi.spyOn(store, "listConversationSummaries");

		const s = createSession(dirA, { initialConvId: "conv-a-03" });
		expect(listFullSpy).not.toHaveBeenCalled();
		expect(listSummarySpy).not.toHaveBeenCalled();
		expect(s.conversations.size).toBe(1);
		expect(s.activeConversationId()).toBe("conv-a-03");
	});

	it("setCwd 切到多会话目录时同样仅按需加载最新 1 条会话", async () => {
		const listFullAsyncSpy = vi.spyOn(store, "listConversationsAsync");
		const s = createSession(dirA);
		expect(s.conversations.size).toBe(1);

		await s.setCwd(dirB);
		expect(listFullAsyncSpy).not.toHaveBeenCalled();
		expect(s.conversations.size).toBe(1);
		expect(s.activeConversationId()).toBe("conv-b-12");
	});

	it("连续切换超过上限时按 LRU 淘汰冷会话，再次切回可从磁盘完整重载", async () => {
		const s = createSession(dirA);
		// 从 conv-a-11 依次切到 conv-a-01，总共访问 12 个会话（超过 MAX_RESIDENT_CONVERSATIONS=8）
		for (let i = 11; i >= 1; i--) {
			const id = `conv-a-${String(i).padStart(2, "0")}`;
			await s.switchConversation(id);
			expect(s.conversations.size).toBeLessThanOrEqual(MAX_RESIDENT_CONVERSATIONS);
		}

		expect(s.conversations.size).toBe(MAX_RESIDENT_CONVERSATIONS);
		// 最早访问的 conv-a-12 / conv-a-11 已被淘汰，最近访问的 conv-a-01 仍在内存中
		expect(s.conversations.has("conv-a-12")).toBe(false);
		expect(s.conversations.has("conv-a-01")).toBe(true);

		// 切回已淘汰的 conv-a-12，应能从磁盘完整重新加载
		await s.switchConversation("conv-a-12");
		expect(s.activeConversationId()).toBe("conv-a-12");
		expect(s.conversations.get("conv-a-12")?.messages).toHaveLength(2);
		expect(s.conversations.size).toBe(MAX_RESIDENT_CONVERSATIONS);
	});

	it("后台运行中的会话受保护，超过上限时不会被 LRU 淘汰", async () => {
		const sinks: AgentEventSink[] = [];
		const s = createSession(dirA, {
			driverFactory: (dir) => {
				const drv = new MockAgentDriver(dir);
				drv.sendPrompt = async (_text, _att, sink) => {
					sinks.push(sink);
				};
				return drv;
			},
		});

		const runningId = s.activeConversationId();
		const turnPromise = s.prompt("keep running in bg");
		const start = Date.now();
		while (sinks.length === 0 && Date.now() - start < 2000) {
			await new Promise((r) => setTimeout(r, 5));
		}
		expect(sinks.length).toBe(1);

		// 连续切走超过上限的多个冷会话，runningId 仍在流式运行，不应被 LRU 淘汰
		for (let i = 11; i >= 1; i--) {
			await s.switchConversation(`conv-a-${String(i).padStart(2, "0")}`);
		}
		expect(s.conversations.has(runningId)).toBe(true);
		expect(s.isConvStreamingLocal(runningId)).toBe(true);

		sinks[0].onTurnComplete();
		await turnPromise;
	});

	it("对未常驻内存的冷会话执行置顶与重命名可直接落盘生效", async () => {
		const s = createSession(dirA);
		expect(s.conversations.has("conv-a-02")).toBe(false);

		await s.setConversationPinned("conv-a-02", true);
		await s.renameConversation("conv-a-02", "冷会话新标题");

		const loaded = store.loadConversation(dirA, "conv-a-02");
		expect(loaded?.pinned).toBe(true);
		expect(loaded?.title).toBe("冷会话新标题");
		expect(loaded?.titleManual).toBe(true);
	});
});
