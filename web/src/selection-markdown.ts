/// <reference lib="dom" />

/**
 * 将 DOM 选区序列化为 Markdown 字符串。
 * 设计原则：
 * 1. 选区完全落在代码块内部时直接返回纯代码文本（忽略行号），避免多包一层代码围栏。
 * 2. 忽略复制按钮、折叠头部、行号等 UI 噪声元素。
 * 3. 对常见的 Markdown 语义标签（标题、列表、引用、代码块、表格、公式、加粗/斜体/删除线、行内代码、链接、图片）做忠实还原。
 */

const SKIP_SELECTOR = "button, .codeblock-actions, .code-num, script, style, svg";
const INLINE_CODE_BACKTICK_RE = /`+/g;

function getElement(node: Node | null): Element | null {
	if (!node) return null;
	return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

/** 计算包含指定文本所需的最小反引号围栏长度 */
function backtickFence(text: string): string {
	let maxLen = 0;
	for (const match of text.matchAll(INLINE_CODE_BACKTICK_RE)) {
		if (match[0].length > maxLen) maxLen = match[0].length;
	}
	return "`".repeat(maxLen + 1);
}

/** 提取代码块语言标识 */
function extractCodeLanguage(el: Element): string {
	const codeEl = el.matches("code") ? el : el.querySelector("code[class*='language-']");
	const cls = codeEl?.getAttribute("class") ?? "";
	const m = /(?:^|\s)language-([^\s]+)/.exec(cls);
	if (m) return m[1];
	// LenDeck 的 .codeblock 头部 meta 格式为 "ts · 12 lines" 或 "12 lines"
	const meta = el.closest(".codeblock")?.querySelector(".codeblock-fold-meta")?.textContent?.trim() ?? "";
	if (meta.includes("·")) {
		const lang = meta.split("·")[0]?.trim() ?? "";
		if (lang && !/\s/.test(lang)) return lang;
	}
	return "";
}

/** 从 <pre> 或 .codeblock DOM 提取纯代码文本（自动剔除 .code-num 行号） */
function extractPreCodeText(pre: Element): string {
	const codeLines = pre.querySelectorAll(".code-line");
	if (codeLines.length > 0) {
		const lines: string[] = [];
		for (const line of codeLines) {
			const body = line.querySelector(".code-line-body") ?? line;
			const clone = body.cloneNode(true) as Element;
			for (const num of clone.querySelectorAll(".code-num")) num.remove();
			lines.push(clone.textContent ?? "");
		}
		return lines.join("\n");
	}
	const clone = pre.cloneNode(true) as Element;
	for (const skip of clone.querySelectorAll(SKIP_SELECTOR)) skip.remove();
	return clone.textContent ?? "";
}

/** 从 KaTeX 节点提取原始 LaTeX 源码 */
function extractKatexTex(el: Element): string | null {
	const ann = el.querySelector('annotation[encoding="application/x-tex"]');
	const tex = ann?.textContent?.trim();
	return tex && tex.length > 0 ? tex : null;
}

/** 把表格 DOM 转为 GFM 表格 Markdown */
function serializeTable(table: Element): string {
	const rows = Array.from(table.querySelectorAll("tr"));
	if (rows.length === 0) return "";
	const matrix: string[][] = rows.map((tr) =>
		Array.from(tr.querySelectorAll("th, td")).map((cell) =>
			serializeChildren(cell)
				.replace(/\r?\n+/g, " ")
				.replace(/\|/g, "\\|")
				.trim(),
		),
	);
	const colCount = Math.max(...matrix.map((r) => r.length), 0);
	if (colCount === 0) return "";
	const padRow = (r: string[]) => {
		const cells = r.slice();
		while (cells.length < colCount) cells.push("");
		return `| ${cells.join(" | ")} |`;
	};
	const lines: string[] = [padRow(matrix[0])];
	lines.push(`| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`);
	for (let i = 1; i < matrix.length; i++) {
		lines.push(padRow(matrix[i]));
	}
	return `\n\n${lines.join("\n")}\n\n`;
}

