// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { Message } from "../../web/src/components/Message.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage } from "../../web/src/types.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MODEL_CSS = readFileSync(join(ROOT, "web", "src", "styles", "message-model.css"), "utf8");

const LONG_MODEL = "wb2api/deepseek-v4.1-flash-merge";

let root: Root | null = null;

function mount(message: UiMessage) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(Message, {
					message,
					toolResults: new Map(),
					liveOutputs: new Map(),
					toolStatuses: new Map(),
					streaming: false,
					isLast: false,
				} as unknown as Parameters<typeof Message>[0]),
			),
		);
	});
	return container;
}

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

const baseMessage = {
	id: "a-1-1",
	role: "assistant",
	content: [{ type: "text", text: "hello" }],
	timestamp: 1758120000000,
	model: LONG_MODEL,
} as unknown as UiMessage;

describe("消息头模型名：点击查看完整名称", () => {
	it("模型名渲染成可点击按钮，aria-label 是完整名称", () => {
		const container = mount(baseMessage);
		const btn = container.querySelector<HTMLButtonElement>("button.msg-model.msg-model-btn");
		expect(btn).not.toBeNull();
		expect(btn!.getAttribute("aria-label")).toBe(LONG_MODEL);
		expect(btn!.textContent).toBe(LONG_MODEL);
		expect(btn!.getAttribute("aria-expanded")).toBe("false");
	});

	it("点击后弹出浮层，展示完整模型名；再点收起", () => {
		const container = mount(baseMessage);
		const btn = container.querySelector<HTMLButtonElement>("button.msg-model.msg-model-btn")!;
		act(() => btn.click());
		expect(btn.getAttribute("aria-expanded")).toBe("true");
		const pop = document.body.querySelector(".msg-model-popover");
		expect(pop).not.toBeNull();
		expect(pop!.textContent).toBe(LONG_MODEL);

		act(() => btn.click());
		expect(btn.getAttribute("aria-expanded")).toBe("false");
		expect(document.body.querySelector(".msg-model-popover")).toBeNull();
	});

	it("鼠标悬停展开后点击不再收起（避免“点一下就消失”）", () => {
		const container = mount(baseMessage);
		const btn = container.querySelector<HTMLButtonElement>("button.msg-model.msg-model-btn")!;
		const enter = new MouseEvent("pointerover", { bubbles: true });
		Object.defineProperty(enter, "pointerType", { value: "mouse" });
		act(() => {
			btn.dispatchEvent(enter);
		});
		expect(btn.getAttribute("aria-expanded")).toBe("true");
		act(() => btn.click());
		expect(btn.getAttribute("aria-expanded")).toBe("true");
		expect(document.body.querySelector(".msg-model-popover")?.textContent).toBe(LONG_MODEL);
	});

	it("样式：按钮复位并允许浮层内长名称换行", () => {
		expect(MODEL_CSS).toMatch(/\.msg-model\.msg-model-btn\s*\{[^}]*cursor:\s*pointer/s);
		expect(MODEL_CSS).toMatch(/\.msg-model\.msg-model-btn\s*\{[^}]*background:\s*transparent/s);
		expect(MODEL_CSS).toMatch(/\.msg-model-popover\s*\{[^}]*white-space:\s*normal/s);
		expect(MODEL_CSS).toMatch(/\.msg-model-popover\s*\{[^}]*overflow-wrap:\s*anywhere/s);
	});
});
