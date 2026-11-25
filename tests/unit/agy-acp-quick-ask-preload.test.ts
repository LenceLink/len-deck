import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAgyAcpSpawnArgs } from "../../server/universal/drivers/agy-acp.js";
import {
	findAgyConversationWorkspaces,
	isQuickAskWorkspace,
	syncAgyCliSessions,
	type AgySessionSyncStore,
} from "../../server/universal/agy-session-sync.js";

describe("agy-acp 随手问目录预挂载", () => {
	it("常规与审核模式下均会为主工作区预挂载 --add-dir", () => {
		const qaDir = join(tmpdir(), "pi-quick-ask");
		expect(
			buildAgyAcpSpawnArgs("/root/lbrain", {
				reviewAutoApprove: false,
				quickAskDir: qaDir,
			}),
		).toEqual(["acp", "--stdio", "--dangerously-skip-permissions", "--add-dir", qaDir]);

		expect(
			buildAgyAcpSpawnArgs("/root/lbrain", {
				reviewAutoApprove: true,
				reviewAppDataDir: "/tmp/review-dir",
				quickAskDir: qaDir,
			}),
		).toEqual(["acp", "--stdio", "--app-data-dir", "/tmp/review-dir", "--add-dir", qaDir]);
	});

	it("当 cwd 本身就是随手问目录或 extraArgs 已显式指定时不重复添加 --add-dir", () => {
		const qaDir = join(tmpdir(), "pi-quick-ask");
		expect(
			buildAgyAcpSpawnArgs(qaDir, {
				reviewAutoApprove: false,
				quickAskDir: qaDir,
			}),
		).toEqual(["acp", "--stdio", "--dangerously-skip-permissions"]);

		expect(
			buildAgyAcpSpawnArgs("/root/lbrain", {
				reviewAutoApprove: false,
				quickAskDir: qaDir,
				extraArgs: ["--add-dir", qaDir],
			}),
		).toEqual(["acp", "--stdio", "--dangerously-skip-permissions", "--add-dir", qaDir]);

		expect(
			buildAgyAcpSpawnArgs("/root/lbrain", {
				reviewAutoApprove: false,
				quickAskDir: qaDir,
				extraArgs: [`--add-dir=${qaDir}`],
			}),
		).toEqual(["acp", "--stdio", "--dangerously-skip-permissions", `--add-dir=${qaDir}`]);
	});
});

describe("agy-session-sync 预挂载随手问工作区过滤", () => {
	let fakeHome: string;
	let origHome: string | undefined;

	beforeEach(() => {
		fakeHome = mkdtempSync(join(tmpdir(), "pi-agy-sync-home-"));
		origHome = process.env.HOME;
		process.env.HOME = fakeHome;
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
			"INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL)",
		);
		insert.run(
			"main-preloaded",
			"主会话预挂载",
			"hello",
			"2026-11-23 22:00:00+00:00",
			JSON.stringify(["file:///root/lbrain", "file:///tmp/pi-quick-ask"]),
		);
		insert.run(
			"qa-session",
			"随手问会话",
			"qa",
			"2026-11-23 22:01:00+00:00",
			JSON.stringify(["file:///tmp/pi-quick-ask", "file:///root/lbrain"]),
		);
		db.close();
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		vi.restoreAllMocks();
		rmSync(fakeHome, { recursive: true, force: true });
	});

	it("保留附加了 pi-quick-ask 的主会话并仍过滤真正的随手问会话", () => {
		expect(isQuickAskWorkspace("/tmp/pi-quick-ask")).toBe(true);
		expect(isQuickAskWorkspace("C:\\Users\\CL\\AppData\\Local\\Temp\\pi-quick-ask")).toBe(true);
		expect(isQuickAskWorkspace("/root/lbrain")).toBe(false);

		expect(findAgyConversationWorkspaces("main-preloaded")).toEqual(["/root/lbrain"]);
		expect(findAgyConversationWorkspaces("qa-session")).toEqual([]);

		const savedIds: string[] = [];
		const store: AgySessionSyncStore = {
			loadConversation: () => null,
			saveConversation: (_cwd, conv) => {
				savedIds.push(conv.id);
			},
			getDeletedAgyIds: () => new Set(),
		};

		syncAgyCliSessions("/root/lbrain", store, [], "agy-acp");
		expect(savedIds).toEqual(["agy-main-preloaded"]);

		const savedInQaDir: string[] = [];
		const qaStore: AgySessionSyncStore = {
			loadConversation: () => null,
			saveConversation: (_cwd, conv) => {
				savedInQaDir.push(conv.id);
			},
			getDeletedAgyIds: () => new Set(),
		};
		syncAgyCliSessions("/tmp/pi-quick-ask", qaStore, [], "agy-acp");
		expect(savedInQaDir).toEqual([]);
	});

	it("多工作区会话仅在主工作区同步且受全局 uconv- driverSessionId 去重", () => {
		const agyDir = join(fakeHome, ".gemini", "antigravity-cli");
		const db = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
		db.prepare(
			"INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL)",
		).run(
			"multi-ws-conv",
			"多工作区会话",
			"hello",
			"2026-11-23 22:02:00+00:00",
			JSON.stringify(["file:///root/lbrain/mode/quick", "file:///root/lbrain"]),
		);
		db.close();

		// 附加工作区 /root/lbrain 不应同步出 agy-multi-ws-conv
		const savedInSecondary: string[] = [];
		const secStore: AgySessionSyncStore = {
			loadConversation: () => null,
			saveConversation: (_cwd, conv) => {
				savedInSecondary.push(conv.id);
			},
			getDeletedAgyIds: () => new Set(),
		};
		syncAgyCliSessions("/root/lbrain", secStore, [], "agy-acp");
		expect(savedInSecondary).not.toContain("agy-multi-ws-conv");

		// 主工作区 /root/lbrain/mode/quick 若全局已有 uconv- 绑定该 driverSessionId，也不应重复同步
		const savedWithGlobal: string[] = [];
		const primaryStore: AgySessionSyncStore = {
			loadConversation: () => null,
			saveConversation: (_cwd, conv) => {
				savedWithGlobal.push(conv.id);
			},
			getDeletedAgyIds: () => new Set(),
			getGlobalDriverSessionIds: () => new Set(["multi-ws-conv"]),
		};
		syncAgyCliSessions("/root/lbrain/mode/quick", primaryStore, [], "agy-acp");
		expect(savedWithGlobal).toEqual([]);
	});
});
