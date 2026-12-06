import { describe, expect, it, vi } from "vitest";
import { applyPiTurnMetrics, PI_TURN_METRICS_TYPE, recordPiTurnMetrics } from "../../server/pi-turn-metrics.js";
import type { UiMessage, UiState } from "../../server/protocol.js";

describe("pi-turn-metrics", () => {
	it("回合结束将 ttftMs 与 tokensPerSec 写入 custom entry，历史回放时回填到对应 assistant 消息", () => {
		const branch: unknown[] = [
			{ type: "message", message: { role: "user", timestamp: 1000 } },
			{ type: "message", message: { role: "assistant", timestamp: 2000 } },
		];
		const appendCustomEntry = vi.fn((customType: string, data?: unknown) => {
			branch.push({ type: "custom", customType, data });
		});
		const timing: NonNullable<UiState["turnTiming"]> = {
			startedAt: 1000,
			finishedAt: 5200,
			firstTokenAt: 1850,
			ttftMs: 850,
			genDurationMs: 3100,
			tokensPerSec: 64.5,
		};

		recordPiTurnMetrics({ appendCustomEntry }, timing, [
			{ role: "user", timestamp: 1000 },
			{ role: "assistant", timestamp: 2000 },
		]);

		expect(appendCustomEntry).toHaveBeenCalledTimes(1);
		expect(appendCustomEntry).toHaveBeenCalledWith(PI_TURN_METRICS_TYPE, {
			assistantTimestamp: 2000,
			durationMs: 4200,
			firstTokenAt: 1850,
			ttftMs: 850,
			genDurationMs: 3100,
			tokensPerSec: 64.5,
		});

		const msgs: UiMessage[] = [
			{ id: "u1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1000 },
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2000 },
		];
		const hydrated = applyPiTurnMetrics(msgs, { getBranch: () => branch });

		expect(hydrated[0]).toBe(msgs[0]);
		expect(hydrated[1]).toMatchObject({
			id: "a1",
			ttftMs: 850,
			tokensPerSec: 64.5,
			durationMs: 4200,
			genDurationMs: 3100,
			firstTokenAt: 1850,
		});
	});

	it("缺少 assistantTimestamp 时按分支中上一条 assistant 时间戳兜底，且不覆盖已有字段", () => {
		const branch = [
			{ type: "message", message: { role: "assistant", timestamp: 3000 } },
			{ type: "custom", customType: PI_TURN_METRICS_TYPE, data: { ttftMs: 1200, tokensPerSec: 42.3 } },
		];
		const msgs: UiMessage[] = [{ id: "a2", role: "assistant", content: [], timestamp: 3000, ttftMs: 999 }];
		const hydrated = applyPiTurnMetrics(msgs, { getBranch: () => branch });

		expect(hydrated[0].ttftMs).toBe(999);
		expect(hydrated[0].tokensPerSec).toBe(42.3);
	});

	it("无指标条目时零分配原样返回", () => {
		const msgs: UiMessage[] = [{ id: "a3", role: "assistant", content: [], timestamp: 4000 }];
		const hydrated = applyPiTurnMetrics(msgs, { getBranch: () => [] });
		expect(hydrated).toBe(msgs);
	});
});
