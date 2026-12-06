/**
 * 高速流式 Markdown 的稳定分块切分（纯函数，无 React / 无反向 import）。
 *
 * 目标：把长文本按顶层空行切成若干独立 Markdown 块，让流式追加时前 N-1 块字符串
 * 逐字稳定，从而完全命中 React.memo，避免整篇重复解析。
 *
 * 切分严格保护以下不可切断的结构：
 * - 围栏代码块（``` / ~~~，闭围栏须同字符且长度 >= 开围栏，支持嵌套更短围栏）；
 * - 独立 $$ 数学块；
 * - 引用块（> 开头）、表格（| 开头）、列表项与其下缩进内容（松散列表不被拆）；
 * - 全文含链接引用定义（`[id]: url`）时保守回退整段，避免跨块引用失效。
 */

/** 低于该长度的文本不做切分，短消息零额外开销 */
const MIN_SPLIT_LENGTH = 800;

/** 链接引用定义行（最多 3 空格缩进）：`[id]: https://...` */
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[[^\]\r\n]+\]:[ \t]*\S/m;

/** 围栏开/闭行：最多 3 空格缩进 + 至少 3 个反引号或波浪号 */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** 列表项起始行 */
const LIST_ITEM_LINE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/;

/** 表格行（首字符为竖线，容忍前导空白） */
const TABLE_LINE = /^[ \t]*\|/;

/** 引用行 */
const QUOTE_LINE = /^[ \t]*>/;

/** 缩进内容（列表项下的续行 / 缩进代码） */
const INDENTED_LINE = /^(?:[ \t]{2,}|\t)/;

/** 判断某行是否为可闭合当前围栏的闭围栏（信息串必须为空） */
function closesFence(line: string, fenceChar: string, fenceLen: number): boolean {
	const m = FENCE_LINE.exec(line);
	if (!m) return false;
	const marker = m[1];
	if (marker[0] !== fenceChar || marker.length < fenceLen) return false;
	return m[2].trim() === "";
}

/** 判断两个相邻块是否必须保持在一起（不得在空行处切断） */
function mustStayTogether(prev: string[], next: string[]): boolean {
	const nextFirst = next[0] ?? "";
	const prevFirst = prev[0] ?? "";
	const prevLast = prev[prev.length - 1] ?? "";
	// 引用块续写（仅当前一块本身也是引用块时才粘连，段落后的引用块保持独立）
	if (QUOTE_LINE.test(nextFirst) && QUOTE_LINE.test(prevFirst)) return true;
	// 列表项下缩进内容 / 缩进代码块
	if (INDENTED_LINE.test(nextFirst)) return true;
	// 松散列表：空行后的下一行仍是列表项
	if (LIST_ITEM_LINE.test(nextFirst) && LIST_ITEM_LINE.test(prevFirst)) return true;
	// 表格续行
	if (TABLE_LINE.test(nextFirst) && (TABLE_LINE.test(prevLast) || TABLE_LINE.test(prevFirst))) return true;
	return false;
}

/**
 * 把 Markdown 文本切分为可独立渲染的稳定块。
 *
 * - 短文本（< 800 字符）或不含双换行：直接返回 `[text]`；
 * - 含链接引用定义：保守返回 `[text]`；
 * - 其余按顶层空行切分，同时保护围栏 / 数学块 / 引用 / 表格 / 列表结构；
 * - 空块被丢弃，内容不丢失；最终若只有一块则返回 `[text]` 保持原文逐字一致。
 */
export function splitStableMarkdownBlocks(text: string): string[] {
	if (typeof text !== "string" || text.length < MIN_SPLIT_LENGTH) return [text];
	if (!text.includes("\n\n")) return [text];
	if (LINK_REFERENCE_DEFINITION.test(text)) return [text];

	const lines = text.split("\n");
	/** 顶层空行切出的原始块（每块为非空行数组） */
	const groups: string[][] = [];
	let current: string[] = [];
	let fenceChar = "";
	let fenceLen = 0;
	let inMath = false;

	const flush = () => {
		if (current.length > 0) {
			groups.push(current);
			current = [];
		}
	};

	for (const line of lines) {
		const trimmed = line.trim();
		// 围栏内：整段吃掉，仅识别同字符且长度足够的闭围栏
		if (fenceLen > 0) {
			current.push(line);
			if (closesFence(line, fenceChar, fenceLen)) {
				fenceChar = "";
				fenceLen = 0;
			}
			continue;
		}
		// 独立 $$ 数学块内：空行不切分
		if (inMath) {
			current.push(line);
			if (trimmed === "$$") inMath = false;
			continue;
		}
		const fence = FENCE_LINE.exec(line);
		if (fence) {
			fenceChar = fence[1][0];
			fenceLen = fence[1].length;
			current.push(line);
			continue;
		}
		if (trimmed === "$$") {
			inMath = true;
			current.push(line);
			continue;
		}
		if (trimmed === "") {
			flush();
			continue;
		}
		current.push(line);
	}
	flush();

	// 合并不可切断的相邻块（引用 / 列表 / 表格 / 缩进续行）
	const merged: string[][] = [];
	for (const group of groups) {
		const prev = merged[merged.length - 1];
		if (prev && mustStayTogether(prev, group)) {
			prev.push("", ...group);
		} else {
			merged.push([...group]);
		}
	}

	const blocks = merged.map((group) => group.join("\n")).filter((block) => block.trim() !== "");
	// 切分后仍只有一块时返回原文，避免无谓改动渲染输入
	return blocks.length > 1 ? blocks : [text];
}
