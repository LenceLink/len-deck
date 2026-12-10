// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement, useLayoutEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	createScrollViewportState,
	getElementVisualRect,
	type ScrollViewportState,
} from "../../web/src/components/scroll-viewport-controller";
import { usePrependAnchor } from "../../web/src/hooks/usePrependAnchor";
import type { UiMessage } from "../../web/src/types";

function makeMsg(id: string): UiMessage {
	return {
		id,
		role: "assistant",
		content: [{ type: "text", text: id }],
		timestamp: 1,
	};
}

function mockRect(el: Element, top: number, height: number, width = 320) {
	Object.defineProperty(el, "getBoundingClientRect", {
		configurable: true,
		value: () => ({
			top,
			bottom: top + height,
			left: 0,
			right: width,
			width,
			height,
			x: 0,
			y: top,
			toJSON: () => ({}),
		}),
	});
}

describe("getElementVisualRect", () => {
	it("aggregates non-empty child bounds for display:contents containers whose own rect is 0x0", () => {
		const host = document.createElement("div");
		host.style.display = "contents";
		mockRect(host, 0, 0, 0);

		const c1 = document.createElement("div");
		mockRect(c1, 120, 80, 300);
		const c2 = document.createElement("div");
		mockRect(c2, 210, 90, 300);
		host.append(c1, c2);

		expect(getElementVisualRect(host)).toEqual({ top: 120, bottom: 300, height: 180 });
	});

	it("returns own rect when container has non-zero dimensions", () => {
		const el = document.createElement("div");
		mockRect(el, 50, 140, 300);
		expect(getElementVisualRect(el)).toEqual({ top: 50, bottom: 190, height: 140 });
	});
});

