// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement, useLayoutEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	createChatScrollFsmState,
	reduceChatScrollFsm,
	type ChatScrollFsmEvent,
	type ChatScrollFsmState,
} from "../../web/src/components/chat-scroll-fsm";
import { getElementVisualRect } from "../../web/src/components/scroll-viewport-controller";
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
			const fsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, false, "conv-1"));
			const progUntilRef = useRef(0);

			const visibleMessages =
				reversePagination && visibleCount < messages.length ? messages.slice(-visibleCount) : messages;
			const prevMsgLenRef = useRef<number>(messages.length);

			const { capturePrependAnchor } = usePrependAnchor({
				scrollRef,
				messages,
				visibleMessages,
				convResetKey: "conv-1",
				fsmRef,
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

	it("settles prepend synchronously in one pass without scheduling rAF loops", () => {
		const origRaf = globalThis.requestAnimationFrame;
		let rafCalls = 0;
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
			rafCalls++;
			return rafCalls;
		}) as typeof requestAnimationFrame;

		try {
			let scrollEl: HTMLDivElement | null = null;
			const itemHeight = 200;
			const prependCount = 10;
			let triggerPrepend!: () => void;
			let viewportMode = "";

			function Harness() {
				const [messages, setMessages] = useState<UiMessage[]>(() =>
					Array.from({ length: 4 }, (_, i) => makeMsg(`old-${i}`)),
				);
				const scrollRef = useRef<HTMLDivElement | null>(null);
				const fsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, false, "conv-sync"));
				const progUntilRef = useRef(0);
				const { capturePrependAnchor } = usePrependAnchor({
					scrollRef,
					messages,
					visibleMessages: messages,
					convResetKey: "conv-sync",
					fsmRef,
					progUntilRef,
				});
				viewportMode = fsmRef.current.mode;

				triggerPrepend = () => {
					capturePrependAnchor();
					setMessages((prev) => [...Array.from({ length: prependCount }, (_, i) => makeMsg(`pre-${i}`)), ...prev]);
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
								Object.defineProperty(el, "scrollHeight", {
									configurable: true,
									get: () => messages.length * itemHeight,
								});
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
							},
							m.id,
						),
					),
				);
			}

			act(() => {
				root.render(createElement(Harness));
			});
			scrollEl!.scrollTop = 10;
			act(() => {
				triggerPrepend();
			});
			expect(scrollEl!.scrollTop).toBe(10 + prependCount * itemHeight);
			expect(rafCalls).toBe(0);
			expect(viewportMode).not.toBe("anchored-prepend");
		} finally {
			globalThis.requestAnimationFrame = origRaf;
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
			const fsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, false, "conv-fill"));
			const progUntilRef = useRef(0);
			usePrependAnchor({
				scrollRef,
				messages,
				visibleMessages: messages,
				convResetKey: "conv-fill",
				fsmRef,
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

	it("does not push by scrollHeight delta when all candidate anchors disappear", () => {
		let scrollEl: HTMLDivElement | null = null;
		let triggerPrepend!: (dropOldAnchors: boolean) => void;

		function Harness() {
			const [messages, setMessages] = useState<UiMessage[]>(() =>
				Array.from({ length: 4 }, (_, i) => makeMsg(`old-${i}`)),
			);
			const [zeroHeightOld, setZeroHeightOld] = useState(false);
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const fsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, false, "conv-missing"));
			const progUntilRef = useRef(0);
			const { capturePrependAnchor } = usePrependAnchor({
				scrollRef,
				messages,
				visibleMessages: messages,
				convResetKey: "conv-missing",
				fsmRef,
				progUntilRef,
			});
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

		act(() => {
			root.render(createElement(Harness));
		});
		scrollEl!.scrollTop = 250;
		act(() => {
			triggerPrepend(true);
		});
		expect(scrollEl!.scrollTop).toBe(250);
	});

	it("does not trigger render-phase setState loop (React #301) when dispatchFsm updates React state on prepend", () => {
		let triggerPrepend!: () => void;
		let renderCount = 0;

		function Harness() {
			renderCount += 1;
			const [messages, setMessages] = useState<UiMessage[]>(() =>
				Array.from({ length: 4 }, (_, i) => makeMsg(`old-${i}`)),
			);
			const [, setStickBottom] = useState(true);
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const fsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, false, "conv-301"));
			const progUntilRef = useRef(0);
			const dispatchFsm = (event: ChatScrollFsmEvent) => {
				fsmRef.current = reduceChatScrollFsm(fsmRef.current, event);
				setStickBottom((prev) => (prev !== false ? false : prev));
				return fsmRef.current;
			};
			const { capturePrependAnchor } = usePrependAnchor({
				scrollRef,
				messages,
				visibleMessages: messages,
				convResetKey: "conv-301",
				fsmRef,
				dispatchFsm,
				progUntilRef,
			});
			triggerPrepend = () => {
				capturePrependAnchor();
				setMessages((prev) => [...Array.from({ length: 4 }, (_, i) => makeMsg(`pre-${i}`)), ...prev]);
			};
			return createElement(
				"div",
				{
					ref: (el: HTMLDivElement | null) => {
						scrollRef.current = el;
						if (el) mockRect(el, 0, 400);
					},
				},
				messages.map((m, idx) =>
					createElement(
						"div",
						{
							key: m.id,
							"data-lazy-id": m.id,
							ref: (el: HTMLDivElement | null) => {
								if (el) mockRect(el, idx * 200, 200);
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
		const beforeRenders = renderCount;
		act(() => {
			triggerPrepend();
		});
		expect(renderCount - beforeRenders).toBeLessThan(10);
	});
});
