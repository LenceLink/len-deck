import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import remarkBackslashMath from "./remark-backslash-math";
import type { PluggableList } from "unified";
import { isExternalOrProtocolLink, splitPathLineAnchor } from "./workspace-file-url";

/** remark-gfm 关闭单 `~` 删除线（双 `~~` 仍生效），供 StreamMarkdown 与 Markdown 共用同一套管线 */
export const remarkGfmNoSingleTilde: PluggableList[number] = [remarkGfm, { singleTilde: false }];

export const remarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkBackslashMath];
export const remarkPluginsNoMath: PluggableList = [remarkGfm];
export const remarkPluginsHardBreaks: PluggableList = [remarkGfm, remarkBreaks, remarkMath, remarkBackslashMath];
export const remarkPluginsHardBreaksNoMath: PluggableList = [remarkGfm, remarkBreaks];
export const remarkPluginsNoSingleTilde: PluggableList = [remarkGfmNoSingleTilde, remarkMath, remarkBackslashMath];
export const remarkPluginsNoMathNoSingleTilde: PluggableList = [remarkGfmNoSingleTilde];
export const remarkPluginsHardBreaksNoSingleTilde: PluggableList = [
	remarkGfmNoSingleTilde,
	remarkBreaks,
	remarkMath,
	remarkBackslashMath,
];
export const remarkPluginsHardBreaksNoMathNoSingleTilde: PluggableList = [remarkGfmNoSingleTilde, remarkBreaks];

/**
 * 判断行内代码文本是否为可打开的文件或目录路径。
 * 显式前缀路径允许包含空格（如 `/Users/foo/My Docs/a.md`），排除 URL、命令片段与过长文本。
 */
