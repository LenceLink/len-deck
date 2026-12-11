import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readTranscriptTailCached } from "../../server/universal/universal-session.js";

const dirs: string[] = [];
async function tmpFile(content: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-tail-"));
	dirs.push(dir);
	const p = join(dir, "transcript.jsonl");
	await writeFile(p, content);
	return p;
}

afterAll(async () => {
	for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("readTranscriptTailCached", () => {
	it("文件小于窗口时原样返回全文", async () => {
		const text = '{"a":1}\n{"b":2}\n';
		const p = await tmpFile(text);
		expect(readTranscriptTailCached(p, 1024)).toBe(text);
	});

	it("文件大于窗口时只返回尾部且丢弃残缺首行", async () => {
		// 每行 13 字节，构造 100 行；窗口 60 字节会切在行中间
		const lines = Array.from({ length: 100 }, (_, i) => `{"i":"${String(i).padStart(4, "0")}"}\n`);
		const p = await tmpFile(lines.join(""));
		const tail = readTranscriptTailCached(p, 60);
		expect(tail.length).toBeLessThanOrEqual(60);
		expect(tail.startsWith("{")).toBe(true);
		expect(tail.endsWith("\n")).toBe(true);
		// 尾部最后一行必须是文件最后一行，且所有返回行都是完整 JSON
		const returned = tail.trim().split("\n");
		expect(returned.at(-1)).toBe(lines.at(-1)!.trim());
		for (const line of returned) expect(() => JSON.parse(line)).not.toThrow();
	});

	it("文件追加内容后指纹失效并读到新内容", async () => {
		const p = await tmpFile('{"i":1}\n');
		expect(readTranscriptTailCached(p, 1024)).toBe('{"i":1}\n');
		await writeFile(p, '{"i":1}\n{"i":2}\n');
		expect(readTranscriptTailCached(p, 1024)).toContain('{"i":2}');
	});

	it("文件不存在时返回空串且不抛错", () => {
		expect(readTranscriptTailCached(join(tmpdir(), "pi-tail-missing-file.jsonl"), 1024)).toBe("");
	});
});
