import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { countEffectiveCodeLines } from "../helpers/effective-lines.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LEFT_PANEL_DIR = join(ROOT, "web/src/components/left-panel");
const LEFT_PANEL_FILE = join(ROOT, "web/src/components/LeftPanel.tsx");

function collectTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...collectTsFiles(full));
		} else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

describe("LeftPanel 拆解边界守卫", () => {
	it("LeftPanel.tsx 有效代码不超过 1500 行", () => {
		const lines = countEffectiveCodeLines(readFileSync(LEFT_PANEL_FILE, "utf8"));
		expect(lines).toBeLessThanOrEqual(1500);
	});

	it("left-panel/ 下每个模块有效代码不超过 600 行且不反向引用顶层巨型组件", () => {
		const files = collectTsFiles(LEFT_PANEL_DIR);
		expect(files.length).toBeGreaterThan(0);
		const violations: string[] = [];
		for (const full of files) {
			const name = relative(LEFT_PANEL_DIR, full);
			const src = readFileSync(full, "utf8");
			const lines = countEffectiveCodeLines(src);
			if (lines > 600) violations.push(`${name}: 有效代码 ${lines} 行`);
			if (
				/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](?:\.\.\/)+(?:App|use-chat|components\/LeftPanel|LeftPanel)(?:\.[jt]sx?)?["']/.test(
					src,
				)
			) {
				violations.push(`${name}: 反向引用顶层入口`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("LeftPanel.tsx 保持对外导出兼容（LeftPanel / isPinnedRowVisible / LeftPanelProps）", () => {
		const src = readFileSync(LEFT_PANEL_FILE, "utf8");
		expect(src).toContain("interface LeftPanelProps");
		expect(src).toContain("export const LeftPanel = memo(");
		expect(src).toContain("export { isPinnedRowVisible };");
	});
});