/** 把 ul/ol 列表节点序列化为 Markdown（支持嵌套与任务列表） */
function serializeList(list: Element, depth: number): string {
	const ordered = list.tagName.toLowerCase() === "ol";
	const startAttr = ordered ? Number.parseInt(list.getAttribute("start") ?? "1", 10) : 1;
	let index = Number.isFinite(startAttr) ? startAttr : 1;
	const indent = "  ".repeat(depth);
	const lines: string[] = [];

	for (const child of Array.from(list.children)) {
		if (child.tagName.toLowerCase() !== "li") continue;
		const checkbox = child.querySelector(':scope > input[type="checkbox"]') as HTMLInputElement | null;
		const marker = ordered ? `${index++}. ` : checkbox ? (checkbox.checked ? "- [x] " : "- [ ] ") : "- ";

		// 分离当前 li 的直属内容与子列表
		const nestedLists: Element[] = [];
		const inlineParts: string[] = [];
		for (const node of Array.from(child.childNodes)) {
			if (node.nodeType === 1) {
				const el = node as Element;
				const tag = el.tagName.toLowerCase();
				if (tag === "ul" || tag === "ol") {
					nestedLists.push(el);
					continue;
				}
				if (tag === "input" && el.getAttribute("type") === "checkbox") continue;
			}
			inlineParts.push(serializeNode(node, depth));
		}
		const body = inlineParts
			.join("")
			.replace(/^\n+|\n+$/g, "")
			.replace(/\n{2,}/g, `\n${indent}  `);
		if (body) lines.push(`${indent}${marker}${body}`);
		else if (nestedLists.length === 0) continue;
		else lines.push(`${indent}${marker}`.trimEnd());

		for (const nested of nestedLists) {
			lines.push(serializeList(nested, depth + 1).replace(/^\n+|\n+$/g, ""));
		}
	}
	const joined = lines.join("\n");
	return depth === 0 ? `\n\n${joined}\n\n` : joined;
}

function serializeChildren(node: Node, listDepth = 0): string {
	let out = "";
	for (const child of Array.from(node.childNodes)) {
		out += serializeNode(child, listDepth);
	}
	return out;
}

