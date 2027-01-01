import { describe, expect, it } from "vitest";
import {
	computeJumpRealignScrollTop,
	deriveMessageWindowConfig,
	getElementVisualRect,
	writeProgrammaticScrollTop,
} from "../../web/src/components/scroll-viewport-controller";

describe("scroll-viewport-controller (DOM 几何与程序化滚动单源)", () => {
	it("deriveMessageWindowConfig 按视口与流式模式推导窗口与分页步长", () => {
		for (const flowStream of [false, true]) {
			for (const isMobile of [false, true]) {
				for (const keepRecent of [undefined, 5, 15, 65, 100, 999]) {
					const cfg = deriveMessageWindowConfig({ keepRecent, flowStream, isMobile });
					expect(cfg.keepRecentCount).toBeGreaterThanOrEqual(5);
					expect(cfg.keepRecentCount).toBeLessThanOrEqual(100);
					expect(cfg.preloadStep).toBe(isMobile ? 250 : 300);
				}
			}
		}
		expect(deriveMessageWindowConfig({ isMobile: true }).initialWindow).toBe(100);
		expect(deriveMessageWindowConfig({ isMobile: false }).initialWindow).toBe(100);
	});

	it("writeProgrammaticScrollTop 统一写入绝对值/增量并推进 progUntilRef，delta=0 或空元素不推进", () => {
		const el = { scrollTop: 100 } as unknown as HTMLElement;
		const progUntilRef = { current: 0 };

		// 空元素安全返回 0 且不推进 progUntilRef
		expect(writeProgrammaticScrollTop(null, progUntilRef, 500)).toBe(0);
		expect(progUntilRef.current).toBe(0);

		// delta=0 短路不推进 progUntilRef
		expect(writeProgrammaticScrollTop(el, progUntilRef, { delta: 0 })).toBe(100);
		expect(progUntilRef.current).toBe(0);

		// 绝对值写入推进 progUntilRef
		const before = Date.now();
		expect(writeProgrammaticScrollTop(el, progUntilRef, 420, 300)).toBe(420);
		expect(el.scrollTop).toBe(420);
		expect(progUntilRef.current).toBeGreaterThanOrEqual(before + 300);

		// 增量写入叠加且不回退已有更晚的 progUntilRef
		const later = Date.now() + 5000;
		progUntilRef.current = later;
		expect(writeProgrammaticScrollTop(el, progUntilRef, { delta: -70 }, 250)).toBe(350);
		expect(el.scrollTop).toBe(350);
		expect(progUntilRef.current).toBe(later);
	});

	it("getElementVisualRect 递归穿透多层 display:contents（如 flow 主题 .msg > .msg-body > p）聚合视觉包围盒", () => {
		const prevHtmlElement = (globalThis as any).HTMLElement;
		class FakeEl {
			children: FakeEl[];
			private rect: { top: number; bottom: number; width: number; height: number };
			constructor(rect: { top: number; bottom: number; width: number; height: number }, children: FakeEl[] = []) {
				this.rect = rect;
				this.children = children;
			}
			getBoundingClientRect() {
				return this.rect;
			}
		}
		(globalThis as any).HTMLElement = FakeEl;
		try {
			const zero = { top: 0, bottom: 0, width: 0, height: 0 };
			const p1 = new FakeEl({ top: 120, bottom: 160, width: 400, height: 40 });
			const p2 = new FakeEl({ top: 170, bottom: 260, width: 400, height: 90 });
			// 模拟 .msg-body (display: contents)
			const msgBody = new FakeEl(zero, [p1, p2]);
			// 模拟 .msg (display: contents)
			const msg = new FakeEl(zero, [msgBody]);

			const vr = getElementVisualRect(msg as unknown as HTMLElement);
			expect(vr).toEqual({ top: 120, bottom: 260, height: 140 });
		} finally {
			(globalThis as any).HTMLElement = prevHtmlElement;
		}
	});

	it("computeJumpRealignScrollTop 在离屏高度展开偏离时给出追平位置，已触底或误差内返回 null", () => {
		const makeScroller = (scrollTop: number, scrollHeight: number, clientHeight: number, elTop: number) =>
			({
				scrollTop,
				scrollHeight,
				clientHeight,
				getBoundingClientRect: () => ({ top: 100, bottom: 100 + clientHeight, width: 600, height: clientHeight }),
				querySelector: (sel: string) =>
					sel === '[data-msg-id="m33"]'
						? {
								children: [],
								getBoundingClientRect: () => ({ top: elTop, bottom: elTop + 80, width: 600, height: 80 }),
							}
						: null,
			}) as unknown as HTMLElement;

		// 展开后目标被顶到视口顶部下方 260px，且下方还有可滚动空间 → 返回追平后的 scrollTop
		expect(computeJumpRealignScrollTop(makeScroller(1000, 2000, 500, 360), "m33")).toBe(1260);
		// 已经滚到底（maxScrollTop = 1500），目标因末尾不足一屏停在视口中下部 → 返回 null
		expect(computeJumpRealignScrollTop(makeScroller(1500, 2000, 500, 360), "m33")).toBeNull();
		// 误差在 4px 以内 → 返回 null
		expect(computeJumpRealignScrollTop(makeScroller(1000, 2000, 500, 103), "m33")).toBeNull();
		// 目标不存在 → 返回 null
		expect(computeJumpRealignScrollTop(makeScroller(1000, 2000, 500, 360), "missing")).toBeNull();
	});
});
