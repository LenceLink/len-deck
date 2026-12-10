import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import remarkBackslashMath from "./remark-backslash-math";
import type { PluggableList } from "unified";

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

export function linkifyFileMentions(text: string): string {
	if (!text) return text;
	const hasAt = text.includes("@");
	// 早退判据需同时覆盖 `/` 与 `\`（Windows 盘符路径如 `E:\Project\a.md` 只含反斜杠）
	const hasPathSep = text.includes("/") || text.includes("\\");
	if (!hasAt && !hasPathSep) return text;
	// 跳过代码块、行内代码与已有的 Markdown 链接，避免破坏已有语法
	const segments = text.split(/(```[\s\S]*?```|`[^`\r\n]+`|\[[^\]\r\n]*\]\([^)\r\n]+\))/g);
	const fileRegex =
		/(^|[\s(（“"'[])@((?:[\w.-]+\/)*[\w.-]+\.(?:[a-zA-Z0-9]{1,10}))(?=[()（）\s\],.;:!?，。！？；：、’”"']|$)/g;
	// 匹配裸文本路径：支持隐藏目录（如 .lbrain）、Windows 盘符、行号后缀，以及含空格且带扩展名的文件/目录路径
	// （不跨越独立路径、中文连接词或已结束的 .ext 边界）
	const pathRegex = new RegExp(
		`(^|[\\s(（“"'\\[：:])((?:[A-Za-z]:[\\\\/]|~/|\\.{1,2}/|/)(?:` +
			`(?:${PATH_CHARS}+(?<!\\.[a-zA-Z0-9]{1,10}))` +
			`(?: (?![~.]?/|[\\u4e00-\\u9fff])(?:${PATH_CHARS}+(?<!\\.[a-zA-Z0-9]{1,10})))* ` +
			`(?![~.]?/|[\\u4e00-\\u9fff])${PATH_CHARS}+\\.[a-zA-Z0-9]{1,10}(?::\\d+(?:-\\d+)?)?|${PATH_CHARS}+))`,
		"g",
	);

	for (let i = 0; i < segments.length; i += 2) {
		if (!segments[i]) continue;
		if (hasAt) {
			segments[i] = segments[i].replace(fileRegex, (_match, prefix, path) => {
				return prefix + "[" + "@" + path + "](pi-file://" + encodeURIComponent(path) + ")";
			});
		}
		if (hasPathSep) {
			segments[i] = segments[i].replace(pathRegex, (match, prefix, rawPath) => {
				const clean = trimCjkAfterExtension(rawPath).replace(/[.,;:!?]+$/, "");
				const tail = rawPath.slice(clean.length);
				if (!isOpenablePathText(clean)) return match;
				return prefix + "[" + clean + "](pi-path://" + encodeURIComponent(clean) + ")" + tail;
			});
		}
	}
	return segments.join("");
}

/**
 * 转义非数学公式的单 `$`（如 `$1.25`、`${1.2566}` 等货币金额与跨中文段落的误配对），
 * 保留合法行内公式（`$x^2$`、`$\text{...}$`）、块级公式（`$$...$$`）与代码段内的 `$`。
 */
export function escapeNonMathDollars(text: string): string {
	if (!text || !text.includes("$")) return text;
	const segments = text.split(/(```[\s\S]*?```|`[^`\r\n]+`|\[[^\]\r\n]*\]\([^)\r\n]+\))/g);
	for (let sIdx = 0; sIdx < segments.length; sIdx += 2) {
		const seg = segments[sIdx];
		if (!seg || !seg.includes("$")) continue;
		// 按空行分段，CommonMark 单 `$` 行内公式不跨段落
		const parts = seg.split(/(\r?\n[ \t]*\r?\n)/g);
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
		segments[sIdx] = parts.join("");
	}
	return segments.join("");
}
