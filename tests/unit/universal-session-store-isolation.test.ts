import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { normalizePathKey } from "../../server/client-state.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { bootstrapUnifiedSessionIndex } from "../../server/unified-sessions-bootstrap.js";
import { findAgyConversationWorkspaces } from "../../server/universal/agy/agy-session-sync.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-isolation-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("UniversalSessionStore agy 族引擎会话隔离", () => {
	it("agy / agy-acp / agy-quick 共用目录但按会话 JSON 内的 engine 严格隔离", async () => {
		const dataDir = createTempDir();
		const cwd = "/tmp/test-workspace";
		const storeQuick = new UniversalSessionStore(dataDir, "agy-quick");
		const storeAcp = new UniversalSessionStore(dataDir, "agy-acp");
		const storeAgy = new UniversalSessionStore(dataDir, "agy");

		const now = Date.now();
		await storeQuick.saveConversation(cwd, {
			id: "uconv-quick-1",
			title: "Quick 会话",
			engine: "agy-quick",
			driverSessionId: "drv-quick-1",
			createdAt: now,
			updatedAt: now,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: now }],
		});
		await storeAcp.saveConversation(cwd, {
			id: "uconv-acp-1",
			title: "ACP 会话",
			engine: "agy-acp",
			driverSessionId: "drv-acp-1",
			createdAt: now + 1,
			updatedAt: now + 1,
			messages: [{ id: "m2", role: "user", content: [{ type: "text", text: "hello" }], timestamp: now + 1 }],
		});

		// 未写 engine 字段的旧数据默认归属 agy
		const cwdHash = createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
		writeFileSync(
			join(dataDir, "universal-sessions", "agy", cwdHash, "uconv-legacy-1.json"),
			JSON.stringify({
				id: "uconv-legacy-1",
				title: "旧版会话",
				createdAt: now + 2,
				updatedAt: now + 2,
				messages: [{ id: "m3", role: "user", content: [{ type: "text", text: "old" }], timestamp: now + 2 }],
			}),
		);

		expect(storeQuick.listConversations(cwd).map((c) => c.id)).toEqual(["uconv-quick-1"]);
		expect(storeAcp.listConversations(cwd).map((c) => c.id)).toEqual(["uconv-acp-1"]);
		expect(storeAgy.listConversations(cwd).map((c) => c.id)).toEqual(["uconv-legacy-1"]);

		// 正常 loadConversation 也严格隔离；显式 allowSiblingEngines 才允许同族切换接管
		expect(storeAcp.loadConversation(cwd, "uconv-quick-1")).toBeNull();
		expect(storeAcp.loadConversation(cwd, "uconv-quick-1", { allowSiblingEngines: true })?.engine).toBe("agy-quick");

		// getGlobalDriverSessionIds 必须跨引擎收集去重，防止 agy 将 agy-quick / agy-acp 会话重复导入为 agy-*
		const globalIds = storeAgy.getGlobalDriverSessionIds();
		expect(globalIds.has("drv-quick-1")).toBe(true);
		expect(globalIds.has("drv-acp-1")).toBe(true);

		// 原生 agy-* 历史仅在编码模式 agy / agy-acp 之间共享可见，agy-quick 与 uconv-* 严格按引擎隔离
		await storeAgy.saveConversation(cwd, {
			id: "agy-native-1",
			title: "原生 CLI 会话",
			engine: "agy",
			driverSessionId: "native-1",
			createdAt: now + 3,
			updatedAt: now + 3,
			messages: [{ id: "m4", role: "user", content: [{ type: "text", text: "native" }], timestamp: now + 3 }],
		});

		expect(storeQuick.listConversations(cwd).map((c) => c.id)).toEqual(["uconv-quick-1"]);
		expect(storeQuick.listConversationSummaries(cwd).map((c) => c.id)).toEqual(["uconv-quick-1"]);
		expect(storeAcp.listConversations(cwd).map((c) => c.id)).toEqual(["agy-native-1", "uconv-acp-1"]);
		expect(storeAgy.listConversations(cwd).map((c) => c.id)).toEqual(["agy-native-1", "uconv-legacy-1"]);
		expect(storeQuick.loadConversation(cwd, "agy-native-1")).toBeNull();
		expect(storeAcp.loadConversation(cwd, "agy-native-1")?.id).toBe("agy-native-1");

		// 兼容旧版误将原生 agy-* 写成 engine="agy-quick" 的历史文件：agy / agy-acp 仍可找回，agy-quick 不再认领
		await storeQuick.saveConversation(cwd, {
			id: "agy-native-polluted",
			title: "历史误标会话",
			engine: "agy-quick",
			driverSessionId: "native-polluted",
			createdAt: now + 4,
			updatedAt: now + 4,
			messages: [{ id: "m5", role: "user", content: [{ type: "text", text: "polluted" }], timestamp: now + 4 }],
		});
		expect(storeQuick.listConversations(cwd).map((c) => c.id)).toEqual(["uconv-quick-1"]);
		expect(storeAgy.listConversations(cwd).map((c) => c.id)).toContain("agy-native-polluted");
		expect(storeAcp.listConversations(cwd).map((c) => c.id)).toContain("agy-native-polluted");
	});

	it("bootstrapUnifiedSessionIndex 启动时清理 agy 族历史跨引擎重复索引", async () => {
		const dataDir = createTempDir();
		const cwd = "/tmp/test-workspace-boot";
		const storeQuick = new UniversalSessionStore(dataDir, "agy-quick");
		const now = Date.now();
		await storeQuick.saveConversation(cwd, {
			id: "uconv-quick-only",
			title: "仅 Quick",
			engine: "agy-quick",
			createdAt: now,
			updatedAt: now,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: now }],
		});

		const index = new UnifiedSessionIndex(dataDir);
		// 模拟历史错误写入：同一会话同时出现在 agy、agy-acp、agy-quick
		const summary = {
			path: "uconv-quick-only",
			sessionId: "uconv-quick-only",
			cwd,
			name: "仅 Quick",
			firstMessage: "仅 Quick",
			modified: now,
			messageCount: 1,
		};
		index.syncEngineSessions("agy", cwd, [summary]);
		index.syncEngineSessions("agy-acp", cwd, [summary]);
		index.syncEngineSessions("agy-quick", cwd, [summary]);

		await bootstrapUnifiedSessionIndex(index, { dataDir });

		const listed = index.listSessions(cwd).sessions.filter((s) => s.path === "uconv-quick-only");
		expect(listed.map((s) => s.engine)).toEqual(["agy-quick"]);
	});

	it("外部 quick-ask 启动的 agy-* 会话标记为 agy-q 时，仅归属 agy-q 且启动索引保留 agy-q 归属", async () => {
		const dataDir = createTempDir();
		const cwd = "/tmp/test-workspace-agy-q";
		const storeAgy = new UniversalSessionStore(dataDir, "agy");
		const storeAcp = new UniversalSessionStore(dataDir, "agy-acp");
		const storeAgyQ = new UniversalSessionStore(dataDir, "agy-q");
		const now = Date.now();

		// 模拟 agy-session-sync 对 agent_name="quick-ask" 的外部会话落盘 engine="agy-q"
		await storeAgy.saveConversation(cwd, {
			id: "agy-quick-cli-1",
			title: "终端 Quick 会话",
			engine: "agy-q",
			driverSessionId: "quick-cli-1",
			createdAt: now,
			updatedAt: now,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "quick" }], timestamp: now }],
		});

		expect(storeAgyQ.listConversations(cwd).map((c) => c.id)).toEqual(["agy-quick-cli-1"]);
		expect(storeAgyQ.loadConversation(cwd, "agy-quick-cli-1")?.engine).toBe("agy-q");
		expect(storeAgy.listConversations(cwd).map((c) => c.id)).not.toContain("agy-quick-cli-1");
		expect(storeAcp.listConversations(cwd).map((c) => c.id)).not.toContain("agy-quick-cli-1");
		expect(storeAgy.loadConversation(cwd, "agy-quick-cli-1")).toBeNull();

		const index = new UnifiedSessionIndex(dataDir);
		await bootstrapUnifiedSessionIndex(index, { dataDir });
		const listed = index.listSessions(cwd).sessions.filter((s) => s.path === "agy-quick-cli-1");
		expect(listed.map((s) => s.engine)).toEqual(["agy-q"]);
	});

	it("agy-q 列目录可主动同步 workspace_uris 为空但 history.jsonl 有记录的 quick-ask 会话", async () => {
		const fakeHome = createTempDir();
		const dataDir = createTempDir();
		const cwd = createTempDir();
		const origHome = process.env.HOME;
		const origUserProfile = process.env.USERPROFILE;
		process.env.HOME = fakeHome;
		process.env.USERPROFILE = fakeHome;
		try {
			const agyDir = join(fakeHome, ".gemini", "antigravity-cli");
			mkdirSync(agyDir, { recursive: true });
			const db = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
			db.exec(`
				CREATE TABLE conversation_summaries (
					conversation_id TEXT PRIMARY KEY,
					title TEXT,
					preview TEXT,
					last_modified_time TEXT,
					workspace_uris TEXT,
					parent_conversation_id TEXT,
					nesting_depth INTEGER,
					agent_name TEXT
				);
			`);
			const insert = db.prepare(
				"INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, NULL, 0, ?)",
			);
			insert.run("quick-empty-ws-1", "Explain Groovy", "groovy", "2027-01-01 18:13:23+00:00", "", "quick-ask");
			insert.run(
				"coding-same-dir-1",
				"Coding Task",
				"code",
				"2027-01-01 18:10:00+00:00",
				JSON.stringify([pathToFileURL(cwd).href]),
				"",
			);
			db.close();

			writeFileSync(
				join(agyDir, "history.jsonl"),
				`${JSON.stringify({ display: "groovy是啥", timestamp: 1798827195205, workspace: cwd, conversationId: "quick-empty-ws-1" })}\n`,
				"utf-8",
			);

			expect(findAgyConversationWorkspaces("quick-empty-ws-1")).toEqual([cwd]);

			const storeAgy = new UniversalSessionStore(dataDir, "agy");
			const storeAgyQ = new UniversalSessionStore(dataDir, "agy-q");
			// 预先保存一条带手工标题的编码会话，验证 agy-q 同步时不会因跨引擎过滤读不到 existing 而覆盖
			await storeAgy.saveConversation(cwd, {
				id: "agy-coding-same-dir-1",
				title: "手工标题",
				titleManual: true,
				engine: "agy",
				driverSessionId: "coding-same-dir-1",
				syncVersion: 12,
				createdAt: Date.parse("2027-01-01T18:10:00Z"),
				updatedAt: Date.parse("2027-01-01T18:15:00Z"),
				messages: [],
			} as any);

			// 直接在 agy-q 下列目录即可触发同步并只返回 agy-q 归属会话
			const quickConvs = await storeAgyQ.listConversationsAsync(cwd);
			expect(quickConvs.map((c) => c.id)).toEqual(["agy-quick-empty-ws-1"]);
			expect(quickConvs[0]?.engine).toBe("agy-q");

			// 编码会话保持原手工标题，且 agy 引擎看不到 agy-q 会话
			const codingConv = storeAgy.loadConversation(cwd, "agy-coding-same-dir-1");
			expect(codingConv?.title).toBe("手工标题");
			expect(codingConv?.titleManual).toBe(true);
			expect((await storeAgy.listConversationsAsync(cwd)).map((c) => c.id)).toEqual(["agy-coding-same-dir-1"]);
		} finally {
			if (origHome === undefined) delete process.env.HOME;
			else process.env.HOME = origHome;
			if (origUserProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = origUserProfile;
		}
	});
});

