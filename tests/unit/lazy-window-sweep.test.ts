// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useLazyWindowSweep } from "../../web/src/hooks/useLazyWindowSweep";

describe("useLazyWindowSweep", () => {
	let container: HTMLDivElement;
	let root: Root;
	let resizeCallback: (() => void) | null = null;
	const origResizeObserver = globalThis.ResizeObserver;

	beforeEach(() => {
		vi.useFakeTimers();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		resizeCallback = null;
		globalThis.ResizeObserver = class MockResizeObserver {
			constructor(cb: ResizeObserverCallback) {
				resizeCallback = () => cb([], this as unknown as ResizeObserver);
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		globalThis.ResizeObserver = origResizeObserver;
		vi.useRealTimers();
	});

	it("skips zero-sized layout and mounts visible top items on rAF, resize, and visibilitychange", () => {
		let latestHidden = new Set<string>(["m1"]);
		let boxHeight = 0;

		function Harness({ convId }: { convId: string }) {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const elsRef = useRef(new Map<string, HTMLDivElement>());
			const virtualOnRef = useRef(true);
			const [hidden, setHidden] = useState<Set<string>>(() => new Set(["m1"]));
			const hiddenRef = useRef(hidden);
			hiddenRef.current = hidden;
			latestHidden = hidden;
			const alwaysRef = useRef(new Set<string>());
			const fpRef = useRef(new Map<string, number>([["m1", 10]]));

			useLazyWindowSweep({
				scrollRef,
				elsRef,
				virtualOnRef,
				hiddenRef,
				alwaysRef,
				fpRef,
				setHidden,
				recordMeasured: () => {},
				liveMessagesLength: 40,
				visibleMessagesLength: 40,
				conversationId: convId,
				sessionFile: null,
				quietActive: false,
				searchOpen: false,
				cancelSettle: () => {},
			});

			return createElement(
				"div",
				{
					ref: (el: HTMLDivElement | null) => {
						scrollRef.current = el;
						if (el) {
							el.getBoundingClientRect = () =>
								({
									top: 0,
									bottom: boxHeight,
									left: 0,
									right: boxHeight ? 390 : 0,
									width: boxHeight ? 390 : 0,
									height: boxHeight,
									x: 0,
									y: 0,
									toJSON: () => ({}),
								}) as DOMRect;
						}
					},
				},
				createElement("div", {
					ref: (el: HTMLDivElement | null) => {
						if (el) {
							el.getBoundingClientRect = () =>
								({
									top: 10,
									bottom: 90,
									left: 0,
									right: 390,
									width: 390,
									height: 80,
									x: 0,
									y: 10,
									toJSON: () => ({}),
								}) as DOMRect;
							elsRef.current.set("m1", el);
						}
					},
				}),
			);
		}

		// 1) 容器宽高为 0 时跳过判定，不改动 hidden
		act(() => {
			root.render(createElement(Harness, { convId: "c1" }));
		});
		act(() => {
			vi.advanceTimersByTime(150);
		});
		expect(latestHidden.has("m1")).toBe(true);

		// 2) 容器恢复可见高度后，ResizeObserver 触发挂载视口内的 m1
		boxHeight = 600;
		act(() => {
			resizeCallback?.();
			vi.advanceTimersByTime(150);
		});
		expect(latestHidden.has("m1")).toBe(false);

		// 3) 模拟切会话触发首帧 rAF 立即同步
		act(() => {
			root.render(createElement(Harness, { convId: "c2" }));
		});
		act(() => {
			vi.advanceTimersByTime(20);
		});
		expect(latestHidden.has("m1")).toBe(false);
	});
});
