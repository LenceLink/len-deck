import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyTree, isSkippedPath, listTreeFiles, pruneTreeFiles, toPosixPath } from "../../server/fs-copy.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-fs-copy-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("fs-copy", () => {
	it("isSkippedPath 按相对路径段匹配，源根放行", () => {
		expect(isSkippedPath("", ["node_modules"])).toBe(false);
		expect(isSkippedPath("node_modules/pkg/index.js", ["node_modules"])).toBe(true);
		expect(isSkippedPath("src/node_modules/x", ["node_modules"])).toBe(true);
		expect(isSkippedPath("src/node_modulesx", ["node_modules"])).toBe(false);
	});

	it("toPosixPath 在当前平台保持正斜杠路径", () => {
		expect(toPosixPath("a/b/c")).toBe("a/b/c");
	});

	it("copyTree 跳过 .git/node_modules，missingOnly 不覆盖已有文件", () => {
		const src = tempDir();
		const dst = tempDir();
		mkdirSync(join(src, "src"), { recursive: true });
		mkdirSync(join(src, "node_modules", "x"), { recursive: true });
		mkdirSync(join(src, ".git"), { recursive: true });
		writeFileSync(join(src, "src", "a.txt"), "new");
		writeFileSync(join(src, "node_modules", "x", "bad.js"), "bad");
		mkdirSync(join(dst, "src"), { recursive: true });
		writeFileSync(join(dst, "src", "a.txt"), "old", { flag: "w" });

		copyTree(src, dst, { missingOnly: true });
		expect(readFileSync(join(dst, "src", "a.txt"), "utf8")).toBe("old");
		expect(() => readFileSync(join(dst, "node_modules", "x", "bad.js"))).toThrow();
	});

	it("listTreeFiles 返回排序后的 posix 相对路径并跳过目录", () => {
		const root = tempDir();
		mkdirSync(join(root, "b"), { recursive: true });
		writeFileSync(join(root, "b", "2.txt"), "x");
		writeFileSync(join(root, "a.txt"), "x");
		expect(listTreeFiles(root)).toEqual(["a.txt", "b/2.txt"]);
	});

	it("pruneTreeFiles 拒绝绝对路径与 .. 穿越", () => {
		const root = tempDir();
		const outside = tempDir();
		writeFileSync(join(root, "keep.txt"), "x");
		writeFileSync(join(outside, "secret.txt"), "x");
		pruneTreeFiles(root, ["../secret.txt", join(outside, "secret.txt")]);
		expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("x");
	});
});
