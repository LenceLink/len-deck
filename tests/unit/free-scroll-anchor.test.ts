// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useFreeScrollAnchor } from "../../web/src/hooks/useFreeScrollAnchor";
import { noteUserLayoutChange } from "../../web/src/components/scroll-viewport-controller";

/**
 * 假几何：容器顶边固定在 0，每条消息按 heights 顺序堆叠，
 * 元素 top = 前面所有消息高度之和 - scrollTop；塌陷只需改 heights。
 */
interface HarnessProps {
	escaped: boolean;
	heights: number[];
	prependNonce: number;
	/** 变化时重建锚点消息（模拟 React 换 key 重挂载） */
	remountTick?: number;
	onScrollEl: (el: HTMLDivElement | null) => void;
}

const ITEM_WIDTH = 320;

function mockRect(el: Element, top: number, height: number) {
	Object.defineProperty(el, "getBoundingClientRect", {
		configurable: true,
		value: () => ({
			top,
			bottom: top + height,
			left: 0,
			right: ITEM_WIDTH,
			width: ITEM_WIDTH,
			height,
			x: 0,
			y: top,
			toJSON: () => ({}),
		}),
	});
}

function Harness(props: HarnessProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const escapedRef = useRef(props.escaped);
	escapedRef.current = props.escaped;
	const progUntilRef = useRef(0);
	const nonceRef = useRef(props.prependNonce);
	nonceRef.current = props.prependNonce;

	useFreeScrollAnchor({
		scrollRef,
		escapedRef,
		progUntilRef,
		resetKey: "conv-anchor",
		prependNonceRef: nonceRef,
	});

	const heights = props.heights;
	const offsetOf = (idx: number) => {
		let sum = 0;
		for (let i = 0; i < idx; i++) sum += heights[i] ?? 0;
		return sum;
	};

	return createElement(
		"div",
		{
			ref: (el: HTMLDivElement | null) => {
				scrollRef.current = el;
				props.onScrollEl(el);
				if (!el) return;
				mockRect(el, 0, 400);
				Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
				Object.defineProperty(el, "scrollHeight", {
					configurable: true,
					get: () => heights.reduce((a, b) => a + b, 0),
				});
			},
		},
		heights.map((_, idx) => {
			const remounted = idx === 2 && props.remountTick ? `-${props.remountTick}` : "";
			const rect = () => {
				const st = scrollRef.current?.scrollTop ?? 0;
				const top = offsetOf(idx) - st;
				return { top, height: heights[idx] ?? 0 };
			};
			return createElement(
				"div",
				{
					key: `m-${idx}${remounted}`,
					"data-msg-id": `m-${idx}`,
					ref: (el: HTMLDivElement | null) => {
						if (!el) return;
						Object.defineProperty(el, "getBoundingClientRect", {
							configurable: true,
							value: () => {
								const r = rect();
								return {
									top: r.top,
									bottom: r.top + r.height,
									left: 0,
									right: ITEM_WIDTH,
									width: ITEM_WIDTH,
									height: r.height,
									x: 0,
									y: r.top,
									toJSON: () => ({}),
								};
							},
						});
					},
				},
				createElement(
					"p",
					{
						ref: (el: HTMLParagraphElement | null) => {
							if (!el) return;
							Object.defineProperty(el, "getBoundingClientRect", {
								configurable: true,
								value: () => {
									const r = rect();
									return {
										top: r.top,
										bottom: r.top + r.height,
										left: 0,
										right: ITEM_WIDTH,
										width: ITEM_WIDTH,
										height: r.height,
										x: 0,
										y: r.top,
										toJSON: () => ({}),
									};
								},
							});
						},
					},
					`msg-${idx}`,
				),
			);
		}),
	);
}

