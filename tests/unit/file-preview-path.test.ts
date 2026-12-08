import { describe, expect, it } from "vitest";
import { normalizePreviewPath, samePreviewPath, toPreviewWirePath } from "../../web/src/file-preview-path";

describe("file-preview-path", () => {
	it("matches Windows backslash absolute path with server forward-slash wire path", () => {
		expect(
			samePreviewPath(
				"E:\\Project\\Java\\meituan\\qnh\\BatchUpdateSellOutFlagTemplateColumnBuilder.java",
				"E:/Project/Java/meituan/qnh/BatchUpdateSellOutFlagTemplateColumnBuilder.java",
			),
		).toBe(true);
		expect(
			samePreviewPath("E:\\notebook\\1 工作\\简历\\index-牵牛花项目.md", "E:/notebook/1 工作/简历/index-牵牛花项目.md"),
		).toBe(true);
	});

	it("matches Windows drive letters case-insensitively", () => {
		expect(samePreviewPath("e:\\foo\\bar.ts", "E:/foo/bar.ts")).toBe(true);
		expect(samePreviewPath("C:/", "c:\\")).toBe(true);
	});

	it("normalizes relative paths, redundant slashes, dot segments, and UNC paths", () => {
		expect(samePreviewPath(".\\src\\main\\App.java", "src/main/App.java")).toBe(true);
		expect(samePreviewPath("./src//main/./App.java", "src/main/App.java")).toBe(true);
		expect(samePreviewPath("E:\\a\\b\\..\\c\\\\d.txt", "E:/a/c/d.txt")).toBe(true);
		expect(samePreviewPath("\\\\server\\share\\dir\\file.txt", "//server/share/dir/file.txt")).toBe(true);
	});

	it("does not match different files or POSIX case differences", () => {
		expect(samePreviewPath("/a/Foo.ts", "/a/foo.ts")).toBe(false);
		expect(samePreviewPath("E:\\a\\one.java", "E:/a/two.java")).toBe(false);
		expect(samePreviewPath("", "")).toBe(true);
		expect(normalizePreviewPath("   ")).toBe("");
	});

	it("converts backslashes to forward slashes for preview URLs", () => {
		expect(toPreviewWirePath("E:\\demo\\sub\\index.html")).toBe("E:/demo/sub/index.html");
		expect(toPreviewWirePath("src\\pages\\index.html")).toBe("src/pages/index.html");
	});
});
