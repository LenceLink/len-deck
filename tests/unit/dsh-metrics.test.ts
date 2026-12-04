import { describe, expect, it } from "vitest";
import type { UiMessage } from "../../server/protocol.js";
import { DshTurnMetricTracker, extractDshStreamFirstTokenAt } from "../../server/dsh/dsh-metrics.js";
import { replayEventsToMessages } from "../../server/dsh/dsh-sessions.js";

describe("DSH 轮次指标与历史重放对齐", () => {
	it("extractDshStreamFirstTokenAt 能提取 reasoning-chunks/text-chunks 最早首字时间", () => {
		const ts = extractDshStreamFirstTokenAt([
			{ type: "chunk", time: 2000, chunk: { type: "block-start", index: 0, blockType: "reasoning" } },
			{ type: "reasoning-chunks", time0: 2005, index: 0, texts: ["hi"] },
			{ type: "text-chunks", time0: 2500, index: 1, texts: ["hello"] },
		]);
		expect(ts).toBe(2000);
	});

	it("replayEventsToMessages 能从历史事件完整还原 timestamp、model、usage、stepUsages、TTFT、tok/s、整轮耗时与工具耗时", () => {
		const messages = replayEventsToMessages([
			{ type: "turn/start", seq: 1, time: 10_000, data: { turn: 1 } },
			{ type: "step/start", seq: 2, time: 10_200, data: { turn: 1, step: 1 } },
			{
				type: "user/message",
				seq: 3,
				time: 10_210,
				data: { id: "u1", role: "user", content: [{ type: "text", text: "查看仓库状态" }] },
			},
			{
				type: "request/context",
				seq: 4,
				time: 10_220,
				data: { provider: "deepseek-official", model: "cn:hy4flash-free", contextWindow: 1_000_000 },
			},
			{
				type: "assistant/message",
				seq: 5,
				time: 12_200,
				data: {
					turn: 1,
					step: 1,
					message: {
						id: "a1",
						role: "assistant",
						content: [
							{ type: "tool-call", id: "call-1", name: "bash", arguments: '{"command":"git status"}' },
						],
					},
					usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 9000, totalTokens: 10100 },
					stream: [{ type: "reasoning-chunks", time0: 11_000, index: 0, texts: ["check"] }],
				},
			},
			{ type: "tool/call", seq: 6, time: 12_210, data: { callId: "call-1", name: "bash" } },
			{
				type: "tool/result",
				seq: 7,
				time: 12_710,
				data: {
					message: {
						content: [{ type: "tool-result", toolCallId: "call-1", content: [{ type: "text", text: "clean" }] }],
					},
				},
			},
			{ type: "step/start", seq: 8, time: 12_800, data: { turn: 1, step: 2 } },
			{
				type: "assistant/message",
				seq: 9,
				time: 14_800,
				data: {
					turn: 1,
					step: 2,
					message: {
						id: "a2",
						role: "assistant",
						content: [{ type: "text", text: "仓库干净" }],
					},
					usage: { inputTokens: 200, outputTokens: 300, cacheReadTokens: 9800, totalTokens: 10300 },
					stream: [{ type: "text-chunks", time0: 13_300, index: 0, texts: ["仓库干净"] }],
				},
			},
			{ type: "turn/end", seq: 10, time: 15_000, data: { turn: 1, reason: { kind: "completed" } } },
		]);

		expect(messages).toHaveLength(4);
		const [userMsg, step1Msg, toolMsg, finalMsg] = messages;

		expect(userMsg.timestamp).toBe(10_210);
		expect(toolMsg.timestamp).toBe(12_710);
		expect(toolMsg.durationMs).toBe(500);

		expect(step1Msg.model).toBe("cn:hy4flash-free");
		expect(step1Msg.provider).toBe("deepseek-official");
		expect(step1Msg.usage).toEqual({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 9000 });
		expect(step1Msg.ttftMs).toBe(1000); // 11_000 - 10_000

		// 第二步（最终消息）：累计生成耗时 = (12_200-10_200) + (14_800-12_800) = 4000ms，总输出 400 tokens => 100 tok/s
		expect(finalMsg.timestamp).toBe(14_800);
		expect(finalMsg.model).toBe("cn:hy4flash-free");
		expect(finalMsg.durationMs).toBe(5000); // turn/end 15_000 - turn/start 10_000
		expect(finalMsg.ttftMs).toBe(1000);
		expect(finalMsg.genDurationMs).toBe(4000);
		expect(finalMsg.tokensPerSec).toBe(100);
		expect(finalMsg.stepUsages).toEqual([
			{ label: "bash", inputTokens: 1000, outputTokens: 100, cacheReadTokens: 9000, cacheWriteTokens: 0 },
			{ label: "回复", inputTokens: 200, outputTokens: 300, cacheReadTokens: 9800, cacheWriteTokens: 0 },
		]);
	});

	it("实时追踪器在流式首字后计算 turnTiming 并累计 turnUsage / tokensPerSec", () => {
		const tracker = new DshTurnMetricTracker();
		tracker.onLifecycleEvent("turn/start", {}, 1000);
		tracker.onLifecycleEvent("step/start", {}, 1100);
		const first = tracker.onFirstToken(1600);
		expect(first).toEqual({ firstTokenAt: 1600, ttftMs: 600 });

		const msg: UiMessage = { id: "a-1", role: "assistant", content: [{ type: "text", text: "ok" }] };
		const timing = tracker.onAssistantMessage(msg, {
			eventTime: 3100,
			rawUsage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 4500 },
			fallbackModel: "deepseek-reasoner",
			fallbackProvider: "deepseek",
		});

		expect(timing?.ttftMs).toBe(600);
		expect(timing?.tokensPerSec).toBe(50); // 100 tokens / 2.0s
		expect(timing?.turnUsage).toEqual({ inputTokens: 500, outputTokens: 100, cacheReadTokens: 4500, cacheWriteTokens: 0 });
		expect(timing?.stepUsages).toHaveLength(1);
		expect(msg.model).toBe("deepseek-reasoner");
		expect(msg.tokensPerSec).toBe(50);
	});
});
