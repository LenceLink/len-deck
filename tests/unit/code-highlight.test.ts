// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import hljs from "highlight.js/lib/common";
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	MAX_HIGHLIGHT_CHARS,
	MAX_HIGHLIGHT_LINE_LENGTH,
	MAX_HIGHLIGHT_LINES,
	canHighlightText,
	highlightDiffHunkLines,
	highlightTextToLines,
	inferHighlightLanguage,
	loadHighlighter,
	renderHighlightedDiffLine,
} from "../../web/src/code-highlight.js";

function flattenClasses(nodes: ReactNode[]): string[] {
	const out: string[] = [];
	const walk = (n: ReactNode) => {
		if (Array.isArray(n)) {
			n.forEach(walk);
			return;
		}
		if (isValidElement<{ className?: string; children?: ReactNode }>(n)) {
			if (n.props.className) out.push(n.props.className);
			if (n.props.children) walk(n.props.children);
		}
	};
	nodes.forEach(walk);
	return out;
}

describe("inferHighlightLanguage", () => {
	it("常见扩展名与特殊文件名映射正确", () => {
		expect(inferHighlightLanguage("ClusterTaskScheduleJob.java")).toBe("java");
		expect(inferHighlightLanguage("src/App.tsx")).toBe("typescript");
		expect(inferHighlightLanguage("E:\\Project\\foo.py")).toBe("python");
		expect(inferHighlightLanguage("Dockerfile")).toBe("dockerfile");
		expect(inferHighlightLanguage("Makefile")).toBe("makefile");
		expect(inferHighlightLanguage("application.properties")).toBe("properties");
		expect(inferHighlightLanguage("build.gradle")).toBe("gradle");
		expect(inferHighlightLanguage("Jenkinsfile.groovy")).toBe("groovy");
		expect(inferHighlightLanguage("Main.scala")).toBe("scala");
		expect(inferHighlightLanguage("index.jsp")).toBe("java");
		expect(inferHighlightLanguage("schema.xsd")).toBe("xml");
		expect(inferHighlightLanguage("service.proto")).toBe("protobuf");
		expect(inferHighlightLanguage("deploy.ps1")).toBe("powershell");
		expect(inferHighlightLanguage("start.bat")).toBe("dos");
		expect(inferHighlightLanguage("site.nginx")).toBe("nginx");
		expect(inferHighlightLanguage("api.http")).toBe("http");
	});

	it("未知扩展名或无扩展名返回 null", () => {
		expect(inferHighlightLanguage("notes.unknownext")).toBeNull();
		expect(inferHighlightLanguage("README")).toBeNull();
		expect(inferHighlightLanguage("")).toBeNull();
	});
});

describe("canHighlightText", () => {
	it("空文本与超阈值文本返回 false", () => {
		expect(canHighlightText("", 0)).toBe(false);
		expect(canHighlightText("a".repeat(MAX_HIGHLIGHT_CHARS + 1), 1)).toBe(false);
		expect(canHighlightText("x\ny", MAX_HIGHLIGHT_LINES + 1)).toBe(false);
		expect(canHighlightText("a".repeat(MAX_HIGHLIGHT_LINE_LENGTH + 1), 1)).toBe(false);
	});

	it("正常代码返回 true", () => {
		expect(canHighlightText("package demo;\nclass A {}", 2)).toBe(true);
	});
});

