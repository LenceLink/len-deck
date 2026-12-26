import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
	MarkdownBody,
	hasRawHtmlSyntax,
	maskMarkdownFrontmatter,
	splitMarkdownFrontmatter,
} from "../../web/src/components/Markdown.js";
import { loadHighlightPlugin } from "../../web/src/markdown-highlight-loader.js";
import { loadMathRenderer } from "../../web/src/markdown-math-loader.js";
import { LanguageProvider } from "../../web/src/i18n.js";

beforeAll(async () => {
	await loadMathRenderer();
	await loadHighlightPlugin();
});

function render(text: string, rawHtml = true): string {
	return renderToStaticMarkup(createElement(LanguageProvider, null, createElement(MarkdownBody, { text, rawHtml })));
}

describe("MarkdownBody rawHtml — HTML 渲染", () => {
	it("rawHtml=false：任何内嵌 HTML 都被转义，不生成标签", () => {
		const cases = [
			"<b>b</b>",
			"<table><tr><td>1</td></tr></table>",
			"<a href='https://x'>x</a>",
			"<script>alert(1)</script>",
			"<img src=x onerror=alert(1)>",
		];
		for (const input of cases) {
			const html = render(input, false);
			expect(html).not.toMatch(/<b>|<table>|<a |<script|<img/);
		}
	});

	it("rawHtml=true：内嵌原生 HTML 渲染成真实元素", () => {
		const html = render('<b>bold</b> <em>em</em> <span style="color:red">red</span>');
		expect(html).toContain("<b>bold</b>");
		expect(html).toContain("<em>em</em>");
		expect(html).toContain("<span>red</span>");
	});

	it("rawHtml=true：HTML 表格渲染", () => {
		const html = render("<table><thead><tr><th>k</th></tr></thead><tbody><tr><td>v</td></tr></tbody></table>");
		expect(html).toContain("<table");
		expect(html).toContain("<th>k</th>");
		expect(html).toContain("<td>v</td>");
	});

	it("rawHtml=true：HTML 引用块（blockquote）渲染", () => {
		const html = render("<blockquote>quote</blockquote>");
		expect(html).toContain("<blockquote");
		expect(html).toContain("quote");
	});

	it("rawHtml=true：markdown 表格渲染（GFM，remark-gfm）", () => {
		const html = render("| a | b |\n|---|---|\n| 1 | 2 |");
		expect(html).toContain("<table");
		expect(html).toContain("<td>1</td>");
		expect(html).toContain("<td>2</td>");
	});

	it("markdown 表格外层包 md-table-wrap，并按列数设置稳定布局变量", () => {
		const html = render("| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |");
		expect(html).toContain('class="md-table-wrap"');
		expect(html).toContain("--md-table-cols:3");
	});

	it("rawHtml=true：有序/无序列表渲染", () => {
		const ul = render("- a\n- b");
		expect(ul).toContain("<ul>");
		expect(ul.match(/<\/li>/g)?.length).toBe(2);
		const ol = render("1. x\n2. y");
		expect(ol).toContain("<ol>");
		expect(ol.match(/<\/li>/g)?.length).toBe(2);
	});

	it("rawHtml=true：任务清单（GFM checkbox）渲染", () => {
		const html = render("- [x] done\n- [ ] todo");
		expect(html).toContain('type="checkbox"');
		expect(html).toContain("checked");
		expect(html.match(/<\/li>/g)?.length).toBe(2);
	});

	it("rawHtml=true：标题渲染", () => {
		const html = render("# Big\n\n## Small");
		expect(html).toContain("<h1");
		expect(html).toContain("<h2");
	});

	it("rawHtml=true：行内代码与代码块高亮", () => {
		const inline = render("use `code`");
		expect(inline).toContain("<code>code</code>");

		const block = render("```js\nconst x = 1;\n```");
		expect(block).toContain("<pre");
		expect(block).toContain("hljs");
		expect(block).toContain("<code");

		const props = render("```properties\nserver.port=8080\n```");
		expect(props).toContain("hljs-attr");

		const docker = render("```dockerfile\nFROM node:22\n```");
		expect(docker).toContain("hljs-keyword");
	});

	it("rawHtml=true：链接渲染", () => {
		const html = render("[pi](https://example.com)");
		expect(html).toContain('<a href="https://example.com"');
		expect(html).toContain("pi");
	});

	it("rawHtml=true：markdown 与 HTML 混排（模型自选语法）", () => {
		const html = render("**strong** and **<b>html-b</b>** and <em>html-em</em>");
		expect(html).toContain("<strong>strong</strong>");
		expect(html).toContain("<b>html-b</b>");
		expect(html).toContain("<em>html-em</em>");
	});
});