describe("useFreeScrollAnchor", () => {
	let container: HTMLDivElement;
	let root: Root;
	let scrollEl: HTMLDivElement | null = null;
	const flat = [100, 100, 100, 100, 100];
	const collapsed = [20, 100, 100, 100, 100];

	const render = (props: Partial<HarnessProps>) => {
		act(() =>
			root.render(
				createElement(Harness, {
					escaped: true,
					heights: flat,
					prependNonce: 0,
					onScrollEl: (el) => {
						scrollEl = el;
					},
					...props,
				}),
			),
		);
	};

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		scrollEl = null;
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("自由浏览态下视口上方内容塌陷时，按内容坐标差值同步补偿 scrollTop", () => {
		render({});
		expect(scrollEl).not.toBeNull();
		scrollEl!.scrollTop = 250;
		// 再提交一次，让锚点落在 scrollTop=250 的实际阅读位置
		render({});
		expect(scrollEl!.scrollTop).toBe(250);
		// 第 0 条 100 → 20，视口上方塌陷 80px
		render({ heights: collapsed });
		expect(scrollEl!.scrollTop).toBe(170);
		// 锚点（第 2 条）相对视口顶边的位置保持不变
		const anchor = scrollEl!.querySelector<HTMLElement>('[data-msg-id="m-2"] p')!;
		expect(anchor.getBoundingClientRect().top).toBe(-50);
	});

	it("跟随态（非 user-free）绝不写 scrollTop", () => {
		render({ escaped: false });
		scrollEl!.scrollTop = 250;
		render({ escaped: false });
		render({ escaped: false, heights: collapsed });
		expect(scrollEl!.scrollTop).toBe(250);
	});

	it("用户自身滚动被内容坐标恒等式抵消，不会被补偿拉回", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		// 仅用户滚动 50px，内容未变
		scrollEl!.scrollTop = 300;
		render({});
		expect(scrollEl!.scrollTop).toBe(300);
	});

	it("同帧已由前插锚点补偿（代数变化）时跳过，避免双重补偿", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		// 塌陷与前插补偿同帧发生：代数 0 -> 1
		render({ heights: collapsed, prependNonce: 1 });
		expect(scrollEl!.scrollTop).toBe(250);
	});

	it("浏览器滚动锚定已先补偿（scrollTop 同帧变化）时不再二次补偿", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		// 上方塌陷 80px：浏览器滚动锚定（anchor-live）已把 scrollTop 从 250 调到 170
		scrollEl!.scrollTop = 170;
		render({ heights: collapsed });
		// 若再按内容坐标差写一次会变成 90（双重补偿），实际应保持浏览器补偿后的 170
		expect(scrollEl!.scrollTop).toBe(170);
	});

	it("scrollHeight 不变但锚点内容坐标变化（此消彼长）时仍按差值补偿", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		const before = scrollEl!.scrollHeight;
		// 首条 100→20（-80）、末条 100→180（+80）：总高度不变，但锚点（第 5 条）上移 80
		render({ heights: [20, 100, 100, 100, 180] });
		expect(scrollEl!.scrollHeight).toBe(before);
		expect(scrollEl!.scrollTop).toBe(170);
	});

	it("锚点节点被重建时按文本签名回退定位，仍能补偿", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		// 锚点消息换 key 重挂载 + 上方塌陷 80px
		render({ heights: collapsed, remountTick: 1 });
		expect(scrollEl!.scrollTop).toBe(170);
	});

	it("用户显式展开长消息（noteUserLayoutChange）当帧不补偿，内容原地长高", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		// 用户点「展开」：首条 100 → 300（+200），下方内容被推下去 200px
		noteUserLayoutChange();
		render({ heights: [300, 100, 100, 100, 100] });
		// 不得把视口中心的阅读锚点钉住（否则 scrollTop 变 450，刚展开的内容被顶出视口）
		expect(scrollEl!.scrollTop).toBe(250);
		const anchor = scrollEl!.querySelector<HTMLElement>('[data-msg-id="m-2"] p')!;
		expect(anchor.getBoundingClientRect().top).toBe(150);
	});

	it("用户展开后的下一次无关提交恢复补偿（代数只让位一帧）", () => {
		render({});
		scrollEl!.scrollTop = 250;
		render({});
		noteUserLayoutChange();
		render({ heights: [300, 100, 100, 100, 100] });
		expect(scrollEl!.scrollTop).toBe(250);
		// 之后上方消息自动折叠（m1: 100 → 40，-60），属非用户触发，仍应按差值补偿
		render({ heights: [300, 40, 100, 100, 100] });
		expect(scrollEl!.scrollTop).toBe(190);
	});
});

/**
 * 内层滚动容器夹具：第 3 条消息内放一个 overflow-y:auto 的盒子，
 * 盒内段落的 top 随 innerOffset 变化，盒子自身 rect 不变（模拟用户/自动滚动内层）。
 */
interface NestedHarnessProps {
	innerOffset: number;
	onScrollEl: (el: HTMLDivElement | null) => void;
}

