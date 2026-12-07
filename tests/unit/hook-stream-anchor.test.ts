import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiContentBlock } from "../../server/protocol.js";
import type { DriverHookEvent } from "../../server/universal/driver-base.js";
import {
	inferHookPhase,
	insertHookEventIntoStream,
	type InvocationStreamAnchor,
} from "../../server/universal/hook-stream-anchor.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

describe("hook-stream-anchor: 滞后落盘 Hook 原地归位且不打断流式输出", () => {
	it("无 thinking 直接吐正文时，异步滞后到达的 PreInvocation 插回正文首块之前且末尾正文块保持可续写", () => {
		const content: UiContentBlock[] = [];
		const anchors: InvocationStreamAnchor[] = [];

		// 1) 上一步 run_command 转后台
		content.push({
			type: "toolCall",
			id: "tc-run-1",
			name: "run_command",
			arguments: { CommandLine: "npx prettier" },
			argumentsText: '{"CommandLine":"npx prettier"}',
		});

		// 2) 新一步直接流式输出正文（无 thinking），记录首块锚点
		const textBlock: UiContentBlock = { type: "text", text: "- 已完成：修复" };
		content.push(textBlock);
		anchors.push({ startedAt: Date.parse("2026-12-07T06:01:10.200Z"), anchorBlock: textBlock });

		// 3) 150ms 后异步补扫捕获到 step 279 的 PreInvocation Hook（06:01:09Z）
		const inserted = insertHookEventIntoStream(
			content,
			anchors,
			{
				callId: "agy-hook-tc-279",
				hookEvent: "PreInvocation",
				message: "【进度提醒】",
				timestamp: Date.parse("2026-12-07T06:01:09Z"),
				phase: "before",
			},
			false,
		);
		expect(inserted).toBe(true);

		// 4) 验证顺序：[run_command, hook(PreInvocation), text]，且末尾仍是同一个 textBlock 引用（不打断 delta 续写）
		expect(content.map((b) => (b.type === "toolCall" ? `tc:${b.name}` : b.type))).toEqual([
			"tc:run_command",
			"tc:hook",
			"text",
		]);
		expect(content[content.length - 1]).toBe(textBlock);

		// 5) 幂等：重复投递同一 callId 不重复插入
		const dup = insertHookEventIntoStream(
			content,
			anchors,
			{
				callId: "agy-hook-tc-279",
				hookEvent: "PreInvocation",
				message: "【进度提醒】",
				timestamp: Date.parse("2026-12-07T06:01:09Z"),
				phase: "before",
			},
			false,
		);
		expect(dup).toBe(false);
		expect(content.length).toBe(3);
	});

	it("极端跨步延迟：直到下一步 thinking 到达才扫出上一步 PreInvocation 时，仍能按时间戳精准插回上一步正文之前", () => {
		const content: UiContentBlock[] = [];
		const anchors: InvocationStreamAnchor[] = [];

		// step 277: run_command
		content.push({
			type: "toolCall",
			id: "tc-run-277",
			name: "run_command",
			arguments: {},
			argumentsText: "{}",
		});

		// step 280: 正文（06:01:10Z）
		const step280Text: UiContentBlock = { type: "text", text: "- 已完成：已完成 4 个源码文件修复" };
		content.push(step280Text);
		anchors.push({ startedAt: Date.parse("2026-12-07T06:01:10.300Z"), anchorBlock: step280Text });

		// step 282: 40 秒后后台任务完成，新一轮 thinking（06:01:50Z）
		const step282Thinking: UiContentBlock = { type: "thinking", thinking: "Initial build and type checks..." };
		content.push(step282Thinking);
		anchors.push({ startedAt: Date.parse("2026-12-07T06:01:50.100Z"), anchorBlock: step282Thinking });

		// 此时才扫出 40 秒前（06:01:09Z）的 step 279 PreInvocation
		const inserted = insertHookEventIntoStream(
			content,
			anchors,
			{
				callId: "agy-hook-tc-279",
				hookEvent: "PreInvocation",
				message: "【进度提醒】",
				timestamp: Date.parse("2026-12-07T06:01:09Z"),
				phase: "before",
			},
			false,
		);
		expect(inserted).toBe(true);
		expect(content.map((b) => (b.type === "toolCall" ? `tc:${b.name}` : b.type))).toEqual([
			"tc:run_command",
			"tc:hook",
			"text",
			"thinking",
		]);
		expect(content[content.length - 1]).toBe(step282Thinking);
	});

	it("PostInvocation / Stop 等 after 阶段 Hook 追加到末尾，不误插到步骤前面", () => {
		expect(inferHookPhase("PreInvocation")).toBe("before");
		expect(inferHookPhase("PreToolUse")).toBe("before");
		expect(inferHookPhase("PostInvocation")).toBe("after");
		expect(inferHookPhase("Stop")).toBe("after");

		const content: UiContentBlock[] = [];
		const textBlock: UiContentBlock = { type: "text", text: "done" };
		content.push(textBlock);
		const anchors: InvocationStreamAnchor[] = [
			{ startedAt: Date.parse("2026-12-07T06:01:10Z"), anchorBlock: textBlock },
		];

		insertHookEventIntoStream(
			content,
			anchors,
			{
				callId: "agy-hook-tc-300",
				hookEvent: "PostInvocation",
				message: "收尾检查",
				timestamp: Date.parse("2026-12-07T06:01:11Z"),
				phase: "after",
			},
			false,
		);
		expect(content.map((b) => (b.type === "toolCall" ? `tc:${b.name}` : b.type))).toEqual(["text", "tc:hook"]);
	});
});

