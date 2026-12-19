// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { HoverDetail } from "../../web/src/components/HoverDetail.js";

let root: Root | null = null;

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

function Harness({ enabled }: { enabled: boolean }) {
	const ref = useRef<HTMLButtonElement>(null);
	return createElement(
		"div",
		null,
		createElement("button", { type: "button", ref }, "选项"),
		createElement(HoverDetail, { anchorRef: ref, enabled, children: "详情描述" }),
	);
}

const bubble = () => document.querySelector(".set-tip-bubble");

describe("HoverDetail enabled 控制", () => {
	it("enabled=false 时触发 mouseenter 与 focus 均不弹出气泡", () => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root!.render(createElement(Harness, { enabled: false }));
		});
		const btn = container.querySelector("button")!;
		act(() => {
			btn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
			btn.dispatchEvent(new FocusEvent("focus", { bubbles: false }));
		});
		expect(bubble()).toBeNull();
	});

	it("enabled=true 时 mouseenter 弹出气泡，切为 false 时立即收起", () => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root!.render(createElement(Harness, { enabled: true }));
		});
		const btn = container.querySelector("button")!;
		act(() => {
			btn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
		});
		expect(bubble()?.textContent).toBe("详情描述");

		act(() => {
			root!.render(createElement(Harness, { enabled: false }));
		});
		expect(bubble()).toBeNull();
	});
});

describe("HoverDetail 触屏点击切换", () => {
	function TapHarness({ onParentClick }: { onParentClick?: () => void }) {
		const ref = useRef<HTMLDivElement>(null);
		return createElement(
			"button",
			{ type: "button", onClick: onParentClick },
			createElement("div", { ref }, "被截断的描述"),
			createElement(HoverDetail, { anchorRef: ref, hover: false, tapToggle: true, children: "完整描述" }),
		);
	}

	it("点击锚点切换浮层且不触发外层按钮点击，点击外部或 Esc 关闭", () => {
		const container = document.createElement("div");
		document.body.appendChild(container);
		let parentClicks = 0;
		root = createRoot(container);
		act(() => {
			root!.render(createElement(TapHarness, { onParentClick: () => parentClicks++ }));
		});
		const desc = container.querySelector("div")!;

		act(() => {
			desc.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(bubble()?.textContent).toBe("完整描述");
		expect(parentClicks).toBe(0);

		// 再次点击锚点收起
		act(() => {
			desc.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(bubble()).toBeNull();

		// 重新打开后点击外部关闭
		act(() => {
			desc.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(bubble()).not.toBeNull();
		act(() => {
			document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		});
		expect(bubble()).toBeNull();

		// 重新打开后按 Esc 关闭
		act(() => {
			desc.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		act(() => {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(bubble()).toBeNull();
	});
});
