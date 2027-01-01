import { describe, expect, it } from "vitest";
import {
	clampScmSidebarWidth,
	parseScmSidebarWidth,
	SCM_DIFF_MIN,
	SCM_SIDEBAR_DEFAULT,
	SCM_SIDEBAR_MAX,
	SCM_SIDEBAR_MIN,
	SCM_SPLIT_MIN_WIDTH,
	shouldUseScmDiffDrawer,
} from "../../web/src/scm-sidebar.js";
import {
	computePatchTrailingGap,
	inferScmFileStatus,
	resolveScmFilePath,
	splitCommitPatchByFile,
} from "../../web/src/components/scm/scm-review-diff.js";

describe("clampScmSidebarWidth", () => {
	it("区间内原样保留（四舍五入到整数像素）", () => {
		expect(clampScmSidebarWidth(320)).toBe(320);
		expect(clampScmSidebarWidth(320.4)).toBe(320);
		expect(clampScmSidebarWidth(320.6)).toBe(321);
	});

	it("低于 / 高于上限 → 夹到区间端点", () => {
		expect(clampScmSidebarWidth(-50)).toBe(SCM_SIDEBAR_MIN);
		expect(clampScmSidebarWidth(0)).toBe(SCM_SIDEBAR_MIN);
		expect(clampScmSidebarWidth(99999)).toBe(SCM_SIDEBAR_MAX);
	});

	it("NaN / Infinity → 默认宽度", () => {
		expect(clampScmSidebarWidth(Number.NaN)).toBe(SCM_SIDEBAR_DEFAULT);
		expect(clampScmSidebarWidth(Number.POSITIVE_INFINITY)).toBe(SCM_SIDEBAR_DEFAULT);
	});

	it("量到容器宽度时给 diff 区留出 SCM_DIFF_MIN", () => {
		expect(clampScmSidebarWidth(700, 900)).toBe(900 - SCM_DIFF_MIN);
		expect(clampScmSidebarWidth(9999, 2000)).toBe(SCM_SIDEBAR_MAX);
		expect(clampScmSidebarWidth(700, 300)).toBe(SCM_SIDEBAR_MIN);
	});

	it("容器宽度未知（0 / 负数）时只按静态上限夹取", () => {
		expect(clampScmSidebarWidth(9999, 0)).toBe(SCM_SIDEBAR_MAX);
		expect(clampScmSidebarWidth(500, -10)).toBe(500);
	});
});

describe("parseScmSidebarWidth", () => {
	it("没有存档 / 空串 → 默认宽度", () => {
		expect(parseScmSidebarWidth(null)).toBe(SCM_SIDEBAR_DEFAULT);
		expect(parseScmSidebarWidth("")).toBe(SCM_SIDEBAR_DEFAULT);
		expect(parseScmSidebarWidth("   ")).toBe(SCM_SIDEBAR_DEFAULT);
	});

	it("坏值（非数字）→ 默认宽度", () => {
		expect(parseScmSidebarWidth("宽一点")).toBe(SCM_SIDEBAR_DEFAULT);
		expect(parseScmSidebarWidth("NaN")).toBe(SCM_SIDEBAR_DEFAULT);
	});

	it("越界存档 → 夹到区间内", () => {
		expect(parseScmSidebarWidth("12")).toBe(SCM_SIDEBAR_MIN);
		expect(parseScmSidebarWidth("100000")).toBe(SCM_SIDEBAR_MAX);
	});

	it("合法存档原样读出", () => {
		expect(parseScmSidebarWidth("420")).toBe(420);
	});
});

describe("shouldUseScmDiffDrawer", () => {
	it("桌面端窄容器（0 < width < SCM_SPLIT_MIN_WIDTH）启用单栏 + 宽抽屉", () => {
		expect(shouldUseScmDiffDrawer(380, false)).toBe(true);
		expect(shouldUseScmDiffDrawer(SCM_SPLIT_MIN_WIDTH - 1, false)).toBe(true);
	});

	it("容器宽够用或未测得宽度时保持栏内分栏", () => {
		expect(shouldUseScmDiffDrawer(SCM_SPLIT_MIN_WIDTH, false)).toBe(false);
		expect(shouldUseScmDiffDrawer(900, false)).toBe(false);
		expect(shouldUseScmDiffDrawer(0, false)).toBe(false);
	});

	it("手机视口沿用既有栏内二级下钻，不弹浮窗", () => {
		expect(shouldUseScmDiffDrawer(380, true)).toBe(false);
	});
});

describe("scm-review-diff", () => {
	it("resolveScmFilePath 归一化斜杠并拼接 repoRoot", () => {
		expect(resolveScmFilePath("E:\\Project\\ts\\len-deck\\", "web\\src\\App.tsx")).toBe(
			"E:/Project/ts/len-deck/web/src/App.tsx",
		);
		expect(resolveScmFilePath(null, "web/src/App.tsx")).toBe("web/src/App.tsx");
	});

	it("inferScmFileStatus 推导新增/删除/重命名/修改", () => {
		expect(inferScmFileStatus({ x: "?", y: "?" })).toBe("added");
		expect(inferScmFileStatus({ x: "A", y: " " })).toBe("added");
		expect(inferScmFileStatus({ x: " ", y: "D" })).toBe("deleted");
		expect(inferScmFileStatus({ x: "R", y: " " })).toBe("renamed");
		expect(inferScmFileStatus({ x: " ", y: "M" })).toBe("modified");
	});

	it("splitCommitPatchByFile 拆分提交头与多文件 patch 并统计增删", () => {
		const raw = [
			"commit abc1234",
			"Author: Dev <dev@example.com>",
			"",
			"    feat: test",
			"",
			"diff --git a/a.ts b/a.ts",
			"index 111..222 100644",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,2 +1,3 @@",
			" line1",
			"-old",
			"+new1",
			"+new2",
			"diff --git a/b.ts b/b.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/b.ts",
			"@@ -0,0 +1,1 @@",
			"+hello",
		].join("\n");
		const parsed = splitCommitPatchByFile(raw);
		expect(parsed.headerText).toContain("commit abc1234");
		expect(parsed.files).toHaveLength(2);
		expect(parsed.files[0]).toMatchObject({ path: "a.ts", status: "modified", additions: 2, deletions: 1 });
		expect(parsed.files[1]).toMatchObject({ path: "b.ts", status: "added", additions: 1, deletions: 0 });
	});

	it("computePatchTrailingGap 计算尾部省略行并在已到底时返回 null", () => {
		const hunk = {
			header: "@@ -1,2 +1,2 @@",
			oldStart: 1,
			newStart: 1,
			lines: [
				{ type: "ctx" as const, oldNum: 1, newNum: 1, text: "a" },
				{ type: "add" as const, oldNum: undefined, newNum: 2, text: "b" },
			],
		};
		expect(computePatchTrailingGap(hunk, ["a", "b", "c", "d", ""])).toEqual({ oldStart: 2, newStart: 3, count: 2 });
		expect(computePatchTrailingGap(hunk, ["a", "b", ""])).toBeNull();
		expect(computePatchTrailingGap(hunk, undefined)).toEqual({ oldStart: 2, newStart: 3, count: null });
	});
});