describe("highlightTextToLines", () => {
	it("对 Java 代码（含跨行注释）高亮并严格对齐行数", () => {
		const code = ["package demo;", "", "/**", " * doc line", " */", "public class Foo {}", ""].join("\n");
		const lines = highlightTextToLines(hljs, code, "Foo.java", 6);
		expect(lines).not.toBeNull();
		expect(lines).toHaveLength(6);
		expect(flattenClasses(lines![0])).toContain("hljs-keyword");
		expect(flattenClasses(lines![2])).toContain("hljs-comment");
		expect(flattenClasses(lines![3])).toContain("hljs-comment");
		expect(flattenClasses(lines![4])).toContain("hljs-comment");
		expect(flattenClasses(lines![5])).toContain("hljs-keyword");
	});

	it("loadHighlighter 会注册 common 之外的补充语言（dockerfile / properties / gradle）", async () => {
		const loadedHljs = await loadHighlighter();
		const dockerLines = highlightTextToLines(loadedHljs, "FROM node:22-alpine\nRUN npm ci", "Dockerfile", 2);
		expect(dockerLines).not.toBeNull();
		expect(flattenClasses(dockerLines![0])).toContain("hljs-keyword");

		const propLines = highlightTextToLines(
			loadedHljs,
			"server.port=8080\nspring.application.name=demo",
			"application.properties",
			2,
		);
		expect(propLines).not.toBeNull();
		expect(flattenClasses(propLines![0])).toContain("hljs-attr");

		const gradleLines = highlightTextToLines(
			loadedHljs,
			"dependencies {\n    implementation 'com.google.guava:guava:33.0.0'\n}",
			"build.gradle",
			3,
		);
		expect(gradleLines).not.toBeNull();
		expect(flattenClasses(gradleLines![1])).toContain("hljs-string");
	});

	it("未知语言或行数不匹配时返回 null 回退纯文本", () => {
		expect(highlightTextToLines(hljs, "hello", "plain.unknown", 1)).toBeNull();
		expect(highlightTextToLines(hljs, "int a = 1;\nint b = 2;", "Foo.java", 99)).toBeNull();
	});

	it("markdown 跨行 emphasis span 内的空行保持空行数组，不生成空 span", () => {
		const code = ["trigger: always_on", "", "## 执行时机", "acp_status"].join("\n");
		const lines = highlightTextToLines(hljs, code, "rules.md", 4);
		expect(lines).not.toBeNull();
		expect(lines).toHaveLength(4);
		expect(flattenClasses(lines![0])).toContain("hljs-emphasis");
		expect(lines![1]).toEqual([]);
		expect(flattenClasses(lines![2])).toContain("hljs-emphasis");
	});
});

describe("highlightDiffHunkLines & renderHighlightedDiffLine", () => {
	it("diff hunk 旧版行与新版行分别连贯高亮且行序对齐", () => {
		const hunkLines = [
			{ type: "ctx" as const, text: "/**" },
			{ type: "del" as const, text: " * old doc" },
			{ type: "add" as const, text: " * new doc" },
			{ type: "ctx" as const, text: " */" },
			{ type: "add" as const, text: "const x = 1;" },
		];
		const out = highlightDiffHunkLines(hljs, "demo.ts", hunkLines);
		expect(out).toHaveLength(5);
		expect(flattenClasses(out[0]!)).toContain("hljs-comment");
		expect(flattenClasses(out[1]!)).toContain("hljs-comment");
		expect(flattenClasses(out[2]!)).toContain("hljs-comment");
		expect(flattenClasses(out[3]!)).toContain("hljs-comment");
		expect(flattenClasses(out[4]!)).toContain("hljs-keyword");
	});

	it("词级变更 <mark> 与语法高亮 <span> 叠加保留双方语义", () => {
		const lines = highlightTextToLines(hljs, "const count = 42;", "demo.ts", 1)!;
		const rendered = renderHighlightedDiffLine(lines[0], "const count = 42;", [
			{ text: "const count = ", changed: false, markClassName: "turn-review-word-add" },
			{ text: "42", changed: true, markClassName: "turn-review-word-add" },
			{ text: ";", changed: false, markClassName: "turn-review-word-add" },
		]);
		const html = renderToStaticMarkup(rendered);
		expect(html).toContain('<span class="hljs-keyword">const</span>');
		expect(html).toContain('<mark class="turn-review-word-add"><span class="hljs-number">42</span></mark>');
	});
});
