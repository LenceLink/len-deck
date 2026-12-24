// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { selectionToMarkdown } from "../../web/src/selection-markdown.js";

afterEach(() => {
	window.getSelection()?.removeAllRanges();
	document.body.innerHTML = "";
});

function selectElementContents(el: Element): Selection {
	const range = document.createRange();
	range.selectNodeContents(el);
	const selection = window.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	return selection;
}

describe("selectionToMarkdown", () => {
	it("空选区返回空字符串", () => {
		expect(selectionToMarkdown(null)).toBe("");
		expect(selectionToMarkdown(window.getSelection())).toBe("");
	});

	it("还原标题、段落、加粗、斜体、删除线与行内代码", () => {
		document.body.innerHTML = `<div id="root"><h2>小标题</h2><p>包含 <strong>加粗</strong>、<em>斜体</em>、<del>删除</del> 与 <code>npm test</code>。</p></div>`;
		const md = selectionToMarkdown(selectElementContents(document.querySelector("#root")!));
		expect(md).toBe("## 小标题\n\n包含 **加粗**、*斜体*、~~删除~~ 与 `npm test`。");
	});

	it("行内代码包含反引号时自动扩充围栏", () => {
		document.body.innerHTML = `<div id="root"><p>写法：<code>\`x\`</code></p></div>`;
		const md = selectionToMarkdown(selectElementContents(document.querySelector("#root")!));
		expect(md).toBe("写法：`` `x` ``");
	});

	it("还原链接与图片，并过滤内部文件协议链接", () => {
		document.body.innerHTML = `<div id="root"><p><a href="https://example.com">官网</a> <a href="pi-file:///a.ts">a.ts</a> <img src="/demo.png" alt="示意图" /></p></div>`;
		const md = selectionToMarkdown(selectElementContents(document.querySelector("#root")!));
		expect(md).toBe("[官网](https://example.com) a.ts ![示意图](/demo.png)");
	});

	it("整块选中 LenDeck 代码块时忽略行号与操作栏并还原语言", () => {
		document.body.innerHTML = `<div id="root"><div class="codeblock"><div class="codeblock-actions"><button class="codeblock-fold-btn"><span class="codeblock-fold-meta">ts · 2 lines</span></button><button>复制</button></div><pre><div class="code-line"><span class="code-num">1</span><code class="code-line-body">const a = 1;</code></div><div class="code-line"><span class="code-num">2</span><code class="code-line-body">console.log(a);</code></div></pre></div></div>`;
		const md = selectionToMarkdown(selectElementContents(document.querySelector("#root")!));
		expect(md).toBe("```ts\nconst a = 1;\nconsole.log(a);\n```");
	});

	it("选区完全落在代码块内部时直接返回纯代码文本（去行号、无围栏）", () => {
		document.body.innerHTML = `<div class="codeblock"><pre><div class="code-line"><span class="code-num">1</span><code class="code-line-body">const a = 1;</code></div><div class="code-line"><span class="code-num">2</span><code class="code-line-body">const b = 2;</code></div></pre></div>`;
		const range = document.createRange();
		const lines = document.querySelectorAll(".code-line");
		range.setStartBefore(lines[0]);
		range.setEndAfter(lines[1]);
		const selection = window.getSelection()!;
		selection.removeAllRanges();
		selection.addRange(range);
		expect(selectionToMarkdown(selection)).toBe("const a = 1;\nconst b = 2;");
	});

	it("还原嵌套列表、任务列表与引用", () => {
		document.body.innerHTML = `<div id="root"><blockquote><p>提示文字</p></blockquote><ul><li>第一项<ul><li>子项</li></ul></li><li><input type="checkbox" checked />已完成</li><li><input type="checkbox" />待办</li></ul></div>`;
		const md = selectionToMarkdown(selectElementContents(document.querySelector("#root")!));
		expect(md).toBe("> 提示文字\n\n- 第一项\n  - 子项\n- [x] 已完成\n- [ ] 待办");
	});

	it("还原 GFM 表格与 KaTeX 公式", () => {
		document.body.innerHTML = `<div id="root"><table><thead><tr><th>列A</th><th>列B</th></tr></thead><tbody><tr><td>1</td><td>a|b</td></tr></tbody></table><p>公式：<span class="katex"><span class="katex-mathml"><annotation encoding="application/x-tex">E=mc^2</annotation></span><span class="katex-html">Emc2</span></span></p></div>`;
		const md = selectionToMarkdown(selectElementContents(document.querySelector("#root")!));
		expect(md).toBe("| 列A | 列B |\n| --- | --- |\n| 1 | a\\|b |\n\n公式：$E=mc^2$");
	});
});