describe("UniversalSessionStore externalWorking 仅内存态不落盘", () => {
	it("保存与旧文件回读均剥离 externalWorking，避免重启后残留外部工作中状态", async () => {
		const dataDir = createTempDir();
		const cwd = "/tmp/test-workspace-memory-only";
		const store = new UniversalSessionStore(dataDir, "agy-acp");
		const now = Date.now();
		await store.saveConversation(cwd, {
			id: "agy-mem-only-1",
			title: "外部会话",
			engine: "agy",
			driverSessionId: "native-mem-1",
			externalWorking: true,
			createdAt: now,
			updatedAt: now,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: now }],
		});
		const cwdHash = createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
		const savedRaw = JSON.parse(
			readFileSync(join(dataDir, "universal-sessions", "agy", cwdHash, "agy-mem-only-1.json"), "utf-8"),
		) as Record<string, unknown>;
		expect("externalWorking" in savedRaw).toBe(false);
		expect(store.loadConversation(cwd, "agy-mem-only-1")?.externalWorking).toBeUndefined();

		// 兼容历史版本已落盘的 externalWorking 字段：回读时必须剥离
		writeFileSync(
			join(dataDir, "universal-sessions", "agy", cwdHash, "agy-mem-only-legacy.json"),
			JSON.stringify({
				id: "agy-mem-only-legacy",
				title: "历史外部会话",
				engine: "agy",
				driverSessionId: "native-mem-2",
				externalWorking: true,
				createdAt: now,
				updatedAt: now,
				messages: [{ id: "m2", role: "user", content: [{ type: "text", text: "legacy" }], timestamp: now }],
			}),
		);
		expect(store.loadConversation(cwd, "agy-mem-only-legacy")?.externalWorking).toBeUndefined();
	});
});
