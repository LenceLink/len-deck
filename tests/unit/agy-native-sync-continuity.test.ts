import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildAgyStatsFromMessages,
	collectAgyWakeupMessages,
	findAgyTurnLiveUsage,
	findAgyTurnWatermark,
	getAgyTranscriptFingerprint,
	parseTranscriptWithWatermark,
	rebuildAgyConversationFromTranscript,
} from "../../server/universal/agy/agy-session-sync.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import { isUniversalMessagesLastTurnCompleted } from "../../server/domains/restart-resume.js";
import { flushPendingAgyHookEvents, AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { setupAgyActiveTurn } from "../helpers/agy-acp-test-harness.js";
import { startTurnTiming } from "../../server/turn-timing.js";
import { appendFileSync, statSync } from "node:fs";

function writeTranscript(homeDir: string, convId: string, steps: Array<Record<string, unknown>>): void {
	const dir = join(homeDir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	const lines = steps.map((s) => JSON.stringify(s)).join("\n") + "\n";
	writeFileSync(join(dir, "transcript.jsonl"), lines, "utf-8");
}

describe("原生 agy 会话跨多轮同步连续性", () => {
	let origHome: string | undefined;
	let origUserProfile: string | undefined;
	let tempHome: string;

	beforeEach(() => {
		origHome = process.env.HOME;
		origUserProfile = process.env.USERPROFILE;
		tempHome = mkdtempSync(join(tmpdir(), "pi-agy-sync-cont-"));
		// Windows 下 os.homedir() 读取 USERPROFILE，两套变量都指向临时目录保证跨平台隔离
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		if (origUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = origUserProfile;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("外部连续新增多轮对话时，findAgyTurnWatermark 按历史 lastAssistantText 向前精确定位，不跳过中间轮次", () => {
		const convId = "conv-multi-turn-1";
		writeTranscript(tempHome, convId, [
			{
				step_index: 10,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n修\n</USER_REQUEST>",
				created_at: "2026-11-24T09:54:00Z",
			},
			{
				step_index: 11,
				type: "PLANNER_RESPONSE",
				content: "已修复模型恢复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T09:57:00Z",
			},
			{
				step_index: 12,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n读取和编辑工具加样式\n</USER_REQUEST>",
				created_at: "2026-11-24T10:01:00Z",
			},
			{
				step_index: 13,
				type: "PLANNER_RESPONSE",
				content: "完全可以做到",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:02:00Z",
			},
			{
				step_index: 14,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n可以\n</USER_REQUEST>",
				created_at: "2026-11-24T10:05:00Z",
			},
			{
				step_index: 15,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n前面的图标和配色不要\n</USER_REQUEST>",
				created_at: "2026-11-24T10:06:00Z",
			},
			{
				step_index: 16,
				type: "PLANNER_RESPONSE",
				content: "已完成并部署生效",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:10:00Z",
			},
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
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第一轮\n</USER_REQUEST>",
				created_at: "2026-11-24T10:00:00Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				content: "第一轮回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:00:10Z",
			},
			{
				step_index: 3,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第二轮\n</USER_REQUEST>",
				created_at: "2026-11-24T10:01:00Z",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				content: "第二轮回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:01:10Z",
			},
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
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\nhello\n</USER_REQUEST>",
				created_at: "2026-11-24T10:00:00Z",
			},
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
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第一句\n</USER_REQUEST>",
				created_at: "2026-11-24T10:00:00Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				content: "旧的中间回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:00:10Z",
			},
			{
				step_index: 3,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第二句\n</USER_REQUEST>",
				created_at: "2026-11-24T10:01:00Z",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				content: "末尾回复不变",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:01:10Z",
			},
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
			activeConvId: conv.id,
			agyWatchers: new Map(),
			agyRollbackSyncSuppressed: new Set(),
			disposed: false,
			currentModel: "gemini-4-neon-medium",
			// syncAgyWakeupForConv 现在会经 store.loadConversation 取最新会话（真实 UniversalSessionStore 的方法）
			store: {
				queueWrite: () => {
					queued++;
				},
				loadConversation: () => conv,
			},
			isConvStreaming: () => false,
			isConvStreamingLocal: () => false,
			flushSnapshot: () => {
				flushed++;
			},
			refreshSessions: async () => {},
			hasAgyMessagesChanged: (UniversalSession.prototype as unknown as Record<string, unknown>).hasAgyMessagesChanged,
			reconcileAgyStatsFromMessages: (UniversalSession.prototype as unknown as Record<string, unknown>)
				.reconcileAgyStatsFromMessages,
		};
		const syncFn = (
			UniversalSession.prototype as unknown as {
				syncAgyWakeupForConv: (this: unknown, c: unknown, cwd: string, force?: boolean) => boolean;
			}
		).syncAgyWakeupForConv;

		// 1) 文件未变动时：命中指纹直接跳过，不触发写盘或快照刷新
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(false);
		expect(flushed).toBe(0);
		expect(queued).toBe(0);

		// 2) 原地改写中间第 2 条消息（消息总数、maxStepIndex、最后一条消息全都不变）
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第一句\n</USER_REQUEST>",
				created_at: "2026-11-24T10:00:00Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				content: "已修订的中间回复内容",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:00:10Z",
			},
			{
				step_index: 3,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第二句\n</USER_REQUEST>",
				created_at: "2026-11-24T10:01:00Z",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				content: "末尾回复不变",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T10:01:10Z",
			},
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

	it("syncAgyWakeupForConv 在指纹命中时仍刷新外部原生会话 externalWorking，打开时自动展开、结束后收起", () => {
		const convId = "conv-external-working-1";
		const now = Date.now();
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n继续排查\n</USER_REQUEST>",
				created_at: new Date(now - 20000).toISOString(),
			},
			{
				step_index: 2,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【强提醒】继续执行。\n</SYSTEM_MESSAGE>",
				created_at: new Date(now - 5000).toISOString(),
			},
		]);
		const initialFp = getAgyTranscriptFingerprint(convId)!;
		const rebuiltInitial = rebuildAgyConversationFromTranscript(convId)!;
		const conv: UniversalConversation = {
			id: `agy-${convId}`,
			title: "external-working",
			engine: "agy",
			driverSessionId: convId,
			agySyncedStep: rebuiltInitial.maxStepIndex,
			agyTranscriptFingerprint: initialFp.fingerprint,
			createdAt: 1,
			updatedAt: 1,
			messages: rebuiltInitial.messages,
		};

		const flushes: Array<boolean | undefined> = [];
		let queued = 0;
		const fakeSession = {
			conversations: new Map([[conv.id, conv]]),
			activeConvId: conv.id,
			agyWatchers: new Map(),
			agyRollbackSyncSuppressed: new Set(),
			disposed: false,
			currentModel: "gemini-4-neon-medium",
			store: {
				queueWrite: () => {
					queued++;
				},
				loadConversation: () => conv,
			},
			isConvStreaming: () => false,
			isConvStreamingLocal: () => false,
			flushSnapshot: (forceFull?: boolean) => {
				flushes.push(forceFull);
			},
			refreshSessions: async () => {},
			hasAgyMessagesChanged: (UniversalSession.prototype as unknown as Record<string, unknown>).hasAgyMessagesChanged,
			reconcileAgyStatsFromMessages: (UniversalSession.prototype as unknown as Record<string, unknown>)
				.reconcileAgyStatsFromMessages,
		};
		const syncFn = (
			UniversalSession.prototype as unknown as {
				syncAgyWakeupForConv: (this: unknown, c: unknown, cwd: string, force?: boolean) => boolean;
			}
		).syncAgyWakeupForConv;

		// 1) 打开会话时磁盘指纹已是最新，但末步为 hook SYSTEM_MESSAGE：仍须判定工作中并全量刷新快照
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(true);
		expect(conv.externalWorking).toBe(true);
		expect(flushes).toEqual([true]);
		expect(queued).toBe(0);

		// 2) 重复轮询且状态未变：不重复刷新
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(false);
		expect(flushes).toEqual([true]);

		// 3) 原生会话结束：磁盘指纹已由 syncAgyCliSessions 落盘为最新，内存仍残留 externalWorking=true
		appendFileSync(
			join(tempHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs", "transcript.jsonl"),
			JSON.stringify({
				step_index: 3,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "已处理完成",
				model: "gemini-4-neon-medium",
				created_at: new Date(now).toISOString(),
			}) + "\n",
			"utf-8",
		);
		conv.agyTranscriptFingerprint = getAgyTranscriptFingerprint(convId)!.fingerprint;
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(true);
		expect(conv.externalWorking).toBeUndefined();
		expect(flushes).toEqual([true, true]);
		expect(queued).toBe(0);
	});

	it("PreInvocation 等 Hook 注入的 SYSTEM_MESSAGE 在全量重建与增量同步中均展示为 hook 折叠卡片", () => {
		const convId = "conv-hook-display";
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n测试 hook\n</USER_REQUEST>",
				created_at: "2026-11-24T13:30:00Z",
			},
			{
				step_index: 2,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】你已连续 4 轮纯工具调用未输出可见正文。\n</SYSTEM_MESSAGE>",
				created_at: "2026-11-24T13:30:05Z",
			},
			{
				step_index: 3,
				type: "PLANNER_RESPONSE",
				content: "收到，补充进度。",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T13:30:10Z",
			},
		]);

		const rebuilt = rebuildAgyConversationFromTranscript(convId);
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
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n检查状态\n</USER_REQUEST>",
				created_at: "2026-11-24T16:29:08Z",
			},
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

	it("跨连接流式时 syncAgyWakeupForConv 跳过抢写，且非流式尾部相同用户消息去重不重复追加", () => {
		const convId = "conv-dedup-wakeup";
		const userTs = Date.parse("2026-11-24T20:38:34Z");
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n第一轮\n</USER_REQUEST>",
				created_at: "2026-11-24T20:30:00Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				content: "第一轮回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T20:30:10Z",
			},
			{
				step_index: 3,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n改成其他数据库能更加高效吗\n</USER_REQUEST>",
				created_at: "2026-11-24T20:38:34Z",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				content: "第二轮回复",
				model: "gemini-4-neon-medium",
				created_at: "2026-11-24T20:38:36Z",
			},
		]);

		const conv = {
			id: "uconv-test-dedup",
			driverSessionId: convId,
			agySyncedStep: 2,
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "u-1",
					role: "user",
					content: [{ type: "text", text: "第一轮" }],
					timestamp: Date.parse("2026-11-24T20:30:00Z"),
				},
				{
					id: "a-2",
					role: "assistant",
					content: [{ type: "text", text: "第一轮回复" }],
					timestamp: Date.parse("2026-11-24T20:30:10Z"),
				},
				{
					id: "u-1795552713858-68b80f",
					role: "user",
					content: [{ type: "text", text: "改成其他数据库能更加高效吗" }],
					timestamp: userTs - 142,
				},
				{ id: "u-att-1795552713858-6c09", role: "custom", content: [], timestamp: userTs - 142 },
			],
		};

		const syncFn = (
			UniversalSession.prototype as unknown as {
				syncAgyWakeupForConv: (this: unknown, c: unknown, cwd: string, force?: boolean) => boolean;
			}
		).syncAgyWakeupForConv;

		let streaming = true;
		const fakeSession = {
			conversations: new Map([[conv.id, conv]]),
			agyWatchers: new Map(),
			agyRollbackSyncSuppressed: new Set(),
			disposed: false,
			currentModel: "gemini-4-neon-medium",
			store: { queueWrite: () => {}, loadConversation: () => conv },
			isConvStreaming: () => streaming,
			isConvStreamingLocal: () => false,
			flushSnapshot: () => {},
			refreshSessions: async () => {},
			extractLastAssistantText: () => "第一轮回复",
			reconcileAgyStatsFromMessages: (UniversalSession.prototype as unknown as Record<string, unknown>)
				.reconcileAgyStatsFromMessages,
		};

		// 1) 其他标签页正在流式（isConvStreaming=true, isConvStreamingLocal=false）：必须直接跳过
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(false);
		expect(conv.messages).toHaveLength(4);

		// 2) 非流式后触发增量同步：重复的 agy-wakeup-u-3 被内容+时间窗去重，仅追加助手回复
		streaming = false;
		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(true);
		const userTexts = conv.messages
			.filter((m) => m.role === "user")
			.map((m) => (m.content[0] as { text?: string })?.text);
		expect(userTexts).toEqual(["第一轮", "改成其他数据库能更加高效吗"]);
		expect(conv.messages.some((m) => m.id === "agy-wakeup-u-3")).toBe(false);
		expect(conv.messages.some((m) => m.id === "agy-wakeup-a-4")).toBe(true);
	});

	it("transcript USER_INPUT 的 [Attachments] 区块拆为纯正文 + 附件卡片，历史回放不再暴露原始标记", () => {
		const convId = "conv-user-attachments";
		writeTranscript(tempHome, convId, [
			{
				step_index: 5,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n这个效果是啥\n\n[Attachments]\n<quote>\n现在能校验\n</quote>\n</USER_REQUEST>",
				created_at: "2026-12-27T03:41:26Z",
			},
			{
				step_index: 6,
				type: "PLANNER_RESPONSE",
				content: "说明",
				model: "gemini-neon-medium",
				created_at: "2026-12-27T03:41:30Z",
			},
		]);

		const full = parseTranscriptWithWatermark(convId);
		expect(full.messages.map((m) => m.id)).toEqual(["agy-u-5", "agy-u-5-att-0", "agy-a-6"]);
		expect(full.messages[0].content).toEqual([{ type: "text", text: "这个效果是啥" }]);
		expect(full.messages[1]).toMatchObject({
			role: "custom",
			customType: "file",
			details: { mode: "quote", quote: { text: "现在能校验", messageId: "", role: "" } },
		});

		const inc = collectAgyWakeupMessages(convId, 0);
		expect(inc.messages.map((m) => m.id)).toEqual(["agy-wakeup-u-5", "agy-wakeup-u-5-att-0", "agy-wakeup-a-6"]);
		expect(inc.messages[0].content).toEqual([{ type: "text", text: "这个效果是啥" }]);
		expect(inc.messages[1]).toMatchObject({ role: "custom", customType: "file", details: { mode: "quote" } });
	});

	it("syncAgyWakeupForConv 对含附件的本地用户消息去重时同步丢弃唤醒附件卡片", () => {
		const convId = "conv-dedup-wakeup-att";
		const userTs = Date.parse("2026-12-27T03:41:26Z");
		writeTranscript(tempHome, convId, [
			{
				step_index: 5,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n这个效果是啥\n\n[Attachments]\n<quote>\n现在能校验\n</quote>\n</USER_REQUEST>",
				created_at: "2026-12-27T03:41:26Z",
			},
			{
				step_index: 6,
				type: "PLANNER_RESPONSE",
				content: "说明",
				model: "gemini-neon-medium",
				created_at: "2026-12-27T03:41:30Z",
			},
		]);

		const conv = {
			id: "uconv-test-dedup-att",
			driverSessionId: convId,
			agySyncedStep: 4,
			createdAt: 1,
			updatedAt: 1,
			messages: [
				{
					id: "u-1798342886000-abc",
					role: "user",
					content: [{ type: "text", text: "这个效果是啥" }],
					timestamp: userTs - 120,
				},
			],
		};
		const syncFn = (
			UniversalSession.prototype as unknown as {
				syncAgyWakeupForConv: (this: unknown, c: unknown, cwd: string, force?: boolean) => boolean;
			}
		).syncAgyWakeupForConv;
		const fakeSession = {
			conversations: new Map([[conv.id, conv]]),
			agyWatchers: new Map(),
			agyRollbackSyncSuppressed: new Set(),
			disposed: false,
			currentModel: "gemini-neon-medium",
			store: { queueWrite: () => {}, loadConversation: () => conv },
			isConvStreaming: () => false,
			isConvStreamingLocal: () => false,
			flushSnapshot: () => {},
			refreshSessions: async () => {},
			extractLastAssistantText: () => "",
			reconcileAgyStatsFromMessages: (UniversalSession.prototype as unknown as Record<string, unknown>)
				.reconcileAgyStatsFromMessages,
		};

		expect(syncFn.call(fakeSession, conv, "/tmp", false)).toBe(true);
		expect(conv.messages.map((m) => m.id)).toEqual(["u-1798342886000-abc", "agy-wakeup-a-6"]);
	});

	it("startTurnTiming(conv, now, true) 在上一轮未写入 finishedAt 时仍强制重置 startedAt", () => {
		const conv: { turnTiming?: { startedAt: number; finishedAt?: number; ttftMs?: number } } = {
			turnTiming: { startedAt: 1000, ttftMs: 500 },
		};
		// 默认 force=false 保持兼容
		startTurnTiming(conv, 2000);
		expect(conv.turnTiming?.startedAt).toBe(1000);
		// 新回合显式 force=true 强制覆盖残留 startedAt
		startTurnTiming(conv, 3000, true);
		expect(conv.turnTiming).toEqual({ startedAt: 3000 });
	});

	it("steerTurn 支持附带内联图片（含纯图片无文字），以 ACP image 块随 session/prompt 下发", async () => {
		const driver = new AgyAcpDriver(tempHome);
		const sessionId = "sess-img-1";
		setupAgyActiveTurn(driver, sessionId);
		const calls: Array<{ method: string; params: any }> = [];
		(driver as any).sendRpc = (_proc: unknown, method: string, params: any) => {
			calls.push({ method, params });
			return new Promise(() => {});
		};

		const res = await driver.steerTurn(sessionId, "", [
			{
				path: "clipboard.png",
				name: "clipboard.png",
				mimeType: "image/png",
				imageData: "data:image/png;base64,iVBORw0KGgo=",
			},
		]);

		expect(res).toEqual({ ok: true });
		const rpc = calls.find((msg) => msg.method === "session/prompt");
		expect(rpc).toBeDefined();
		// 纯图片无文字时正文块为空文本，图片必须以 ACP image 块（base64 data）随同一请求下发
		expect(rpc?.params).toEqual({
			sessionId,
			prompt: [
				{ type: "text", text: "" },
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
			],
		});
	});

	it("dispatchSessionUpdate 在工具转后台中间输出后、首片正文前捕获 PreInvocation，且不在正文流式输出中途插队劈裂文本", () => {
		const convId = "conv-hook-streaming-order";
		writeTranscript(tempHome, convId, []);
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
		const trace: string[] = [];
		const driver = new AgyAcpDriver(tempHome);
		const turn: any = {
			sessionId: convId,
			aborted: false,
			completed: false,
			hadText: false,
			inTextBlock: false,
			seenToolStarts: new Set<string>(),
			seenToolEnds: new Set<string>(),
			pendingToolOutputs: new Map<string, string>(),
			transcriptPath,
			transcriptOffset: 0,
			pendingHookCheck: false,
			seenHookSteps: new Set<number>(),
			sink: {
				onThinkingDelta: (t: string) => trace.push(`think:${t}`),
				onTextDelta: (t: string) => trace.push(`text:${t}`),
				onToolStart: (id: string, name: string) => trace.push(`toolStart:${name}:${id}`),
				onToolUpdate: (id: string, delta: string) => trace.push(`toolUpdate:${id}:${delta}`),
				onToolEnd: (id: string) => trace.push(`toolEnd:${id}`),
				onTurnComplete: () => {},
				onError: () => {},
			},
		};

		const dispatch = (update: Record<string, unknown>) =>
			(driver as any).handleAgySessionUpdate(update, {
				sessionId: "sid-hook-mid-text",
				replaying: false,
				sink: turn.sink,
			});
		(driver as any).activeTurns.set("sid-hook-mid-text", turn);

		// 1) 发起工具调用并转入后台（非终态 tool_call_update）
		dispatch({ sessionUpdate: "tool_call", toolCallId: "cmd-1", name: "run_command" });
		dispatch({
			sessionUpdate: "tool_call_update",
			toolCallId: "cmd-1",
			status: "in_progress",
			rawOutput: { output: "Tool is running as a background task" },
		});
		// 转后台后写入 PreInvocation Hook
		appendFileSync(
			transcriptPath,
			JSON.stringify({
				step_index: 213,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】测试\n</SYSTEM_MESSAGE>",
				created_at: "2026-11-28T05:38:15Z",
			}) + "\n",
			"utf-8",
		);
		// 2) 进入正文输出：应先发出 agy-hook-tc-213，再输出两段正文
		dispatch({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "前半句 " } });

		// 3) 模拟前序工具在正文吐字中途才异步 completed，且 transcript 新增另一条 Hook
		dispatch({
			sessionUpdate: "tool_call_update",
			toolCallId: "cmd-1",
			status: "completed",
			rawOutput: { output: "done" },
		});
		appendFileSync(
			transcriptPath,
			JSON.stringify({
				step_index: 215,
				source: "SYSTEM_SDK",
				type: "SYSTEM_MESSAGE",
				content:
					"<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】第二条\n</SYSTEM_MESSAGE>",
				created_at: "2026-11-28T05:38:17Z",
			}) + "\n",
			"utf-8",
		);
		// 继续吐第二片正文：绝不能把 agy-hook-tc-215 插在“前半句 ”和“后半句”之间
		dispatch({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "后半句" } });
		// 4) 下一步工具开始前才释放 agy-hook-tc-215
		dispatch({ sessionUpdate: "tool_call", toolCallId: "cmd-2", name: "run_command" });

		expect(trace).toEqual([
			"toolStart:run_command:cmd-1",
			"toolUpdate:cmd-1:Tool is running as a background task",
			"toolStart:hook:agy-hook-tc-213",
			"toolEnd:agy-hook-tc-213",
			"text:前半句 ",
			"toolEnd:cmd-1",
			"text:后半句",
			"toolStart:hook:agy-hook-tc-215",
			"toolEnd:agy-hook-tc-215",
			"toolStart:run_command:cmd-2",
		]);
	});

	it("PLANNER_RESPONSE 为 CANCELED/ERROR 时同步保留 stopReason，重启续跑不会误判为已完成", () => {
		const convId = "conv-canceled-stop-reason";
		writeTranscript(tempHome, convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n继续排查\n</USER_REQUEST>",
				created_at: "2026-12-12T19:24:00Z",
			},
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				status: "ERROR",
				content: "中间报错输出",
				created_at: "2026-12-12T19:24:10Z",
			},
			{
				step_index: 3,
				type: "PLANNER_RESPONSE",
				status: "CANCELED",
				thinking: "正在定位原因",
				content: "- 已完成：确认产物已更新\n- 问题",
				created_at: "2026-12-12T19:24:44Z",
			},
		]);

		const wakeup = collectAgyWakeupMessages(convId, 0);
		expect(wakeup.messages[1]?.stopReason).toBe("error");
		expect(wakeup.messages[2]?.stopReason).toBe("cancelled");
		expect(isUniversalMessagesLastTurnCompleted(wakeup.messages)).toBe(false);

		const rebuilt = rebuildAgyConversationFromTranscript(convId, {
			id: `agy-${convId}`,
			title: "test",
			createdAt: 1,
			updatedAt: 1,
			messages: [],
		});
		expect(rebuilt?.messages[1]?.stopReason).toBe("error");
		expect(rebuilt?.messages[2]?.stopReason).toBe("cancelled");
		expect(isUniversalMessagesLastTurnCompleted(rebuilt?.messages ?? [])).toBe(false);
	});

	it("首轮中断未落盘助手消息时，unansweredLastUser 使水位线停在 USER_INPUT 从而完整补回当轮工作记录", () => {
		const convId = "conv-first-turn-interrupted";
		writeTranscript(tempHome, convId, [
			{
				step_index: 0,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\n检查滚动停留逻辑\n</USER_REQUEST>",
				created_at: "2026-12-13T07:21:34Z",
			},
			{
				step_index: 1,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				thinking: "先搜索相关文件",
				tool_calls: [{ name: "read_file", arguments_json: JSON.stringify({ Path: "/tmp/a.ts" }) }],
				created_at: "2026-12-13T07:21:35Z",
			},
			{
				step_index: 2,
				type: "GENERIC",
				status: "DONE",
				content: "file content",
				created_at: "2026-12-13T07:21:37Z",
			},
			{
				step_index: 3,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				thinking: "继续检查下一处",
				tool_calls: [{ name: "read_file", arguments_json: JSON.stringify({ Path: "/tmp/b.ts" }) }],
				created_at: "2026-12-13T07:21:38Z",
			},
		]);

		// 不传 unansweredLastUser 时兜底会扫到末尾 3；传入后必须停在 USER_INPUT 的 step 0
		const wm = findAgyTurnWatermark(convId, {
			lastAssistantText: "",
			existingMessageIds: ["u-1797146491760-6d3cb7"],
			unansweredLastUser: true,
		});
		expect(wm).toBe(0);

		// 紧接着增量同步能完整补回 step 1..3 的助手与工具记录，且不重复插入 step 0 的用户消息
		const wakeup = collectAgyWakeupMessages(convId, wm);
		expect(wakeup.maxStepIndex).toBe(3);
		expect(wakeup.messages.some((m) => m.role === "user")).toBe(false);
		expect(wakeup.messages.map((m) => m.role)).toEqual(["assistant", "toolResult", "assistant"]);
	});

	it("流式轮次跨越定时唤醒且尾部被中断时，按 lastStepUsage 对齐水位线且 syncAgyWakeupForConv 不重复追加已落盘步骤", () => {
		const convId = "conv-wakeup-watermark-step-usage";
		writeTranscript(tempHome, convId, [
			{
				step_index: 30,
				type: "USER_INPUT",
				status: "DONE",
				content: "<USER_REQUEST>定时执行审查</USER_REQUEST>",
				created_at: "2026-12-16T16:27:08Z",
			},
			{
				step_index: 34,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "已设定定时器",
				input_tokens: 2813,
				cache_read_tokens: 25872,
				output_tokens: 127,
				created_at: "2026-12-16T16:27:24Z",
			},
			{
				step_index: 35,
				type: "SYSTEM_MESSAGE",
				status: "DONE",
				content: "[Message] timer fired",
				created_at: "2026-12-16T22:35:18Z",
			},
			{
				step_index: 36,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "",
				tool_calls: [{ name: "update_steps", args: {} }],
				input_tokens: 29387,
				cache_read_tokens: 0,
				output_tokens: 570,
				created_at: "2026-12-16T22:35:18Z",
			},
			{
				step_index: 118,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "",
				tool_calls: [{ name: "update_steps", args: {} }],
				input_tokens: 3109,
				cache_read_tokens: 125540,
				output_tokens: 226,
				created_at: "2026-12-16T22:50:12Z",
			},
			{
				step_index: 120,
				type: "PLANNER_RESPONSE",
				status: "CANCELED",
				content: "已完成审查（被重启中断的半截文本）",
				input_tokens: 2389,
				cache_read_tokens: 126600,
				output_tokens: 2690,
				created_at: "2026-12-16T22:50:21Z",
			},
		]);

		// 1) findAgyTurnWatermark：即使前文精确命中 step 34（"已设定定时器"）且末尾是纯工具步，也不能早退，必须按 lastStepUsage 推进到 step 118
		const wmExactPrevText = findAgyTurnWatermark(convId, {
			minStepIndex: 34,
			lastAssistantText: "已设定定时器",
			lastStepUsage: { inputTokens: 3109, cacheReadTokens: 125540, outputTokens: 226 },
		});
		expect(wmExactPrevText).toBe(118);

		const wm = findAgyTurnWatermark(convId, {
			minStepIndex: 34,
			lastAssistantText: "已设定定时器\n已完成审查（流式未完整落盘）",
			lastStepUsage: { inputTokens: 3109, cacheReadTokens: 125540, outputTokens: 226 },
		});
		expect(wm).toBe(118);

		// 1.5) findAgyTurnLiveUsage 传入 maxStepIndex=118 时，必须截断后续唤醒步 120（含 latest / turnUsage / turnOutputTokens）
		const boundedLive = findAgyTurnLiveUsage(convId, { maxStepIndex: 118 });
		expect(boundedLive?.stepUsages.map((s) => s.inputTokens)).toEqual([2813, 29387, 3109]);
		expect(boundedLive?.latest.inputTokens).toBe(3109);
		expect(boundedLive?.latest.outputTokens).toBe(226);
		expect(boundedLive?.turnUsage.inputTokens).toBe(2813 + 29387 + 3109);
		expect(boundedLive?.turnOutputTokens).toBe(127 + 570 + 226);

		// 1.6) buildAgyStatsFromMessages 对历史已落盘的重复 agy-wakeup-a-* 消息自动按原生四元组去重，
		// 且 source==="bili" 子步不计入去重表、跨 user 边界后重新计费
		const dedupStats = buildAgyStatsFromMessages([
			{
				id: "u-1",
				role: "user",
				content: [{ type: "text", text: "定时执行审查" }],
				timestamp: 1,
			},
			{
				id: "a-1",
				role: "assistant",
				content: [{ type: "text", text: "已设定定时器" }],
				timestamp: 2,
				stepUsages: [
					{ label: "回复", inputTokens: 2813, cacheReadTokens: 25872, cacheWriteTokens: 0, outputTokens: 127 },
					{
						label: "bili 压缩",
						source: "bili",
						inputTokens: 999,
						cacheReadTokens: 0,
						cacheWriteTokens: 0,
						outputTokens: 88,
					},
					{ label: "update_steps", inputTokens: 29387, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 570 },
				],
			},
			{
				id: "agy-wakeup-a-36",
				role: "assistant",
				content: [{ type: "text", text: "" }],
				timestamp: 3,
				usage: { inputTokens: 29387, cacheReadTokens: 0, outputTokens: 570, cacheWriteTokens: 0 },
			},
			{
				id: "agy-wakeup-a-37",
				role: "assistant",
				content: [{ type: "text", text: "" }],
				timestamp: 4,
				usage: { inputTokens: 999, cacheReadTokens: 0, outputTokens: 88, cacheWriteTokens: 0 },
			},
			{
				id: "u-2",
				role: "user",
				content: [{ type: "text", text: "下一轮" }],
				timestamp: 5,
			},
			{
				id: "agy-wakeup-a-40",
				role: "assistant",
				content: [{ type: "text", text: "下一轮新回复" }],
				timestamp: 6,
				usage: { inputTokens: 29387, cacheReadTokens: 0, outputTokens: 570, cacheWriteTokens: 0 },
			},
		]);
		expect(dedupStats.stats.tokens.input).toBe(2813 + 999 + 29387 + 999 + 29387);
		expect(dedupStats.stats.tokens.output).toBe(127 + 88 + 570 + 88 + 570);

		// 2) syncAgyWakeupForConv：即便 agySyncedStep 因服务重启滞留在 34，也应向上校准到 118，只补 step 120，绝不重复追加 step 36 / 118
		const conv = {
			id: "uconv-wakeup-dup-guard",
			engine: "agy-quick",
			driverSessionId: convId,
			isEphemeral: false,
			agySyncedStep: 34,
			lastModel: "gemini-4-neon-medium",
			updatedAt: Date.now(),
			messages: [
				{
					id: "u-1",
					role: "user",
					content: [{ type: "text", text: "定时执行审查" }],
					timestamp: Date.parse("2026-12-16T16:27:08Z"),
				},
				{
					id: "a-1",
					role: "assistant",
					content: [{ type: "text", text: "已设定定时器\n已完成审查（流式未完整落盘）" }],
					timestamp: Date.parse("2026-12-16T16:27:08Z"),
					stepUsages: [
						{ label: "回复", inputTokens: 2813, cacheReadTokens: 25872, outputTokens: 127 },
						{ label: "update_steps", inputTokens: 29387, cacheReadTokens: 0, outputTokens: 570 },
						{ label: "update_steps", inputTokens: 3109, cacheReadTokens: 125540, outputTokens: 226 },
					],
				},
			],
		};

		const proto = UniversalSession.prototype as unknown as Record<string, any>;
		const fakeSession = {
			conversations: new Map([[conv.id, conv]]),
			agyWatchers: new Map(),
			agyRollbackSyncSuppressed: new Set(),
			disposed: false,
			currentModel: "gemini-4-neon-medium",
			store: { queueWrite: () => {}, loadConversation: () => conv },
			isConvStreaming: () => false,
			isConvStreamingLocal: () => false,
			flushSnapshot: () => {},
			refreshSessions: async () => {},
			extractLastAssistantText: proto.extractLastAssistantText,
			extractLastStreamingAssistantStepUsage: proto.extractLastStreamingAssistantStepUsage,
			reconcileAgyStatsFromMessages: proto.reconcileAgyStatsFromMessages,
		};

		expect(proto.syncAgyWakeupForConv.call(fakeSession, conv, "/tmp", false)).toBe(true);
		expect(conv.agySyncedStep).toBe(120);
		expect(conv.messages.some((m) => m.id === "agy-wakeup-a-36")).toBe(false);
		expect(conv.messages.some((m) => m.id === "agy-wakeup-a-118")).toBe(false);
		expect(conv.messages.some((m) => m.id === "agy-wakeup-a-120")).toBe(true);
	});
});
