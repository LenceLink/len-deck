import { describe, expect, it } from "vitest";
import { shouldCompensateComposerGrowth } from "../../web/src/components/use-chat-scroll.js";

/** 构造仅带 scrollHeight / clientHeight 的伪消息列表元素 */
function fakeList(scrollHeight: number, clientHeight: number): HTMLElement {
	return { scrollHeight, clientHeight } as HTMLElement;
}

describe("shouldCompensateComposerGrowth（输入区高度补偿判定）", () => {
	const sh = 1000;
	const ch = 400;

	it("贴底附近且高度变化 >=1px 时补偿", () => {
		// 恰在底部
		expect(shouldCompensateComposerGrowth(20, fakeList(sh, ch), sh - ch)).toBe(true);
		// 距底恰好 60px 阈值边界（包含）
		expect(shouldCompensateComposerGrowth(-20, fakeList(sh, ch), sh - ch - 60)).toBe(true);
		// 高度变化恰好 1px 边界（包含）
		expect(shouldCompensateComposerGrowth(1, fakeList(sh, ch), sh - ch)).toBe(true);
		expect(shouldCompensateComposerGrowth(-1, fakeList(sh, ch), sh - ch)).toBe(true);
	});

	it("非贴底（用户在上方翻历史）时不补偿", () => {
		// 距底 61px，刚超过阈值
		expect(shouldCompensateComposerGrowth(20, fakeList(sh, ch), sh - ch - 60 - 1)).toBe(false);
		// 远离底部
		expect(shouldCompensateComposerGrowth(20, fakeList(sh, ch), 0)).toBe(false);
	});

	it("|grew| < 1 时不补偿（即使贴底）", () => {
		expect(shouldCompensateComposerGrowth(0, fakeList(sh, ch), sh - ch)).toBe(false);
		expect(shouldCompensateComposerGrowth(0.9, fakeList(sh, ch), sh - ch)).toBe(false);
		expect(shouldCompensateComposerGrowth(-0.9, fakeList(sh, ch), sh - ch)).toBe(false);
	});
});
