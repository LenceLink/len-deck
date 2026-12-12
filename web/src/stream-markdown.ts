interface StreamSegments {
	frozen: string[];
	active: string;
	inFence: boolean;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_RE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s/;
const INDENTED_LINE = /^(?:[ \t]{2,}|\t)/;
const QUOTE_LINE = /^[ \t]*>/;

function isBlank(line: string): boolean {
	return line.trim() === "";
}

function fenceMarker(line: string): string | null {
	const m = FENCE_LINE.exec(line);
	return m ? m[1] : null;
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
			const next = j < lines.length ? lines[j] : "";
			const nextIsList = LIST_RE.test(next);
			const nextIsIndented = INDENTED_LINE.test(next);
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
 * 流式活动尾段的不完整 Markdown 保护（纯函数）：
 * - 仅剩 `#`~`######` 的标题标记时先隐藏，避免 ReactMarkdown 把它解析成空 <h1>，
 *   在正文 14px 环境中闪出 2em 字号和上下大 margin；
 * - 末尾一行为纯 `-`/`=` 且尚未收到换行时转义为普通文本，避免被当作上一行的
 *   setext 下划线而把整段临时解析成 <h1>/<h2>；收到后续字符（如 `- ` 列表）后恢复原解析。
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
