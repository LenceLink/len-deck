import { describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonlIncremental } from "../../server/universal/agy-session-sync.js";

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
});
