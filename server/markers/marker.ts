import type { ServerLang } from "../i18n.js";

export interface ParsedToken {
	tool: string;
	op: string;
	args: string[];
	kwargs: Record<string, string>;
	raw: string;
}

export interface ApplyResult {
	applied: boolean;
	feedback?: string;
	error?: string;
}

export interface MarkerOverlay {
	tool: string;
	lines: string[];
	hasError?: boolean;
}

export interface MarkerContext {
	conversationId: string;
	notify(text: string, level?: "info" | "warning" | "error", textEn?: string): void;
	renameConversation?(title: string): void;
}

export interface MarkerTool<State = unknown> {
	name: string;
	label?: string;
	pluginId?: string;
	isAlias?: boolean;
	guidance: string[];
	getGuidance?: (lang: ServerLang) => string[];
	apply(token: ParsedToken, ctx: MarkerContext, state: State, lang?: ServerLang): Promise<ApplyResult> | ApplyResult;
	overlay?(state: State, ctx: MarkerContext): MarkerOverlay | undefined;
	init?(): State;
}

const TOKEN_RE = /\[\[\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*([A-Za-z][A-Za-z0-9_-]*)\s*:(.*?)\s*\]\]/g;

function splitArgs(body: string): { args: string[]; kwargs: Record<string, string> } {
	const args: string[] = [];
	const kwargs: Record<string, string> = {};
	for (const piece of body.split(",")) {
		const trimmed = piece.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		if (eq > 0 && /^[A-Za-z][A-Za-z0-9_-]*$/.test(trimmed.slice(0, eq))) {
			kwargs[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
		} else {
			args.push(trimmed);
		}
	}
	return { args, kwargs };
}

export const BUILTIN_MARKER_TOOLS: ReadonlySet<string> = new Set([
	"todo",
	"notify",
	"conv",
	"rename",
	"title",
	"action",
	"suggest",
]);

const knownMarkerTools = new Set<string>(BUILTIN_MARKER_TOOLS);

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTrailingIncompleteRegex(tools: Set<string>): RegExp {
	const pattern = [...tools].map(escapeRegExp).join("|");
	return new RegExp(`[ \\t]*\\[\\[\\s*(?:${pattern})(?:\\s*:[^\\]]*)?$`, "i");
}

let trailingIncompleteMarkerRe: RegExp = buildTrailingIncompleteRegex(knownMarkerTools);

export function registerKnownMarkerTool(name: string): void {
	if (!name) return;
	const lower = name.toLowerCase();
	if (!knownMarkerTools.has(lower)) {
		knownMarkerTools.add(lower);
		trailingIncompleteMarkerRe = buildTrailingIncompleteRegex(knownMarkerTools);
	}
}

export function unregisterKnownMarkerTool(name: string): void {
	if (!name) return;
	const lower = name.toLowerCase();
	if (BUILTIN_MARKER_TOOLS.has(lower)) return;
	if (knownMarkerTools.delete(lower)) {
		trailingIncompleteMarkerRe = buildTrailingIncompleteRegex(knownMarkerTools);
	}
}

export function isKnownMarkerTool(name: string): boolean {
	return !!name && knownMarkerTools.has(name.toLowerCase());
}

export function getKnownMarkerTools(): Set<string> {
	return new Set(knownMarkerTools);
}

/**
 * 将 Markdown 围栏代码块（```/~~~）与行内反引号代码（`...`）替换为等长空格，
 * 保持字符索引与原文完全对齐，避免把正文示例中的标记或 `@` 引用误识别为可执行指令/附件。
 */
export function maskMarkdownCodeSpans(text: string): string {
	const chars = text.split("");
	const len = text.length;
	let i = 0;

	while (i < len) {
		// 仅在行首识别围栏代码块（允许最多 3 个前置空格）
		if (i === 0 || text[i - 1] === "\n") {
			let j = i;
			while (j < len && j - i < 3 && text[j] === " ") j++;
			const ch = text[j];
			if (ch === "`" || ch === "~") {
				let fenceLen = 0;
				while (j + fenceLen < len && text[j + fenceLen] === ch) fenceLen++;
				if (fenceLen >= 3) {
					// 若为反引号围栏，info string 内不允许再出现反引号
					const firstNewline = text.indexOf("\n", j + fenceLen);
					const info = firstNewline === -1 ? text.slice(j + fenceLen) : text.slice(j + fenceLen, firstNewline);
					if (!(ch === "`" && info.includes("`"))) {
						let pos = firstNewline === -1 ? len : firstNewline + 1;
						let closeEnd = len;
						while (pos < len) {
							let lineStart = pos;
							while (lineStart < len && lineStart - pos < 3 && text[lineStart] === " ") lineStart++;
							let closeLen = 0;
							while (lineStart + closeLen < len && text[lineStart + closeLen] === ch) closeLen++;
							const afterClose = lineStart + closeLen;
							const nextNl = text.indexOf("\n", afterClose);
							const tail = nextNl === -1 ? text.slice(afterClose) : text.slice(afterClose, nextNl);
							if (closeLen >= fenceLen && /^[ \t\r]*$/.test(tail)) {
								closeEnd = nextNl === -1 ? len : nextNl + 1;
								break;
							}
							pos = nextNl === -1 ? len : nextNl + 1;
						}
						for (let k = i; k < closeEnd; k++) {
							if (chars[k] !== "\n") chars[k] = " ";
						}
						i = closeEnd;
						continue;
					}
				}
			}
		}

		// 行内反引号代码：匹配相同数量的闭合反引号（不跨空行）
		if (text[i] === "`") {
			let tickLen = 0;
			while (i + tickLen < len && text[i + tickLen] === "`") tickLen++;
			let search = i + tickLen;
			let matchedEnd = -1;
			while (search < len) {
				if (text[search] === "\n" && text[search + 1] === "\n") break;
				if (text[search] === "`") {
					let closeLen = 0;
					while (search + closeLen < len && text[search + closeLen] === "`") closeLen++;
					if (closeLen === tickLen) {
						matchedEnd = search + closeLen;
						break;
					}
					search += closeLen;
					continue;
				}
				search++;
			}
			if (matchedEnd !== -1) {
				for (let k = i; k < matchedEnd; k++) {
					if (chars[k] !== "\n") chars[k] = " ";
				}
				i = matchedEnd;
				continue;
			}
			i += tickLen;
			continue;
		}

		i++;
	}

	return chars.join("");
}

export function parseMarkers(text: string): ParsedToken[] {
	if (!text || !text.includes("[[")) return [];
	const masked = maskMarkdownCodeSpans(text);
	const tokens: ParsedToken[] = [];
	TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = TOKEN_RE.exec(masked)) !== null) {
		const [, tool, op, body] = m;
		if (body.includes("[[")) continue;
		const { args, kwargs } = splitArgs(body);
		tokens.push({ tool, op, args, kwargs, raw: m[0] });
	}
	return tokens;
}

export function stripMarkers(text: string, options?: { stripTrailingIncomplete?: boolean }): string {
	if (!text || !text.includes("[[")) return text;
	const masked = maskMarkdownCodeSpans(text);
	const ranges: Array<[number, number]> = [];
	TOKEN_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = TOKEN_RE.exec(masked)) !== null) {
		const [, tool, _op, body] = m;
		if (body.includes("[[")) continue;
		if (!isKnownMarkerTool(tool)) continue;
		ranges.push([m.index, m.index + m[0].length]);
	}

	let out = text;
	if (ranges.length > 0) {
		let rebuilt = "";
		let cursor = 0;
		for (const [start, end] of ranges) {
			rebuilt += text.slice(cursor, start);
			cursor = end;
		}
		rebuilt += text.slice(cursor);
		out = rebuilt;
	}

	if (options?.stripTrailingIncomplete) {
		const maskedOut = maskMarkdownCodeSpans(out);
		const tailMatch = trailingIncompleteMarkerRe.exec(maskedOut);
		if (tailMatch && tailMatch.index >= 0) {
			out = out.slice(0, tailMatch.index);
		}
	}
	if (out === text) return text;
	return out
		.replace(/^[ \t]+\n/gm, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
