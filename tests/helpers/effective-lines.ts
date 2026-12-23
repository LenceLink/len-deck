/**
 * 统计源码的有效代码行数（排除空行、块注释与单行注释）。
 *
 * 目的：架构行数守卫只约束真实代码体量，避免开发者为了凑物理行数而删除中文注释、
 * 取消合理空行分段或强行把代码挤成难读的单行。
 */

export type EffectiveLineMode = "ts" | "css";

/** 判断 `/` 前的词法上下文是否允许开启正则字面量（防止 `/\/\*|\/\//` 误触发注释态）。 */
function canStartRegex(prevNonSpace: string, prevWord: string): boolean {
	if (!prevNonSpace) return true;
	if ("([{:;,=!?&|+-*%^~<>".includes(prevNonSpace)) return true;
	if (
		prevWord === "return" ||
		prevWord === "case" ||
		prevWord === "throw" ||
		prevWord === "typeof" ||
		prevWord === "void" ||
		prevWord === "delete" ||
		prevWord === "in" ||
		prevWord === "instanceof" ||
		prevWord === "of" ||
		prevWord === "yield" ||
		prevWord === "await" ||
		prevWord === "else" ||
		prevWord === "do"
	) {
		return true;
	}
	return false;
}

/**
 * 线性扫描源码并统计至少包含一个非注释、非空白字符的行数。
 * - `ts` 模式：识别单/双引号字符串、模板字符串（含 `${...}` 嵌套）、正则字面量、`//` 行注释、`/* ... *\/` 块注释，
 *   并跳过仅含 `{/* ... *\/}` 的纯 JSX 注释行。
 * - `css` 模式：识别单/双引号字符串与 `/* ... *\/` 块注释。
 */
export function countEffectiveCodeLines(source: string, mode: EffectiveLineMode = "ts"): number {
	const len = source.length;
	let i = 0;
	let effectiveLines = 0;
	let lineCodeChars = "";
	let inBlockComment = false;
	// 模板字符串 `${...}` 嵌套大括号深度栈：每层记录进入 `${` 时的花括号计数
	const templateBraceStack: number[] = [];
	let prevNonSpace = "";
	let prevWord = "";

	const flushLine = () => {
		const trimmed = lineCodeChars.trim();
		// 排除纯空行，以及在 ts/tsx 模式下剥离 `/* ... */` 后仅剩 `{}` 的纯 JSX 注释行（如 `{/* 说明 */}`）
		if (trimmed.length > 0 && !(mode === "ts" && trimmed === "{}")) {
			effectiveLines++;
		}
		lineCodeChars = "";
	};

	const recordCodeChar = (ch: string) => {
		if (ch !== " " && ch !== "\t" && ch !== "\r") {
			lineCodeChars += ch;
			if (/[A-Za-z0-9_$]/.test(ch)) {
				prevWord = /[A-Za-z0-9_$]/.test(prevNonSpace) ? prevWord + ch : ch;
			} else {
				prevWord = "";
			}
			prevNonSpace = ch;
		}
	};

	while (i < len) {
		const ch = source[i]!;
		const next = i + 1 < len ? source[i + 1]! : "";

		if (ch === "\n") {
			flushLine();
			i++;
			continue;
		}

		if (inBlockComment) {
			if (ch === "*" && next === "/") {
				inBlockComment = false;
				i += 2;
				continue;
			}
			i++;
			continue;
		}

		// 块注释开始
		if (ch === "/" && next === "*") {
			inBlockComment = true;
			i += 2;
			continue;
		}

		// TS 单行注释
		if (mode === "ts" && ch === "/" && next === "/") {
			i += 2;
			while (i < len && source[i] !== "\n") i++;
			continue;
		}

		// 单/双引号字符串（含转义）
		if (ch === '"' || ch === "'") {
			const quote = ch;
			recordCodeChar(ch);
			i++;
			while (i < len) {
				const c = source[i]!;
				if (c === "\n") {
					flushLine();
					i++;
					break;
				}
				if (c === "\\" && i + 1 < len) {
					recordCodeChar(c);
					const esc = source[i + 1]!;
					if (esc === "\n") {
						flushLine();
					} else {
						recordCodeChar(esc);
					}
					i += 2;
					continue;
				}
				recordCodeChar(c);
				i++;
				if (c === quote) break;
			}
			continue;
		}

		// TS 模板字符串（支持多行与 `${...}` 嵌套）
		if (mode === "ts" && ch === "`") {
			recordCodeChar(ch);
			i++;
			while (i < len) {
				const c = source[i]!;
				if (c === "\n") {
					flushLine();
					i++;
					continue;
				}
				if (c === "\\" && i + 1 < len) {
					recordCodeChar(c);
					const esc = source[i + 1]!;
					if (esc === "\n") flushLine();
					else recordCodeChar(esc);
					i += 2;
					continue;
				}
				if (c === "$" && i + 1 < len && source[i + 1] === "{") {
					recordCodeChar("$");
					recordCodeChar("{");
					templateBraceStack.push(1);
					i += 2;
					break;
				}
				recordCodeChar(c);
				i++;
				if (c === "`") break;
			}
			continue;
		}

		// TS 模板表达式 `${...}` 内部花括号配对，闭合后恢复扫描模板字符串剩余部分
		if (mode === "ts" && templateBraceStack.length > 0) {
			if (ch === "{") {
				templateBraceStack[templateBraceStack.length - 1]!++;
				recordCodeChar(ch);
				i++;
				continue;
			}
			if (ch === "}") {
				const depth = --templateBraceStack[templateBraceStack.length - 1]!;
				recordCodeChar(ch);
				i++;
				if (depth === 0) {
					templateBraceStack.pop();
					// 回到外层模板字符串继续扫描直到下一个 `${` 或闭合反引号
					while (i < len) {
						const c = source[i]!;
						if (c === "\n") {
							flushLine();
							i++;
							continue;
						}
						if (c === "\\" && i + 1 < len) {
							recordCodeChar(c);
							const esc = source[i + 1]!;
							if (esc === "\n") flushLine();
							else recordCodeChar(esc);
							i += 2;
							continue;
						}
						if (c === "$" && i + 1 < len && source[i + 1] === "{") {
							recordCodeChar("$");
							recordCodeChar("{");
							templateBraceStack.push(1);
							i += 2;
							break;
						}
						recordCodeChar(c);
						i++;
						if (c === "`") break;
					}
				}
				continue;
			}
		}

		// TS 正则字面量（避免把正则里的 `/*` 或 `//` 误判成注释）
		if (mode === "ts" && ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevNonSpace, prevWord)) {
			recordCodeChar(ch);
			i++;
			let inCharClass = false;
			while (i < len) {
				const c = source[i]!;
				if (c === "\n") {
					flushLine();
					i++;
					break;
				}
				if (c === "\\" && i + 1 < len) {
					recordCodeChar(c);
					recordCodeChar(source[i + 1]!);
					i += 2;
					continue;
				}
				if (c === "[") inCharClass = true;
				else if (c === "]") inCharClass = false;
				recordCodeChar(c);
				i++;
				if (c === "/" && !inCharClass) break;
			}
			continue;
		}

		recordCodeChar(ch);
		i++;
	}

	flushLine();
	return effectiveLines;
}
