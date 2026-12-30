import { describe, expect, it } from "vitest";
import {
	applyTokenBillingDelta,
	computeNormalizedContextUsage,
	matchesTurnReceipt,
	mergeToolArgumentsText,
	normalizeTurnUsage,
	reconcileHangingToolCallsOnTurnEnd,
	upsertStreamingToolCall,
} from "../../server/domains/turn-normalizer.js";
import type { UiMessage } from "../../server/protocol.js";

describe("4.5a turn-normalizer", () => {
	it("normalizes usage across engine aliases and handles inputExcludesCached", () => {
		const u1 = normalizeTurnUsage({
			inputTokens: 1200,
			cachedReadTokens: 800,
			cacheWriteTokens: 100,
			outputTokens: 50,
		});
		expect(u1).toEqual({
			input: 1200,
			cachedRead: 800,
			cacheWrite: 100,
			output: 50,
			total: 2150,
			contextUsed: 2150,
		});

		const u2 = normalizeTurnUsage(
			{ inputTokens: 1200, cachedReadTokens: 800, outputTokens: 50 },
			{ inputExcludesCached: false },
		);
		expect(u2).toEqual({
			input: 400,
			cachedRead: 800,
			cacheWrite: 0,
			output: 50,
			total: 1250,
			contextUsed: 1250,
		});
	});

	it("computes context usage percentage in both rounded and exact modes", () => {
		expect(computeNormalizedContextUsage(505, 1000)).toEqual({
			tokens: 505,
			contextWindow: 1000,
			percent: 51,
		});
		expect(computeNormalizedContextUsage(505, 1000, { roundPercent: false })).toEqual({
			tokens: 505,
			contextWindow: 1000,
			percent: 50.5,
		});
		expect(computeNormalizedContextUsage(null, 1000)).toEqual({
			tokens: null,
			contextWindow: 1000,
			percent: null,
		});
	});

	it("applies token billing deltas idempotently", () => {
		const stats = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 };
		const billed = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		expect(applyTokenBillingDelta(stats, billed, { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 })).toBe(true);
		expect(stats.total).toBe(185);
		expect(applyTokenBillingDelta(stats, billed, { input: 100, output: 20, cacheRead: 50, cacheWrite: 0 })).toBe(false);
		expect(stats.total).toBe(185);
	});

	it("upserts streaming tool calls idempotently and merges incremental arguments", () => {
		const content: UiMessage["content"] = [];
		upsertStreamingToolCall(content, { id: "tc-1", name: "tool", argumentsText: '{"cmd":' });
		upsertStreamingToolCall(content, { id: "tc-1", name: "bash", argumentsText: '"ls"}' });
		expect(content).toHaveLength(1);
		expect(content[0]).toEqual({
			type: "toolCall",
			id: "tc-1",
			name: "bash",
			argumentsText: '{"cmd":"ls"}',
		});

		expect(mergeToolArgumentsText('{"a": 1}', '{\n  "a": 1,\n  "b": 2\n}')).toBe('{\n  "a": 1,\n  "b": 2\n}');
	});

	it("reconciles hanging tool calls on aborted or error turn end", () => {
		const streamMsg: UiMessage = {
			id: "a-1",
			role: "assistant",
			timestamp: 1,
			content: [
				{ type: "toolCall", id: "tc-done", name: "read_file", argumentsText: "{}" },
				{ type: "toolCall", id: "tc-hang", name: "run_command", argumentsText: "{}" },
			],
		};
		const pending: UiMessage[] = [
			{
				id: "t-tc-done",
				role: "toolResult",
				toolCallId: "tc-done",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 2,
			},
		];

		const count = reconcileHangingToolCallsOnTurnEnd(streamMsg, pending, { aborted: true, now: 100 });
		expect(count).toBe(1);
		expect(pending).toHaveLength(2);
		expect(pending[1]).toMatchObject({
			toolCallId: "tc-hang",
			isError: true,
			timestamp: 100,
		});
	});

	it("skips synthesizing duplicate toolResult when toolCallId already exists in existingMessages", () => {
		const streamMsg: UiMessage = {
			id: "a-2",
			role: "assistant",
			timestamp: 10,
			content: [
				{ type: "toolCall", id: "tc-old", name: "read_file", argumentsText: "{}" },
				{ type: "toolCall", id: "tc-new-hang", name: "bash", argumentsText: "{}" },
			],
		};
		const existing: UiMessage[] = [
			{
				id: "t-tc-old",
				role: "toolResult",
				toolCallId: "tc-old",
				content: [{ type: "text", text: "previous turn output" }],
				isError: false,
				timestamp: 5,
			},
		];
		const pending: UiMessage[] = [];

		const count = reconcileHangingToolCallsOnTurnEnd(streamMsg, pending, {
			existingMessages: existing,
			now: 200,
		});
		expect(count).toBe(1);
		expect(pending).toHaveLength(1);
		expect(pending[0]).toMatchObject({
			id: "t-tc-new-hang",
			toolCallId: "tc-new-hang",
			timestamp: 200,
		});
	});

	it("matches turn receipts strictly across sessionId and requestId", () => {
		expect(matchesTurnReceipt({ sessionId: "s1", requestId: "r1" }, { sessionId: "s1", requestId: "r1" })).toBe(true);
		expect(matchesTurnReceipt({ sessionId: "s1", requestId: "r1" }, { sessionId: "s2", requestId: "r1" })).toBe(false);
		expect(matchesTurnReceipt({ sessionId: "s1", requestId: "r1" }, { sessionId: "s1", requestId: "r2" })).toBe(false);
	});
});
