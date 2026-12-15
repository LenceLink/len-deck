// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageLightbox } from "../../web/src/components/ImageLightbox.js";
import { SearchBar } from "../../web/src/components/SearchBar.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { resetOverlayStack } from "../../web/src/overlay-stack.js";
import { pushEscapeHandler, resetEscapeStack } from "../../web/src/shortcut-stack.js";

vi.mock("../../web/src/components/ImageAnnotationEditor", async () => {
	const React = await import("react");
	return {
		ImageAnnotationEditor: ({ onSave }: { onSave: (dataUrl: string) => void | Promise<void> }) =>
			React.createElement(
				"button",
				{
					type: "button",
					"data-testid": "fake-annotation-save",
					onClick: () => onSave("data:image/png;base64,edited"),
				},
				"save",
			),
	};
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

let roots: Root[] = [];
let hosts: HTMLDivElement[] = [];

function mount(element: ReactNode): { root: Root; host: HTMLDivElement } {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	roots.push(root);
	hosts.push(host);
	act(() => root.render(element));
	return { root, host };
}

beforeEach(() => {
	localStorage.setItem("pi-web-ui:lang", "zh");
	vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
	vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
});

afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount());
	for (const host of hosts.splice(0)) host.remove();
	resetEscapeStack();
	resetOverlayStack();
	vi.restoreAllMocks();
});

describe("TerminalPanel 修复守卫", () => {
	it("长按提示走 JSX 表达式，复制浮层层级接叠栈而不是写死 100020", () => {
		const source = read("web/src/components/TerminalPanel.tsx");
		expect(source).toContain('{t("terminalLongPressHint")}');
		expect(source).not.toMatch(/>\s*t\("terminalLongPressHint"\)\s*</);
		expect(source).not.toContain("zIndex: 100020");
		expect(source).toContain("useOverlayZIndex(copyModalText !== null)");
	});
});

describe("SearchBar Escape 叠栈", () => {
	it("Escape 走 shortcut-stack 顺序，不抢占更晚打开的浮层", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		const onClose = vi.fn();
		const { root } = mount(
			createElement(
				LanguageProvider,
				null,
				createElement(SearchBar, {
					containerRef: { current: container },
					messages: [],
					collapsedIds: new Set<string>(),
					toolResults: new Map(),
					onExpand: () => {},
					open: true,
					onClose,
				}),
			),
		);
		try {
			const releaseTop = pushEscapeHandler(() => true);
			await act(async () => {
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(onClose).not.toHaveBeenCalled();

			releaseTop();
			await act(async () => {
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			act(() => root.unmount());
			container.remove();
			roots = roots.filter((item) => item !== root);
		}
	});
});

describe("ImageLightbox 标注预览状态", () => {
	it("应用标注产生新 previewSrc 时保留全屏与缩放，仅切换原图 src 时重置", async () => {
		const onClose = vi.fn();
		const render = (src: string) =>
			createElement(LanguageProvider, null, createElement(ImageLightbox, { src, alt: "pic", onClose }));
		const { root } = mount(render("data:image/png;base64,orig"));
		try {
			const img = document.querySelector(".img-lightbox img") as HTMLImageElement;
			expect(img).not.toBeNull();
			Object.defineProperty(img, "naturalWidth", { value: 120, configurable: true });
			Object.defineProperty(img, "naturalHeight", { value: 80, configurable: true });
			await act(async () => {
				img.dispatchEvent(new Event("load"));
			});

			const actualSize = document.querySelector<HTMLButtonElement>('[data-tip="原始尺寸"]')!;
			expect(actualSize.disabled).toBe(false);
			await act(async () => actualSize.click());
			expect(document.querySelector(".img-lightbox-zoom")?.textContent).toBe("100%");

			const annotate = document.querySelector<HTMLButtonElement>('[data-tip="标注图片"]')!;
			await act(async () => annotate.click());
			expect(document.querySelector(".img-lightbox")?.getAttribute("data-fullscreen")).toBe("true");
			const save = document.querySelector<HTMLButtonElement>('[data-testid="fake-annotation-save"]')!;
			await act(async () => save.click());

			expect(document.querySelector(".img-lightbox")?.getAttribute("data-fullscreen")).toBe("true");
			expect(document.querySelector(".img-lightbox-zoom")?.textContent).toBe("100%");
			expect(document.querySelector(".img-lightbox img")?.getAttribute("src")).toBe("data:image/png;base64,edited");

			await act(async () => {
				root.render(render("data:image/png;base64,next"));
			});
			expect(document.querySelector(".img-lightbox")?.getAttribute("data-fullscreen")).toBeNull();
			expect(document.querySelector(".img-lightbox-zoom")).toBeNull();
			expect(document.querySelector(".img-lightbox img")?.getAttribute("src")).toBe("data:image/png;base64,next");
		} finally {
			act(() => root.unmount());
		}
	});
});

describe("MessageList 流式时间戳 Map 优化守卫", () => {
	it("prevUserTsMap 仅随 liveMessages 重建，流式消息只做 O(1) 补充", () => {
		const source = read("web/src/components/MessageList.tsx");
		const begin = source.indexOf("const prevUserTsMap = useMemo(");
		const end = source.indexOf("const [editRequest", begin);
		expect(begin).toBeGreaterThan(-1);
		const block = source.slice(begin, end);
		expect(block).toContain("for (const message of liveMessages)");
		expect(block).toContain("}, [liveMessages]);");
		expect(block).toContain("visibleStreamingMessage && !prevUserTsMap.has(visibleStreamingMessage.id)");
	});
});

describe("SCMPanel 修复守卫", () => {
	it("applyScmData 通过 tRef 读取最新语言；拖拽监听含 pointercancel 且卸载清理", () => {
		const source = read("web/src/components/SCMPanel.tsx");
		expect(source).toContain("const tRef = useRef(t);");
		expect(source).toContain("tRef.current = t;");
		const begin = source.indexOf("const applyScmData = useCallback(");
		const end = source.indexOf("useEffect(() => {\n\t\tconst data = chat.scmData", begin);
		expect(begin).toBeGreaterThan(-1);
		const block = source.slice(begin, end);
		expect(block).toContain('tRef.current("scmQueryFailedShort")');
		expect(block).toContain('tRef.current("scmGenMsgFail")');
		expect(block).not.toMatch(/\bt\("scmQueryFailedShort"\)/);
		expect(block).not.toMatch(/\bt\("scmGenMsgFail"\)/);
		expect(source).toContain('window.addEventListener("pointercancel", cancel)');
		expect(source).toContain('window.removeEventListener("pointercancel", cancel)');
		expect(source).toContain('document.body.classList.remove("panel-resizing")');
		expect(source).toContain("dividerDragCleanupRef.current?.();");
	});
});