describe("MarkdownBody rawHtml — sanitize 白名单", () => {
	it("<script> 连内容一起被剥掉，其余文本照常", () => {
		const html = render("hello <script>alert(1)</script> world");
		expect(html).not.toContain("<script");
		expect(html).not.toContain("alert(1)");
		expect(html).toContain("hello");
		expect(html).toContain("world");
	});

	it("事件属性（onerror 等）被剥掉，img 元素本身保留", () => {
		const html = render('<img src="https://example.com/x.png" onerror="alert(1)">');
		expect(html).not.toContain("onerror");
		expect(html).toContain("<img");
		expect(html).toContain("x.png");
	});

	it("白名单外的元素（iframe）被剥掉", () => {
		const html = render('<iframe src="https://evil.example"></iframe><p>stay</p>');
		expect(html).not.toContain("<iframe");
		expect(html).toContain("stay");
	});

	it("javascript: 链接协议被剥掉（href 移除，文本保留）", () => {
		const html = render("[click](javascript:alert(1))");
		expect(html).not.toContain("javascript:");
		expect(html).toContain("click");
	});

	it("raw HTML 的 target 属性被剥掉，MdLink 的安全默认（_blank + noreferrer noopener）兜底", () => {
		const html = render('<a href="https://example.com" target="_self">x</a>');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noreferrer noopener"');
		expect(html).not.toContain("_self");
	});

	it("数学公式（KaTeX 路径）不被 sanitize 破坏", () => {
		const html = render("$E=mc^2$");
		expect(html).toContain("katex");
	});

	it("常用标签（b/strong/code/pre）与代码高亮保留", () => {
		const html = render("<b>b</b> `code`");
		expect(html).toContain("<b>b</b>");
		expect(html).toContain("<code>code</code>");
	});

	it("rawHtml=true：@file 与裸路径链接保留 pi-file/pi-path 协议不被 sanitize 剥离", () => {
		const html = render("看 @README.md 与 /tmp/a.ts");
		expect(html).toContain('class="file-pill"');
		expect(html).toContain("@README.md");
		expect(html).toContain('class="path-pill"');
		expect(html).toContain('href="pi-path://%2Ftmp%2Fa.ts"');
	});

	it("rawHtml=true：HTML <a> 属性内的路径不被 linkify 破坏", () => {
		const html = render('<a href="/tmp/b.ts">链接</a>');
		expect(html).not.toContain("pi-path://");
		expect(html).toContain("path=%2Ftmp%2Fb.ts");
	});

	it("链接内嵌路径行内代码不产生嵌套 <a>", () => {
		const html = render("[`/tmp/a.ts`](/tmp/b.ts)", false);
		expect(html).not.toContain("path-pill-code");
		expect(html.match(/<a\b/g)?.length).toBe(1);
		expect(html).toContain("<code>/tmp/a.ts</code>");
	});

	it("~~~ 围栏、4 反引号嵌套与未闭合围栏渲染后代码文本保持原样", () => {
		const tilde = render("~~~\nsee /tmp/a.ts and $1 and $2\n~~~", false);
		expect(tilde).not.toContain("pi-path://");
		expect(tilde).not.toContain("\\$1");
		expect(tilde).toContain("see /tmp/a.ts and $1 and $2");

		const nested = render("````md\n```ts\n/tmp/a.ts\n```\n````", false);
		expect(nested).not.toContain("pi-path://");

		const unclosed = render("```sh\necho /tmp/a.ts $1 $2", false);
		expect(unclosed).not.toContain("pi-path://");
		expect(unclosed).not.toContain("\\$1");
	});

	it("rawHtml=true：支持 GitHub 常见标签并隐藏 HTML 注释", () => {
		const html = render(
			[
				"<!-- prettier-ignore-start -->",
				'<details open><summary>展开详情</summary><p><kbd>Ctrl</kbd>+<mark>高亮</mark> <abbr title="HyperText">HTML</abbr> <small>小字</small> <time dateTime="2026-01-01">2026</time></p></details>',
				"<figure><figcaption>图注</figcaption></figure>",
				"<!-- prettier-ignore-end -->",
			].join("\n"),
		);
		expect(html).not.toContain("prettier-ignore");
		expect(html).toContain("<details");
		expect(html).toContain("<summary>展开详情</summary>");
		expect(html).toContain("<kbd>Ctrl</kbd>");
		expect(html).toContain("<mark>高亮</mark>");
		expect(html).toContain("<abbr");
		expect(html).toContain("<small>小字</small>");
		expect(html).toContain("<time");
		expect(html).toContain("<figure>");
		expect(html).toContain("<figcaption>图注</figcaption>");
	});

	it("rawHtml=true：本地路径与行号链接不被 sanitize 剥离，危险协议仍被拦截", () => {
		const localHtml = render(
			'<div><a href="README.md:3">readme</a> <a href=".gitignore:3-10">ignore</a> <a href="C:/work/a.ts">win</a> <a href="file:///tmp/x.ts">file</a> <img src="sandbox:/tmp/a.png" width="120" /></div>',
		);
		expect(localHtml).toContain("README.md");
		expect(localHtml).toContain(".gitignore");
		expect(localHtml).toContain("C%3A%2Fwork%2Fa.ts");
		expect(localHtml).toContain("%2Ftmp%2Fx.ts");
		expect(localHtml).toContain("<img");
		expect(localHtml).toContain('width="120"');

		const unsafeHtml = render(
			'<div><a href="javascript:1">js</a> <a href="vbscript:12">vb</a> <a href="data:text/html,hi">data</a></div>',
		);
		expect(unsafeHtml).not.toContain("javascript:");
		expect(unsafeHtml).not.toContain("vbscript:");
		expect(unsafeHtml).not.toContain("data:text/html");
		expect(unsafeHtml).not.toContain("./javascript:");
		expect(unsafeHtml).not.toContain("./vbscript:");
	});

	it("hasRawHtmlSyntax 按需激活判定准确，普通 Markdown 保持关闭", () => {
		expect(hasRawHtmlSyntax("# 标题\n\n普通段落与 `<div>code</div>` 之外无 HTML")).toBe(true);
		expect(hasRawHtmlSyntax("# 标题\n\n普通 **加粗** 与 [链接](https://example.com) 1 < 2")).toBe(false);
		expect(hasRawHtmlSyntax("<!-- comment -->\n正文")).toBe(true);
	});

	it("maskMarkdownFrontmatter 仅遮蔽合法 YAML frontmatter，不误删普通分隔线", () => {
		const withFm = "---\ntitle: 测试文档\ntags: [a, b]\n---\n# 正文标题\n内容";
		expect(maskMarkdownFrontmatter(withFm)).toBe("# 正文标题\n内容");

		const withBom = "\uFEFF---\ndescription: BOM 测试\n...\n正文";
		expect(maskMarkdownFrontmatter(withBom)).toBe("正文");

		const notFm = "---\n这不是键值对\n---\n后文";
		expect(maskMarkdownFrontmatter(notFm)).toBe(notFm);
	});

	it("splitMarkdownFrontmatter 同时返回原始 frontmatter 与剥离后的正文", () => {
		const withFm = "---\nname: demo\ndescription: 演示\n---\n# 标题";
		expect(splitMarkdownFrontmatter(withFm)).toEqual({
			frontmatter: "name: demo\ndescription: 演示",
			body: "# 标题",
		});

		const withBom = "\uFEFF---\ntitle: 测试\n...\n正文";
		expect(splitMarkdownFrontmatter(withBom)).toEqual({ frontmatter: "title: 测试", body: "正文" });

		const plain = "# 只有正文\n内容";
		expect(splitMarkdownFrontmatter(plain)).toEqual({ frontmatter: "", body: plain });
	});
});
