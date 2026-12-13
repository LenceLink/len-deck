import { parseFenceOpen } from "./markdown-helpers";

interface StreamSegments {
	frozen: string[];
	active: string;
	inFence: boolean;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_RE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s/;
/** 流式末行尚未吐出空格的列表前缀（如 `-`、`*`、`1`、`1.`），避免提前冻结前段后又撤回合并 */
const PARTIAL_LIST_PREFIX_RE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)]?)$/;
const INDENTED_LINE = /^(?:[ \t]{2,}|\t)/;
/** 刚吐出单个前导空格的缩进续行前缀 */
const PARTIAL_INDENT_RE = /^ $/;
const QUOTE_LINE = /^[ \t]*>/;

function isBlank(line: string): boolean {
	return line.trim() === "";
}

function fenceMarker(line: string): string | null {
	const open = parseFenceOpen(line);
	return open ? open.char.repeat(open.len) : null;
}

/** 闭围栏必须与开围栏同字符、长度足够，且标记后只能有空白（` ```python ` 是代码内容，不是闭围栏） */
function isClosingFence(line: string, fence: string): boolean {
	const m = FENCE_LINE.exec(line);
	return !!m && m[1][0] === fence[0] && m[1].length >= fence.length && m[2].trim() === "";
}

export function segmentStream(text: string): StreamSegments {
	const lines = text.split("\n");
	const frozen: string[] = [];
	let current: string[] = [];
	let fence: string | null = null;
	let inMath = false;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];

		if (fence !== null) {
			if (isClosingFence(line, fence)) fence = null;
			current.push(line);
			continue;
		}

		// 独立 $$ 数学块内空行不切分，否则公式会被拆成两个半成品块
		if (inMath) {
			current.push(line);
			if (line.trim() === "$$") inMath = false;
			continue;
		}

		const marker = fenceMarker(line);
		if (marker && !isBlank(line)) {
			fence = marker;
			current.push(line);
			continue;
		}

		if (line.trim() === "$$") {
			inMath = true;
			current.push(line);
			continue;
		}

		if (isBlank(line)) {
			let j = i;
			while (j < lines.length && isBlank(lines[j])) j++;
			// 空行直达文末时尚不知后续是否为列表/缩进/引用续写，暂不提前冻结，避免后续撤回合并导致 key 错位与高度回缩
			if (j >= lines.length) {
				current.push(line);
				continue;
			}
			const next = lines[j];
			const isPendingTailLine = j === lines.length - 1;
			const nextIsList = LIST_RE.test(next) || (isPendingTailLine && PARTIAL_LIST_PREFIX_RE.test(next));
			const nextIsIndented = INDENTED_LINE.test(next) || (isPendingTailLine && PARTIAL_INDENT_RE.test(next));
			const currentIsQuote = QUOTE_LINE.test(current[0] ?? "");
			const nextIsQuote = QUOTE_LINE.test(next);
			// 列表/缩进代码/同一引用块的续写保持在同一段，避免空行把结构切碎
			if (!nextIsList && !nextIsIndented && !(currentIsQuote && nextIsQuote) && current.length > 0) {
				frozen.push(current.join("\n"));
				current = [];
				continue;
			}
			current.push(line);
			continue;
		}

		current.push(line);
	}

	return { frozen, active: current.join("\n"), inFence: fence !== null };
}

/** 纯标题标记行：`#` ~ `######`（可带尾随空格），还没有标题正文 */
const ATX_MARKER_ONLY_RE = /^ {0,3}#{1,6}[ \t]*\r?$/;
/** 纯 setext 下划线候选行：`-`/`=` 的连续串（可带尾随空格） */
const SETEXT_UNDERLINE_RE = /^(\s*)([-=]+)([ \t]*\r?)$/;

/**
 * 遮蔽行尾尚未闭合的 Markdown 链接/图片目标（`[label](https://...` 或 `![alt](https://...`）：
 * 闭合 `)` 到达前长 URL 会以纯文本多行折行占位，闭合瞬间收进 href 导致高度骤缩与滚动回跳。
 * 仅在行内代码之外生效，未闭合链接保留 `label` 纯文本，未闭合图片暂隐整段。
 */
