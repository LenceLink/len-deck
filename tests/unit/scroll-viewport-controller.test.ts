import { describe, expect, it } from "vitest";
import {
	canAutoPinToBottom,
	canRunLazySweep,
	canTriggerPreload,
	createScrollViewportState,
	deriveMessageWindowConfig,
	getElementVisualRect,
	reduceScrollViewport,
	writeProgrammaticScrollTop,
} from "../../web/src/components/scroll-viewport-controller";

describe("scroll-viewport-controller (4.6)", () => {
	it("deriveMessageWindowConfig 始终保证 virtualMin > initialWindow，杜绝阈值倒挂", () => {
		for (const flowStream of [false, true]) {
			for (const isMobile of [false, true]) {
				for (const keepRecent of [undefined, 5, 15, 65, 100, 999]) {
					const cfg = deriveMessageWindowConfig({ keepRecent, flowStream, isMobile });
					expect(cfg.virtualMin).toBeGreaterThan(cfg.initialWindow);
					expect(cfg.preloadStep).toBe(isMobile ? 250 : 300);
				}
			}
		}
		expect(deriveMessageWindowConfig({ isMobile: true }).initialWindow).toBe(100);
		expect(deriveMessageWindowConfig({ isMobile: false }).initialWindow).toBe(100);
	});

	it("SWITCHING 切会话期间静默冻结 sweep、预加载与自动粘底", () => {
		let state = createScrollViewportState("c1:s1");
		expect(state.mode).toBe("SWITCHING");
		expect(canRunLazySweep(state)).toBe(false);
		expect(canTriggerPreload(state)).toBe(false);
		expect(canAutoPinToBottom(state)).toBe(false);

		// SWITCHING 期间即使触发 PREPEND_START 也不应进入前插态
		state = reduceScrollViewport(state, {
			type: "PREPEND_START",
			anchor: { id: "m1", top: 0, sh: 100, st: 0, msgLen: 10, firstId: "m1" },
		});
		expect(state.mode).toBe("SWITCHING");

		// 首帧稳定后进入 PINNED_BOTTOM
		state = reduceScrollViewport(state, { type: "SWITCH_SETTLED" });
		expect(state.mode).toBe("PINNED_BOTTOM");
		expect(canAutoPinToBottom(state)).toBe(true);
		expect(canRunLazySweep(state)).toBe(true);
		expect(canTriggerPreload(state)).toBe(false);
	});

	it("带 jumpToMessage 切会话稳定后直接进入 FREE_SCROLL 而不强抢到底部", () => {
		let state = createScrollViewportState("c2:s2");
		state = reduceScrollViewport(state, { type: "SWITCH_SETTLED", jumpToMessage: true });
		expect(state.mode).toBe("FREE_SCROLL");
		expect(canAutoPinToBottom(state)).toBe(false);
		expect(canTriggerPreload(state)).toBe(true);
	});

	it("ANCHORED_PREPEND 上拉锁锚期间屏蔽粘底抢占与 sweep 抖动，settle 后回归 FREE_SCROLL", () => {
		let state = createScrollViewportState("c1:s1");
		state = reduceScrollViewport(state, { type: "SWITCH_SETTLED" });
		state = reduceScrollViewport(state, { type: "USER_SCROLL_UP" });
		expect(state.mode).toBe("FREE_SCROLL");
		expect(canAutoPinToBottom(state)).toBe(false);
		expect(canTriggerPreload(state)).toBe(true);

		state = reduceScrollViewport(state, {
			type: "PREPEND_START",
			anchor: { id: "m50", top: 12, sh: 2400, st: 120, msgLen: 50, firstId: "m50" },
		});
		expect(state.mode).toBe("ANCHORED_PREPEND");
		expect(canRunLazySweep(state)).toBe(false);
		expect(canTriggerPreload(state)).toBe(false);
		expect(canAutoPinToBottom(state)).toBe(false);

		// 锁锚期间收到 REACHED_BOTTOM / PIN_TO_BOTTOM 不得抢占
		state = reduceScrollViewport(state, { type: "REACHED_BOTTOM" });
		expect(state.mode).toBe("ANCHORED_PREPEND");

		// settle 完成后释放为 FREE_SCROLL
		state = reduceScrollViewport(state, { type: "PREPEND_SETTLED" });
		expect(state.mode).toBe("FREE_SCROLL");
		expect(state.anchor).toBeNull();
		expect(canRunLazySweep(state)).toBe(true);
		expect(canTriggerPreload(state)).toBe(true);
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
});
