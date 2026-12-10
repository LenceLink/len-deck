import { describe, expect, it } from "vitest";

import { MIN_TRANSITION_VISIBLE_MS, TRANSITION_TAIL_MS, transitionClearDelay } from "../../web/src/transition-timing";

describe("过渡浮层最短可见时长", () => {
	it("内存里秒回 done：补足到最短可见时长，动画不会一闪而过", () => {
		const startedAt = 1_000_000;
		// 服务端复用已打开的对话，30ms 就回了 done
		const wait = transitionClearDelay(startedAt + 30, startedAt);
		expect(wait).toBe(MIN_TRANSITION_VISIBLE_MS - 30);
		// 总可见时长恰好是最短可见时长
		expect(30 + wait).toBe(MIN_TRANSITION_VISIBLE_MS);
	});

	it("已经停留足够久的磁盘读取：只留收尾停留，不额外拖延", () => {
		const startedAt = 1_000_000;
		const wait = transitionClearDelay(startedAt + 3_000, startedAt);
		expect(wait).toBe(TRANSITION_TAIL_MS);
	});

	it("恰好用满最短可见时长时只留收尾停留", () => {
		const startedAt = 1_000_000;
		expect(transitionClearDelay(startedAt + MIN_TRANSITION_VISIBLE_MS, startedAt)).toBe(TRANSITION_TAIL_MS);
	});

	it("缺少 startedAt 时按已停留足够久处理，不会卡住浮层", () => {
		expect(transitionClearDelay(5_000, undefined)).toBe(TRANSITION_TAIL_MS);
	});

	it("时钟回拨（now 早于 startedAt）不会算出超长等待", () => {
		const startedAt = 1_000_000;
		const wait = transitionClearDelay(startedAt - 500, startedAt);
		expect(wait).toBe(MIN_TRANSITION_VISIBLE_MS);
	});
});
