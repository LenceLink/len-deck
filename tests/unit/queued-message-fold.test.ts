// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { Message } from "../../web/src/components/Message.js";
import { QueuedMessage } from "../../web/src/components/MessageListWidgets.js";
import { userLayoutChangeGeneration } from "../../web/src/components/scroll-viewport-controller.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { PromptAttachment, UiMessage } from "../../web/src/types.js";

const LONG_TEXT = Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 行长文本内容`).join("\n");

let root: Root | null = null;
let originalScrollHeight: PropertyDescriptor | undefined;

function mount(node: React.ReactElement) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(LanguageProvider, null, node));
	});
	return container;
}

/** jsdom 不做布局，scrollHeight 恒为 0；这里模拟真实浏览器里超过 220px 的正文。 */
function setScrollHeight(value: number) {
	Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
		configurable: true,
		get: () => value,
	});
}

beforeEach(() => {
	originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
});

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
	if (originalScrollHeight) {
		Object.defineProperty(HTMLElement.prototype, "scrollHeight", originalScrollHeight);
	}
});

describe("排队/插队长消息折叠", () => {
	it("超过 220px 时默认折叠，按钮可展开/收起", () => {
		setScrollHeight(500);
		const container = mount(createElement(QueuedMessage, { kind: "steer", text: LONG_TEXT, index: 0 }));
		const wrap = container.querySelector(".user-msg-fold-wrap");
		expect(wrap).not.toBeNull();
		expect(wrap!.className).toContain("is-folded");
		const btn = container.querySelector<HTMLButtonElement>(".user-msg-fold-btn");
		expect(btn).not.toBeNull();
		const foldedLabel = btn!.textContent;
		const genBefore = userLayoutChangeGeneration();
		act(() => btn!.click());
		expect(container.querySelector(".user-msg-fold-wrap")!.className).not.toContain("is-folded");
		expect(container.querySelector<HTMLButtonElement>(".user-msg-fold-btn")!.textContent).not.toBe(foldedLabel);
		// 调用链守卫：折叠钮点击必须登记「用户显式改布局」（否则自由浏览阅读锚点补偿会把刚展开的内容顶出视口）
		expect(userLayoutChangeGeneration()).toBe(genBefore + 1);
		act(() => container.querySelector<HTMLButtonElement>(".user-msg-fold-btn")!.click());
		expect(container.querySelector(".user-msg-fold-wrap")!.className).toContain("is-folded");
		expect(userLayoutChangeGeneration()).toBe(genBefore + 2);
	});

	it("未超过阈值时只保留首帧限高，不出现折叠按钮", () => {
		setScrollHeight(120);
		const container = mount(createElement(QueuedMessage, { kind: "followUp", text: "短消息", index: 0 }));
		const wrap = container.querySelector(".user-msg-fold-wrap");
		expect(wrap).not.toBeNull();
		expect(wrap!.className).toContain("is-clamped");
		expect(container.querySelector(".user-msg-fold-btn")).toBeNull();
	});

	it("引用卡 / 附件 / 图片不进入折叠容器", () => {
		setScrollHeight(500);
		const attachments: PromptAttachment[] = [
			{ path: "", mode: "quote", quote: { text: "被引用片段", messageId: "m1", role: "assistant" } },
			{ path: "/tmp/a.txt", mode: "reference", name: "a.txt" },
			{ path: "", name: "a.png", mimeType: "image/png", imageData: "AAAA" },
		];
		const container = mount(createElement(QueuedMessage, { kind: "steer", text: LONG_TEXT, index: 0, attachments }));
		const wrap = container.querySelector(".user-msg-fold-wrap");
		expect(wrap).not.toBeNull();
		expect(container.querySelector(".quote-card")).not.toBeNull();
		expect(container.querySelector(".queued-attachments")).not.toBeNull();
		expect(container.querySelector(".msg-images")).not.toBeNull();
		expect(wrap!.querySelector(".quote-card")).toBeNull();
		expect(wrap!.querySelector(".queued-attachments")).toBeNull();
		expect(wrap!.querySelector(".msg-images")).toBeNull();
	});

	it("正式用户长消息沿用同一份折叠判定", () => {
		setScrollHeight(500);
		const message = {
			id: "u-1",
			role: "user",
			content: [{ type: "text", text: LONG_TEXT }],
			timestamp: 1758120000000,
		} as unknown as UiMessage;
		const container = mount(
			createElement(Message, {
				message,
				toolResults: new Map(),
				liveOutputs: new Map(),
				toolStatuses: new Map(),
				streaming: false,
				isLast: true,
			} as unknown as Parameters<typeof Message>[0]),
		);
		expect(container.querySelector(".user-msg-fold-wrap")!.className).toContain("is-folded");
		expect(container.querySelector(".user-msg-fold-btn")).not.toBeNull();
	});
});