function maskTrailingIncompleteLink(line: string): string {
	const openIdx = line.lastIndexOf("](");
	if (openIdx < 0) return line;
	// 已有闭合括号则属于完整链接，不处理
	if (line.indexOf(")", openIdx + 2) >= 0) return line;
	// 扫描到 openIdx 确认不在反引号行内代码内，同时寻找与 `]` 匹配的 `[`
	let inCodeTicks = 0;
	const bracketStack: number[] = [];
	for (let i = 0; i < openIdx; i++) {
		const ch = line[i];
		if (ch === "\\" && inCodeTicks === 0 && i + 1 < openIdx) {
			i++;
			continue;
		}
		if (ch === "`") {
			let len = 1;
			while (i + len < openIdx && line[i + len] === "`") len++;
			if (inCodeTicks === 0) {
				inCodeTicks = len;
			} else if (inCodeTicks === len) {
				inCodeTicks = 0;
			}
			i += len - 1;
			continue;
		}
		if (inCodeTicks > 0) continue;
		if (ch === "[") {
			bracketStack.push(i);
		} else if (ch === "]") {
			bracketStack.pop();
		}
	}
	if (inCodeTicks > 0 || bracketStack.length === 0) return line;
	const startBracket = bracketStack[bracketStack.length - 1];
	const isImage =
		startBracket > 0 && line[startBracket - 1] === "!" && (startBracket < 2 || line[startBracket - 2] !== "\\");
	if (isImage) {
		return line.slice(0, startBracket - 1);
	}
	const label = line.slice(startBracket + 1, openIdx);
	return line.slice(0, startBracket) + label;
}

/**
 * 流式活动尾段的不完整 Markdown 保护（纯函数）：
 * - 仅剩 `#`~`######` 的标题标记时先隐藏，避免 ReactMarkdown 把它解析成空 <h1>，
 *   在正文 14px 环境中闪出 2em 字号和上下大 margin；
 * - 末尾一行为纯 `-`/`=` 且尚未收到换行时转义为普通文本，避免被当作上一行的
 *   setext 下划线而把整段临时解析成 <h1>/<h2>；收到后续字符（如 `- ` 列表）后恢复原解析；
 * - 末尾存在未闭合的 `[label](url...` / `![alt](url...` 时暂隐未闭合 URL，避免折行后闭合骤缩回跳。
 */
export function maskIncompleteMarkdownTail(text: string): string {
	if (!text) return text;
	const hasTrailingNewline = text.endsWith("\n");
	const content = hasTrailingNewline ? text.slice(0, -1) : text;
	if (!content) return text;
	const lines = content.split("\n");
	const last = lines[lines.length - 1] ?? "";

	// 标题标记还没等到正文：先不渲染这一行，避免空标题撑出大字号与 margin。
	if (ATX_MARKER_ONLY_RE.test(last)) {
		lines.pop();
		return lines.join("\n");
	}

	// 末尾的纯 -/= 行可能只是列表/分隔线的前缀；未收到换行前按普通文本渲染，
	// 防止它和上一行组成 setext 标题（例如 `结论如下：\n-` 会闪成 <h2>）。
	if (!hasTrailingNewline && lines.length >= 2) {
		const prev = lines[lines.length - 2] ?? "";
		const match = SETEXT_UNDERLINE_RE.exec(last);
		if (match && prev.trim() !== "") {
			lines[lines.length - 1] = `${match[1]}\\${match[2]}${match[3]}`;
		}
	}

	if (!hasTrailingNewline) {
		lines[lines.length - 1] = maskTrailingIncompleteLink(lines[lines.length - 1] ?? "");
	}

	return lines.join("\n");
}

/**
 * 收尾排空单帧最大步长（字符）：与流式稳态步长（backlog/18）同量级。
 * 不封顶时 backlog/8 会在积压很大时一帧补上几十上百字，视觉上就是整块正文上跳。
 */
const FINISH_MAX_STEP = 40;

export function stepSmoothStream(targetText: string, displayedLen: number, finishing = false): number {
	const targetLen = targetText.length;
	if (displayedLen >= targetLen) return targetLen;
	if (displayedLen < 0) displayedLen = 0;

	const backlog = targetLen - displayedLen;
	let step: number;
	if (finishing) {
		step = backlog <= 16 ? Math.max(2, Math.ceil(backlog / 6)) : Math.min(FINISH_MAX_STEP, Math.ceil(backlog / 8));
	} else if (backlog <= 32) {
		step = 1;
	} else if (backlog <= 90) {
		step = 2;
	} else if (backlog <= 240) {
		step = Math.ceil(backlog / 28);
	} else {
		step = Math.ceil(backlog / 18);
	}

	let nextLen = Math.min(targetLen, displayedLen + step);
	if (nextLen < targetLen) {
		const code = targetText.charCodeAt(nextLen - 1);
		if (code >= 0xd800 && code <= 0xdbff) {
			nextLen = Math.min(targetLen, nextLen + 1);
		}
	}
	return nextLen;
}
