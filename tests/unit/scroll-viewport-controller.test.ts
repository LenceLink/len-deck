import { describe, expect, it } from "vitest";
import {
	canAutoPinToBottom,
	canRunLazySweep,
	canTriggerPreload,
	createScrollViewportState,
	deriveMessageWindowConfig,
	reduceScrollViewport,
} from "../../web/src/components/scroll-viewport-controller";

describe("scroll-viewport-controller (4.6)", () => {
	it("deriveMessageWindowConfig 始终保证 virtualMin > initialWindow，杜绝阈值倒挂", () => {
		for (const flowStream of [false, true]) {
			for (const isMobile of [false, true]) {
				for (const keepRecent of [undefined, 5, 15, 65, 100, 999]) {
					const cfg = deriveMessageWindowConfig({ keepRecent, flowStream, isMobile });
					expect(cfg.virtualMin).toBeGreaterThan(cfg.initialWindow);
					expect(cfg.preloadStep).toBe(100);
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
});
