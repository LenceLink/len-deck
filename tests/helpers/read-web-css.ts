import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "src");
const STYLES_CSS = resolve(WEB_SRC_DIR, "styles.css");
const STYLES_DIR = resolve(WEB_SRC_DIR, "styles");

/**
 * 判断目标路径是否位于 web/src/styles/ 目录内。
 * 只展开拆分到 styles/ 下的样式文件；入口文件顶部的 model-management.css / drawer.css 保持原样。
 */
function isInsideStylesDir(target: string): boolean {
	const rel = relative(STYLES_DIR, target);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 读取 web/src/styles.css，并按 @import 出现顺序原地递归展开 ./styles/*.css。
 * 返回单一完整 CSS 字符串，供守卫测试做规则文本断言；遇到循环导入直接抛错避免无限递归。
 */
export function readWebCss(): string {
	return expandCssFile(STYLES_CSS, new Set());
}

function expandCssFile(filePath: string, ancestors: Set<string>): string {
	if (ancestors.has(filePath)) {
		throw new Error(`Circular CSS @import detected: ${filePath}`);
	}
	const next = new Set(ancestors).add(filePath);
	const css = readFileSync(filePath, "utf8");
	const baseDir = dirname(filePath);
	return css.replace(/@import\s+["']([^"']+)["'][^;]*;/g, (statement, href: string) => {
		if (!href.startsWith(".")) return statement;
		const target = resolve(baseDir, href);
		if (!isInsideStylesDir(target)) return statement;
		return expandCssFile(target, next);
	});
}
