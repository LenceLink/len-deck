import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	collectAgyWakeupMessages,
	findAgyTurnWatermark,
	rebuildAgyConversationFromTranscript,
} from "../../server/universal/agy-session-sync.js";

function writeTranscript(homeDir: string, convId: string, steps: Array<Record<string, unknown>>): void {
	const dir = join(homeDir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	const lines = steps.map((s) => JSON.stringify(s)).join("\n") + "\n";
	writeFileSync(join(dir, "transcript.jsonl"), lines, "utf-8");
}

describe("原生 agy 会话跨多轮同步连续性", () => {
	let origHome: string | undefined;
	let tempHome: string;

	beforeEach(() => {
		origHome = process.env.HOME;
		tempHome = mkdtempSync(join(tmpdir(), "pi-agy-sync-cont-"));
		process.env.HOME = tempHome;
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("外部连续新增多轮对话时，findAgyTurnWatermark 按历史 lastAssistantText 向前精确定位，不跳过中间轮次", () => {
		const convId = "conv-multi-turn-1";
		writeTranscript(tempHome, convId, [
			{ step_index: 10, type: "USER_INPUT", content: "<USER_REQUEST>\n修\n</USER_REQUEST>", created_at: "2026-11-24T09:54:00Z" },
			{ step_index: 11, type: "PLANNER_RESPONSE", content: "已修复模型恢复", model: "gemini-4-neon-medium", created_at: "2026-11-24T09:57:00Z" },
			{ step_index: 12, type: "USER_INPUT", content: "<USER_REQUEST>\n读取和编辑工具加样式\n</USER_REQUEST>", created_at: "2026-11-24T10:01:00Z" },
			{ step_index: 13, type: "PLANNER_RESPONSE", content: "完全可以做到", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:02:00Z" },
			{ step_index: 14, type: "USER_INPUT", content: "<USER_REQUEST>\n可以\n</USER_REQUEST>", created_at: "2026-11-24T10:05:00Z" },
			{ step_index: 15, type: "USER_INPUT", content: "<USER_REQUEST>\n前面的图标和配色不要\n</USER_REQUEST>", created_at: "2026-11-24T10:06:00Z" },
			{ step_index: 16, type: "PLANNER_RESPONSE", content: "已完成并部署生效", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:10:00Z" },
		]);

		const wm = findAgyTurnWatermark(convId, {
			lastAssistantText: "已修复模型恢复",
			existingMessageIds: ["agy-u-10", "agy-a-11"],
		});
		expect(wm).toBe(11);

		const { messages, maxStepIndex } = collectAgyWakeupMessages(convId, wm);
		expect(maxStepIndex).toBe(16);
		const texts = messages.map((m) =>
			m.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join(""),
		);
		expect(texts).toEqual(["读取和编辑工具加样式", "完全可以做到", "可以", "前面的图标和配色不要", "已完成并部署生效"]);
	});

	it("rebuildAgyConversationFromTranscript 权威重建完整消息列表并返回 maxStepIndex，同时保留已有计时指标", () => {
		const convId = "conv-rebuild-1";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n第一轮\n</USER_REQUEST>", created_at: "2026-11-24T10:00:00Z" },
			{ step_index: 2, type: "PLANNER_RESPONSE", content: "第一轮回复", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:00:10Z" },
			{ step_index: 3, type: "USER_INPUT", content: "<USER_REQUEST>\n第二轮\n</USER_REQUEST>", created_at: "2026-11-24T10:01:00Z" },
			{ step_index: 4, type: "PLANNER_RESPONSE", content: "第二轮回复", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:01:10Z" },
		]);

		const rebuilt = rebuildAgyConversationFromTranscript(convId, {
			id: `agy-${convId}`,
			title: "test",
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "agy-a-2",
					role: "assistant",
					content: [{ type: "text", text: "第一轮回复" }],
					timestamp: Date.parse("2026-11-24T10:00:10Z"),
					durationMs: 3200,
					ttftMs: 450,
				},
			],
		});

		expect(rebuilt).not.toBeNull();
		expect(rebuilt?.maxStepIndex).toBe(4);
		expect(rebuilt?.messages.length).toBe(4);
		const firstReply = rebuilt?.messages.find((m) => m.id === "agy-a-2");
		expect(firstReply?.durationMs).toBe(3200);
		expect(firstReply?.ttftMs).toBe(450);
	});
});
