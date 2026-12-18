import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function makeAgyMockDriver(revertToTurnImpl: (sid: string) => Promise<{ ok: boolean; newSessionId?: string }>) {
	const driver = new MockAgentDriver("agy-acp");
	// 伪装为 agy-acp 驱动以触发 AGY 旧分叉屏蔽逻辑
	Object.defineProperty(driver, "id", { value: "agy-acp", configurable: true });
	driver.revertToTurn = vi.fn(async (sid: string) => revertToTurnImpl(sid));
	return driver;
}

describe("AGY 回滚换绑 driverSessionId 自动屏蔽旧分叉", () => {
	let root: string;
	let cwd: string;
	let dataDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "agy-rollback-retire-"));
		cwd = join(root, "workspace");
		dataDir = join(root, "data");
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	it("uconv-* 回滚通过 session/fork 换绑 newSessionId 后，旧分叉会被加入 deletedAgyIds 并清理残留镜像", async () => {
		const store = new UniversalSessionStore(dataDir, "agy");
		const oldSid = "old-agy-sid-111";
		const newSid = "new-agy-sid-222";
		const now = Date.now();

		// 预置一个主会话 uconv-* 与一个已提前生成的旧分叉镜像 agy-oldSid
		const mainConv: UniversalConversation = {
			id: "uconv-main-1",
			title: "主会话",
			driverSessionId: oldSid,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "第一问" }], timestamp: now - 2000 },
				{ id: "a-1", role: "assistant", content: [{ type: "text", text: "第一答" }], timestamp: now - 1500 },
				{ id: "u-2", role: "user", content: [{ type: "text", text: "第二问（待回滚）" }], timestamp: now - 1000 },
			],
			createdAt: now - 3000,
			updatedAt: now - 1000,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: 100000, percent: null },
			},
		};
		const staleMirror: UniversalConversation = {
			...mainConv,
			id: `agy-${oldSid}`,
			title: "旧分叉镜像",
		};
		await store.saveConversation(cwd, mainConv);
		await store.saveConversation(cwd, staleMirror);

		const driver = makeAgyMockDriver(async () => ({ ok: true, newSessionId: newSid }));
		const session = new UniversalSession({
			clientId: "test-client",
			engine: "agy-acp",
			driver,
			store,
			cwd,
			dataDir,
			send: () => {},
		});

		try {
			await session.switchConversation(mainConv.id);
			await session.rollbackSession("u-2", mainConv.id);

			const updated = store.loadConversation(cwd, mainConv.id);
			expect(updated?.driverSessionId).toBe(newSid);
			expect(store.getDeletedAgyIds(cwd).has(`agy-${oldSid}`)).toBe(true);
			expect(store.loadConversation(cwd, `agy-${oldSid}`)).toBeNull();
		} finally {
			session.dispose();
		}
	});

	it("当前会话自身就是原生导入的 agy-<oldSid> 时，回滚换绑不会误把自己标记删除", async () => {
		const store = new UniversalSessionStore(dataDir, "agy");
		const oldSid = "native-agy-sid-333";
		const newSid = "native-agy-sid-444";
		const now = Date.now();

		const nativeConv: UniversalConversation = {
			id: `agy-${oldSid}`,
			title: "原生导入会话",
			driverSessionId: oldSid,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "第一问" }], timestamp: now - 2000 },
				{ id: "a-1", role: "assistant", content: [{ type: "text", text: "第一答" }], timestamp: now - 1500 },
				{ id: "u-2", role: "user", content: [{ type: "text", text: "第二问" }], timestamp: now - 1000 },
			],
			createdAt: now - 3000,
			updatedAt: now - 1000,
			stats: {
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
				contextUsage: { tokens: null, contextWindow: 100000, percent: null },
			},
		};
		await store.saveConversation(cwd, nativeConv);

		const driver = makeAgyMockDriver(async () => ({ ok: true, newSessionId: newSid }));
		const session = new UniversalSession({
			clientId: "test-client",
			engine: "agy-acp",
			driver,
			store,
			cwd,
			dataDir,
			send: () => {},
		});

		try {
			await session.switchConversation(nativeConv.id);
			await session.rollbackSession("u-2", nativeConv.id);

			const updated = store.loadConversation(cwd, nativeConv.id);
			expect(updated?.driverSessionId).toBe(newSid);
			expect(store.getDeletedAgyIds(cwd).has(`agy-${oldSid}`)).toBe(false);
		} finally {
			session.dispose();
		}
	});
});