function serializeNode(node: Node, listDepth = 0): string {
	if (node.nodeType === 3) {
		return node.nodeValue ?? "";
	}
	if (node.nodeType !== 1 && node.nodeType !== 11) return "";
	if (node.nodeType === 11) return serializeChildren(node, listDepth);

	const el = node as Element;
	const tag = el.tagName.toLowerCase();

	if (el.matches(SKIP_SELECTOR)) return "";

	// KaTeX 公式优先读取 annotation 中的原始 LaTeX
	if (el.classList.contains("katex-display")) {
		const tex = extractKatexTex(el);
		return tex ? `\n\n$$\n${tex}\n$$\n\n` : "";
	}
	if (el.classList.contains("katex")) {
		const tex = extractKatexTex(el);
		return tex ? `$${tex}$` : (el.textContent ?? "");
	}
	if (el.classList.contains("katex-html")) return "";

	// LenDeck 自定义代码块外壳
	if (el.classList.contains("codeblock")) {
		const pre = el.querySelector("pre");
		if (!pre) return "";
		const lang = extractCodeLanguage(el);
		const code = extractPreCodeText(pre).replace(/\n$/, "");
		return `\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`;
	}

	if (tag === "pre") {
		const lang = extractCodeLanguage(el);
		const code = extractPreCodeText(el).replace(/\n$/, "");
		return `\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`;
	}

	if (/^h[1-6]$/.test(tag)) {
		const level = Number(tag[1]);
		const content = serializeChildren(el, listDepth).trim();
		return content ? `\n\n${"#".repeat(level)} ${content}\n\n` : "";
	}

	if (tag === "p") {
		const content = serializeChildren(el, listDepth).trim();
		return content ? `\n\n${content}\n\n` : "";
	}

	if (tag === "br") return "\n";
	if (tag === "hr") return "\n\n---\n\n";

	if (tag === "strong" || tag === "b") {
		const inner = serializeChildren(el, listDepth);
		if (!inner.trim()) return inner;
		return `**${inner}**`;
	}

	if (tag === "em" || tag === "i") {
		const inner = serializeChildren(el, listDepth);
		if (!inner.trim()) return inner;
		return `*${inner}*`;
	}

	if (tag === "del" || tag === "s") {
		const inner = serializeChildren(el, listDepth);
		if (!inner.trim()) return inner;
		return `~~${inner}~~`;
	}

	if (tag === "code") {
		const text = el.textContent ?? "";
		if (!text) return "";
		const fence = backtickFence(text);
		const needsPad = text.startsWith("`") || text.endsWith("`");
		return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
	}

	if (tag === "a") {
		const label = serializeChildren(el, listDepth).trim();
		const href = el.getAttribute("href")?.trim() ?? "";
		if (!href || href.startsWith("pi-file:") || href.startsWith("pi-path:")) return label;
		if (!label) return href;
		return `[${label}](${href})`;
	}

	if (tag === "img") {
		const alt = el.getAttribute("alt") ?? "";
		const src = el.getAttribute("src")?.trim() ?? "";
		return src ? `![${alt}](${src})` : alt;
	}

	if (tag === "blockquote") {
		const inner = serializeChildren(el, listDepth).trim();
		if (!inner) return "";
		const quoted = inner
			.split("\n")
			.map((line) => (line.length > 0 ? `> ${line}` : ">"))
			.join("\n");
		return `\n\n${quoted}\n\n`;
	}

	if (tag === "ul" || tag === "ol") {
		return serializeList(el, listDepth);
	}

	if (tag === "table") {
		return serializeTable(el);
	}

	// div.code-line 是局部选区落在代码块内但未包含完整 pre 时的常见结构，行尾补换行
	if (el.classList.contains("code-line")) {
		const body = el.querySelector(".code-line-body") ?? el;
		return `${body.textContent ?? ""}\n`;
	}

	return serializeChildren(el, listDepth);
}

/** 规范化多余空行 */
function normalizeMarkdown(raw: string): string {
	return raw
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * 读取当前浏览器选区并转换为 Markdown 文本。
 * 若选区完全位于同一代码块 <pre> 内部，则直接返回纯代码文本（剔除行号）。
 */
export function selectionToMarkdown(selection: Selection | null): string {
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
	const range = selection.getRangeAt(0);
	const startEl = getElement(range.startContainer);
	const endEl = getElement(range.endContainer);

	// 选区完全在同一个 <pre> 内时直接输出代码文本，避免把代码片段包上围栏或破坏缩进
	const startPre = startEl?.closest("pre") ?? null;
	if (startPre && startPre === (endEl?.closest("pre") ?? null)) {
		const fragment = range.cloneContents();
		for (const num of fragment.querySelectorAll(".code-num, " + SKIP_SELECTOR)) num.remove();
		const codeLines = fragment.querySelectorAll(".code-line");
		if (codeLines.length > 0) {
			return Array.from(codeLines)
				.map((line) => (line.querySelector(".code-line-body") ?? line).textContent ?? "")
				.join("\n")
				.replace(/\n$/, "");
		}
		return fragment.textContent ?? selection.toString();
	}

	const fragment = range.cloneContents();
	// 局部选区可能只截到了 <code>/<pre> 内层，外层语言/容器信息在 startPre 上
	const wrapper = document.createElement("div");
	wrapper.appendChild(fragment);
	const md = normalizeMarkdown(serializeNode(wrapper));
	return md || selection.toString();
}
