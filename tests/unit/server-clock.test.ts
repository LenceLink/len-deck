import { beforeEach, describe, expect, it } from "vitest";
import { getServerClockOffsetMs, getServerNow, resetServerClock, syncServerClock } from "../../web/src/server-clock.js";
import { createOptimisticQueueTracker, recordOptimisticPromptEcho } from "../../web/src/optimistic-queue.js";
import type { UiState } from "../../web/src/types.js";

function makeIdleState(): UiState {
	return {
		conversationId: "conv-clock-test",
		messages: [],
		isStreaming: false,
		streamingMessage: null,
		queue: { steering: [], followUp: [] },
	} as unknown as UiState;
}

describe("server-clock", () => {
	beforeEach(() => {
		resetServerClock();
	});

	it("未同步前退化为本地时间戳", () => {
		expect(getServerClockOffsetMs()).toBe(0);
		expect(getServerNow(1_700_000_000_000)).toBe(1_700_000_000_000);
	});

	it("首包直接采纳偏移并补偿半个 RTT，客户端快 2s 时读秒从 0s 连续递增", () => {
		// 服务器时间 10:00:00.000，客户端本地 10:00:02.100（快 2s，RTT 200ms → 单程 100ms）
		const serverSentAt = 1_700_000_000_000;
		const localRecvAt = serverSentAt + 2_100;
		syncServerClock(serverSentAt, 200, localRecvAt);

		expect(getServerClockOffsetMs()).toBe(-2_000);
		// 客户端在本地 10:00:05.000（服务器真实 10:00:03.000）计算经过时长应为 3000ms
		expect(getServerNow(serverSentAt + 5_000) - serverSentAt).toBe(3_000);
	});

	it("后续高抖动网络样本权重更低，不会被单次尖峰大幅拉偏", () => {
		syncServerClock(1_000_000, 100, 1_002_050); // 基准 offset = -2000, baselineRtt = 100
		const before = getServerClockOffsetMs();
		// 一次突发高延迟抖动样本（RTT 1200ms，偏移虚偏 +500ms）
		syncServerClock(1_010_000, 1_200, 1_012_100);
		const after = getServerClockOffsetMs();
		expect(Math.abs(after - before)).toBeLessThan(100);
	});

	it("设备休眠或系统改时间导致偏移突变 >= 5s 时立即重置", () => {
		syncServerClock(1_000_000, 100, 1_002_050); // offset = -2000
		syncServerClock(2_000_000, 100, 2_010_050); // offset 突变为 -10000
		expect(getServerClockOffsetMs()).toBe(-10_000);
	});

	it("空闲态乐观回显气泡默认使用校准后的服务器时间戳", () => {
		// 模拟手机比服务器快 2000ms
		const localNow = Date.now();
		syncServerClock(localNow - 2_000, 0, localNow);

		const res = recordOptimisticPromptEcho(createOptimisticQueueTracker(), makeIdleState(), {
			text: "在吗",
		});
		const echoMsg = res.state?.messages[0];
		expect(echoMsg).toBeDefined();
		// 气泡展示时间应贴近校准后的服务器时间（比 Date.now() 约早 2s）
		expect(Math.abs((echoMsg?.timestamp ?? 0) - (Date.now() - 2_000))).toBeLessThan(200);
	});
});
