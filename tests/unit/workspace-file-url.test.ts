import { describe, it, expect } from "vitest";
import {
	isLoopbackAccess,
	isExternalOrProtocolLink,
	markdownFileUrlTransform,
	normalizeTargetFilePath,
	splitPathLineAnchor,
	isHtmlDocumentPath,
	resolveWorkspaceFileUrl,
} from "../../web/src/workspace-file-url";

describe("workspace-file-url", () => {
	describe("isLoopbackAccess", () => {
		it("detects loopback hosts", () => {
			expect(isLoopbackAccess("localhost")).toBe(true);
			expect(isLoopbackAccess("127.0.0.1")).toBe(true);
			expect(isLoopbackAccess("127.1.2.3")).toBe(true);
			expect(isLoopbackAccess("::1")).toBe(true);
			expect(isLoopbackAccess("[::1]")).toBe(true);
			expect(isLoopbackAccess("foo.localhost")).toBe(true);
		});

		it("detects remote hosts", () => {
			expect(isLoopbackAccess("192.168.1.100")).toBe(false);
			expect(isLoopbackAccess("10.0.0.2")).toBe(false);
			expect(isLoopbackAccess("ai.example.com")).toBe(false);
		});
	});

	describe("isExternalOrProtocolLink", () => {
		it("identifies external and protocol links", () => {
			expect(isExternalOrProtocolLink("https://github.com")).toBe(true);
			expect(isExternalOrProtocolLink("http://example.com/foo")).toBe(true);
			expect(isExternalOrProtocolLink("mailto:test@example.com")).toBe(true);
			expect(isExternalOrProtocolLink("tel:123456")).toBe(true);
			expect(isExternalOrProtocolLink("#section")).toBe(true);
			expect(isExternalOrProtocolLink("pi-file://test.txt")).toBe(true);
		});

		it("identifies relative or local file paths", () => {
			expect(isExternalOrProtocolLink("./foo.html")).toBe(false);
			expect(isExternalOrProtocolLink("docs/readme.md")).toBe(false);
			expect(isExternalOrProtocolLink("/var/log/app.log")).toBe(false);
			expect(isExternalOrProtocolLink("C:\\Users\\admin\\file.txt")).toBe(false);
			expect(isExternalOrProtocolLink("file:///C:/test.png")).toBe(false);
			expect(isExternalOrProtocolLink("sandbox:/tmp/verification_qr.png")).toBe(false);
			expect(isExternalOrProtocolLink("sandbox:///tmp/verification_qr.png")).toBe(false);
		});
	});

	describe("markdownFileUrlTransform", () => {
		it("preserves local and sandbox file URLs while delegating other protocols", () => {
			expect(markdownFileUrlTransform("sandbox:/tmp/verification_qr.png", "href")).toBe(
				"sandbox:/tmp/verification_qr.png",
			);
			expect(markdownFileUrlTransform("sandbox:///tmp/qr.png", "src")).toBe("sandbox:///tmp/qr.png");
			expect(markdownFileUrlTransform("https://example.com/a.png", "href")).toBe("https://example.com/a.png");
			expect(markdownFileUrlTransform("javascript:alert(1)", "href")).toBe("");
		});
	});

	describe("splitPathLineAnchor", () => {
		it("splits trailing line suffixes into #L anchors", () => {
			expect(splitPathLineAnchor("/root/a/b.py:1822")).toEqual({
				path: "/root/a/b.py",
				lineAnchor: "#L1822",
				startLine: 1822,
				endLine: undefined,
			});
			expect(splitPathLineAnchor("/root/a/b.py:12-34")).toEqual({
				path: "/root/a/b.py",
				lineAnchor: "#L12-L34",
				startLine: 12,
				endLine: 34,
			});
			// 行:列 只保留行号
			expect(splitPathLineAnchor("/root/a/b.py:12:5")).toEqual({
				path: "/root/a/b.py",
				lineAnchor: "#L12",
				startLine: 12,
				endLine: undefined,
			});
			// 行:列-行:列 保留起止行
			expect(splitPathLineAnchor("/root/a/b.py:40:1-41:230")).toEqual({
				path: "/root/a/b.py",
				lineAnchor: "#L40-L41",
				startLine: 40,
				endLine: 41,
			});
			expect(splitPathLineAnchor("e:\\knowledge\\notebook\\1 工作\\简历\\美团后的简历\\简历.md:40:1-41:230")).toEqual({
				path: "e:\\knowledge\\notebook\\1 工作\\简历\\美团后的简历\\简历.md",
				lineAnchor: "#L40-L41",
				startLine: 40,
				endLine: 41,
			});
			expect(splitPathLineAnchor("/root/a/b.py#L12-L34")).toEqual({
				path: "/root/a/b.py",
				lineAnchor: "#L12-L34",
				startLine: 12,
				endLine: 34,
			});
			expect(splitPathLineAnchor("C:\\a\\b.py:8")).toEqual({
				path: "C:\\a\\b.py",
				lineAnchor: "#L8",
				startLine: 8,
				endLine: undefined,
			});
		});

		it("keeps plain paths unchanged", () => {
			expect(splitPathLineAnchor("/root/a/b.py")).toEqual({
				path: "/root/a/b.py",
				lineAnchor: "",
				startLine: undefined,
				endLine: undefined,
			});
			expect(splitPathLineAnchor("http://localhost:8787/a")).toEqual({
				path: "http://localhost:8787/a",
				lineAnchor: "",
				startLine: undefined,
				endLine: undefined,
			});
		});
	});

	describe("normalizeTargetFilePath", () => {
		it("cleans file:// protocols and Windows backslashes", () => {
			expect(normalizeTargetFilePath("file:///C:/path/to/file.txt")).toBe("C:/path/to/file.txt");
			expect(normalizeTargetFilePath("file:///D:\\data\\report.pdf")).toBe("D:/data/report.pdf");
			expect(normalizeTargetFilePath("sub\\dir\\image.png")).toBe("sub/dir/image.png");
			expect(normalizeTargetFilePath("sandbox:/tmp/verification_qr.png")).toBe("/tmp/verification_qr.png");
			expect(normalizeTargetFilePath("sandbox:///tmp/verification_qr.png")).toBe("/tmp/verification_qr.png");
			expect(normalizeTargetFilePath("sandbox://localhost/tmp/verification_qr.png")).toBe("/tmp/verification_qr.png");
			expect(normalizeTargetFilePath("sandbox:///C:/path/to/file.txt")).toBe("C:/path/to/file.txt");
			expect(normalizeTargetFilePath("sandbox:sub/dir/file.txt")).toBe("sub/dir/file.txt");
		});

		it("strips workspace root if absolute path is inside current cwd", () => {
			const cwd = "E:/pi-web-ui";
			expect(normalizeTargetFilePath("E:/pi-web-ui/dist/report.html", cwd)).toBe("dist/report.html");
			expect(normalizeTargetFilePath("E:\\pi-web-ui\\web\\src\\index.ts", cwd)).toBe("web/src/index.ts");
		});
	});

	describe("isHtmlDocumentPath", () => {
		it("detects html documents", () => {
			expect(isHtmlDocumentPath("report.html")).toBe(true);
			expect(isHtmlDocumentPath("dist/index.htm?foo=1")).toBe(true);
			expect(isHtmlDocumentPath("preview.xhtml#bar")).toBe(true);
			expect(isHtmlDocumentPath("report.pdf")).toBe(false);
			expect(isHtmlDocumentPath("image.png")).toBe(false);
		});
	});

	describe("resolveWorkspaceFileUrl", () => {
		it("routes html files to /api/preview with sandbox", () => {
			const url = resolveWorkspaceFileUrl("sub/index.html");
			expect(url).toContain("/api/preview/sub/index.html");
			expect(url).toContain("allowJs=1");
		});

		it("routes normal files to /api/file", () => {
			const url = resolveWorkspaceFileUrl("sub/data.csv");
			expect(url).toContain("/api/file?");
			expect(url).toContain("path=sub%2Fdata.csv");
		});
	});
});
