// @vitest-environment jsdom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StreamMarkdown } from "../../web/src/components/StreamMarkdown";

describe("StreamMarkdown 代码块折叠态保持", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("未闭合代码围栏被用户折叠后，闭围栏到达切换为正式渲染时仍保持折叠态", () => {
		// 超过 1500 字符使 useSmoothStreamText 首帧直接全量输出，跳过逐帧 rAF 延迟
		const openFence = `\`\`\`ts\n${"const line = 1;\n".repeat(100)}`;
		act(() => {
			root.render(createElement(StreamMarkdown, { text: openFence, active: true }));
		});
		const btn = container.querySelector<HTMLButtonElement>(".codeblock-fold-btn");
		expect(btn).not.toBeNull();
		expect(btn!.closest("[data-disclosure]")).toBe(btn);
		expect(container.querySelector("pre")).not.toBeNull();

		// 用户在流式未闭合时折叠代码块
		act(() => {
			btn!.click();
		});
		expect(container.querySelector("pre")).toBeNull();
		expect(btn!.getAttribute("aria-expanded")).toBe("false");

		// 闭围栏与后续空行到达，组件从 StreamingCodeBlock 切换为 MarkdownBody，折叠态不得丢失
		const closedFence = `${openFence}\`\`\`\n\n后续说明`;
		act(() => {
			root.render(createElement(StreamMarkdown, { text: closedFence, active: false }));
		});
		const codeblock = container.querySelector(".codeblock");
		expect(codeblock).not.toBeNull();
		expect(codeblock!.classList.contains("is-collapsed")).toBe(true);
		expect(container.querySelector("pre")).toBeNull();
	});

	it("活动段首行非围栏时（正文紧接未闭合围栏）不吞正文、不把围栏行当代码", () => {
		const sample = `看这个：\n\`\`\`python\ndef foo():\n    return 1\n${"# pad\n".repeat(260)}`;
		act(() => {
			root.render(createElement(StreamMarkdown, { text: sample, active: true }));
		});
		expect(container.textContent).toContain("看这个：");
		const codeLines = Array.from(container.querySelectorAll(".code-line-body")).map((el) => el.textContent);
		expect(codeLines[0]).toBe("def foo():");
		expect(codeLines.some((line) => line?.includes("```python"))).toBe(false);
	});

	it("活动段为列表内缩进未闭合围栏时不吞列表项且不保留多余缩进", () => {
		const sample = `- item\n\n  \`\`\`js\n  const x = 1;\n${"  // pad\n".repeat(220)}`;
		act(() => {
			root.render(createElement(StreamMarkdown, { text: sample, active: true }));
		});
		expect(container.querySelector("li")?.textContent).toContain("item");
		const codeLines = Array.from(container.querySelectorAll(".code-line-body")).map((el) => el.textContent);
		expect(codeLines[0]).toBe("const x = 1;");
		expect(codeLines.some((line) => line?.includes("```js"))).toBe(false);
	});
});
