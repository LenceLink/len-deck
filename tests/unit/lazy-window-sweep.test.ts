// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useLazyWindowSweep } from "../../web/src/hooks/useLazyWindowSweep";
import { PROGRAMMATIC_SCROLL_GRACE_MS } from "../../web/src/components/use-chat-scroll";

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
				hidden,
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

	it("compensates scrollTop when hidden changes shift the top visible anchor", () => {
		let scrollTop = 500;
		let anchorTop = 40;
		let triggerResize = false;

		function AnchorHarness() {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const elsRef = useRef(new Map<string, HTMLDivElement>());
			const virtualOnRef = useRef(true);
			const [hidden, setHidden] = useState<Set<string>>(() => new Set(["above"]));
			const hiddenRef = useRef(hidden);
			hiddenRef.current = hidden;
			const alwaysRef = useRef(new Set<string>());
			const fpRef = useRef(
				new Map<string, number>([
					["above", 10],
					["vis", 20],
				]),
			);
			const stickRef = useRef(false);
			const anchorLockRef = useRef(false);

			// 模拟 above 从 hidden 挂载后，vis 被向下推了 240px
			if (!hidden.has("above") && triggerResize) {
				anchorTop = 280;
			}

			useLazyWindowSweep({
				scrollRef,
				elsRef,
				virtualOnRef,
				hidden,
				hiddenRef,
				alwaysRef,
				fpRef,
				stickRef,
				anchorLockRef,
				setHidden,
				recordMeasured: () => {},
				liveMessagesLength: 40,
				visibleMessagesLength: 40,
				conversationId: "c1",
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
							Object.defineProperty(el, "scrollTop", {
								configurable: true,
								get: () => scrollTop,
								set: (v: number) => {
									scrollTop = v;
								},
							});
							el.getBoundingClientRect = () =>
								({
									top: 0,
									bottom: 600,
									left: 0,
									right: 390,
									width: 390,
									height: 600,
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
									top: -200,
									bottom: 20,
									left: 0,
									right: 390,
									width: 390,
									height: 220,
									x: 0,
									y: -200,
									toJSON: () => ({}),
								}) as DOMRect;
							elsRef.current.set("above", el);
						}
					},
				}),
				createElement("div", {
					ref: (el: HTMLDivElement | null) => {
						if (el) {
							el.getBoundingClientRect = () =>
								({
									top: anchorTop,
									bottom: anchorTop + 100,
									left: 0,
									right: 390,
									width: 390,
									height: 100,
									x: 0,
									y: anchorTop,
									toJSON: () => ({}),
								}) as DOMRect;
							elsRef.current.set("vis", el);
						}
					},
				}),
			);
		}

		triggerResize = true;
		act(() => {
			root.render(createElement(AnchorHarness));
		});
		act(() => {
			vi.advanceTimersByTime(150);
		});

		// vis 从 top=40 漂移到 top=280，scrollTop 应自动补偿 +240 -> 740
		expect(scrollTop).toBe(740);
	});

	it("advances the shared progUntilRef before writing scrollTop for drift compensation", () => {
		let scrollTop = 500;
		let anchorTop = 40;
		let triggerResize = false;
		let progUntilRef = { current: 0 } as { current: number };

		function ProgHarness() {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const elsRef = useRef(new Map<string, HTMLDivElement>());
			const virtualOnRef = useRef(true);
			const [hidden, setHidden] = useState<Set<string>>(() => new Set(["above"]));
			const hiddenRef = useRef(hidden);
			hiddenRef.current = hidden;
			const alwaysRef = useRef(new Set<string>());
			const fpRef = useRef(
				new Map<string, number>([
					["above", 10],
					["vis", 20],
				]),
			);
			const stickRef = useRef(false);
			const anchorLockRef = useRef(false);
			const progRef = useRef(0);
			progUntilRef = progRef;

			if (!hidden.has("above") && triggerResize) anchorTop = 280;

			useLazyWindowSweep({
				scrollRef,
				elsRef,
				virtualOnRef,
				hidden,
				hiddenRef,
				alwaysRef,
				fpRef,
				stickRef,
				anchorLockRef,
				progUntilRef: progRef,
				setHidden,
				recordMeasured: () => {},
				liveMessagesLength: 40,
				visibleMessagesLength: 40,
				conversationId: "c1",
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
							Object.defineProperty(el, "scrollTop", {
								configurable: true,
								get: () => scrollTop,
								set: (v: number) => {
									scrollTop = v;
								},
							});
							el.getBoundingClientRect = () =>
								({
									top: 0,
									bottom: 600,
									left: 0,
									right: 390,
									width: 390,
									height: 600,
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
									top: -200,
									bottom: 20,
									left: 0,
									right: 390,
									width: 390,
									height: 220,
									x: -200,
									y: -200,
									toJSON: () => ({}),
								}) as DOMRect;
							elsRef.current.set("above", el);
						}
					},
				}),
				createElement("div", {
					ref: (el: HTMLDivElement | null) => {
						if (el) {
							el.getBoundingClientRect = () =>
								({
									top: anchorTop,
									bottom: anchorTop + 100,
									left: 0,
									right: 390,
									width: 390,
									height: 100,
									x: 0,
									y: anchorTop,
									toJSON: () => ({}),
								}) as DOMRect;
							elsRef.current.set("vis", el);
						}
					},
				}),
			);
		}

		triggerResize = true;
		act(() => {
			root.render(createElement(ProgHarness));
		});
		expect(progUntilRef.current).toBe(0);
		act(() => {
			vi.advanceTimersByTime(150);
		});

		// 漂移补偿写了 scrollTop（+240），且写入前已把宽限截止推进到 Date.now()+GRACE 之后
		expect(scrollTop).toBe(740);
		expect(progUntilRef.current).toBeGreaterThanOrEqual(Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS);
	});

	it("does not touch progUntilRef when no programmatic scrollTop write happens", () => {
		let progUntilRef = { current: 0 } as { current: number };

		function IdleHarness() {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const elsRef = useRef(new Map<string, HTMLDivElement>());
			const virtualOnRef = useRef(true);
			const [hidden, setHidden] = useState<Set<string>>(() => new Set());
			const hiddenRef = useRef(hidden);
			hiddenRef.current = hidden;
			const alwaysRef = useRef(new Set<string>());
			const fpRef = useRef(new Map<string, number>());
			const stickRef = useRef(false);
			const anchorLockRef = useRef(false);
			const progRef = useRef(0);
			progUntilRef = progRef;

			useLazyWindowSweep({
				scrollRef,
				elsRef,
				virtualOnRef,
				hidden,
				hiddenRef,
				alwaysRef,
				fpRef,
				stickRef,
				anchorLockRef,
				progUntilRef: progRef,
				setHidden,
				recordMeasured: () => {},
				liveMessagesLength: 40,
				visibleMessagesLength: 40,
				conversationId: "c1",
				sessionFile: null,
				quietActive: false,
				searchOpen: false,
				cancelSettle: () => {},
			});

			return createElement("div", {
				ref: (el: HTMLDivElement | null) => {
					scrollRef.current = el;
					if (el)
						el.getBoundingClientRect = () =>
							({
								top: 0,
								bottom: 600,
								left: 0,
								right: 390,
								width: 390,
								height: 600,
								x: 0,
								y: 0,
								toJSON: () => ({}),
							}) as DOMRect;
				},
			});
		}

		act(() => {
			root.render(createElement(IdleHarness));
		});
		act(() => {
			vi.advanceTimersByTime(150);
		});

		// 无挂载变化、无锚点，不写 scrollTop，宽限截止保持为 0
		expect(progUntilRef.current).toBe(0);
	});
});
