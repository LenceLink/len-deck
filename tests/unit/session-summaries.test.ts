import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { normalizePathKey } from "../../server/client-state.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";

const dirs: string[] = [];
async function makeStore(cwd: string, convs: Array<{ id: string; title: string; messages: number }>) {
	const dataDir = await mkdtemp(join(tmpdir(), "pi-sum-"));
	dirs.push(dataDir);
	const hash = createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
	const dir = join(dataDir, "universal-sessions", "claude", hash);
	await mkdir(dir, { recursive: true });
	for (const c of convs) {
		const messages = Array.from({ length: c.messages }, (_, i) => ({
			id: `${c.id}-m${i}`,
			role: "user",
			content: [{ type: "text", text: `hello ${i}` }],
		}));
		await writeFile(
			join(dir, `${c.id}.json`),
			JSON.stringify({
				id: c.id,
				title: c.title,
				engine: "claude",
				createdAt: 1,
				updatedAt: 2,
				messages,
			}),
		);
	}
	return { store: new UniversalSessionStore(dataDir, "claude"), dir };
}

afterAll(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("listConversationSummaries", () => {
	it("只返回元信息：messages 为空、messageCount 为真实条数", async () => {
		const cwd = "/tmp/pi-sum-ws";
		const { store } = await makeStore(cwd, [
			{ id: "c1", title: "会话一", messages: 3 },
			{ id: "c2", title: "会话二", messages: 5 },
		]);
		const list = store.listConversationSummaries(cwd);
		expect(list.map((c) => c.id).sort()).toEqual(["c1", "c2"]);
		for (const c of list) expect(c.messages).toEqual([]);
		expect(list.find((c) => c.id === "c1")?.messageCount).toBe(3);
		expect(list.find((c) => c.id === "c2")?.messageCount).toBe(5);
		// 左栏显示名靠首条用户消息文本，摘要必须把它带上
		expect(list.find((c) => c.id === "c1")?.firstUserText).toBe("hello 0");
	});

	it("listConversations 仍返回完整 messages（不受快路径影响）", async () => {
		const cwd = "/tmp/pi-sum-ws2";
		const { store } = await makeStore(cwd, [{ id: "c1", title: "t", messages: 4 }]);
		const full = store.listConversations(cwd);
		expect(full[0]?.messages.length).toBe(4);
		expect(full[0]?.messageCount).toBeUndefined();
	});

	it("摘要剥离 turnDiffs（完整 patch 不常驻缓存），loadConversation 仍读回完整 turnDiffs", async () => {
		const cwd = "/tmp/pi-sum-ws4";
		const { store, dir } = await makeStore(cwd, []);
		const turnDiffs = [{ turnId: "t1", files: [{ path: "a.ts", patch: "x".repeat(4096) }] }];
		await writeFile(
			join(dir, "c1.json"),
			JSON.stringify({ id: "c1", title: "t", engine: "claude", createdAt: 1, updatedAt: 2, messages: [], turnDiffs }),
		);
		const summary = store.listConversationSummaries(cwd)[0];
		expect(summary?.id).toBe("c1");
		expect(summary?.turnDiffs).toBeUndefined();
		// 命中缓存的第二次读取同样不带 turnDiffs
		expect(store.listConversationSummaries(cwd)[0]?.turnDiffs).toBeUndefined();
		expect(store.loadConversation(cwd, "c1")?.turnDiffs).toEqual(turnDiffs);
	});

	it("文件改写后摘要失效并重新读取", async () => {
		const cwd = "/tmp/pi-sum-ws3";
		const { store, dir } = await makeStore(cwd, [{ id: "c1", title: "旧标题", messages: 1 }]);
		expect(store.listConversationSummaries(cwd)[0]?.title).toBe("旧标题");
		await writeFile(
			join(dir, "c1.json"),
			JSON.stringify({
				id: "c1",
				title: "新标题",
				engine: "claude",
				createdAt: 1,
				updatedAt: 3,
				messages: [{ id: "m", role: "user", content: [{ type: "text", text: "x" }] }],
			}),
		);
		const again = store.listConversationSummaries(cwd)[0];
		expect(again?.title).toBe("新标题");
		expect(again?.messageCount).toBe(1);
	});
});