function NestedHarness(props: NestedHarnessProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const escapedRef = useRef(true);
	const progUntilRef = useRef(0);

	useFreeScrollAnchor({ scrollRef, escapedRef, progUntilRef, resetKey: "conv-nested" });

	const boxTop = 200;
	const boxH = 300;
	const pTop = boxTop + props.innerOffset;
	const pRect = () => {
		const height = 60;
		return {
			top: pTop,
			bottom: pTop + height,
			left: 0,
			right: ITEM_WIDTH,
			width: ITEM_WIDTH,
			height,
			x: 0,
			y: pTop,
			toJSON: () => ({}),
		};
	};

	return createElement(
		"div",
		{
			ref: (el: HTMLDivElement | null) => {
				scrollRef.current = el;
				props.onScrollEl(el);
				if (!el) return;
				mockRect(el, 0, 400);
				Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
				Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 800 });
			},
		},
		createElement(
			"div",
			{ key: "m-0", "data-msg-id": "m-0", ref: (el: HTMLDivElement | null) => el && mockRect(el, 0, 100) },
			"msg-0",
		),
		createElement(
			"div",
			{ key: "m-1", "data-msg-id": "m-1", ref: (el: HTMLDivElement | null) => el && mockRect(el, 100, 100) },
			"msg-1",
		),
		createElement(
			"div",
			{ key: "m-2", "data-msg-id": "m-2", ref: (el: HTMLDivElement | null) => el && mockRect(el, 200, 300) },
			createElement(
				"div",
				{
					key: "scroll-box",
					ref: (el: HTMLDivElement | null) => {
						if (!el) return;
						mockRect(el, boxTop, boxH);
						// 内层滚动容器：其自身滚动只移动内容，不移动盒子
						el.style.overflowY = "auto";
					},
				},
				createElement(
					"p",
					{
						key: "p",
						ref: (el: HTMLParagraphElement | null) => {
							if (!el) return;
							Object.defineProperty(el, "getBoundingClientRect", { configurable: true, value: pRect });
						},
					},
					"阅读中的段落",
				),
			),
		),
	);
}

describe("useFreeScrollAnchor - 内层滚动容器", () => {
	let container: HTMLDivElement;
	let root: Root;
	let scrollEl: HTMLDivElement | null = null;

	const render = (props: Partial<NestedHarnessProps>) => {
		act(() =>
			root.render(
				createElement(NestedHarness, {
					innerOffset: 30,
					onScrollEl: (el) => {
						scrollEl = el;
					},
					...props,
				}),
			),
		);
	};

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		scrollEl = null;
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("锚点位于内层滚动容器内时，内层自身滚动不得补偿外层", () => {
		render({ innerOffset: 30 });
		expect(scrollEl!.scrollTop).toBe(0);
		// 内层滚动 20px（段落随之下移 20px），外层 scrollTop 未变：这不是外层内容位移，不能补偿
		render({ innerOffset: 50 });
		expect(scrollEl!.scrollTop).toBe(0);
	});

	it("消息节点自身被包在祖先内层滚动容器（如 .work-cluster-scroll）内时，内层滚动不得补偿外层", () => {
		function AncestorScrollHarness(props: { innerOffset: number; onEl: (el: HTMLDivElement | null) => void }) {
			const scrollRef = useRef<HTMLDivElement | null>(null);
			const escapedRef = useRef(true);
			const progUntilRef = useRef(0);
			useFreeScrollAnchor({ scrollRef, escapedRef, progUntilRef, resetKey: "conv-ancestor" });
			const boxTop = 100;
			const boxH = 260;
			const msgTop = boxTop + props.innerOffset;
			return createElement(
				"div",
				{
					ref: (el: HTMLDivElement | null) => {
						scrollRef.current = el;
						props.onEl(el);
						if (!el) return;
						mockRect(el, 0, 400);
						Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 400 });
						Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 900 });
					},
				},
				createElement(
					"div",
					{
						key: "work-cluster-scroll",
						className: "work-cluster-scroll",
						ref: (el: HTMLDivElement | null) => {
							if (!el) return;
							mockRect(el, boxTop, boxH);
							el.style.overflowY = "auto";
						},
					},
					createElement(
						"div",
						{
							key: "w-1",
							"data-msg-id": "w-1",
							ref: (el: HTMLDivElement | null) => el && mockRect(el, msgTop, 120),
						},
						createElement(
							"p",
							{ ref: (el: HTMLParagraphElement | null) => el && mockRect(el, msgTop, 120) },
							"工作流消息",
						),
					),
				),
			);
		}
		let outer: HTMLDivElement | null = null;
		act(() => root.render(createElement(AncestorScrollHarness, { innerOffset: 60, onEl: (el) => (outer = el) })));
		outer!.scrollTop = 120;
		act(() => root.render(createElement(AncestorScrollHarness, { innerOffset: 60, onEl: (el) => (outer = el) })));
		expect(outer!.scrollTop).toBe(120);
		// 内层工作小窗自动吸底使内部消息上移 30px，外层 scrollTop 必须保持 120 不被误减
		act(() => root.render(createElement(AncestorScrollHarness, { innerOffset: 30, onEl: (el) => (outer = el) })));
		expect(outer!.scrollTop).toBe(120);
	});
});
