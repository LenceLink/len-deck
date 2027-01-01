import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncAgyCliSessions, type AgySessionSyncStore } from "../../server/universal/agy/agy-session-sync.js";

/**
 * 校验 agy 同步时的「父会话定向兜底导入」：
 * 根会话 SQL 按时间全库 LIMIT 100，老父会话会被挤出结果集，
 * 导致子代理挂不回父行（左栏没有折叠箭头）。同步必须按子代理指向的父 id 定向补齐。
 */
describe("agy-session-sync 父会话兜底导入", () => {
	let fakeHome: string;
	let origHome: string | undefined;

	beforeEach(() => {
		fakeHome = mkdtempSync(join(tmpdir(), "pi-agy-parent-backfill-"));
		origHome = process.env.HOME;
		process.env.HOME = fakeHome;
		mkdirSync(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		vi.restoreAllMocks();
		rmSync(fakeHome, { recursive: true, force: true });
	});

	/** 建库并写入 fixture：120 条其他工作区的新根会话（挤满 LIMIT 100）+ 老父会话 + 子代理 */
	function seedDb(opts: { cwd: string; parentId: string; childId?: string; childTimestamp?: string }): void {
		const db = new DatabaseSync(join(fakeHome, ".gemini", "antigravity-cli", "conversation_summaries.db"));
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
			"INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		// 120 条更新的根会话全部属于其他工作区，保证本工作区老父会话落在 LIMIT 之外
		for (let i = 0; i < 120; i++) {
			insert.run(
				`other-${i}`,
				`其他工作区会话 ${i}`,
				"other",
				"2026-12-11T00:00:00Z",
				JSON.stringify(["file:///root/other-workspace"]),
				null,
				0,
				null,
			);
		}
		// 本工作区老父会话（比上面 120 条都旧，必然进不了 LIMIT 100）
		insert.run(
			opts.parentId,
			"老父会话",
			"parent",
			"2026-11-24T10:00:00Z",
			JSON.stringify([`file://${opts.cwd}`]),
			null,
			0,
			null,
		);
		if (opts.childId) {
			insert.run(
				opts.childId,
				"子代理会话",
				"child",
				opts.childTimestamp ?? "2026-12-12T02:00:00Z",
				JSON.stringify([`file://${opts.cwd}`]),
				opts.parentId,
				1,
				"explore",
			);
		}
		db.close();
	}

	function makeStore(deleted: string[] = []): {
		store: AgySessionSyncStore;
		saved: Map<string, Record<string, unknown>>;
	} {
		const saved = new Map<string, Record<string, unknown>>();
		const store: AgySessionSyncStore = {
			loadConversation: (_cwd, convId) => (saved.get(convId) as never) ?? null,
			saveConversation: (_cwd, conv) => {
				saved.set(conv.id, conv as unknown as Record<string, unknown>);
			},
			getDeletedAgyIds: () => new Set(deleted),
		};
		return { store, saved };
	}

	it("父会话被 LIMIT 截断时仍按子代理指向的父 id 兜底导入，并挂回父行", () => {
		const cwd = "/root/agy-backfill-a";
		seedDb({ cwd, parentId: "parent-old", childId: "child-new" });
		const { store, saved } = makeStore();

		const changed = syncAgyCliSessions(cwd, store, [], "agy-acp");

		expect(changed).toBe(true);
		// 父会话虽被 SQL LIMIT 排除，仍应被定向补入
		expect(saved.has("agy-parent-old")).toBe(true);
		const child = saved.get("agy-child-new");
		expect(child?.isSubagent).toBe(true);
		expect(child?.subagentParentId).toBe("agy-parent-old");
	});

	it("子代理已同步、父会话缺失时，依据已有会话的 subagentParentId 兜底导入父会话", () => {
		const cwd = "/root/agy-backfill-b";
		// 只写父会话，子代理仅存在于既有会话列表里（模拟历史同步残留）
		seedDb({ cwd, parentId: "parent-only" });
		const { store, saved } = makeStore();

		const changed = syncAgyCliSessions(
			cwd,
			store,
			[{ id: "agy-child-old", driverSessionId: "child-old", isSubagent: true, subagentParentId: "agy-parent-only" }],
			"agy-acp",
		);

		expect(changed).toBe(true);
		expect(saved.has("agy-parent-only")).toBe(true);
	});

	it("父会话已被删除时不再兜底导入", () => {
		const cwd = "/root/agy-backfill-c";
		seedDb({ cwd, parentId: "parent-deleted", childId: "child-keep" });
		const { store, saved } = makeStore(["agy-parent-deleted"]);

		syncAgyCliSessions(cwd, store, [], "agy-acp");

		expect(saved.has("agy-parent-deleted")).toBe(false);
		expect(saved.has("agy-child-keep")).toBe(true);
	});
});
