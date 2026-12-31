import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 首屏静态依赖图守卫（DF-01）：
 * 从 web/src/main.tsx 出发，仅沿静态 import / export ... from 递归扫描（多行声明同样解析），
 * 擦除 import type / export type（含内联 type 修饰符），忽略 lazy(() => import(...)) 等动态导入，
 * 断言这些重模块不会被拖进首屏静态图（应走 React.lazy 按需加载或保持前后端单源在 shared/）。
 */

const REPO_ROOT = resolve(__dirname, "..", "..");
const ENTRY = join(REPO_ROOT, "web", "src", "main.tsx");

const CODE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".json"];
const FORBIDDEN = [
	"web/src/components/DirectoryBrowser.tsx",
	"web/src/components/RemoteAccessPopover.tsx",
	"server/tool-manager.ts",
	"web/src/i18n/catalog.ts",
];
const FORBIDDEN_PREFIXES = ["web/src/i18n/messages/"];

function isIdentChar(ch: string | undefined): boolean {
	return Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
}

/** 跳过字符串/模板/注释，返回下一个有效代码位置（用于把注释与字符串排除在解析外）。 */
function skipNonCode(src: string, i: number): number {
	const ch = src[i];
	if (ch === "/" && src[i + 1] === "/") {
		const nl = src.indexOf("\n", i + 2);
		return nl === -1 ? src.length : nl + 1;
	}
	if (ch === "/" && src[i + 1] === "*") {
		const end = src.indexOf("*/", i + 2);
		return end === -1 ? src.length : end + 2;
	}
	if (ch === '"' || ch === "'") {
		let j = i + 1;
		while (j < src.length) {
			if (src[j] === "\\") {
				j += 2;
				continue;
			}
			if (src[j] === ch) return j + 1;
			if (src[j] === "\n") return j;
			j++;
		}
		return src.length;
	}
	if (ch === "`") {
		let j = i + 1;
		while (j < src.length) {
			if (src[j] === "\\") {
				j += 2;
				continue;
			}
			if (src[j] === "`") return j + 1;
			j++;
		}
		return src.length;
	}
	return i;
}

/** 读取从 pos 开始的字符串字面量内容；失败返回 null。 */
function readStringLiteral(src: string, pos: number): { value: string; end: number } | null {
	let i = pos;
	while (i < src.length && /\s/.test(src[i])) i++;
	const quote = src[i];
	if (quote !== '"' && quote !== "'") return null;
	let value = "";
	let j = i + 1;
	while (j < src.length) {
		if (src[j] === "\\") {
			value += src[j + 1] ?? "";
			j += 2;
			continue;
		}
		if (src[j] === quote) return { value, end: j + 1 };
		if (src[j] === "\n") return null;
		value += src[j];
		j++;
	}
	return null;
}

/** 读取一个标识符；失败返回 null。 */
function readWord(src: string, pos: number): { word: string; end: number } | null {
	let i = pos;
	while (i < src.length && /\s/.test(src[i])) i++;
	if (!isIdentChar(src[i])) return null;
	let j = i;
	while (j < src.length && isIdentChar(src[j])) j++;
	return { word: src.slice(i, j), end: j };
}

