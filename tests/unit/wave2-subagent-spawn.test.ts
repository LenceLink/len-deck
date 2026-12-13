import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave2 · 主题 2A subagents 单条 spawn 复用到 spawnSpec（P3-11）", () => {
	it("P3-11: server/subagents.ts 中只保留 spawnSpec 一处调用 host.spawnSubagent", () => {
		const src = readFileSync(resolve(ROOT, "server/subagents.ts"), "utf8");
		const matches = src.match(/host\.spawnSubagent\(\.\.\.spawnArgs\)/g) ?? [];
		expect(matches.length).toBe(1);
		expect(src).toContain("await spawnSpec(single, p.cwd ?? ctx.cwd, signal)");
	});
});
