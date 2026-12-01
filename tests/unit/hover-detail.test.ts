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
