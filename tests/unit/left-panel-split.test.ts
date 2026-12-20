import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LEFT_PANEL_DIR = join(ROOT, "web/src/components/left-panel");
const LEFT_PANEL_FILE = join(ROOT, "web/src/components/LeftPanel.tsx");

describe("LeftPanel 拆解边界守卫", () => {
	it("LeftPanel.tsx 不超过 1500 行", () => {
		const lines = readFileSync(LEFT_PANEL_FILE, "utf8").split("\n").length;
		expect(lines).toBeLessThanOrEqual(1500);
	});

	it("left-panel/ 下每个模块不超过 600 行且不反向引用顶层巨型组件", () => {
		const files = readdirSync(LEFT_PANEL_DIR).filter((name) => /\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts"));
		expect(files.length).toBeGreaterThan(0);
		const violations: string[] = [];
		for (const name of files) {
			const src = readFileSync(join(LEFT_PANEL_DIR, name), "utf8");
			const lines = src.split("\n").length;
			if (lines > 600) violations.push(`${name}: ${lines} 行`);
			if (/from\s+["'](?:\.\.\/)+(?:App|use-chat|components\/LeftPanel|LeftPanel)(?:\.js)?["']/.test(src)) {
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
