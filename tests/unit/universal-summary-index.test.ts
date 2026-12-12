import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { normalizePathKey } from "../../server/client-state.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { bootstrapUnifiedSessionIndex } from "../../server/unified-sessions-bootstrap.js";
import { UniversalSessionStore, resetUniversalStoreCacheForTests } from "../../server/universal/session-store.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-summary-index-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetUniversalStoreCacheForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("UniversalSessionStore 持久化摘要索引 (.summary-index.json)", () => {
	it("保存会话后落盘轻量摘要（剥离 messages 与 turnDiffs，保留 agy 跨端同步字段），冷重启直接命中", async () => {
		const dataDir = createTempDir();
		const cwd = "/tmp/summary-index-ws";
		const store = new UniversalSessionStore(dataDir, "agy-quick");
		const now = Date.now();

		await store.saveConversation(cwd, {
			id: "uconv-sync-1",
			title: "跨端续聊会话",
			engine: "agy-quick",
			driverSessionId: "drv-uuid-1234",
			agySyncedStep: 42,
			agyTranscriptFingerprint: "fp-abc",
			isSubagent: true,
			subagentParentId: "agy-parent-1",
			createdAt: now,
			updatedAt: now + 10,
			messages: [
				{ id: "m1", role: "user", content: [{ type: "text", text: "首条用户消息" }], timestamp: now },
				{ id: "m2", role: "assistant", content: [{ type: "text", text: "很大一段回复" }], timestamp: now + 5 },
			],
			turnDiffs: {
				m1: { files: [{ path: "a.ts", patch: "HUGE_PATCH_DATA" }] },
			} as any,
			turnTiming: {
				startedAt: now,
				finishedAt: now + 5,
				stepUsages: [{ stepIndex: 0, inputTokens: 1234, marker: "HUGE_TIMING_DATA" }],
			} as any,
		} as any);
		await store.flush();

		const indexFile = join(dataDir, "universal-sessions", "agy", ".summary-index.json");
		expect(existsSync(indexFile)).toBe(true);
		const persistedRaw = readFileSync(indexFile, "utf-8");
		expect(persistedRaw).not.toContain("HUGE_PATCH_DATA");
		expect(persistedRaw).not.toContain("HUGE_TIMING_DATA");
		expect(persistedRaw).not.toContain("很大一段回复");
		expect(persistedRaw).toContain("drv-uuid-1234");
		expect(persistedRaw).toContain("fp-abc");

		// 先将文件时间戳规范到整秒并刷新摘要索引，避免 ext4 亚毫秒 mtime 在 utimesSync 时被截断
		const cwdHash = createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
		const convFile = join(dataDir, "universal-sessions", "agy", cwdHash, "uconv-sync-1.json");
		const fixedSec = Math.floor(Date.now() / 1000);
		utimesSync(convFile, fixedSec, fixedSec);
		store.listConversationSummaries(cwd);
		await store.flush();

		// 模拟进程冷重启：清空进程内共享缓存
		resetUniversalStoreCacheForTests();

		// 若命中持久化摘要缓存，即使底层 JSON 暂时被替换成非法内容但保持相同 mtime/size 也不会触发重新解析
		const origStat = statSync(convFile);
		const origContent = readFileSync(convFile);
		writeFileSync(convFile, Buffer.alloc(origStat.size, 0x20));
		utimesSync(convFile, fixedSec, fixedSec);

		const coldStore = new UniversalSessionStore(dataDir, "agy-quick");
		const summaries = coldStore.listConversationSummaries(cwd);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({
			id: "uconv-sync-1",
			title: "跨端续聊会话",
			engine: "agy-quick",
			driverSessionId: "drv-uuid-1234",
			agySyncedStep: 42,
			agyTranscriptFingerprint: "fp-abc",
			isSubagent: true,
			subagentParentId: "agy-parent-1",
			messageCount: 2,
			firstUserText: "首条用户消息",
			messages: [],
		});
		expect((summaries[0] as any).turnDiffs).toBeUndefined();
		expect((summaries[0] as any).turnTiming).toBeUndefined();

		// getGlobalDriverSessionIds 也应直接命中缓存而不解析大文件
		expect(coldStore.getGlobalDriverSessionIds().has("drv-uuid-1234")).toBe(true);

		// bootstrapUnifiedSessionIndex 同样零解析复用持久化摘要
		const unified = new UnifiedSessionIndex(dataDir);
		await bootstrapUnifiedSessionIndex(unified, { dataDir, projectPaths: [cwd] });
		const indexed = unified.listSessions(cwd).sessions;
		expect(indexed).toHaveLength(1);
		expect(indexed[0]).toMatchObject({
			engine: "agy-quick",
			sessionId: "uconv-sync-1",
			name: "跨端续聊会话",
			firstMessage: "首条用户消息",
			messageCount: 2,
		});

		// 还原文件内容并模拟外部修改（size 变化），应自动失效并重新解析
		writeFileSync(convFile, origContent);
		const updated = JSON.parse(origContent.toString("utf-8"));
		updated.title = "外部更新后的标题";
		updated.messages.push({ id: "m3", role: "user", content: [{ type: "text", text: "追加" }], timestamp: now + 20 });
		writeFileSync(convFile, JSON.stringify(updated, null, 2));

		const afterEdit = coldStore.listConversationSummaries(cwd);
		expect(afterEdit[0]?.title).toBe("外部更新后的标题");
		expect(afterEdit[0]?.messageCount).toBe(3);
	});

	it("摘要索引损坏或删除会话时可自动恢复并清理残留条目", async () => {
		const dataDir = createTempDir();
		const cwd = "/tmp/summary-index-recover";
		const store = new UniversalSessionStore(dataDir, "claude");
		const now = Date.now();

		await store.saveConversation(cwd, {
			id: "uconv-c-1",
			title: "Claude 会话",
			engine: "claude",
			createdAt: now,
			updatedAt: now,
			messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "hello" }], timestamp: now }],
		});
		await store.flush();

		// 破坏 .summary-index.json 并模拟冷重启
		const indexFile = join(dataDir, "universal-sessions", "claude", ".summary-index.json");
		writeFileSync(indexFile, "{broken-json");
		resetUniversalStoreCacheForTests();

		const coldStore = new UniversalSessionStore(dataDir, "claude");
		const summaries = coldStore.listConversationSummaries(cwd);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]?.title).toBe("Claude 会话");
		await coldStore.flush();
		expect(JSON.parse(readFileSync(indexFile, "utf-8")).format).toBe("pi-universal-summary-v1");

		// 删除会话后索引条目同步清除
		await coldStore.deleteConversation(cwd, "uconv-c-1");
		await coldStore.flush();
		const persisted = JSON.parse(readFileSync(indexFile, "utf-8")) as { entries: Record<string, unknown> };
		expect(Object.keys(persisted.entries)).toHaveLength(0);
	});
});
