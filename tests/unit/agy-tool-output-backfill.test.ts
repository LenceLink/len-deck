import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	findLatestReadFileOutput,
	findLatestToolOutput,
	getAgyTranscriptPath,
} from "../../server/universal/agy/agy-session-sync.js";
import { dispatchAgySessionUpdate } from "../../server/universal/drivers/agy-acp-steer.js";

function writeTranscript(homeDir: string, convId: string, steps: Array<Record<string, unknown>>): void {
	const dir = join(homeDir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	const lines = steps.map((s) => JSON.stringify(s)).join("\n") + "\n";
	writeFileSync(join(dir, "transcript.jsonl"), lines, "utf-8");
}

describe("agy-acp 通用工具输出回填", () => {
	let origHome: string | undefined;
	let tempHome: string;

	beforeEach(() => {
		origHome = process.env.HOME;
		tempHome = mkdtempSync(join(tmpdir(), "pi-agy-tool-backfill-"));
		process.env.HOME = tempHome;
	});

	afterEach(() => {
		if (origHome === undefined) delete process.env.HOME;
		else process.env.HOME = origHome;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("findLatestToolOutput 支持 search_web / manage_task / read_file 等工具按入参精确回填", () => {
		const convId = "conv-backfill-1";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\ntest\n</USER_REQUEST>" },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				tool_calls: [
					{ name: "search_web", args: { query: "alpha query" } },
					{ name: "search_web", args: { query: "beta query" } },
					{ name: "manage_task", args: { Action: "list" } },
					{ name: "update_steps", args: { steps: [] } },
					{ name: "read_file", args: { Path: "/tmp/a.ts", StartLine: 1, EndLine: 10 } },
				],
			},
			{
				step_index: 3,
				type: "GENERIC",
				content: "Created At: 2026-12-03T16:00:00+08:00\nCompleted At: 2026-12-03T16:00:01+08:00\nResult for alpha",
			},
			{
				step_index: 4,
				type: "GENERIC",
				content: "Created At: 2026-12-03T16:00:00+08:00\nCompleted At: 2026-12-03T16:00:02+08:00\nResult for beta",
			},
			{
				step_index: 5,
				type: "GENERIC",
				content: "Created At: 2026-12-03T16:00:02+08:00\nCompleted At: 2026-12-03T16:00:02+08:00\nNo running tasks",
			},
			{
				step_index: 6,
				type: "GENERIC",
				content: "Created At: 2026-12-03T16:00:03+08:00\nCompleted At: 2026-12-03T16:00:03+08:00\n",
			},
			{
				step_index: 7,
				type: "GENERIC",
				content: "Created At: 2026-12-03T16:00:03+08:00\nCompleted At: 2026-12-03T16:00:04+08:00\n1: const a = 1;",
			},
		]);

		expect(findLatestToolOutput(convId, "search_web", { query: "alpha query" })).toEqual({
			found: true,
			output: "Result for alpha",
		});
		expect(findLatestToolOutput(convId, "search_web", { query: "beta query" })).toEqual({
			found: true,
			output: "Result for beta",
		});
		expect(findLatestToolOutput(convId, "manage_task", { Action: "list" })).toEqual({
			found: true,
			output: "No running tasks",
		});
		// 仅含时间戳的工具返回 found: true 且 output: ""，不触发无效重试
		expect(findLatestToolOutput(convId, "update_steps", { steps: [] })).toEqual({
			found: true,
			output: "",
		});
		expect(findLatestReadFileOutput(convId, { Path: "/tmp/a.ts", StartLine: 1, EndLine: 10 })).toBe("1: const a = 1;");
		// 不存在的工具返回 found: false
		expect(findLatestToolOutput(convId, "schedule", { Prompt: "x" })).toEqual({
			found: false,
			output: "",
		});
	});

	it("AgyAcpDriver.dispatchSessionUpdate 在 tool_call_update 缺 name/rawOutput 时利用缓存元数据回填", () => {
		const convId = "conv-driver-backfill";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nsearch\n</USER_REQUEST>" },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				tool_calls: [{ name: "search_web", args: { query: "Antigravity IDE" } }],
			},
			{
				step_index: 3,
				type: "GENERIC",
				content:
					"Created At: 2026-12-03T16:00:00+08:00\nCompleted At: 2026-12-03T16:00:01+08:00\nThe Google Antigravity IDE is built on Electron.",
			},
		]);

		const deps = { completedElicitationOutputs: new Map<string, { output: string; isError: boolean }>() };
		const ends: Array<{ callId: string; res: unknown }> = [];
		const turn = {
			sessionId: convId,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set<string>(),
			seenToolEnds: new Set<string>(),
			pendingToolOutputs: new Map<string, string>(),
			sink: {
				onThinkingDelta: () => {},
				onTextDelta: () => {},
				onToolStart: () => {},
				onToolEnd: (callId: string, res: unknown) => {
					ends.push({ callId, res });
				},
				onTurnComplete: () => {},
				onError: () => {},
			},
		};

		dispatchAgySessionUpdate(
			deps,
			{
				sessionUpdate: "tool_call",
				toolCallId: "call_1",
				name: "search_web",
				rawInput: { query: "Antigravity IDE" },
			},
			turn,
		);
		// 完成事件故意不带 name、title、rawInput 与 rawOutput，模拟底层 ACP 缺失输出场景
		dispatchAgySessionUpdate(
			deps,
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "call_1",
				status: "completed",
			},
			turn,
		);

		expect(ends).toEqual([
			{
				callId: "call_1",
				res: { output: "The Google Antigravity IDE is built on Electron." },
			},
		]);
	});

	it("findLatestToolOutput(requireAllSettled=true) 在同回合同名同参仍有未落盘调用时不误判完成", () => {
		const convId = "conv-require-settled";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nread twice\n</USER_REQUEST>" },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts", StartLine: 1, EndLine: 10 } }],
			},
			{
				step_index: 3,
				type: "GENERIC",
				content: "Created At: 2026-12-03T16:00:00+08:00\nCompleted At: 2026-12-03T16:00:01+08:00\n1: first",
			},
			{
				step_index: 4,
				type: "PLANNER_RESPONSE",
				tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts", StartLine: 1, EndLine: 10 } }],
			},
		]);

		// 第二次同名同参调用尚未收到 GENERIC，requireAllSettled 必须返回 found: false
		expect(
			findLatestToolOutput(
				convId,
				"read_file",
				{ Path: "/tmp/a.ts", StartLine: 1, EndLine: 10 },
				{ requireAllSettled: true },
			),
		).toEqual({ found: false, output: "" });
	});

	it("AgyAcpDriver.dispatchSessionUpdate 流式阶段按 transcript.jsonl 增量对账漏发结束事件的工具且不盲关运行中工具", () => {
		const convId = "conv-stream-reconcile";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nread\n</USER_REQUEST>" },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				tool_calls: [
					{ name: "read_file", args: { Path: "/tmp/a.ts", StartLine: 544, EndLine: 580 } },
					{ name: "run_command", args: { CommandLine: "sleep 60" } },
				],
			},
			{
				step_index: 3,
				type: "GENERIC",
				content: "Created At: 2026-12-09T04:54:13+08:00\nCompleted At: 2026-12-09T04:54:13+08:00\n544: def ok(): pass",
			},
		]);
		const transcriptPath = getAgyTranscriptPath(convId);

		const deps = { completedElicitationOutputs: new Map<string, { output: string; isError: boolean }>() };
		const ends: Array<{ callId: string; res: unknown }> = [];
		const turn = {
			sessionId: convId,
			transcriptPath,
			aborted: false,
			completed: false,
			hadText: false,
			seenToolStarts: new Set<string>(),
			seenToolEnds: new Set<string>(),
			pendingToolOutputs: new Map<string, string>(),
			sink: {
				onThinkingDelta: () => {},
				onTextDelta: () => {},
				onToolStart: () => {},
				onToolEnd: (callId: string, res: unknown) => {
					ends.push({ callId, res });
				},
				onTurnComplete: () => {},
				onError: () => {},
			},
		};

		dispatchAgySessionUpdate(
			deps,
			{
				sessionUpdate: "tool_call",
				toolCallId: "call_read_544",
				name: "read_file",
				rawInput: { Path: "/tmp/a.ts", StartLine: 544, EndLine: 580 },
			},
			turn,
		);
		dispatchAgySessionUpdate(
			deps,
			{
				sessionUpdate: "tool_call",
				toolCallId: "call_cmd_running",
				name: "run_command",
				rawInput: { CommandLine: "sleep 60" },
			},
			turn,
		);
		// ACP 漏发 call_read_544 的 completed，随后模型进入下一段思考
		dispatchAgySessionUpdate(
			deps,
			{
				sessionUpdate: "agent_thought_chunk",
				content: { text: "next thought" },
			},
			turn,
		);

		// 只有 transcript 已落盘完成的 read_file 被补发结束，仍在运行的 run_command 不被误关
		expect(ends).toEqual([
			{
				callId: "call_read_544",
				res: { output: "544: def ok(): pass" },
			},
		]);
		expect(turn.seenToolEnds.has("call_read_544")).toBe(true);
		expect(turn.seenToolEnds.has("call_cmd_running")).toBe(false);
	});

	it("findLatestToolOutput 支持 transcript.jsonl 中带二次 JSON 字符串引号的标量入参回填", () => {
		const convId = "conv-json-quoted-args";
		writeTranscript(tempHome, convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nquota\n</USER_REQUEST>" },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				tool_calls: [
					{
						name: "search_web",
						args: { query: JSON.stringify("Oracle Cloud Always Free VM.Standard.A1.Flex") },
					},
				],
			},
			{
				step_index: 3,
				type: "GENERIC",
				content:
					"Created At: 2026-12-09T17:25:52+08:00\nCompleted At: 2026-12-09T17:25:55+08:00\nThe search returned Always Free quota details.",
			},
		]);

		expect(
			findLatestToolOutput(convId, "search_web", {
				query: "Oracle Cloud Always Free VM.Standard.A1.Flex",
			}),
		).toEqual({
			found: true,
			output: "The search returned Always Free quota details.",
		});
	});
});
