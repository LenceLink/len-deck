import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	backfillAgyThinkingTimestamps,
	collectAgyWakeupMessages,
	rebuildAgyConversationFromTranscript,
} from "../../server/universal/agy/agy-session-sync.js";
import type { UiMessage, UiThinkingBlock } from "../../server/protocol.js";
import { resolveThinkingBlockTime } from "../../web/src/tool-time.js";

function writeTranscript(homeDir: string, convId: string, steps: Array<Record<string, unknown>>): void {
	const dir = join(homeDir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	const lines = steps.map((s) => JSON.stringify(s)).join("\n") + "\n";
	writeFileSync(join(dir, "transcript.jsonl"), lines, "utf-8");
}

describe("思考块开始时间（agy 多步合并消息）", () => {
	let origHome: string | undefined;
	let tempHome: string;

	beforeEach(() => {
		origHome = process.env.HOME;
		tempHome = mkdtempSync(join(tmpdir(), "pi-agy-thinking-time-"));
		process.env.HOME = tempHome;
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("按 transcript PLANNER_RESPONSE 的 created_at 精确回填历史思考块开始时间，不覆盖已有值、不伪造耗时", () => {
		const convId = "conv-backfill-1";
		const t1 = Date.parse("2026-12-17T23:32:32Z");
		const t3 = Date.parse("2026-12-17T23:34:00Z");
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "PLANNER_RESPONSE", thinking: "first thought", created_at: "2026-12-17T23:32:32Z" },
			{ step_index: 2, type: "PLANNER_RESPONSE", thinking: "second thought", created_at: "2026-12-17T23:33:00Z" },
			{ step_index: 3, type: "PLANNER_RESPONSE", thinking: "first thought", created_at: "2026-12-17T23:34:00Z" },
		]);
		const messages: UiMessage[] = [
			{
				id: "a-1",
				role: "assistant",
				timestamp: 1000,
				durationMs: 10_000_000,
				content: [
					{ type: "thinking", thinking: "first thought" },
					{ type: "text", text: "reply" },
					{ type: "thinking", thinking: "second thought", timestamp: 123 },
					{ type: "thinking", thinking: "unknown thought" },
					{ type: "thinking", thinking: "first thought" },
				],
			},
		];
		expect(backfillAgyThinkingTimestamps(messages, convId)).toBe(true);
		const blocks = messages[0].content as UiThinkingBlock[];
		expect(blocks[0].timestamp).toBe(t1);
		expect(blocks[0].durationMs).toBeUndefined();
		expect(blocks[2].timestamp).toBe(123);
		expect(blocks[3].timestamp).toBeUndefined();
		expect(blocks[4].timestamp).toBe(t3);
		// 二次回填无变化
		expect(backfillAgyThinkingTimestamps(messages, convId)).toBe(false);
	});

	it("原生 transcript 重建与后台唤醒消息的思考块均带步骤开始时间", () => {
		const convId = "conv-parse-1";
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "PLANNER_RESPONSE",
				thinking: "step one thinking",
				content: "done",
				created_at: "2026-12-17T23:32:32Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				thinking: "step two thinking",
				content: "wakeup",
				created_at: "2026-12-17T23:35:10Z",
			},
		]);
		const rebuilt = rebuildAgyConversationFromTranscript(convId);
		expect(rebuilt).not.toBeNull();
		const rebuiltThinking = rebuilt!.messages[0].content.find((b) => b.type === "thinking") as UiThinkingBlock;
		expect(rebuiltThinking.timestamp).toBe(Date.parse("2026-12-17T23:32:32Z"));
		expect(rebuiltThinking.durationMs).toBeUndefined();

		const wakeup = collectAgyWakeupMessages(convId, 1);
		const wakeupMsg = wakeup.messages.find((m) => m.role === "assistant");
		const wakeupThinking = wakeupMsg!.content.find((b) => b.type === "thinking") as UiThinkingBlock;
		expect(wakeupThinking.timestamp).toBe(Date.parse("2026-12-17T23:35:10Z"));
	});

	it("resolveThinkingBlockTime 优先块级时间，无块时间时回退父消息", () => {
		expect(resolveThinkingBlockTime({ timestamp: 5000 }, 1000, 177_000)).toEqual({
			start: 5000,
			end: undefined,
			durationMs: undefined,
		});
		expect(resolveThinkingBlockTime({ timestamp: 5000, durationMs: 2300.6 }, 1000, 177_000)).toEqual({
			start: 5000,
			end: 7301,
			durationMs: 2301,
		});
		expect(resolveThinkingBlockTime({}, 1000, 9000)).toEqual({
			start: 1000,
			end: 10000,
			durationMs: 9000,
		});
	});
});