describe("usePrependAnchor", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("compensates scrollTop accurately on prepend even after user scrolls during async wait and across display:contents nodes", () => {
		const itemHeight = 100;
		const prependCount = 5;
		let scrollEl: HTMLDivElement | null = null;
		let triggerPrepend!: () => void;

		function Harness({ reversePagination }: { reversePagination: boolean }) {
			const [messages, setMessages] = useState<UiMessage[]>(() =>
				Array.from({ length: 10 }, (_, i) => makeMsg(`m-${i + 10}`)),
			);
			const [visibleCount, setVisibleCount] = useState(10);
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const viewportRef = useRef<ScrollViewportState>(createScrollViewportState("conv-1"));
			const progUntilRef = useRef(0);

			const visibleMessages =
				reversePagination && visibleCount < messages.length ? messages.slice(-visibleCount) : messages;
			const prevMsgLenRef = useRef<number>(messages.length);

			const { capturePrependAnchor } = usePrependAnchor({
				scrollRef,
				messages,
				visibleMessages,
				convResetKey: "conv-1",
				viewportRef,
				progUntilRef,
			});

			useLayoutEffect(() => {
				const delta = messages.length - prevMsgLenRef.current;
				prevMsgLenRef.current = messages.length;
				if (delta > 0) {
					setVisibleCount((cur) => Math.min(messages.length, cur + delta));
				}
			}, [messages.length]);

			triggerPrepend = () => {
				// 1. 发起请求时抓一次锚点
				capturePrependAnchor();
				// 2. 模拟等待服务端期间用户继续向上滚动（scrollTop 从 350 滚到 120）
				if (scrollRef.current) scrollRef.current.scrollTop = 120;
				// 3. 服务端返回更早 5 条消息
				setMessages((prev) => [...Array.from({ length: prependCount }, (_, i) => makeMsg(`m-${i + 5}`)), ...prev]);
			};

			// 模拟真实布局几何：每个消息占 100px，其中 m-11 模拟 display:contents 工具簇
			return createElement(
				"div",
				{
					ref: (el: HTMLDivElement | null) => {
						scrollRef.current = el;
						scrollEl = el;
						if (el) {
							mockRect(el, 0, 400);
							Object.defineProperty(el, "scrollHeight", {
								configurable: true,
								get: () => visibleMessages.length * itemHeight,
							});
						}
					},
				},
				visibleMessages.map((m, idx) => {
					const isContentsCluster = m.id === "m-11";
					return createElement(
						"div",
						{
							key: m.id,
							"data-lazy-id": m.id,
							style: isContentsCluster ? { display: "contents" } : undefined,
							ref: (el: HTMLDivElement | null) => {
								if (!el) return;
								if (isContentsCluster) {
									mockRect(el, 0, 0, 0);
								} else {
									Object.defineProperty(el, "getBoundingClientRect", {
										configurable: true,
										value: () => {
											const st = scrollRef.current?.scrollTop ?? 0;
											const top = idx * itemHeight - st;
											return {
												top,
												bottom: top + itemHeight,
												left: 0,
												right: 320,
												width: 320,
												height: itemHeight,
												x: 0,
												y: top,
												toJSON: () => ({}),
											};
										},
									});
								}
							},
						},
						isContentsCluster
							? createElement("div", {
									ref: (child: HTMLDivElement | null) => {
										if (!child) return;
										Object.defineProperty(child, "getBoundingClientRect", {
											configurable: true,
											value: () => {
												const st = scrollRef.current?.scrollTop ?? 0;
												const top = idx * itemHeight - st;
												return {
													top,
													bottom: top + itemHeight,
													left: 0,
													right: 320,
													width: 320,
													height: itemHeight,
													x: 0,
													y: top,
													toJSON: () => ({}),
												};
											},
										});
									},
								})
							: m.id,
					);
				}),
			);
		}

		// 同时验证 reversePagination=false（默认）与 reversePagination=true 两种模式
		for (const reversePagination of [false, true]) {
			act(() => {
				root.render(createElement(Harness, { key: String(reversePagination), reversePagination }));
			});
			expect(scrollEl).not.toBeNull();
			scrollEl!.scrollTop = 350;

			act(() => {
				triggerPrepend();
			});

			// 等待期间用户滚到了 scrollTop=120（视口顶部恰好在 display:contents 节点 m-11 内部，top=-20），
			// 前插 5 条共 500px 后，scrollTop 必须精确补偿到 120 + 500 = 620，而非 120（零补偿）或 350+500=850（旧锚点回弹）
			expect(scrollEl!.scrollTop).toBe(120 + prependCount * itemHeight);
		}
	});

	it("restores original anchor instead of locking at bottom when post-prepend shrink clamps scrollTop", () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancelRaf = globalThis.cancelAnimationFrame;
		const rafQueue: FrameRequestCallback[] = [];
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		}) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = ((id: number) => {
			if (id >= 1 && id <= rafQueue.length) rafQueue[id - 1] = () => {};
		}) as typeof cancelAnimationFrame;

		try {
			let scrollEl: HTMLDivElement | null = null;
			let prependedItemHeight = 300; // 前插首帧未折叠高度
			const existingItemHeight = 400; // 原有长消息（总高 4 * 400 = 1600）
			const prependCount = 10;
			let triggerPrepend!: () => void;
			let cancelByUser!: () => void;
			let latestAnchorLock = false;

			function Harness() {
				const [messages, setMessages] = useState<UiMessage[]>(() =>
					Array.from({ length: 4 }, (_, i) => makeMsg(`old-${i}`)),
				);
				const scrollRef = useRef<HTMLDivElement | null>(null);
				const viewportRef = useRef<ScrollViewportState>(createScrollViewportState("conv-shrink"));
				const progUntilRef = useRef(0);
				const { capturePrependAnchor, cancelSettleByUser, anchorLock } = usePrependAnchor({
					scrollRef,
					messages,
					visibleMessages: messages,
					convResetKey: "conv-shrink",
					viewportRef,
					progUntilRef,
				});
				latestAnchorLock = anchorLock;
				cancelByUser = cancelSettleByUser;

				triggerPrepend = () => {
					capturePrependAnchor();
					setMessages((prev) => [...Array.from({ length: prependCount }, (_, i) => makeMsg(`pre-${i}`)), ...prev]);
				};

				const offsetOf = (idx: number) => {
					let y = 0;
					for (let i = 0; i < idx; i++) {
						y += messages[i].id.startsWith("pre-") ? prependedItemHeight : existingItemHeight;
					}
					return y;
				};
				const totalHeight = () =>
					messages.reduce((sum, m) => sum + (m.id.startsWith("pre-") ? prependedItemHeight : existingItemHeight), 0);

				return createElement(
					"div",
					{
						ref: (el: HTMLDivElement | null) => {
							scrollRef.current = el;
							scrollEl = el;
							if (el) {
								mockRect(el, 0, 400);
								Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
								Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => totalHeight() });
							}
						},
					},
					messages.map((m, idx) =>
						createElement(
							"div",
							{
								key: m.id,
								"data-lazy-id": m.id,
								ref: (el: HTMLDivElement | null) => {
									if (!el) return;
									const h = () => (m.id.startsWith("pre-") ? prependedItemHeight : existingItemHeight);
									Object.defineProperty(el, "getBoundingClientRect", {
										configurable: true,
										value: () => {
											const st = scrollRef.current?.scrollTop ?? 0;
											const top = offsetOf(idx) - st;
											return {
												top,
												bottom: top + h(),
												left: 0,
												right: 320,
												width: 320,
												height: h(),
												x: 0,
												y: top,
												toJSON: () => ({}),
											};
										},
									});
								},
							},
							m.id,
						),
					),
				);
			}

			act(() => {
				root.render(createElement(Harness));
			});
			// 初始总高 1600，视口 400，停在 scrollTop = 600（距底 600，锚定 old-1 top=-200）
			scrollEl!.scrollTop = 600;
			act(() => {
				triggerPrepend();
			});
			// 首帧按未折叠 300px * 10 = 3000px 补偿，scrollTop = 3600（总高 4600，距底 600）
			expect(scrollEl!.scrollTop).toBe(3600);
			expect(latestAnchorLock).toBe(true);

			// 模拟同帧/次帧前插消息折叠（300px -> 200px，总高 4600 -> 3600，maxScrollTop = 3200），
			// 浏览器因 overflow-anchor: none 直接把 scrollTop 从 3600 钳位到 3200（最底部！）
			prependedItemHeight = 200;
			scrollEl!.scrollTop = 3200;

			// 跑下一帧 settlePrepend rAF：必须按原锚点 old-1 拉回 2600（距底 600），不得锁死在 3200
			act(() => {
				const cb = rafQueue.shift();
				cb?.(16);
			});
			expect(scrollEl!.scrollTop).toBe(2600);

			// 若此时用户主动滚动并触发 cancelSettleByUser，应立即中止后续 rAF 拉回并释放 anchorLock
			act(() => {
				scrollEl!.scrollTop = 2100;
				cancelByUser();
			});
			expect(latestAnchorLock).toBe(false);
			act(() => {
				while (rafQueue.length > 0) rafQueue.shift()?.(32);
			});
			expect(scrollEl!.scrollTop).toBe(2100);
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancelRaf;
		}
	});

	it("does not trigger prepend anchor or write scrollTop on snapshot bulk fill (3 -> 100) without explicit prepend request", () => {
		let scrollEl: HTMLDivElement | null = null;
		let applySnapshot!: () => void;

		function Harness() {
			const [messages, setMessages] = useState<UiMessage[]>(() =>
				Array.from({ length: 3 }, (_, i) => makeMsg(`m-${97 + i}`)),
			);
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const viewportRef = useRef<ScrollViewportState>(createScrollViewportState("conv-fill"));
			const progUntilRef = useRef(0);
			usePrependAnchor({
				scrollRef,
				messages,
				visibleMessages: messages,
				convResetKey: "conv-fill",
				viewportRef,
				progUntilRef,
			});
			applySnapshot = () => {
				// 切会话后服务端 snapshot 整表到达（3 条 → 100 条），未调用 capturePrependAnchor
				setMessages(Array.from({ length: 100 }, (_, i) => makeMsg(`m-${i}`)));
			};
			return createElement(
				"div",
				{
					ref: (el: HTMLDivElement | null) => {
						scrollRef.current = el;
						scrollEl = el;
						if (el) {
							mockRect(el, 0, 400);
							Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
							Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => messages.length * 100 });
						}
					},
				},
				messages.map((m, idx) =>
					createElement(
						"div",
						{
							key: m.id,
							"data-lazy-id": m.id,
							ref: (el: HTMLDivElement | null) => {
								if (!el) return;
								Object.defineProperty(el, "getBoundingClientRect", {
									configurable: true,
									value: () => {
										const st = scrollRef.current?.scrollTop ?? 0;
										const top = idx * 100 - st;
										return {
											top,
											bottom: top + 100,
											left: 0,
											right: 320,
											width: 320,
											height: 100,
											x: 0,
											y: top,
											toJSON: () => ({}),
										};
									},
								});
							},
						},
						m.id,
					),
				),
			);
		}

		act(() => {
			root.render(createElement(Harness));
		});
		scrollEl!.scrollTop = 120;
		act(() => {
			applySnapshot();
		});
		// 未经分页请求的整表填充，绝不触发前插补偿下推 scrollTop
		expect(scrollEl!.scrollTop).toBe(120);
	});

	it("yields immediately on inertia scroll or missing anchor instead of pushing by scrollHeight delta", () => {
		const origRaf = globalThis.requestAnimationFrame;
		const origCancelRaf = globalThis.cancelAnimationFrame;
		const rafQueue: FrameRequestCallback[] = [];
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		}) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = ((id: number) => {
			if (id >= 1 && id <= rafQueue.length) rafQueue[id - 1] = () => {};
		}) as typeof cancelAnimationFrame;

		try {
			let scrollEl: HTMLDivElement | null = null;
			let triggerPrepend!: (dropOldAnchors: boolean) => void;
			let latestAnchorLock = false;
			let touching = false;

			function Harness() {
				const [messages, setMessages] = useState<UiMessage[]>(() =>
					Array.from({ length: 4 }, (_, i) => makeMsg(`old-${i}`)),
				);
				const [zeroHeightOld, setZeroHeightOld] = useState(false);
				const scrollRef = useRef<HTMLDivElement | null>(null);
				const viewportRef = useRef<ScrollViewportState>(createScrollViewportState("conv-yield"));
				const progUntilRef = useRef(0);
				const { capturePrependAnchor, anchorLock } = usePrependAnchor({
					scrollRef,
					messages,
					visibleMessages: messages,
					convResetKey: "conv-yield",
					viewportRef,
					progUntilRef,
					isUserInteracting: () => touching,
				});
				latestAnchorLock = anchorLock;
				triggerPrepend = (dropOldAnchors: boolean) => {
					capturePrependAnchor();
					setZeroHeightOld(dropOldAnchors);
					setMessages((prev) => [...Array.from({ length: 6 }, (_, i) => makeMsg(`pre-${i}`)), ...prev]);
				};
				return createElement(
					"div",
					{
						ref: (el: HTMLDivElement | null) => {
							scrollRef.current = el;
							scrollEl = el;
							if (el) {
								mockRect(el, 0, 400);
								Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
								Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => messages.length * 200 });
							}
						},
					},
					messages.map((m, idx) =>
						createElement(
							"div",
							{
								key: m.id,
								"data-lazy-id": m.id,
								ref: (el: HTMLDivElement | null) => {
									if (!el) return;
									const h = zeroHeightOld && m.id.startsWith("old-") ? 0 : 200;
									Object.defineProperty(el, "getBoundingClientRect", {
										configurable: true,
										value: () => {
											const st = scrollRef.current?.scrollTop ?? 0;
											const top = idx * 200 - st;
											return {
												top,
												bottom: top + h,
												left: 0,
												right: 320,
												width: 320,
												height: h,
												x: 0,
												y: top,
												toJSON: () => ({}),
											};
										},
									});
								},
							},
							m.id,
						),
					),
				);
			}

			// 场景 1：前插后所有候选锚点均高度为 0（失锚）→ 不得按 scrollHeight 差值盲推
			act(() => {
				root.render(createElement(Harness, { key: "missing" }));
			});
			scrollEl!.scrollTop = 250;
			act(() => {
				triggerPrepend(true);
			});
			expect(scrollEl!.scrollTop).toBe(250);
			expect(latestAnchorLock).toBe(false);

			// 场景 2：正常前插后用户在 rAF 期间惯性向上滑动（非缩高钳位）→ 第 1 帧立刻让权，不拉锯回弹
			rafQueue.length = 0;
			act(() => {
				root.render(createElement(Harness, { key: "inertia" }));
			});
			scrollEl!.scrollTop = 250;
			act(() => {
				triggerPrepend(false);
			});
			expect(scrollEl!.scrollTop).toBe(250 + 6 * 200);
			expect(latestAnchorLock).toBe(true);
			// 惯性向上滚动了 150px（scrollHeight 未缩）
			scrollEl!.scrollTop = 1300;
			act(() => {
				rafQueue.shift()?.(16);
			});
			expect(scrollEl!.scrollTop).toBe(1300);
			expect(latestAnchorLock).toBe(false);
		} finally {
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancelRaf;
		}
	});
});
