import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserStorage, type CredentialEncryption } from "../../browser/storage/index.js";

const dummyEncryption: CredentialEncryption = {
	isEncryptionAvailable: () => false,
	encryptString: (v) => Buffer.from(v, "utf8"),
	decryptString: (b) => b.toString("utf8"),
};

describe("wave3 · 主题 3C 内置浏览器历史 append-only JSONL 与压实兼容（B-03）", () => {
	it("追加历史仅写 history.jsonl 不重写 history.json，重启后兼容旧 history.json 且支持超阈值压实", () => {
		const dir = mkdtempSync(join(tmpdir(), "len-browser-history-"));
		try {
			// 预置旧版 history.json
			const legacyPath = join(dir, "history.json");
			const legacyContent = JSON.stringify([{ url: "https://legacy.example/", title: "Legacy", visitedAt: 1000 }]);
			writeFileSync(legacyPath, legacyContent, "utf8");

			const storage1 = new BrowserStorage(dir, dummyEncryption);
			storage1.addHistory("https://a.example/", "A");
			storage1.addHistory("https://b.example/", "B");
			// 连续同 URL 合并
			storage1.addHistory("https://b.example/", "B2");

			// history.json 未被重写，写入落盘在 history.jsonl
			expect(readFileSync(legacyPath, "utf8")).toBe(legacyContent);
			expect(existsSync(join(dir, "history.jsonl"))).toBe(true);
			expect(storage1.listHistory().map((h) => h.title)).toEqual(["B2", "A", "Legacy"]);

			// 模拟重启：新实例读取旧 history.json + history.jsonl 合并一致
			const storage2 = new BrowserStorage(dir, dummyEncryption);
			expect(storage2.listHistory().map((h) => h.title)).toEqual(["B2", "A", "Legacy"]);

			// 触发超阈值压实：合并回 history.json 并删除 history.jsonl
			storage2.addHistory("https://c.example/", "C", 4);
			expect(existsSync(join(dir, "history.jsonl"))).toBe(false);
			const storage3 = new BrowserStorage(dir, dummyEncryption);
			expect(storage3.listHistory().map((h) => h.title)).toEqual(["C", "B2", "A", "Legacy"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
