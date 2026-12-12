// @vitest-environment jsdom
import { createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSwipeDrawer } from "../../web/src/use-swipe-drawer.js";
import type { DrawerSide } from "../../web/src/swipe-drawer.js";

function makeTouchEvent(type: string, target: EventTarget, clientX: number, clientY: number): Event {
	const ev = new Event(type, { bubbles: true, cancelable: true });
	const touches = type === "touchend" ? [] : [{ clientX, clientY }];
	Object.defineProperty(ev, "touches", { value: touches });
	Object.defineProperty(ev, "target", { value: target });
	return ev;
}

describe("useSwipeDrawer editable focus protection", () => {
	let host: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.useFakeTimers();
		Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		vi.useRealTimers();
	});

	function mountHarness(open: DrawerSide | null, onOpenChange: (side: DrawerSide | null) => void) {
		function Harness() {
			const containerRef = useRef<HTMLDivElement>(null);
			useSwipeDrawer({ enabled: true, open, onOpenChange, container: containerRef });
			return createElement(
				"div",
				{ ref: containerRef, className: "layout" },
				createElement("aside", { className: "panel-drawer drawer-left" }),
				createElement("div", { className: "drawer-backdrop" }),
				createElement("div", { className: "messages" }, "chat"),
				createElement("textarea", { className: "composer-input" }),
			);
		}
		act(() => {
			root.render(createElement(Harness));
		});
		return {
			layout: host.querySelector<HTMLDivElement>(".layout")!,
			messages: host.querySelector<HTMLDivElement>(".messages")!,
			textarea: host.querySelector<HTMLTextAreaElement>(".composer-input")!,
		};
	}

	it("does not trigger drawer swipe when touch starts inside textarea while closed", () => {
		const onOpenChange = vi.fn();
		const { layout, textarea } = mountHarness(null, onOpenChange);

		layout.dispatchEvent(makeTouchEvent("touchstart", textarea, 40, 600));
		layout.dispatchEvent(makeTouchEvent("touchmove", textarea, 200, 602));
		layout.dispatchEvent(makeTouchEvent("touchend", textarea, 200, 602));

		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("suppresses accidental textarea focus right after drawer swipe finishes", () => {
		const onOpenChange = vi.fn();
		const { layout, messages, textarea } = mountHarness(null, onOpenChange);

		layout.dispatchEvent(makeTouchEvent("touchstart", messages, 40, 300));
		layout.dispatchEvent(makeTouchEvent("touchmove", messages, 220, 302));
		layout.dispatchEvent(makeTouchEvent("touchend", messages, 220, 302));

		expect(onOpenChange).toHaveBeenCalledWith("left");

		// 模拟松手后的合成聚焦事件落到底层输入框
		textarea.focus();
		expect(document.activeElement).not.toBe(textarea);

		// 超过短窗口后恢复正常聚焦能力
		vi.advanceTimersByTime(400);
		textarea.focus();
		expect(document.activeElement).toBe(textarea);
	});

	it("still swallows ghost click right after swipe when no new touch started", () => {
		const onOpenChange = vi.fn();
		const { layout, messages } = mountHarness(null, onOpenChange);
		const onClick = vi.fn();
		messages.addEventListener("click", onClick);

		layout.dispatchEvent(makeTouchEvent("touchstart", messages, 40, 300));
		layout.dispatchEvent(makeTouchEvent("touchmove", messages, 220, 302));
		layout.dispatchEvent(makeTouchEvent("touchend", messages, 220, 302));

		expect(onOpenChange).toHaveBeenCalledWith("left");

		// 松手后无新触摸直接产生的合成 ghost click 仍应被吞掉
		messages.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		expect(onClick).not.toHaveBeenCalled();
	});

	it("does not swallow a fresh tap click inside the drawer within 400ms after swipe open", () => {
		const onOpenChange = vi.fn();
		const { layout, messages } = mountHarness(null, onOpenChange);
		const drawerBtn = document.createElement("button");
		layout.querySelector(".drawer-left")!.appendChild(drawerBtn);
		const onDrawerClick = vi.fn();
		drawerBtn.addEventListener("click", onDrawerClick);

		layout.dispatchEvent(makeTouchEvent("touchstart", messages, 40, 300));
		layout.dispatchEvent(makeTouchEvent("touchmove", messages, 220, 302));
		layout.dispatchEvent(makeTouchEvent("touchend", messages, 220, 302));
		expect(onOpenChange).toHaveBeenCalledWith("left");

		// 200ms 内用户发起全新点击（touchstart -> touchend -> click），不应被上次滑动的 suppressNextClick 吞掉
		vi.advanceTimersByTime(200);
		drawerBtn.dispatchEvent(makeTouchEvent("touchstart", drawerBtn, 120, 180));
		drawerBtn.dispatchEvent(makeTouchEvent("touchend", drawerBtn, 120, 180));
		drawerBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

		expect(onDrawerClick).toHaveBeenCalledTimes(1);
	});
});
