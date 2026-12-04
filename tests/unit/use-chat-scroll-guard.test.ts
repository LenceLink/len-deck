// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

describe("useChatScroll — 误触保护与触摸惯性窗口", () => {
	let container: HTMLDivElement | null = null;
	let root: ReturnType<typeof createRoot> | null = null;

	afterEach(() => {
		if (root) act(() => root?.unmount());
		container?.remove();
		root = null;
		container = null;
		vi.useRealTimers();
	});

	function mountHarness() {
		let latest: UseChatScrollReturn | null = null;
		const scrollEl = document.createElement("div");
		let st = 500;
		Object.defineProperty(scrollEl, "scrollHeight", { value: 2000, configurable: true });
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => st,
			set: (v: number) => {
				st = v;
			},
			configurable: true,
		});

		function Harness() {
			const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
			const ret = useChatScroll({
				scrollRef,
				messages: [],
				questions: [],
				hasEarlier: false,
				loadEarlier: () => {},
				scheduleActiveFromScroll: () => {},
				scheduleSweep: () => {},
			});
			latest = ret;
			return createElement("div");
		}

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root?.render(createElement(Harness));
		});
		return {
			get api() {
				return latest!;
			},
			setScrollTop(v: number) {
				st = v;
			},
			getScrollTop() {
				return st;
			},
		};
	}

	it("用户滚动/滑动后 200ms 内 isRecentUserScroll(200) 为 true，超过 200ms 后恢复 false", () => {
		vi.useFakeTimers();
		vi.setSystemTime(10000);
		const h = mountHarness();
		expect(h.api.isRecentUserScroll(200)).toBe(false);

		act(() => {
			h.api.handleTouchStart({ touches: [{ clientY: 300 }] } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 340 }] } as any);
		});
		expect(h.api.isRecentUserScroll(200)).toBe(true);

		vi.advanceTimersByTime(150);
		expect(h.api.isRecentUserScroll(200)).toBe(true);

		vi.advanceTimersByTime(60);
		expect(h.api.isRecentUserScroll(200)).toBe(false);
	});

	it("手机端上滑并在 touchend 后 1000ms 发生惯性滚动，仍保持脱离吸底不被拉回", () => {
		vi.useFakeTimers();
		vi.setSystemTime(20000);
		const h = mountHarness();

		act(() => {
			h.api.handleTouchStart({ touches: [{ clientY: 300 }] } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 360 }] } as any);
			window.dispatchEvent(new Event("touchend"));
		});
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);

		// 超过原 800ms、仍在 1800ms 触摸惯性保护窗口内
		vi.advanceTimersByTime(1000);
		act(() => {
			h.setScrollTop(300);
			h.api.onScroll();
		});
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.getScrollTop()).toBe(300);
	});
});
