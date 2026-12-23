import { describe, expect, it } from "vitest";
import { countEffectiveCodeLines } from "../helpers/effective-lines.js";

describe("countEffectiveCodeLines", () => {
	it("TS 模式排除空行、单行注释、块注释与纯 JSX 注释行，但保留含代码的行", () => {
		const src = [
			"",
			"// 顶层单行注释",
			"/* 单行块注释 */",
			"/**",
			" * 多行 JSDoc 注释",
			" */",
			"const a = 1; // 行尾注释应保留该行",
			"const b = /* 行内注释 */ 2;",
			'const url = "https://example.com/*not-comment*/";',
			"const re = /\\/\\*[\\s\\S]*?\\*\\//g;",
			"const re2 = /\\/\\/[^\\n]*/g;",
			"const jsx = (",
			"  <div>",
			"    {/* 纯 JSX 注释行不应计入 */}",
			"    <span>{a + b}</span>",
			"  </div>",
			");",
			"const tpl = `line1",
			"  // 模板字符串中的双斜杠仍是有效代码行",
			"  ${/* 模板表达式内注释 */ a + b}",
			"`;",
		].join("\n");
		// 有效行：const a, const b, const url, const re, const re2, const jsx, <div>, <span>, </div>, );, const tpl 4 行 = 14 行
		expect(countEffectiveCodeLines(src, "ts")).toBe(14);
	});

	it("CSS 模式排除空行与块注释，但保留字符串中的 /* 与正常样式行", () => {
		const css = [
			"",
			"/* 标题注释 */",
			"/*",
			" * 多行注释",
			" */",
			".btn {",
			'  content: "/* keep */";',
			"  color: red; /* 行尾注释 */",
			"}",
			"",
		].join("\n");
		// 有效行：.btn {, content, color, } = 4 行
		expect(countEffectiveCodeLines(css, "css")).toBe(4);
	});
});
