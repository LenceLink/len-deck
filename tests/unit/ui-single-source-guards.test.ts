import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_SRC = join(ROOT, "web", "src");

function walkTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTsFiles(full));
		else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
	}
	return out.sort();
}

function rel(file: string): string {
	return relative(ROOT, file).replace(/\\/g, "/");
}

describe("UI 单源与防回退静态守卫", () => {
	it("版本号展示必须走 resolveUpdateDisplayVersion 单源，禁止直接回退成 v… 占位符", () => {
		const files = walkTsFiles(WEB_SRC);
		const offenders: string[] = [];
		// 禁止绕过单源直接把 update?.current 回退成省略号或直接拼成 v${...}
		const directFallbackRe = /update\?\.current\s*(?:\?\?|\|\|)\s*["'`]…["'`]/;
		const directTemplateRe = /v\$\{\s*(?:chat\.)?update\?\.current\b/;

		for (const file of files) {
			const src = readFileSync(file, "utf8");
			if (directFallbackRe.test(src) || directTemplateRe.test(src)) {
				offenders.push(rel(file));
			}
		}
		expect(offenders, `以下文件绕过了 resolveUpdateDisplayVersion 单源：\n${offenders.join("\n")}`).toEqual([]);

		// 三个入口都必须接入 resolveUpdateDisplayVersion 且传入 appVersion
		for (const target of [
			"web/src/components/BarItem.tsx",
			"web/src/components/TopBar.tsx",
			"web/src/components/topbar/use-topbar-update.tsx",
		]) {
			const src = readFileSync(join(ROOT, target), "utf8");
			expect(src, `${target} 必须通过 resolveUpdateDisplayVersion 计算展示版本`).toContain(
				"resolveUpdateDisplayVersion(",
			);
			expect(src, `${target} 必须向 resolveUpdateDisplayVersion 透传 appVersion`).toContain("appVersion");
		}
	});

	it("Diff 审查抽屉的省略行按钮只允许在 DiffOmittedGap.tsx 单源中定义", () => {
		const files = walkTsFiles(WEB_SRC);
		const owners = files
			.filter((file) => readFileSync(file, "utf8").includes("turn-review-gap-btn"))
			.map((file) => rel(file));
		expect(owners).toEqual(["web/src/components/DiffOmittedGap.tsx"]);
	});

	it("右侧栏 SCM 窄栏自适应必须依赖容器宽度（ResizeObserver），不得退回视口 @media 硬判", () => {
		const scmPanel = readFileSync(join(ROOT, "web/src/components/SCMPanel.tsx"), "utf8");
		expect(scmPanel).toContain("useScmCompactLayout(");
		expect(scmPanel).not.toMatch(/window\.innerWidth/);

		const scmDrawer = readFileSync(join(ROOT, "web/src/components/scm/ScmDiffDrawer.tsx"), "utf8");
		expect(scmDrawer).toContain("ResizeObserver");
		expect(scmDrawer).toContain("shouldUseScmDiffDrawer(");

		const scmCss = readFileSync(join(ROOT, "web/src/styles/scm.css"), "utf8");
		expect(scmCss).toContain(".scm-body.compact-drawer");
	});
});
