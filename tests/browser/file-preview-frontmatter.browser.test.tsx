import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
import { FilePreview } from "../../web/src/components/FilePreview";
import { LanguageProvider } from "../../web/src/i18n";
import { setAppSend } from "../../web/src/app-globals";
import type { FileContent } from "../../web/src/types";

/** 等待两帧并留少量排版时间，确保 React 提交与浏览器布局完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
	await new Promise<void>((resolve) => setTimeout(resolve, 40));
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: React.ReactNode): void {
	activeHost = document.createElement("div");
	document.body.appendChild(activeHost);
	activeRoot = createRoot(activeHost);
	activeRoot.render(node);
}

beforeEach(() => {
	setAppSend(() => true);
});

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	setAppSend(null);
	await flushLayout();
});

function markdownContent(text: string): FileContent {
	return {
		path: "/tmp/SKILL.md",
		name: "SKILL.md",
		kind: "text",
		text,
		truncated: false,
		binary: false,
		lines: text.split("\n").length,
		size: text.length,
	};
}

function renderPreview(text: string): void {
	mount(
		<LanguageProvider>
			<FilePreview
				file={{ path: "/tmp/SKILL.md", name: "SKILL.md" }}
				content={markdownContent(text)}
				onAddLines={() => undefined}
				onAttach={() => undefined}
				onClose={() => undefined}
			/>
		</LanguageProvider>,
	);
}

describe("文件预览 Markdown frontmatter 展示回归", () => {
	it("frontmatter 以可折叠卡片显示在正文顶部，正文不出现水平线", async () => {
		await page.viewport(900, 800);
		renderPreview("---\nname: session-log-audit\ndescription: 演示 frontmatter\n---\n# 正文标题\n\n正文内容");
		await vi.waitFor(() => {
			expect(document.querySelector(".fp-markdown .fp-frontmatter summary")?.textContent).toBe("YAML Frontmatter");
		});
		await flushLayout();

		const fm = document.querySelector<HTMLDetailsElement>(".fp-markdown .fp-frontmatter");
		expect(fm).not.toBeNull();
		expect(fm!.open).toBe(true);
		expect(fm!.querySelector("summary")?.textContent).toBe("YAML Frontmatter");
		expect(fm!.querySelector("pre code")?.textContent).toBe("name: session-log-audit\ndescription: 演示 frontmatter");

		// frontmatter 卡片不被通用 .fp-markdown details 的内边距撑开，长文本允许自动换行
		expect(getComputedStyle(fm!).padding).toBe("0px");
		expect(getComputedStyle(fm!.querySelector("pre")!).whiteSpace).toBe("pre-wrap");

		// 正文正常渲染，且 frontmatter 首尾 --- 不再被解析成水平线
		expect(document.querySelector(".fp-markdown .md h1")?.textContent).toBe("正文标题");
		expect(document.querySelector(".fp-markdown .md hr")).toBeNull();

		// 支持手动折叠
		fm!.querySelector("summary")!.click();
		await flushLayout();
		expect(fm!.open).toBe(false);
	});

	it("普通 Markdown（无合法 frontmatter）不显示卡片且保留正文水平线", async () => {
		await page.viewport(900, 800);
		renderPreview("# 标题\n\n---\n\n正文");
		await flushLayout();

		expect(document.querySelector(".fp-frontmatter")).toBeNull();
		expect(document.querySelectorAll(".fp-markdown .md hr").length).toBe(1);
	});
});
