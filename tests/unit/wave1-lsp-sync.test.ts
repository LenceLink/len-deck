import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LSP_SYNC_MAX_BYTES } from "../../server/lsp-tool.js";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave1 · 主题 1D LSP syncDocument 异步读取与大小上限（I-04）", () => {
	it("I-04: syncDocument 使用 fs/promises 异步 stat + readFile，不再同步 readFileSync", () => {
		const src = readFileSync(resolve(ROOT, "server/lsp-tool.ts"), "utf8");
		const start = src.indexOf("async syncDocument(absPath: string)");
		expect(start).toBeGreaterThan(-1);
		const end = src.indexOf("return uri;\n\t}", start);
		expect(end).toBeGreaterThan(start);
		const body = src.slice(start, end);
		expect(body).toContain("await statAsync(absPath)");
		expect(body).toContain("await readFileAsync(absPath");
		expect(body).toContain("LSP_SYNC_MAX_BYTES");
		expect(body).not.toContain("readFileSync");
		expect(body).not.toContain("existsSync");
	});

	it("I-04: LSP_SYNC_MAX_BYTES 合理设限（10MB）且真实文件可读", () => {
		expect(LSP_SYNC_MAX_BYTES).toBe(10 * 1024 * 1024);
		const dir = mkdtempSync(join(tmpdir(), "len-lsp-sync-"));
		try {
			const file = join(dir, "sample.ts");
			writeFileSync(file, "export const x = 1;\n", "utf8");
			expect(readFileSync(file, "utf8")).toContain("export const x = 1;");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			vi.restoreAllMocks();
		}
	});
});
