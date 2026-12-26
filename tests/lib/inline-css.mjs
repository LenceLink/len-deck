import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * 递归展开 CSS 的 `@import`，返回可直接注入 `<style>` 的完整样式文本。
 *
 * - 相对路径导入（以 `.` 开头）就地展开，并把 `layer(x)` 限定符包装为 `@layer x { ... }`，
 *   保证拆分后的 `@import "./styles/<domain>.css" layer(base);` 仍保留层级语义；
 * - 非相对 bare 导入（如 `highlight.js/styles/github-dark.css`）跳过：浏览器在 `<style>` 内
 *   无法解析包名路径，保留只会产生无效请求；
 * - 遇到循环导入直接抛错，避免无限递归。
 *
 * @param {string} filePath CSS 文件绝对或相对路径
 * @param {Set<string>} [ancestors] 递归调用链（内部使用）
 * @returns {string} 展开后的完整 CSS 文本
 */
export function inlineCss(filePath, ancestors = new Set()) {
	const absPath = resolve(filePath);
	if (ancestors.has(absPath)) {
		throw new Error(`Circular CSS @import detected: ${absPath}`);
	}
	const next = new Set(ancestors).add(absPath);
	const css = readFileSync(absPath, "utf8");
	return css.replace(/@import\s+["']([^"']+)["']\s*([^;]*);/g, (statement, href, qualifier) => {
		if (!href.startsWith(".")) return "";
		const target = resolve(dirname(absPath), href);
		const expanded = inlineCss(target, next);
		const trimmed = String(qualifier ?? "").trim();
		if (!trimmed) return expanded;
		const layerMatch = /^layer\(([^)]+)\)$/.exec(trimmed);
		if (!layerMatch) {
			throw new Error(`Unsupported @import qualifier "${trimmed}" in ${absPath}: ${statement}`);
		}
		return `@layer ${layerMatch[1]} {${expanded}}`;
	});
}
