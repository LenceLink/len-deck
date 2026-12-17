import { describe, expect, it } from "vitest";
import {
	MIN_TRANSITION_VISIBLE_MS,
	TRANSITION_SHOW_DELAY_MS,
	TRANSITION_TAIL_MS,
	transitionClearDelay,
} from "../../web/src/transition-timing";

describe("transitionClearDelay", () => {
	it("未达到显示延迟阈值时直接返回 0（快切零闪屏、零拖尾）", () => {
		const startedAt = 1_000;
		expect(transitionClearDelay(startedAt, startedAt)).toBe(0);
		expect(transitionClearDelay(startedAt + 30, startedAt)).toBe(0);
		expect(transitionClearDelay(startedAt + TRANSITION_SHOW_DELAY_MS - 1, startedAt)).toBe(0);
	});

	it("浮层刚浮现就结束时补足最短可见时长", () => {
		const startedAt = 1_000;
		const elapsed = TRANSITION_SHOW_DELAY_MS + 10;
		const wait = transitionClearDelay(startedAt + elapsed, startedAt);
		expect(wait).toBe(MIN_TRANSITION_VISIBLE_MS - 10);
		expect(elapsed + wait).toBe(TRANSITION_SHOW_DELAY_MS + MIN_TRANSITION_VISIBLE_MS);
	});

	it("已经展示足够久时只保留收尾停留", () => {
		const startedAt = 1_000;
		expect(transitionClearDelay(startedAt + 1_000, startedAt)).toBe(TRANSITION_TAIL_MS);
		expect(transitionClearDelay(startedAt + TRANSITION_SHOW_DELAY_MS + MIN_TRANSITION_VISIBLE_MS, startedAt)).toBe(
			TRANSITION_TAIL_MS,
		);
	});

	it("minVisible 模式下即使极快结束也保底展示完整过渡周期", () => {
		const startedAt = 1_000;
		expect(transitionClearDelay(startedAt, startedAt, { minVisible: true })).toBe(
			TRANSITION_SHOW_DELAY_MS + MIN_TRANSITION_VISIBLE_MS,
		);
		expect(transitionClearDelay(startedAt + 100, startedAt, { minVisible: true })).toBe(
			TRANSITION_SHOW_DELAY_MS + MIN_TRANSITION_VISIBLE_MS - 100,
		);
		expect(transitionClearDelay(startedAt + 1_000, startedAt, { minVisible: true })).toBe(TRANSITION_TAIL_MS);
	});

	it("缺少 startedAt 时只保留收尾停留", () => {
		expect(transitionClearDelay(5_000, undefined)).toBe(TRANSITION_TAIL_MS);
	});

	it("时钟倒拨时不返回负数，按未达到显示阈值处理返回 0", () => {
		const startedAt = 5_000;
		expect(transitionClearDelay(4_500, startedAt)).toBe(0);
	});
});
