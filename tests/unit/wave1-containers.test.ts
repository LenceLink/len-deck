import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave1 · 主题 1A 剩余容器防泄漏（D-04 / P3-15）", () => {
	it("D-04: hub.ts 的 toolLifecycleSeqs 具备容量上限并在任务结算时按前缀清理", () => {
		const src = readFileSync(resolve(ROOT, "server/device-center/hub.ts"), "utf8");
		expect(src).toMatch(/MAX_TOOL_LIFECYCLE_SEQS\s*=\s*4096/);
		expect(src).toMatch(/capEntries\(toolLifecycleSeqs,\s*MAX_TOOL_LIFECYCLE_SEQS\)/);
		expect(src).toMatch(/deletePrefixedEntries\(toolLifecycleSeqs,\s*`\$\{task\.id\}:`\)/);
	});

	it("P3-15: browser/runtime/manager.ts 的 downloads 使用 Set 判重、限制上限并在 dispose 时清空", () => {
		const src = readFileSync(resolve(ROOT, "browser/runtime/manager.ts"), "utf8");
		expect(src).toMatch(/MAX_DOWNLOADS\s*=\s*200/);
		expect(src).toMatch(/downloadPaths\s*=\s*new Set<string>\(\)/);
		expect(src).toMatch(/this\.downloadPaths\.has\(destination\)/);
		expect(src).not.toMatch(/\[\.\.\.this\.downloads\.values\(\)\]\.some\(/);
		expect(src).toMatch(/private pruneDownloads\(\): void/);
		expect(src).toMatch(/this\.downloads\.clear\(\)/);
		expect(src).toMatch(/this\.downloadPaths\.clear\(\)/);
	});
});