/** 解析 `{ ... }` 子句：返回结束位置与是否含值成员（内联 `type X` 不计入值依赖）。 */
function parseBraceClause(src: string, pos: number): { end: number; hasValueSpecifier: boolean } | null {
	if (src[pos] !== "{") return null;
	let i = pos + 1;
	let hasValueSpecifier = false;
	let depth = 1;
	while (i < src.length && depth > 0) {
		const ch = src[i];
		if (ch === "{") {
			depth++;
			i++;
			continue;
		}
		if (ch === "}") {
			depth--;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`" || (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
			i = skipNonCode(src, i);
			continue;
		}
		if (depth === 1 && isIdentChar(ch)) {
			const w = readWord(src, i)!;
			i = w.end;
			if (w.word === "type") {
				const member = readWord(src, i);
				// `type X` / `type X as Y` 为内联类型成员；`type as x` 则是名为 type 的值成员
				if (member && member.word !== "as") {
					i = member.end;
					const maybeAs = readWord(src, i);
					if (maybeAs?.word === "as") {
						const alias = readWord(src, maybeAs.end);
						if (alias) i = alias.end;
					}
					continue;
				}
			}
			hasValueSpecifier = true;
			const maybeAs = readWord(src, i);
			if (maybeAs?.word === "as") {
				const alias = readWord(src, maybeAs.end);
				if (alias) i = alias.end;
			}
			continue;
		}
		i++;
	}
	return { end: i, hasValueSpecifier };
}

/**
 * 提取单个源文件中的静态依赖说明符（相对路径原样返回）。
 * - 支持多行 import / export ... from
 * - 跳过 import type / export type（含 `{ type X }` 全类型成员）
 * - 跳过动态 import(...) / import.meta
 */
function extractStaticSpecifiers(src: string): string[] {
	const specs: string[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		if (ch === '"' || ch === "'" || ch === "`" || (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
			const next = skipNonCode(src, i);
			i = next > i ? next : i + 1;
			continue;
		}
		if (isIdentChar(ch)) {
			const start = i;
			let j = i;
			while (j < src.length && isIdentChar(src[j])) j++;
			const word = src.slice(start, j);
			const prevChar = start > 0 ? src[start - 1] : "";
			i = j;
			if (prevChar === "." || prevChar === "?" || prevChar === "$") continue;
			if (word === "import") {
				let k = j;
				while (k < src.length && /\s/.test(src[k])) k++;
				// 动态 import(...) 或 import.meta：忽略
				if (src[k] === "(" || src[k] === ".") continue;
				const str = readStringLiteral(src, k);
				if (str) {
					// 副作用导入：import "./styles.css"
					specs.push(str.value);
					i = str.end;
					continue;
				}
				// import type ...：纯类型导入，整体擦除（含 import type * as ns / import type { ... } / import type Foo）
				const first = readWord(src, k);
				if (first?.word === "type") {
					const after = readWord(src, first.end);
					const trimmed = src.slice(first.end).trimStart();
					if (after || trimmed.startsWith("{") || trimmed.startsWith("*")) {
						const fromIdx = src.indexOf("from", first.end);
						if (fromIdx !== -1) {
							const lit = readStringLiteral(src, fromIdx + 4);
							if (lit) i = lit.end;
						}
						continue;
					}
				}
				// 普通 import：从句首向后找 from "spec"（允许跨行与花括号）
				let p = k;
				let hasValue = false;
				let sawFrom = false;
				while (p < src.length) {
					const c = src[p];
					if (c === ";") break;
					if (c === "{") {
						const brace = parseBraceClause(src, p);
						if (!brace) break;
						if (brace.hasValueSpecifier) hasValue = true;
						p = brace.end;
						continue;
					}
					if (c === '"' || c === "'") {
						p = skipNonCode(src, p);
						continue;
					}
					if (c === "/" && (src[p + 1] === "/" || src[p + 1] === "*")) {
						p = skipNonCode(src, p);
						continue;
					}
					if (isIdentChar(c)) {
						const w = readWord(src, p)!;
						if (w.word === "from") {
							const lit = readStringLiteral(src, w.end);
							if (lit) {
								if (hasValue) specs.push(lit.value);
								i = lit.end;
								sawFrom = true;
							}
							break;
						}
						if (w.word !== "as") hasValue = true;
						p = w.end;
						continue;
					}
					p++;
				}
				if (!sawFrom) continue;
				continue;
			}
			if (word === "export") {
				let k = j;
				while (k < src.length && /\s/.test(src[k])) k++;
				const ch2 = src[k];
				if (ch2 === "*" || ch2 === "{") {
					// export * / export * as ns / export { ... } from "spec"（若花括号内全是 type 成员则擦除）
					let p = k;
					let hasValue = ch2 === "*";
					while (p < src.length) {
						const c = src[p];
						if (c === ";") break;
						if (c === "{") {
							const brace = parseBraceClause(src, p);
							if (!brace) break;
							if (brace.hasValueSpecifier) hasValue = true;
							p = brace.end;
							continue;
						}
						if (isIdentChar(c)) {
							const w = readWord(src, p)!;
							if (w.word === "from") {
								const lit = readStringLiteral(src, w.end);
								if (lit) {
									if (hasValue) specs.push(lit.value);
									i = lit.end;
								}
								break;
							}
							p = w.end;
							continue;
						}
						p++;
					}
					continue;
				}
				if (ch2 === "t") {
					const typeWord = readWord(src, k);
					if (typeWord?.word === "type") {
						let m = typeWord.end;
						while (m < src.length && /\s/.test(src[m])) m++;
						// export type { ... } from / export type * from：纯类型重导出，擦除
						if (src[m] === "{" || src[m] === "*") continue;
					}
				}
				continue;
			}
			continue;
		}
		i++;
	}
	return specs;
}

