import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "src");
const STYLES_CSS = resolve(WEB_SRC_DIR, "styles.css");
const STYLES_DIR = resolve(WEB_SRC_DIR, "styles");

/**
 * 判断目标路径是否位于 web/src/styles/ 目录内。
 * 展开所有位于 web/src/styles/ 下的样式文件。
 */
function isInsideStylesDir(target: string): boolean {
	const rel = relative(STYLES_DIR, target);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 读取 web/src/styles.css（按 @import 原地递归展开 ./styles/*.css），
 * 并追加 web/src/styles/ 下按需随懒加载组件引入的独立域 CSS 文件。
 * 返回完整 CSS 文本，确保对比度/换行/叠栈等样式守卫对首屏与懒加载样式一并生效。
 */
export function readWebCss(): string {
	const expanded = new Set<string>();
	const chunks: string[] = [expandCssFile(STYLES_CSS, new Set(), expanded)];
	const extraFiles = readdirSync(STYLES_DIR)
		.filter((name) => name.endsWith(".css"))
		.sort()
		.map((name) => resolve(STYLES_DIR, name))
		.filter((filePath) => !expanded.has(filePath));
	for (const filePath of extraFiles) {
		if (expanded.has(filePath)) continue;
		chunks.push(expandCssFile(filePath, new Set(), expanded));
	}
	return chunks.join("\n");
}

function expandCssFile(filePath: string, ancestors: Set<string>, expanded: Set<string>): string {
	if (ancestors.has(filePath)) {
		throw new Error(`Circular CSS @import detected: ${filePath}`);
	}
	expanded.add(filePath);
	const next = new Set(ancestors).add(filePath);
	const css = readFileSync(filePath, "utf8");
	const baseDir = dirname(filePath);
	return css.replace(/@import\s+["']([^"']+)["'][^;]*;/g, (statement, href: string) => {
		if (!href.startsWith(".")) return statement;
		const target = resolve(baseDir, href);
		if (!isInsideStylesDir(target)) return statement;
		return expandCssFile(target, next, expanded);
	});
}
