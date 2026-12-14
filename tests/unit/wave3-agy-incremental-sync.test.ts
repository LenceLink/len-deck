import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAgyTranscriptWorking, readJsonlIncremental } from "../../server/universal/agy-session-sync.js";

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
});
