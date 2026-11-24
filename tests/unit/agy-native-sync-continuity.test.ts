import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	collectAgyWakeupMessages,
	findAgyTurnWatermark,
	getAgyTranscriptFingerprint,
	rebuildAgyConversationFromTranscript,
} from "../../server/universal/agy-session-sync.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { flushPendingAgyHookEvents } from "../../server/universal/drivers/agy-acp.js";
import { appendFileSync, statSync } from "node:fs";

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

	it("getAgyTranscriptFingerprint 在 transcript.jsonl 或 transcript_full.jsonl 改动时立即变化", () => {
		const convId = "conv-fp-1";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nhello\n</USER_REQUEST>", created_at: "2026-11-24T10:00:00Z" },
		]);
		const fp1 = getAgyTranscriptFingerprint(convId);
		expect(fp1).not.toBeNull();
		const fp2 = getAgyTranscriptFingerprint(convId);
		expect(fp2?.fingerprint).toBe(fp1?.fingerprint);

		// 修改 transcript_full.jsonl 后指纹立即变化
		const fullPath = join(
			tempHome,
			".gemini",
			"antigravity-cli",
			"brain",
			convId,
			".system_generated",
			"logs",
			"transcript_full.jsonl",
		);
		writeFileSync(fullPath, JSON.stringify({ step_index: 1, content: "full" }) + "\n", "utf-8");
		const fp3 = getAgyTranscriptFingerprint(convId);
		expect(fp3?.fingerprint).not.toBe(fp1?.fingerprint);
	});

	it("syncAgyWakeupForConv 指纹未变时跳过重建，过去中间某条消息被改写时也能准确同步", () => {
		const convId = "conv-middle-edit-1";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n第一句\n</USER_REQUEST>", created_at: "2026-11-24T10:00:00Z" },
			{ step_index: 2, type: "PLANNER_RESPONSE", content: "旧的中间回复", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:00:10Z" },
			{ step_index: 3, type: "USER_INPUT", content: "<USER_REQUEST>\n第二句\n</USER_REQUEST>", created_at: "2026-11-24T10:01:00Z" },
			{ step_index: 4, type: "PLANNER_RESPONSE", content: "末尾回复不变", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:01:10Z" },
		]);
		const initialFp = getAgyTranscriptFingerprint(convId)!;
		const rebuiltInitial = rebuildAgyConversationFromTranscript(convId)!;
		const conv = {
			id: `agy-${convId}`,
			title: "middle-edit",
			driverSessionId: convId,
			agySyncedStep: rebuiltInitial.maxStepIndex,
			agyTranscriptFingerprint: initialFp.fingerprint,
			createdAt: 1,
			updatedAt: 1,
			messages: rebuiltInitial.messages,
		};

		let flushed = 0;
		let queued = 0;
		const fakeSession = {
			conversations: new Map([[conv.id, conv]]),
			agyWatchers: new Map(),
			disposed: false,
			currentModel: "gemini-4-neon-medium",
			store: { queueWrite: () => { queued++; } },
			isConvStreamingLocal: () => false,
			flushSnapshot: () => { flushed++; },
			refreshSessions: async () => {},
			hasAgyMessagesChanged: (UniversalSession.prototype as unknown as Record<string, unknown>).hasAgyMessagesChanged,
		};
		const syncFn = (UniversalSession.prototype as unknown as {
			syncAgyWakeupForConv: (this: unknown, c: unknown, cwd: string, force?: boolean) => boolean;
		}).syncAgyWakeupForConv;

		// 1) 文件未变动时：命中指纹直接跳过，不触发写盘或快照刷新
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(false);
		expect(flushed).toBe(0);
		expect(queued).toBe(0);

		// 2) 原地改写中间第 2 条消息（消息总数、maxStepIndex、最后一条消息全都不变）
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n第一句\n</USER_REQUEST>", created_at: "2026-11-24T10:00:00Z" },
			{ step_index: 2, type: "PLANNER_RESPONSE", content: "已修订的中间回复内容", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:00:10Z" },
			{ step_index: 3, type: "USER_INPUT", content: "<USER_REQUEST>\n第二句\n</USER_REQUEST>", created_at: "2026-11-24T10:01:00Z" },
			{ step_index: 4, type: "PLANNER_RESPONSE", content: "末尾回复不变", model: "gemini-4-neon-medium", created_at: "2026-11-24T10:01:10Z" },
		]);
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(true);
		expect(flushed).toBe(1);
		expect(queued).toBe(1);
		const midText = (conv.messages[1].content[0] as { text?: string }).text;
		expect(midText).toBe("已修订的中间回复内容");

		// 3) 再次调用（已更新指纹）：立刻跳过
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(false);
		expect(flushed).toBe(1);
	});

	it("PreInvocation 等 Hook 注入的 SYSTEM_MESSAGE 在全量重建与增量同步中均展示为 hook 折叠卡片", () => {
		const convId = "conv-hook-display";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n测试 hook\n</USER_REQUEST>", created_at: "2026-11-24T13:30:00Z" },
			{
				step_index: 2,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】你已连续 4 轮纯工具调用未输出可见正文。\n</SYSTEM_MESSAGE>",
				created_at: "2026-11-24T13:30:05Z",
			},
			{ step_index: 3, type: "PLANNER_RESPONSE", content: "收到，补充进度。", model: "gemini-4-neon-medium", created_at: "2026-11-24T13:30:10Z" },
		]);

		const rebuilt = rebuildAgyConversationFromTranscript(convId, "gemini-4-neon-medium", []);
		expect(rebuilt).not.toBeNull();
		const hookCall = rebuilt!.messages.find(
			(m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.name === "hook"),
		);
		const hookRes = rebuilt!.messages.find((m) => m.role === "toolResult" && m.toolCallId === "agy-hook-tc-2");
		expect(hookCall).toBeDefined();
		expect(hookRes).toBeDefined();
		expect((hookRes!.content[0] as { text?: string }).text).toContain("【进度提醒】");

		const inc = collectAgyWakeupMessages(convId, 1, "gemini-4-neon-medium");
		const incHookRes = inc.messages.find((m) => m.role === "toolResult" && m.toolCallId === "agy-wakeup-hook-tc-2");
		expect(incHookRes).toBeDefined();
		expect((incHookRes!.content[0] as { text?: string }).text).toContain("【进度提醒】");
	});

	it("flushPendingAgyHookEvents 仅在 pendingHookCheck 为 true 时增量尾读并按顺序透传新 Hook，不重发旧 Hook", () => {
		const convId = "conv-hook-stream";
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n历史旧提醒\n</SYSTEM_MESSAGE>",
				created_at: "2026-11-24T13:00:00Z",
			},
		]);
		const transcriptPath = join(
			tempHome,
			".gemini",
			"antigravity-cli",
			"brain",
			convId,
			".system_generated",
			"logs",
			"transcript.jsonl",
		);
		const events: Array<{ kind: string; id: string; name?: string; output?: string }> = [];
		const turn = {
			transcriptPath,
			transcriptOffset: statSync(transcriptPath).size,
			pendingHookCheck: true,
			seenHookSteps: new Set<number>(),
			sink: {
				onThinkingDelta: () => {},
				onTextDelta: () => {},
				onToolStart: (id: string, name: string) => events.push({ kind: "start", id, name }),
				onToolEnd: (id: string, res: { output?: string; error?: string }) =>
					events.push({ kind: "end", id, output: res.output }),
				onTurnComplete: () => {},
				onError: () => {},
			},
		};

		// 1) 回合刚启动无新增：不误发历史旧 Hook，且复位 pendingHookCheck
		expect(flushPendingAgyHookEvents(turn)).toBe(0);
		expect(turn.pendingHookCheck).toBe(false);
		expect(events.length).toBe(0);

		// 2) 工具结束后 transcript 新增一条 PreInvocation Hook
		appendFileSync(
			transcriptPath,
			JSON.stringify({
				step_index: 10,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】实时流式测试\n</SYSTEM_MESSAGE>",
				created_at: "2026-11-24T14:20:00Z",
			}) + "\n",
			"utf-8",
		);
		// pendingHookCheck 为 false 时（正常流式吐字期间）：直接跳过
		expect(flushPendingAgyHookEvents(turn)).toBe(0);
		expect(events.length).toBe(0);

		// onToolEnd 置 true 后：精准发射 start + end
		turn.pendingHookCheck = true;
		expect(flushPendingAgyHookEvents(turn)).toBe(1);
		expect(turn.pendingHookCheck).toBe(false);
		expect(events).toEqual([
			{ kind: "start", id: "agy-hook-tc-10", name: "hook" },
			{ kind: "end", id: "agy-hook-tc-10", output: "【进度提醒】实时流式测试" },
		]);

		// 3) 再次触发无新字节：不重复发射
		turn.pendingHookCheck = true;
		expect(flushPendingAgyHookEvents(turn)).toBe(0);
		expect(events.length).toBe(2);
	});

	it("空输出报错但已产生 token 消耗的 PLANNER_RESPONSE 不被丢弃，且 stats.tokens.total 包含 cacheRead", () => {
		const convId = "conv-empty-planner-usage";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\n检查状态\n</USER_REQUEST>", created_at: "2026-11-24T16:29:08Z" },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				model: "gemini-4-hydrogen-medium",
				input_tokens: 116023,
				cache_read_tokens: 0,
				output_tokens: 0,
				created_at: "2026-11-24T16:29:10Z",
			},
			{
				step_index: 3,
				type: "ERROR_MESSAGE",
				error: "model output error: empty",
				created_at: "2026-11-24T16:29:36Z",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				model: "gemini-4-hydrogen-medium",
				input_tokens: 2512,
				cache_read_tokens: 113580,
				output_tokens: 343,
				tool_calls: [{ name: "run_command", args: { CommandLine: "echo ok" } }],
				created_at: "2026-11-24T16:29:39Z",
			},
			{ step_index: 5, type: "GENERIC", content: "ok", created_at: "2026-11-24T16:29:55Z" },
			{
				step_index: 6,
				type: "PLANNER_RESPONSE",
				model: "gemini-4-hydrogen-medium",
				input_tokens: 2732,
				cache_read_tokens: 113580,
				output_tokens: 109,
				content: "一切正常",
				created_at: "2026-11-24T16:30:06Z",
			},
		]);

		const rebuilt = rebuildAgyConversationFromTranscript(convId);
		expect(rebuilt).not.toBeNull();
		const firstAssistant = rebuilt!.messages.find((m) => m.role === "assistant");
		expect(firstAssistant?.stepUsages).toHaveLength(2);
		expect(firstAssistant?.stepUsages?.[0]).toMatchObject({
			label: "空响应/重试",
			inputTokens: 116023,
			cacheReadTokens: 0,
			outputTokens: 0,
		});
		expect(firstAssistant?.stepUsages?.[1]).toMatchObject({
			label: "run_command",
			inputTokens: 2512,
			cacheReadTokens: 113580,
			outputTokens: 343,
		});
		// 统计汇总完整保留 3 笔调用，且 total = input + output + cacheRead + cacheWrite
		expect(rebuilt!.stats.tokens).toEqual({
			input: 116023 + 2512 + 2732,
			output: 343 + 109,
			cacheRead: 113580 + 113580,
			cacheWrite: 0,
			total: 116023 + 2512 + 2732 + 343 + 109 + 113580 + 113580,
		});
	});
});
