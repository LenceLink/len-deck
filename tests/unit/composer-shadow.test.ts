import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readWebCss } from "../helpers/read-web-css.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CSS = readWebCss().replace(/^\t/gm, "");
const THEMES_DIR = join(ROOT, "themes");
const LIGHT_THEME_FILES = readdirSync(THEMES_DIR)
	.filter((file) => file.endsWith(".css"))
	.filter((file) => /color-scheme:\s*light/.test(readFileSync(join(THEMES_DIR, file), "utf8")));

/** 朱笺系列走各自 base 的输入框阴影，不依赖经典主题的 --inputbox-shadow。 */
function hasOwnBaseShadow(css: string): boolean {
	return /@import\s+"\.\/bases\/(?:zhujian|zhupi)-base\.css"/.test(css);
}

function bodyOf(css: string, selector: string): string {
	const re = new RegExp(`(?:^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`, "m");
	const hit = re.exec(css)?.[1];
	expect(hit, `${selector} 规则不存在`).toBeDefined();
	return hit!;
}

describe("输入框投影按主题分层", () => {
	it("基础样式通过 --inputbox-shadow 变量出投影，深色主题使用低对比度默认值", () => {
		expect(CSS).toMatch(/--inputbox-shadow:\s*0 2px 10px rgba\(0, 0, 0, 0\.16\)/);
		expect(CSS).toMatch(/--inputbox-shadow-focus:\s*0 4px 14px rgba\(0, 0, 0, 0\.2\)/);
		expect(bodyOf(CSS, ".inputbox")).toMatch(/var\(--inputbox-shadow\)/);
		expect(bodyOf(CSS, ".inputbox")).not.toMatch(/0 2px 10px rgba\(0, 0, 0, 0\.16\)/);
		const focus = bodyOf(CSS, ".inputbox:focus-within");
		expect(focus).toMatch(/var\(--inputbox-shadow-focus\)/);
		expect(focus).not.toMatch(/0 4px 14px rgba\(0, 0, 0, 0\.2\)/);
	});

	it("flow-base 的输入框也走同一组投影变量", () => {
		const flow = readFileSync(join(THEMES_DIR, "bases/flow-base.css"), "utf8");
		expect(bodyOf(flow, ".inputbox")).toMatch(/var\(--inputbox-shadow\)/);
		expect(bodyOf(flow, ".inputbox:focus-within")).toMatch(/var\(--inputbox-shadow-focus\)/);
	});

	it("所有浅色主题都使用更淡的输入框投影", () => {
		const missing = LIGHT_THEME_FILES.filter((file) => {
			const css = readFileSync(join(THEMES_DIR, file), "utf8");
			return !hasOwnBaseShadow(css) && !css.includes("--inputbox-shadow:");
		});
		expect(missing, "这些浅色主题缺少 --inputbox-shadow").toEqual([]);

		for (const file of LIGHT_THEME_FILES) {
			const css = readFileSync(join(THEMES_DIR, file), "utf8");
			if (hasOwnBaseShadow(css)) continue;
			expect(css, `${file} 的浅色投影值不对`).toMatch(/--inputbox-shadow:\s*0 2px 10px rgba\(0, 0, 0, 0\.08\)/);
			expect(css, `${file} 的浅色聚焦投影值不对`).toMatch(
				/--inputbox-shadow-focus:\s*0 4px 14px rgba\(0, 0, 0, 0\.1\)/,
			);
		}
	});

	it("所有浅色主题都关闭壁纸半透明，避免输入框底透出消息", () => {
		const missing = LIGHT_THEME_FILES.filter(
			(file) => !readFileSync(join(THEMES_DIR, file), "utf8").includes("--wallpaper-panel-alpha: 100%"),
		);
		expect(missing, "这些浅色主题缺少 --wallpaper-panel-alpha: 100%").toEqual([]);
	});

	it("缺省半透明的深色主题补实色表面", () => {
		for (const file of ["cyberpunk.css", "dark-teal.css", "dazzle.css"]) {
			expect(readFileSync(join(THEMES_DIR, file), "utf8"), `${file} 缺少实色表面`).toContain(
				"--wallpaper-panel-alpha: 100%",
			);
		}
	});

	it("白色主题把表面覆盖为实色", () => {
		const white = readFileSync(join(THEMES_DIR, "white.css"), "utf8");
		expect(white).toMatch(/--msgs-bg:\s*#ffffff/);
		expect(white).toMatch(/--inputbox-bg:\s*#f6f8fa/);
	});
});