/** 将相对说明符解析为仓库内的真实源码文件；非代码或不存在返回 null。 */
function resolveModule(fromFile: string, spec: string): string | null {
	if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
	const base = resolve(dirname(fromFile), spec);
	const candidates: string[] = [];
	const ext = extname(base);
	if (ext) {
		candidates.push(base);
		if (ext === ".js" || ext === ".jsx") {
			const stem = base.slice(0, -ext.length);
			candidates.push(stem + ".ts", stem + ".tsx");
		}
	} else {
		for (const e of CODE_EXTS) candidates.push(base + e);
		for (const e of CODE_EXTS) candidates.push(join(base, "index" + e));
	}
	for (const c of candidates) {
		if (!existsSync(c)) continue;
		if (!CODE_EXTS.includes(extname(c))) return null;
		return c;
	}
	return null;
}

/** 从入口递归收集静态依赖图（返回仓库相对 POSIX 路径集合）。 */
function collectStaticGraph(entry: string): Set<string> {
	const visited = new Set<string>();
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.pop()!;
		if (visited.has(file)) continue;
		visited.add(file);
		const src = readFileSync(file, "utf8");
		for (const spec of extractStaticSpecifiers(src)) {
			const target = resolveModule(file, spec);
			if (target && !visited.has(target)) queue.push(target);
		}
	}
	const rel = new Set<string>();
	for (const f of visited) rel.add(relative(REPO_ROOT, f).split("\\").join("/"));
	return rel;
}

describe("首屏静态依赖图守卫", () => {
	it("扫描器自身：多行 import / export、type 擦除、动态导入忽略", () => {
		const sample = `
import { useState } from "react";
import type { Foo } from "./type-only";
import {
	a,
	type b,
	c,
} from "./multi-line";
import {
	type onlyType,
	type another,
} from "./all-type";
import "./side-effect.css";
export { x, y } from "./re-export";
export type { Z } from "./type-re-export";
export * from "./star";
const Lazy = lazy(() => import("./dynamic"));
const p = import("./dynamic2");
const s = "import fake from './in-string'";
// import fake2 from "./in-comment";
`;
		const specs = extractStaticSpecifiers(sample);
		expect(specs).toEqual(["react", "./multi-line", "./side-effect.css", "./re-export", "./star"]);
	});

	it("首屏静态依赖图不包含重弹层、后端工具管理器与全量词典 JSON", () => {
		const graph = collectStaticGraph(ENTRY);
		// 防止扫描器回归成空图：入口与 App 必须在图内
		expect(graph.has("web/src/main.tsx")).toBe(true);
		expect(graph.has("web/src/App.tsx")).toBe(true);
		const leaked = FORBIDDEN.filter((f) => graph.has(f));
		expect(leaked).toEqual([]);
		const leakedDicts = [...graph].filter((f) => FORBIDDEN_PREFIXES.some((prefix) => f.startsWith(prefix)));
		expect(leakedDicts).toEqual([]);
	});
});
