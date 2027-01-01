// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { MarkdownBody } from "../../web/src/components/Markdown.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { setAppSend } from "../../web/src/app-globals.js";
import { registerFilePreviewHost, resetFilePreviewHost } from "../../web/src/file-preview-bridge.js";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(text: string) {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, createElement(MarkdownBody, { text })));
	});
	return container;
}

function click(el: Element | null) {
	if (!el) throw new Error("click target missing");
	act(() => {
		el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
	});
}

beforeEach(() => {
	setAppSend(null);
	resetFilePreviewHost();
});

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	container = null;
	document.body.innerHTML = "";
	setAppSend(null);
	resetFilePreviewHost();
});

describe("Markdown 路径点击保留行号", () => {
	it("行内代码路径把 :行号 转成 #L 锚点发给 open_path", () => {
		const send = vi.fn(() => true);
		setAppSend(send);
		const el = mount("看 `/root/lbrain/cus-tools/acc-switch/agy-switch:1822` 结束");
		click(el.querySelector("a.path-pill-code"));
		expect(send).toHaveBeenCalledWith({
			type: "open_path",
			path: "/root/lbrain/cus-tools/acc-switch/agy-switch#L1822",
		});
	});

	it("行内代码的 行:列 只保留行号", () => {
		const send = vi.fn(() => true);
		setAppSend(send);
		const el = mount("`/root/a/b.py:12:5`");
		click(el.querySelector("a.path-pill-code"));
		expect(send).toHaveBeenCalledWith({ type: "open_path", path: "/root/a/b.py#L12" });
	});

	it("普通 Markdown 链接路径同样保留行号", () => {
		const send = vi.fn(() => true);
		setAppSend(send);
		const el = mount("[打开](/root/a/b.py:12-34)");
		const link = Array.from(el.querySelectorAll("a")).find((a) => a.textContent === "打开");
		click(link ?? null);
		expect(send).toHaveBeenCalledWith({ type: "open_path", path: "/root/a/b.py#L12-L34" });
	});

	it("pi-path 裸路径链接保留行号", () => {
		const send = vi.fn(() => true);
		setAppSend(send);
		const el = mount("裸路径 /root/a/b.py:99 结束");
		click(el.querySelector("a.path-pill"));
		expect(send).toHaveBeenCalledWith({ type: "open_path", path: "/root/a/b.py#L99" });
	});

	it("含空格的中文裸路径与 行:列-行:列 范围完整发送 open_path", () => {
		const send = vi.fn(() => true);
		setAppSend(send);
		const el = mount("e:\\knowledge\\notebook\\1 工作\\简历\\美团后的简历\\简历.md:40:1-41:230");
		click(el.querySelector("a.path-pill"));
		expect(send).toHaveBeenCalledWith({
			type: "open_path",
			path: "e:\\knowledge\\notebook\\1 工作\\简历\\美团后的简历\\简历.md#L40-L41",
		});
	});

	it("行内代码包含空格分隔的两个路径时不合并为单个路径链接", () => {
		const el = mount(
			"**ast-grep MCP 服务**：`/root/.local/share/ast-grep-mcp/bin/python /root/lbrain/cus-tools/ast-grep-mcp/server.py`",
		);
		expect(el.querySelector("a.path-pill-code")).toBeNull();
		expect(el.querySelector("code")?.textContent).toBe(
			"/root/.local/share/ast-grep-mcp/bin/python /root/lbrain/cus-tools/ast-grep-mcp/server.py",
		);
	});

	it("裸文本中空格分隔的两个路径各自生成独立链接", () => {
		const el = mount("/root/.local/share/ast-grep-mcp/bin/python /root/lbrain/cus-tools/ast-grep-mcp/server.py");
		const links = Array.from(el.querySelectorAll("a.path-pill"));
		expect(links.map((a) => a.textContent)).toEqual([
			"/root/.local/share/ast-grep-mcp/bin/python",
			"/root/lbrain/cus-tools/ast-grep-mcp/server.py",
		]);
	});

	it("pi-file 链接把行号直接交给预览弹窗", () => {
		const open = vi.fn();
		registerFilePreviewHost({ open });
		const el = mount("[文件](pi-file://%2Froot%2Fa%2Fb.py%3A12)");
		click(el.querySelector("button.file-pill"));
		expect(open).toHaveBeenCalledWith({
			path: "/root/a/b.py",
			name: "文件",
			startLine: 12,
			endLine: undefined,
		});
	});
});
