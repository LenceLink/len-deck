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
		// 排除单个 / 或纯双斜杠注释
		if (trimmed.length < 2 || trimmed.startsWith("//")) return false;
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

export function linkifyFileMentions(text: string): string {
	if (!text) return text;
	const hasAt = text.includes("@");
	const hasSlash = text.includes("/");
	if (!hasAt && !hasSlash) return text;
	// 跳过代码块、行内代码与已有的 Markdown 链接，避免破坏已有语法
	const segments = text.split(/(```[\s\S]*?```|`[^`\r\n]+`|\[[^\]\r\n]*\]\([^)\r\n]+\))/g);
	const fileRegex = /(^|[\s(（“"'[])@((?:[\w.-]+\/)*[\w.-]+\.(?:[a-zA-Z0-9]{1,10}))(?=[)\s\],.;:!?，。！？’”"']|$)/g;
	// 匹配裸文本路径：支持隐藏目录（如 .lbrain）、行号后缀，以及含空格且带扩展名的文件/目录路径（不跨越独立路径、中文连接词或已结束的 .ext 边界）
	const pathRegex =
		/(^|[\s(（“"'[：:])((?:~\/|\.{1,2}\/|\/)(?:(?:[^\s`"'<>()\[\]，。！？；：、]+(?<!\.[a-zA-Z0-9]{1,10}))(?: (?![~.]?\/|[\u4e00-\u9fff])(?:[^\s`"'<>()\[\]，。！？；：、]+(?<!\.[a-zA-Z0-9]{1,10})))* (?![~.]?\/|[\u4e00-\u9fff])[^\s`"'<>()\[\]，。！？；：、]+\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?|[^\s`"'<>()\[\]，。！？；：、]+))/g;
	for (let i = 0; i < segments.length; i += 2) {
		if (!segments[i]) continue;
		if (hasAt) {
			segments[i] = segments[i].replace(fileRegex, (_match, prefix, path) => {
				return prefix + "[" + "@" + path + "](pi-file://" + encodeURIComponent(path) + ")";
			});
		}
		if (hasSlash) {
			segments[i] = segments[i].replace(pathRegex, (match, prefix, rawPath) => {
				const clean = rawPath.replace(/[.,;:!?]+$/, "");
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
