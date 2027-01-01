import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isAgyConversationWorking,
	isAgyTranscriptWorking,
	readJsonlIncremental,
} from "../../server/universal/agy/agy-session-sync.js";

describe("wave3 · 主题 3A agy transcript 增量读与截断/半行回退（E-05）", () => {
	it("E-05: 追加写入只读增量行，未落盘完的半行暂存 carry 并在下次补全", () => {
		const dir = mkdtempSync(join(tmpdir(), "len-agy-inc-"));
		const file = join(dir, "transcript.jsonl");
		try {
			writeFileSync(file, '{"step_index":0,"type":"USER_INPUT"}\n{"step_index":1', "utf-8");
			const r1 = readJsonlIncremental(file, -1, 0, "");
			expect(r1).not.toBeNull();
			expect(r1!.reset).toBe(true);
			expect(r1!.lines.filter(Boolean)).toEqual(['{"step_index":0,"type":"USER_INPUT"}']);
			expect(r1!.carry).toBe('{"step_index":1');

			// 补全半行并追加新行
			appendFileSync(file, ',"type":"PLANNER"}\n{"step_index":2,"type":"TOOL"}\n', "utf-8");
			const r2 = readJsonlIncremental(file, r1!.offset, r1!.ino, r1!.carry);
			expect(r2).not.toBeNull();
			expect(r2!.reset).toBe(false);
			expect(r2!.carry).toBe("");
			expect(r2!.lines.filter(Boolean)).toEqual([
				'{"step_index":1,"type":"PLANNER"}',
				'{"step_index":2,"type":"TOOL"}',
			]);

			// 文件截断变短时自动触发 reset 回退全量重读
			writeFileSync(file, '{"step_index":0,"type":"RESET"}\n', "utf-8");
			const r3 = readJsonlIncremental(file, r2!.offset, r2!.ino, r2!.carry);
			expect(r3).not.toBeNull();
			expect(r3!.reset).toBe(true);
			expect(r3!.lines.filter(Boolean)).toEqual(['{"step_index":0,"type":"RESET"}']);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("E-05: 多字节 UTF-8 字符跨增量块切分时通过 carryBuf 无损还原（不产生 U+FFFD）", () => {
		const dir = mkdtempSync(join(tmpdir(), "len-agy-utf8-"));
		const file = join(dir, "transcript.jsonl");
		try {
			const fullLine = Buffer.from('{"step_index":0,"text":"中文多字节测试"}\n', "utf-8");
			// 在某个中文字符（3 字节）的中间截断写入
			const splitAt = fullLine.indexOf(Buffer.from("中", "utf-8")) + 1;
			writeFileSync(file, fullLine.subarray(0, splitAt));
			const r1 = readJsonlIncremental(file, -1, 0, "");
			expect(r1).not.toBeNull();
			expect(r1!.lines).toEqual([]);
			expect(r1!.carryBuf.length).toBe(splitAt);

			appendFileSync(file, fullLine.subarray(splitAt));
			const r2 = readJsonlIncremental(file, r1!.offset, r1!.ino, r1!.carry, {
				mtimeMs: r1!.mtimeMs,
				headSig: r1!.headSig,
				tailSig: r1!.tailSig,
				carryBuf: r1!.carryBuf,
			});
			expect(r2).not.toBeNull();
			expect(r2!.reset).toBe(false);
			expect(r2!.lines).toEqual(['{"step_index":0,"text":"中文多字节测试"}']);
			expect(r2!.carryBuf.length).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("isAgyTranscriptWorking 外部原生 agy 工作中状态判定", () => {
	const now = Date.parse("2026-12-15T00:00:00Z");
	const recent = "2026-12-14T23:59:30Z";
	const stale = "2026-12-14T23:40:00Z";

	it("USER_INPUT / GENERIC / RUNNING / 未闭环工具调用在活跃窗口内返回 true", () => {
		expect(isAgyTranscriptWorking([], 0, now)).toBe(false);
		expect(isAgyTranscriptWorking([{ type: "USER_INPUT", status: "DONE", created_at: recent }], 0, now)).toBe(true);
		expect(isAgyTranscriptWorking([{ type: "GENERIC", status: "DONE", created_at: recent }], 0, now)).toBe(true);
		expect(isAgyTranscriptWorking([{ type: "PLANNER_RESPONSE", status: "RUNNING", created_at: recent }], 0, now)).toBe(
			true,
		);
		expect(
			isAgyTranscriptWorking([{ type: "PLANNER_RESPONSE", status: "DONE", content: "", created_at: recent }], 1, now),
		).toBe(true);
	});

	it("PLANNER_RESPONSE 带最终文本、CANCELED/ERROR 或超出活跃窗口时返回 false", () => {
		expect(
			isAgyTranscriptWorking(
				[{ type: "PLANNER_RESPONSE", status: "DONE", content: "已完成修改", created_at: recent }],
				0,
				now,
			),
		).toBe(false);
		expect(isAgyTranscriptWorking([{ type: "PLANNER_RESPONSE", status: "CANCELED", created_at: recent }], 1, now)).toBe(
			false,
		);
		expect(isAgyTranscriptWorking([{ type: "GENERIC", status: "ERROR", created_at: recent }], 0, now)).toBe(false);
		expect(isAgyTranscriptWorking([{ type: "USER_INPUT", status: "DONE", created_at: stale }], 0, now)).toBe(false);
		expect(isAgyTranscriptWorking([{ type: "PLANNER_RESPONSE", status: "RUNNING", created_at: stale }], 0, now)).toBe(
			false,
		);
	});

	it("SYSTEM_MESSAGE（PreInvocation hook）与 CHECKPOINT 在活跃窗口内视为工作中，超时或终态仍为 false", () => {
		expect(isAgyTranscriptWorking([{ type: "SYSTEM_MESSAGE", status: "DONE", created_at: recent }], 0, now)).toBe(true);
		expect(isAgyTranscriptWorking([{ type: "CHECKPOINT", status: "DONE", created_at: recent }], 0, now)).toBe(true);
		expect(isAgyTranscriptWorking([{ type: "SYSTEM_MESSAGE", status: "DONE", created_at: stale }], 0, now)).toBe(false);
		expect(isAgyTranscriptWorking([{ type: "SYSTEM_MESSAGE", status: "ERROR", created_at: recent }], 0, now)).toBe(
			false,
		);
	});
});

describe("isAgyConversationWorking 基于 transcript 判定外部原生会话工作中状态", () => {
	const originalHome = process.env.HOME;
	let tempHome: string;

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (tempHome) rmSync(tempHome, { recursive: true, force: true });
	});

	function transcriptPath(convId: string): string {
		return join(
			tempHome,
			".gemini",
			"antigravity-cli",
			"brain",
			convId,
			".system_generated",
			"logs",
			"transcript.jsonl",
		);
	}

	function writeTranscript(convId: string, steps: Array<Record<string, unknown>>): void {
		mkdirSync(join(tempHome, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs"), {
			recursive: true,
		});
		writeFileSync(transcriptPath(convId), steps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf-8");
	}

	it("pending 工具调用在 10 分钟活跃窗口内保持 true，工具结果闭环后按 5 分钟空闲窗口判定", () => {
		tempHome = mkdtempSync(join(tmpdir(), "len-agy-working-"));
		process.env.HOME = tempHome;
		const now = Date.now();
		const t7 = new Date(now - 7 * 60 * 1000).toISOString();
		const t6 = new Date(now - 6 * 60 * 1000).toISOString();
		const convId = "conv-working-pending";
		writeTranscript(convId, [
			{ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>", created_at: t7 },
			{
				step_index: 2,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "",
				tool_calls: [
					{ name: "run_command", args: { command: "ls" } },
					{ name: "read_file", args: { path: "a" } },
				],
				created_at: t6,
			},
			{ step_index: 3, type: "GENERIC", content: "tool output 1", created_at: t6 },
		]);
		expect(isAgyConversationWorking(convId, now)).toBe(true);

		appendFileSync(
			transcriptPath(convId),
			JSON.stringify({ step_index: 4, type: "GENERIC", content: "tool output 2", created_at: t6 }) + "\n",
			"utf-8",
		);
		expect(isAgyConversationWorking(convId, now)).toBe(false);
	});

	it("末步为近期 SYSTEM_MESSAGE hook 时返回 true，追加最终 PLANNER_RESPONSE 后返回 false", () => {
		tempHome = mkdtempSync(join(tmpdir(), "len-agy-working-hook-"));
		process.env.HOME = tempHome;
		const now = Date.now();
		const convId = "conv-working-hook";
		writeTranscript(convId, [
			{
				step_index: 1,
				type: "USER_INPUT",
				content: "<USER_REQUEST>\nhi\n</USER_REQUEST>",
				created_at: new Date(now - 10000).toISOString(),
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
		expect(isAgyConversationWorking(convId, now)).toBe(true);

		appendFileSync(
			transcriptPath(convId),
			JSON.stringify({
				step_index: 3,
				type: "PLANNER_RESPONSE",
				status: "DONE",
				content: "已完成",
				created_at: new Date(now).toISOString(),
			}) + "\n",
			"utf-8",
		);
		expect(isAgyConversationWorking(convId, now)).toBe(false);
	});
});