describe("AgyAcpDriver: 落盘滞后时的异步补扫", () => {
	let tempDir: string;
	let transcriptPath: string;

	beforeEach(() => {
		vi.useFakeTimers();
		tempDir = mkdtempSync(join(tmpdir(), "agy-hook-backfill-"));
		mkdirSync(tempDir, { recursive: true });
		transcriptPath = join(tempDir, "transcript.jsonl");
		writeFileSync(
			transcriptPath,
			JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "hi", created_at: "2026-12-07T06:00:00Z" }) + "\n",
			"utf-8",
		);
	});

	afterEach(() => {
		vi.useRealTimers();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("agent_message_chunk 首片到达时 transcript 仅落盘了工具结果（size > offset）但 Hook 尚未刷盘，异步补扫仍能捕获并走 onHookEvent", () => {
		const driver = new AgyAcpDriver(tempDir);
		const hooks: DriverHookEvent[] = [];
		const texts: string[] = [];

		const turn = {
			sessionId: "sid-test",
			sink: {
				onThinkingDelta: () => {},
				onTextDelta: (d: string) => texts.push(d),
				onToolStart: () => {},
				onToolEnd: () => {},
				onHookEvent: (h: DriverHookEvent) => hooks.push(h),
				onTurnComplete: () => {},
				onError: () => {},
			},
			aborted: false,
			completed: false,
			hadText: false,
			inTextBlock: false,
			seenToolStarts: new Set<string>(),
			seenToolEnds: new Set<string>(),
			pendingToolOutputs: new Map<string, string>(),
			transcriptPath,
			transcriptOffset: statSync(transcriptPath).size,
			pendingHookCheck: true,
			seenHookSteps: new Set<number>(),
		};

		// 模拟 step 278（run_command 转后台）先落盘，使 size > offset，但 step 279（PreInvocation）尚未刷盘
		appendFileSync(
			transcriptPath,
			JSON.stringify({
				step_index: 278,
				type: "GENERIC",
				content: "Tool is running as a background task",
				created_at: "2026-12-07T06:00:59Z",
			}) + "\n",
			"utf-8",
		);

		// step 280 首片正文（无 thinking）立刻到达，零阻塞输出
		(driver as unknown as { dispatchSessionUpdate: (u: unknown, t: unknown) => void }).dispatchSessionUpdate(
			{ sessionUpdate: "agent_message_chunk", content: { text: "- 已完成：修复" } },
			turn,
		);
		expect(texts).toEqual(["- 已完成：修复"]);
		expect(hooks).toHaveLength(0);

		// 100ms 后 transcript 落盘 step 279（PreInvocation）
		appendFileSync(
			transcriptPath,
			JSON.stringify({
				step_index: 279,
				type: "SYSTEM_MESSAGE",
				content:
					"<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】异步落盘测试\n</SYSTEM_MESSAGE>",
				created_at: "2026-12-07T06:01:09Z",
			}) + "\n",
			"utf-8",
		);

		// 推进 150ms 触发首轮异步补扫，捕获 Hook 并通过 onHookEvent 上报
		vi.advanceTimersByTime(150);
		expect(hooks).toHaveLength(1);
		expect(hooks[0]).toMatchObject({
			callId: "agy-hook-tc-279",
			hookEvent: "PreInvocation",
			message: "【进度提醒】异步落盘测试",
			phase: "before",
		});
		expect(hooks[0].timestamp).toBe(Date.parse("2026-12-07T06:01:09Z"));

		// 继续推进剩余定时器，不应重复触发
		vi.advanceTimersByTime(2000);
		expect(hooks).toHaveLength(1);
	});
});
