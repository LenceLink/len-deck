import { describe, expect, it } from "vitest";
import {
	buildSideRows,
	estimateDiffStats,
	estimateMultiDiffStats,
	isDiffMetaLine,
	isValidBranchName,
	parseHunkHeader,
} from "../../web/src/components/scm-diff-utils.js";

const DIFF = [
	"diff --git a/a.txt b/a.txt",
	"index 1111111..2222222 100644",
	"--- a/a.txt",
	"+++ b/a.txt",
	"@@ -1,2 +1,2 @@",
	"-old",
	"+new",
	" context",
].join("\n");

describe("scm-diff-utils", () => {
	it("识别 diff 元信息行", () => {
		for (const line of [
			"diff --git a/a b/a",
			"index 1..2",
			"new file mode 100644",
			"deleted file mode 100644",
			"old mode 100644",
			"similarity index 90%",
			"rename from a",
			"copy to b",
			"Binary files a and b differ",
			"--- a/a",
			"+++ b/a",
		]) {
			expect(isDiffMetaLine(line)).toBe(true);
		}
		expect(isDiffMetaLine("+added")).toBe(false);
	});

	it("统计新增/删除/ hunk，不把 +++/--- 当内容", () => {
		expect(estimateDiffStats(DIFF)).toEqual({ add: 1, del: 1, hunks: 1 });
		expect(estimateMultiDiffStats([DIFF, "", DIFF])).toEqual({ add: 2, del: 2, hunks: 2 });
	});

	it("校验分支名", () => {
		expect(isValidBranchName("feature/foo-1")).toBe(true);
		expect(isValidBranchName("")).toBe(false);
		expect(isValidBranchName("has space")).toBe(false);
		expect(isValidBranchName("a..b")).toBe(false);
		expect(isValidBranchName("a~b")).toBe(false);
		expect(isValidBranchName("/a")).toBe(false);
		expect(isValidBranchName("a.lock")).toBe(false);
		expect(isValidBranchName("-a")).toBe(false);
		expect(isValidBranchName("a@{1}")).toBe(false);
	});

	it("解析 hunk header 起始行", () => {
		expect(parseHunkHeader("@@ -10,3 +20,4 @@ fn")).toEqual({ oldStart: 10, newStart: 20 });
		expect(parseHunkHeader("@@ -1 +1 @@")).toEqual({ oldStart: 1, newStart: 1 });
		expect(parseHunkHeader("not a hunk")).toBeNull();
	});

	it("buildSideRows 把删除/新增配对成左右行并带行号", () => {
		const rows = buildSideRows(DIFF);
		expect(rows[0]).toEqual({ kind: "hdr", text: "diff --git a/a.txt b/a.txt" });
		expect(rows.find((r) => r.kind === "hunk")).toEqual({ kind: "hunk", text: "@@ -1,2 +1,2 @@" });
		const pairs = rows.filter((r) => r.kind === "pair");
		expect(pairs).toHaveLength(2);
		expect(pairs[0]).toEqual({
			kind: "pair",
			left: { no: 1, text: "old", kind: "del" },
			right: { no: 1, text: "new", kind: "add" },
		});
		expect(pairs[1]).toEqual({
			kind: "pair",
			left: { no: 2, text: "context", kind: "ctx" },
			right: { no: 2, text: "context", kind: "ctx" },
		});
	});
});
