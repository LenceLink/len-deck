import { describe, expect, it } from "vitest";
import {
	extractTargetPath,
	formatDisplayPath,
	isInsideDir,
	normalizeCmpPath,
	reconstructOldTextFromEditArgs,
	splitGitUnifiedDiffByFile,
} from "../../server/turn-diff-utils.js";

describe("turn-diff-utils 纯函数", () => {
	it("normalizeCmpPath / isInsideDir / formatDisplayPath 处理跨平台路径", () => {
		const cwd = process.platform === "win32" ? "C:\\repo" : "/repo";
		const file = process.platform === "win32" ? "C:\\repo\\src\\a.ts" : "/repo/src/a.ts";
		expect(normalizeCmpPath("A/B")).toBe(process.platform === "win32" ? "a/b" : "A/B");
		expect(isInsideDir(file, cwd)).toBe(true);
		expect(isInsideDir(process.platform === "win32" ? "C:\\other\\a.ts" : "/other/a.ts", cwd)).toBe(false);
		expect(formatDisplayPath(file, cwd, null)).toBe("src/a.ts");
		expect(formatDisplayPath(file, cwd, cwd)).toBe("src/a.ts");
	});

	it("extractTargetPath 兼容多引擎字段命名", () => {
		expect(extractTargetPath({ path: " a.ts " })).toBe("a.ts");
		expect(extractTargetPath({ TargetFile: "/tmp/b.ts" })).toBe("/tmp/b.ts");
		expect(extractTargetPath({ file_path: "c.ts" })).toBe("c.ts");
		expect(extractTargetPath({})).toBeNull();
	});

	it("reconstructOldTextFromEditArgs 反推外部 CLI 抢先覆盖的旧文本", () => {
		expect(reconstructOldTextFromEditArgs("hello new world", { Target: "old", Replacement: "new" })).toBe(
			"hello old world",
		);
		expect(
			reconstructOldTextFromEditArgs("A B", {
				Edits: [
					{ Target: "a", Replacement: "A" },
					{ Target: "b", Replacement: "B" },
				],
			}),
		).toBe("a b");
		expect(reconstructOldTextFromEditArgs("unchanged", { Target: "x", Replacement: "x" })).toBeNull();
	});

	it("splitGitUnifiedDiffByFile 按文件拆分 unified diff", () => {
		const raw = [
			"diff --git a/a.ts b/a.ts",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"diff --git a/b.ts b/b.ts",
			"--- a/b.ts",
			"+++ b/b.ts",
			"@@ -1 +1 @@",
			"-x",
			"+y",
		].join("\n");
		const map = splitGitUnifiedDiffByFile(raw);
		expect([...map.keys()]).toEqual(["a.ts", "b.ts"]);
		expect(map.get("a.ts")).toContain("+new");
		expect(map.get("b.ts")).toContain("+y");
		expect(splitGitUnifiedDiffByFile("").size).toBe(0);
	});
});