export function isOpenablePathText(raw: string): boolean {
	if (!raw || raw.length > 260 || /[\r\n\t]/.test(raw)) return false;
	if (/^(https?:|mailto:|tel:|data:|blob:|javascript:)/i.test(raw)) return false;
	if (/[<>|&;`$*()[\]{}'"]/.test(raw)) return false;
	const trimmed = raw.trim();
	if (!trimmed || trimmed !== raw) return false;
	// 排除包含命令行参数标志的片段（如 `ls -l /root/...` 或 `/bin/sh -c`）
	if (/\s-[A-Za-z-]/.test(trimmed)) return false;
	// 排除空格后紧跟另一个显式路径前缀的多路径/命令片段（如 `/usr/bin/python /path/server.py`），
	// 避免两个路径被当成一个可打开路径；仍允许 `/Users/foo/My Docs/a.md` 这类含空格的单一路径
	if (/\s(?:[A-Za-z]:[\\/]|~\/|\.{1,2}\/|\/)/.test(trimmed)) return false;
	// 明确前缀：~/、/、./、../、Windows 盘符
	if (
		trimmed.startsWith("~/") ||
		trimmed.startsWith("./") ||
		trimmed.startsWith("../") ||
		/^[A-Za-z]:[\\/]/.test(trimmed)
	) {
		return trimmed.length >= 3;
	}
	if (trimmed.startsWith("/")) {
		// 排除单个 /、纯双斜杠注释与过短片段（如 `x /2`、`A /B` 里的 `/2`）
		if (trimmed.length < 3 || trimmed.startsWith("//")) return false;
		// 至少包含一个字母/数字/中文字符
		return /[\p{L}\p{N}]/u.test(trimmed);
	}
	// 无显式前缀的相对路径（必须含 `/` 且不含空白字符，像 `dir/file.ts` 或 `foo/bar/`）
	if (trimmed.includes("/") && !trimmed.includes("//") && !/\s/.test(trimmed)) {
		// 要求末段像文件名（含扩展名）或目录（以 `/` 结尾）
		return /(?:\/|\.[a-zA-Z0-9]{1,10})$/.test(trimmed);
	}
	return false;
}
/**
 * 裸文本路径的终止字符：空白、半角括号/引号/花括号、`?`/`#`，以及中文标点与全角符号的 Unicode 区段
 * （U+2010–U+2027 破折号/引号/省略号、U+3000–U+303F 中文标点、U+FE30–U+FE6F 竖排标点、
 * U+FF00–U+FF20 全角符号与全角数字、U+FF3B–U+FF40 与 U+FF5B–U+FF65 全角括号/波浪号）。
 * 中文标点一旦被并入路径（如 `AGENTS.md（全局规范）`、`a.md——说明`），点击后会 stat 失败。
 */
const PATH_STOP_CLASS =
	"\\s`\"'<>()\\[\\]{}|?#·\\u2010-\\u2027\\u3000-\\u303f\\ufe30-\\ufe6f\\uff00-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65";
/** 裸文本路径允许出现的字符（`PATH_STOP_CLASS` 的补集） */
const PATH_CHARS = `[^${PATH_STOP_CLASS}]`;

/**
 * 裸文本路径的右边界：中文与英文之间没有空格，`AGENTS.md中文说明` 里的中文属于正文。
 * 只在扩展名之后紧跟中文、且其后不再出现 `/` 时截断，因此中文文件名（如 `~/文档/报告.md`）不受影响。
 */
function trimCjkAfterExtension(path: string): string {
	const match = /^([\s\S]*?\.[a-zA-Z0-9]{1,10})([\u4e00-\u9fff][^/]*)$/.exec(path);
	return match ? match[1] : path;
}

/** 开围栏行：0-3 个前导空格 + 至少 3 个反引号或波浪号 */
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** 列表项首行（用于区分列表续行与 4 空格缩进代码块） */
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/;
/** 缩进代码块行：至少 4 个空格或 1 个制表符 */
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
/** 合法 HTML 闭标签 */
const HTML_CLOSE_TAG_RE = /^<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>/;
/** 合法 HTML 开标签或自闭合标签（属性值引号内允许包含 `>`，但不跨行） */
const HTML_OPEN_TAG_RE = /^<[A-Za-z][A-Za-z0-9-]*(?:[\s/](?:[^>"'\r\n]|"[^"\r\n]*"|'[^'\r\n]*')*)?>/;

interface MarkdownSegment {
	text: string;
	protected: boolean;
}

/**
 * 判断一行是否为 CommonMark 合法的围栏开行。
 * 反引号围栏的 info string 不能包含反引号（否则属于单行行内代码而非围栏块）。
 */
export function parseFenceOpen(line: string): { char: "`" | "~"; len: number } | null {
	const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
	const m = FENCE_OPEN_RE.exec(clean);
	if (!m) return null;
	const marker = m[1];
	const char = marker[0] as "`" | "~";
	if (char === "`" && m[2].includes("`")) return null;
	return { char, len: marker.length };
}

/** 判断一行是否为指定开围栏对应的闭围栏（同字符、长度不少于开围栏、后缀仅空白） */
function isFenceClose(line: string, fence: { char: "`" | "~"; len: number }): boolean {
	const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
	const m = FENCE_OPEN_RE.exec(clean);
	return !!m && m[1][0] === fence.char && m[1].length >= fence.len && m[2].trim() === "";
}

/**
 * 从 `[` 下标起解析合法的单行 Markdown `[label](target)` 括号边界，
 * 供保护区间切分与链接尾部行号合并复用。
 */
function findMarkdownLinkBounds(
	text: string,
	openBracket: number,
): { closeBracket: number; closeParen: number } | null {
	let j = openBracket + 1;
	let depth = 1;
	let closeBracket = -1;
	while (j < text.length) {
		const c = text[j];
		if (c === "\r" || c === "\n") break;
		if (c === "\\" && j + 1 < text.length) {
			j += 2;
			continue;
		}
		// 标签内的行内代码按反引号串跳过，避免内部 `]` 误闭合
		if (c === "`") {
			let tickLen = 1;
			while (j + tickLen < text.length && text[j + tickLen] === "`") tickLen++;
			let k = j + tickLen;
			let found = -1;
			while (k < text.length && text[k] !== "\r" && text[k] !== "\n") {
				if (text[k] === "`") {
					let cl = 1;
					while (k + cl < text.length && text[k + cl] === "`") cl++;
					if (cl === tickLen) {
						found = k + cl;
						break;
					}
					k += cl;
					continue;
				}
				k++;
			}
			j = found > 0 ? found : j + tickLen;
			continue;
		}
		if (c === "[") {
			depth++;
		} else if (c === "]") {
			depth--;
			if (depth === 0) {
				closeBracket = j;
				break;
			}
		}
		j++;
	}
	if (closeBracket <= openBracket || text[closeBracket + 1] !== "(") return null;
	let p = closeBracket + 2;
	let pDepth = 1;
	let closeParen = -1;
	while (p < text.length) {
		const c = text[p];
		if (c === "\r" || c === "\n") break;
		if (c === "\\" && p + 1 < text.length) {
			p += 2;
			continue;
		}
		if (c === "(") {
			pDepth++;
		} else if (c === ")") {
			pDepth--;
			if (pDepth === 0) {
				closeParen = p;
				break;
			}
		}
		p++;
	}
	if (closeParen <= closeBracket + 2) return null;
	return { closeBracket, closeParen };
}

/** 扫描普通正文块内的行内保护区间（多反引号行内代码、HTML 注释/标签、支持一层嵌套图片的 Markdown 链接） */
function splitInlineProtected(text: string): MarkdownSegment[] {
	const out: MarkdownSegment[] = [];
	let plainStart = 0;
	let i = 0;

	const pushProtected = (start: number, end: number) => {
		if (start > plainStart) out.push({ text: text.slice(plainStart, start), protected: false });
		out.push({ text: text.slice(start, end), protected: true });
		plainStart = end;
		i = end;
	};

	while (i < text.length) {
		const ch = text[i];

		// 跳过转义字符，避免把 \`、\[、\< 误判为保护区间起点
		if (ch === "\\" && i + 1 < text.length) {
			i += 2;
			continue;
		}

		// 1. 行内代码：任意长度 N 个反引号，向后匹配精确长度 N 的闭合串（不跨空行）
		if (ch === "`") {
			let len = 1;
			while (i + len < text.length && text[i + len] === "`") len++;
			let j = i + len;
			let closeEnd = -1;
			while (j < text.length) {
				// 遇到空行则终止，符合 CommonMark 段落边界
				if (text[j] === "\n") {
					let k = j + 1;
					while (k < text.length && (text[k] === " " || text[k] === "\t" || text[k] === "\r")) k++;
					if (k < text.length && text[k] === "\n") break;
				}
				if (text[j] === "`") {
					let closeLen = 1;
					while (j + closeLen < text.length && text[j + closeLen] === "`") closeLen++;
					if (closeLen === len) {
						closeEnd = j + closeLen;
						break;
					}
					j += closeLen;
					continue;
				}
				j++;
			}
			if (closeEnd > 0) {
				pushProtected(i, closeEnd);
				continue;
			}
			i += len;
			continue;
		}

		// 2. HTML 注释与合法 HTML 标签（不误吞 `a < b` 这类比较表达式）
		if (ch === "<") {
			if (text.startsWith("<!--", i)) {
				const end = text.indexOf("-->", i + 4);
				if (end >= 0) {
					pushProtected(i, end + 3);
					continue;
				}
			} else {
				const slice = text.slice(i);
				const tagMatch = HTML_CLOSE_TAG_RE.exec(slice) ?? HTML_OPEN_TAG_RE.exec(slice);
				if (tagMatch) {
					pushProtected(i, i + tagMatch[0].length);
					continue;
				}
			}
			i++;
			continue;
		}

		// 3. Markdown 链接与图片（支持嵌套图片链接 `[![alt](img)](href)`）
		if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
			const openBracket = ch === "!" ? i + 1 : i;
			const bounds = findMarkdownLinkBounds(text, openBracket);
			if (bounds) {
				pushProtected(i, bounds.closeParen + 1);
				continue;
			}
			i++;
			continue;
		}

		i++;
	}

	if (plainStart < text.length) out.push({ text: text.slice(plainStart), protected: false });
	return out;
}

/**
 * 将 Markdown 文本切分为「普通正文」与「保护区间」，供路径链接化与 `$` 转义共享。
 * 保护区间覆盖：
 * - 围栏代码块（``` 与 ~~~、任意长度 N、未闭合延伸至文末）
 * - 4 空格 / Tab 缩进代码块（仅在文首或空行后生效，避开列表续行）
 * - 行内代码（任意长度反引号串）、合法 HTML 注释/标签、已有 Markdown 链接（含嵌套图片链接）
 */
export function splitMarkdownProtectedSegments(text: string): MarkdownSegment[] {
	if (!text) return [];
	const blocks: MarkdownSegment[] = [];
	let fence: { char: "`" | "~"; len: number } | null = null;
	let prevKind: "blank" | "list" | "indented" | "other" = "blank";

	const pushBlock = (chunk: string, isProtected: boolean) => {
		const last = blocks[blocks.length - 1];
		if (last && last.protected === isProtected) {
			last.text += chunk;
		} else {
			blocks.push({ text: chunk, protected: isProtected });
		}
	};

	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		const end = nl >= 0 ? nl + 1 : text.length;
		const rawLine = text.slice(pos, end);
		const lineBody = nl >= 0 ? text.slice(pos, nl) : rawLine;
		pos = end;

		if (fence !== null) {
			pushBlock(rawLine, true);
			if (isFenceClose(lineBody, fence)) {
				fence = null;
				prevKind = "other";
			}
			continue;
		}

		const open = parseFenceOpen(lineBody);
		if (open) {
			fence = open;
			pushBlock(rawLine, true);
			prevKind = "other";
			continue;
		}

		if (lineBody.trim() === "") {
			pushBlock(rawLine, false);
			if (prevKind !== "indented") prevKind = "blank";
			continue;
		}

		if (INDENTED_CODE_RE.test(lineBody) && (prevKind === "blank" || prevKind === "indented")) {
			pushBlock(rawLine, true);
			prevKind = "indented";
			continue;
		}

		pushBlock(rawLine, false);
		if (LIST_ITEM_RE.test(lineBody)) {
			prevKind = "list";
		} else if (prevKind === "list" && /^[ \t]/.test(lineBody)) {
			// 列表项的缩进续行继续维持 list 状态，防止后续 4 空格续行被误判为缩进代码块
			prevKind = "list";
		} else {
			prevKind = "other";
		}
	}

	const result: MarkdownSegment[] = [];
	for (const block of blocks) {
		if (block.protected) {
			result.push(block);
		} else {
			for (const sub of splitInlineProtected(block.text)) {
				result.push(sub);
			}
		}
	}
	return result;
}

/** 紧跟在文件链接括号外的行号后缀（如 `:508-516`、`:12`、`:12:5`、`:40:1-41:230`、`#L12-L34`） */
const TRAILING_LINK_LINE_RE = /^(#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)(?![A-Za-z0-9_/-])/i;

/** 将紧跟在本地/file:// 文件链接括号外的行号后缀吸收进链接文本与目标锚点 */
function absorbLinkTrailingLineAnchors(segments: MarkdownSegment[]): void {
	for (let idx = 0; idx < segments.length - 1; idx++) {
		const seg = segments[idx];
		const next = segments[idx + 1];
		if (!seg.protected || next.protected || !seg.text.startsWith("[")) continue;
		const bounds = findMarkdownLinkBounds(seg.text, 0);
		if (!bounds || bounds.closeParen !== seg.text.length - 1) continue;

		const label = seg.text.slice(1, bounds.closeBracket);
		const rawTarget = seg.text.slice(bounds.closeBracket + 2, bounds.closeParen).trim();
		const wrappedAngle = rawTarget.startsWith("<") && rawTarget.endsWith(">") && rawTarget.length > 2;
		const href = wrappedAngle ? rawTarget.slice(1, -1).trim() : rawTarget;
		// 跳过带链接标题（空白分隔）或空目标
		if (!href || (!wrappedAngle && /\s/.test(href))) continue;

		const isPiLink = href.startsWith("pi-file://") || href.startsWith("pi-path://");
		if (!isPiLink && isExternalOrProtocolLink(href)) continue;

		let decodedForCheck = href;
		if (isPiLink) {
			try {
				decodedForCheck = decodeURIComponent(href);
			} catch {
				decodedForCheck = href;
			}
		}
		// 链接目标自身已带行号时不重复覆盖
		if (splitPathLineAnchor(decodedForCheck).lineAnchor) continue;

		const match = TRAILING_LINK_LINE_RE.exec(next.text);
		if (!match) continue;
		const suffix = match[1];
		const { lineAnchor } = splitPathLineAnchor(`a${suffix}`);
		if (!lineAnchor) continue;

		const nextHref = isPiLink ? href + encodeURIComponent(lineAnchor) : href + lineAnchor;
		const formattedTarget = wrappedAngle ? `<${nextHref}>` : nextHref;
		seg.text = `[${label}${suffix}](${formattedTarget})`;
		next.text = next.text.slice(suffix.length);
	}
}

export function linkifyFileMentions(text: string): string {
	if (!text) return text;
	const hasAt = text.includes("@");
	// 早退判据需同时覆盖 `/` 与 `\`（Windows 盘符路径如 `E:\Project\a.md` 只含反斜杠）以及链接外行号后缀
	const hasPathSep = text.includes("/") || text.includes("\\");
	const hasLinkLineSuffix = text.includes("):") || text.includes(")#");
	if (!hasAt && !hasPathSep && !hasLinkLineSuffix) return text;
	// 跳过代码块、行内代码、HTML 标签与已有的 Markdown 链接，避免破坏已有语法
	const segments = splitMarkdownProtectedSegments(text);
	absorbLinkTrailingLineAnchors(segments);
	// 空格后紧跟另一个显式路径前缀（绝对路径、家目录、相对路径或 Windows 盘符）时视为多路径边界；
	// 空格后是中文且整段不含路径分隔符（如 `a.md 后继续`）时也视为正文边界，但允许 `1 工作\简历\a.md` 这类中文目录段
	const spaceBoundaryGuard = `(?!(?:[A-Za-z]:[\\\\/]|~/|\\.{1,2}/|/)|[\\u4e00-\\u9fff][^\\s/\\\\]*\\s)`;
	// @ 引用同时支持绝对路径（Windows 盘符或 POSIX 根，含中文/带空格且有扩展名）与传统相对文件路径（需带扩展名防误伤 @user）
	const absAtPath =
		`(?:[A-Za-z]:[\\\\/]|/)(?:` +
		`(?:${PATH_CHARS}+(?<!\\.[a-zA-Z0-9]{1,10}))` +
		`(?: ${spaceBoundaryGuard}(?:${PATH_CHARS}+(?<!\\.[a-zA-Z0-9]{1,10})))* ` +
		`${spaceBoundaryGuard}${PATH_CHARS}+\\.[a-zA-Z0-9]{1,10}|${PATH_CHARS}+)`;
	const relAtPath = `(?:[\\w.-]+/)*[\\w.-]+\\.(?:[a-zA-Z0-9]{1,10})`;
	const fileRegex = new RegExp(
		`(^|[\\s(（“"'\\[])@(${absAtPath}|${relAtPath})(?=[()（）\\s\\],.;:!?，。！？；：、’”"']|$)`,
		"g",
	);
	// 匹配裸文本路径：支持隐藏目录（如 .lbrain）、Windows 盘符、行号后缀，以及含空格且带扩展名的文件/目录路径
	// （不跨越独立路径、中文连接词或已结束的 .ext 边界）
	const pathRegex = new RegExp(
		`(^|[\\s(（“"'\\[：:])((?:[A-Za-z]:[\\\\/]|~/|\\.{1,2}/|/)(?:` +
			`(?:${PATH_CHARS}+(?<!\\.[a-zA-Z0-9]{1,10}))` +
			`(?: ${spaceBoundaryGuard}(?:${PATH_CHARS}+(?<!\\.[a-zA-Z0-9]{1,10})))* ` +
			`${spaceBoundaryGuard}${PATH_CHARS}+\\.[a-zA-Z0-9]{1,10}(?::\\d+(?::\\d+)?(?:-\\d+(?::\\d+)?)?)?|${PATH_CHARS}+))`,
		"g",
	);

	return segments
		.map((seg) => {
			if (seg.protected || !seg.text) return seg.text;
			let out = seg.text;
			const protectedAtLinks: string[] = [];
			if (hasAt) {
				out = out.replace(fileRegex, (match, prefix, rawPath) => {
					const isAbs = /^[A-Za-z]:[\\/]|^\//.test(rawPath);
					const clean = isAbs ? trimCjkAfterExtension(rawPath).replace(/[.,;:!?]+$/, "") : rawPath;
					const tail = rawPath.slice(clean.length);
					if (isAbs && !isOpenablePathText(clean)) return match;
					// 先用占位符保护已生成的 pi-file 链接，防止后续 pathRegex 二次匹配其中的 `C:/...` 冒号后段
					const token = `\u0000PI_AT_LINK_${protectedAtLinks.length}\u0000`;
					protectedAtLinks.push("[" + "@" + clean + "](pi-file://" + encodeURIComponent(clean) + ")");
					return prefix + token + tail;
				});
			}
			if (hasPathSep) {
				out = out.replace(pathRegex, (match, prefix, rawPath) => {
					const clean = trimCjkAfterExtension(rawPath).replace(/[.,;:!?]+$/, "");
					const tail = rawPath.slice(clean.length);
					if (!isOpenablePathText(clean)) return match;
					return prefix + "[" + clean + "](pi-path://" + encodeURIComponent(clean) + ")" + tail;
				});
			}
			if (protectedAtLinks.length > 0) {
				out = out.replace(/\u0000PI_AT_LINK_(\d+)\u0000/g, (_m, idx) => protectedAtLinks[Number(idx)] ?? "");
			}
			return out;
		})
		.join("");
}

/**
 * 转义非数学公式的单 `$`（如 `$1.25`、`${1.2566}` 等货币金额与跨中文段落的误配对），
 * 保留合法行内公式（`$x^2$`、`$\text{...}$`）、块级公式（`$$...$$`）与代码段内的 `$`。
 */
export function escapeNonMathDollars(text: string): string {
	if (!text || !text.includes("$")) return text;
	const segments = splitMarkdownProtectedSegments(text);
	return segments
		.map((item) => {
			if (item.protected || !item.text || !item.text.includes("$")) return item.text;
			// 按空行分段，CommonMark 单 `$` 行内公式不跨段落
			const parts = item.text.split(/(\r?\n[ \t]*\r?\n)/g);
			for (let pIdx = 0; pIdx < parts.length; pIdx += 2) {
				const para = parts[pIdx];
				if (!para || !para.includes("$")) continue;
				// 收集当前段落内所有未转义的单 `$`（跳过 `\$` 与 `$$`）
				const positions: number[] = [];
				for (let i = 0; i < para.length; i++) {
					if (para[i] === "\\") {
						i++;
						continue;
					}
					if (para[i] === "$") {
						if (para[i + 1] === "$") {
							while (i + 1 < para.length && para[i + 1] === "$") i++;
							continue;
						}
						positions.push(i);
					}
				}
				if (positions.length < 2) continue;
				const escapeSet = new Set<number>();
				let idx = 0;
				while (idx < positions.length - 1) {
					const open = positions[idx];
					let matched = false;
					for (let j = idx + 1; j < positions.length; j++) {
						const close = positions[j];
						// Pandoc/GitHub 规则：闭 `$` 后紧跟数字时属于货币符号（如 `$1.3025`），不能闭合公式
						if (close + 1 < para.length && /[0-9]/.test(para[close + 1])) {
							escapeSet.add(open);
							idx++;
							matched = true;
							break;
						}
						const inner = para.slice(open + 1, close);
						// 若候选区间内含中文字符/全角标点且不含 TeX 反斜杠命令，视为普通文本误配对
						if (/[\u4e00-\u9fff，。！？；：（）【】]/.test(inner) && !inner.includes("\\")) {
							escapeSet.add(open);
							idx++;
							matched = true;
							break;
						}
						// 合法行内公式配对
						idx = j + 1;
						matched = true;
						break;
					}
					if (!matched) break;
				}
				if (escapeSet.size > 0) {
					let out = "";
					let last = 0;
					for (const pos of Array.from(escapeSet).sort((a, b) => a - b)) {
						out += para.slice(last, pos) + "\\$";
						last = pos + 1;
					}
					parts[pIdx] = out + para.slice(last);
				}
			}
			return parts.join("");
		})
		.join("");
}
