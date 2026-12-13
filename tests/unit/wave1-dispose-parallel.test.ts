import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave1 · 主题 1E ClientSession.dispose 并发释放多对话 runtime（P3-17）", () => {
	it("P3-17: dispose() 收集全部 conv.runtime.dispose() 并用 Promise.allSettled 并发等待，不串行 await", () => {
		const src = readFileSync(resolve(ROOT, "server/agent-service.ts"), "utf8");
		const start = src.indexOf("async dispose(): Promise<void>");
		expect(start).toBeGreaterThan(-1);
		const body = src.slice(start, start + 4500);
		expect(body).toContain("Promise.allSettled(runtimeDisposes)");
		expect(body).not.toMatch(/await\s+conv\.runtime\.dispose\(\)/);
	});
});
