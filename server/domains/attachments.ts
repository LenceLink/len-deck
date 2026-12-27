/**
 * 跨引擎共享的附件实体化、UI 卡片构建与 `@` 引用/技能扫描模块。
 *
 * 原位于 `server/universal/universal-attachments.ts`，下沉至 `server/domains/`
 * 以解除 `pi`（`agent-service.ts`）与 `dsh`（`dsh-agent-service.ts`）对 `universal/` 的反向依赖。
 */

import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { buildAttachmentUiMessage } from "../../shared/attachment-ui.js";
import { maskMarkdownCodeSpans } from "../markers/marker.js";
import type { PromptAttachment, UiMessage } from "../protocol.js";
import { readSkillInstruction, type DiscoveredSkill } from "../skill-discovery.js";
import { isRemoteWorkspaceUri } from "../remote-ssh-service.js";
import { CLIENT_ID_PATTERN, resolveClientUploadPath, saveUpload } from "../uploads.js";

export function formatUnavailableCanvasReference(att: PromptAttachment): string {
	const escape = (s: string) =>
		s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	return `<canvas-ref id="${escape(att.path)}" title="${escape(att.name || att.path)}">Canvas tooling is unavailable in this engine. This is a graph identifier, not a file path; do not read it as a file or start a run.</canvas-ref>`;
}

/** Image MIME types the native CLIs accept as inline image input. */
export const CLI_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

/** Splits `data:<mime>;base64,<data>` (or bare base64 + mimeType) into its parts. */
export function decodeInlineImage(att: PromptAttachment): { mimeType: string; data: string } | null {
	if (!att.imageData) return null;
	const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(att.imageData);
	const mimeType = (match?.[1] ?? att.mimeType ?? "").toLowerCase();
	const data = (match?.[2] ?? att.imageData).replace(/\s+/g, "");
	if (!(CLI_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType) || !data) return null;
	return { mimeType, data };
}

/**
 * Persists browser uploads (`fileData`, or unsupported inline images) into the per-client upload
 * dir so the native CLI can open them by absolute path; turns relative `uploadPath`s absolute.
 * Upload retention/cleanup is shared with the pi engine (`server/uploads.ts`).
 */
export function materializeUploads(
	attachments: readonly PromptAttachment[],
	opts: { clientId: string; dataDir?: string; maxInlineImageBytes?: number },
): PromptAttachment[] {
	const clientId = CLIENT_ID_PATTERN.test(opts.clientId) ? opts.clientId : "universal";
	return attachments.map((att) => {
		const image = decodeInlineImage(att);
		const oversized =
			image !== null &&
			opts.maxInlineImageBytes !== undefined &&
			(image.data.length * 3) / 4 > opts.maxInlineImageBytes;
		const encoded = att.fileData ?? (att.imageData && (!image || oversized) ? att.imageData : undefined);
		if (encoded) {
			const raw = encoded.replace(/^data:[^;,]+;base64,/, "");
			const { abs } = saveUpload(clientId, att.name || "file", Buffer.from(raw, "base64"), opts.dataDir || undefined);
			const { fileData: _f, imageData: _i, ...rest } = att;
			return { ...rest, uploadPath: abs, name: att.name || basename(abs) };
		}
		if (att.uploadPath) {
			const resolved = resolveClientUploadPath(clientId, att.uploadPath, opts.dataDir || undefined);
			if (!resolved.ok) {
				const { uploadPath: _u, ...rest } = att;
				return rest;
			}
			return { ...att, uploadPath: resolved.abs };
		}
		return att;
	});
}

/** Plain-text pointer for a non-image attachment, shared by the CLI drivers. */
export function describeCliAttachment(att: PromptAttachment): string | null {
	if (att.mode === "canvas") return formatUnavailableCanvasReference(att);
	if (att.mode === "terminal")
		return `Referenced terminal tab: ${JSON.stringify(att.name ?? att.terminalId)} (live terminal access is unavailable in this engine).`;
	if (att.mode === "page" || att.mode === "conversation")
		return `Referenced ${att.mode}: ${JSON.stringify(att.path)} (host access unavailable in this engine).`;
	if (att.mode === "quote" && att.quote) return `<quote>\n${att.quote.text}\n</quote>`;
	if (att.uploadPath)
		return `Attached file: ${JSON.stringify(att.uploadPath)}${att.name ? ` (${att.name})` : ""}. Read it from this path.`;
	if (att.path)
		return `File reference: ${JSON.stringify(att.path)}${att.mode === "lines" && att.lines ? ` (lines ${att.lines.start}-${att.lines.end})` : ""}`;
	return null;
}

/** 将 JSON.stringify 产出的带引号字符串字面量还原为原值 */
function parseJsonQuotedString(literal: string): string | null {
	if (!literal.startsWith('"') || !literal.endsWith('"')) return null;
	try {
		const parsed: unknown = JSON.parse(literal);
		return typeof parsed === "string" ? parsed : null;
	} catch {
		return null;
	}
}

function decodeHtmlEntities(value: string): string {
	return value
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/** 单行 CLI 附件说明（describeCliAttachment 的逆过程）；无法识别返回 null */
function parseCliAttachmentNoteLine(line: string): PromptAttachment | null {
	if (!line) return null;
	// 画布引用：<canvas-ref id="..." title="...">...</canvas-ref>
	if (line.startsWith("<canvas-ref ")) {
		const m = /^<canvas-ref id="([^"]*)" title="([^"]*)">[\s\S]*<\/canvas-ref>$/.exec(line);
		if (!m) return null;
		const path = decodeHtmlEntities(m[1] ?? "");
		const title = decodeHtmlEntities(m[2] ?? "");
		return { path, name: title || path, mode: "canvas" };
	}
	// 上传文件：Attached file: "<uploadPath>" (<name>). Read it from this path.
	let m = /^Attached file: ("(?:\\.|[^"\\])*")(?: \((.*)\))?\. Read it from this path\.$/.exec(line);
	if (m) {
		const uploadPath = parseJsonQuotedString(m[1] ?? "");
		if (!uploadPath) return null;
		const name = m[2];
		return { path: "", uploadPath, ...(name ? { name } : {}), mode: "reference" };
	}
	// 仅保留名称的附件兜底（agy-native-media / 纯文件名场景）：Attached file: "<name>". / Attached image: "<name>".
	m = /^Attached (?:file|image): ("(?:\\.|[^"\\])*")\.$/.exec(line);
	if (m) {
		const name = parseJsonQuotedString(m[1] ?? "");
		if (!name) return null;
		return { path: "", name, mode: "reference" };
	}
	// 文件引用：File reference: "<path>" [ (lines X-Y)]
	m = /^File reference: ("(?:\\.|[^"\\])*")(?: \(lines (\d+)-(\d+)\))?$/.exec(line);
	if (m) {
		const filePath = parseJsonQuotedString(m[1] ?? "");
		if (!filePath) return null;
		const name = basename(filePath) || filePath;
		const start = m[2] ? Number.parseInt(m[2], 10) : Number.NaN;
		const end = m[3] ? Number.parseInt(m[3], 10) : Number.NaN;
		if (Number.isFinite(start) && Number.isFinite(end)) {
			return { path: filePath, name, mode: "lines", lines: { start, end } };
		}
		return { path: filePath, name, mode: "reference" };
	}
	// 终端 / 网页 / 对话引用（CLI 引擎不可实时访问，只保留名称或路径）
	m = /^Referenced terminal tab: ("(?:\\.|[^"\\])*") \(live terminal access is unavailable in this engine\)\.$/.exec(
		line,
	);
	if (m) {
		const name = parseJsonQuotedString(m[1] ?? "");
		if (!name) return null;
		return { path: "", name, mode: "terminal" };
	}
	m = /^Referenced (page|conversation): ("(?:\\.|[^"\\])*") \(host access unavailable in this engine\)\.$/.exec(line);
	if (m) {
		const mode = m[1] as "page" | "conversation";
		const targetPath = parseJsonQuotedString(m[2] ?? "");
		if (!targetPath) return null;
		if (mode === "page") return { path: targetPath, mode };
		return { path: targetPath, name: basename(targetPath) || targetPath, mode };
	}
	return null;
}

const CLI_NOTE_START_RE =
	/^(?:<quote>|<canvas-ref |Attached file: |Attached image: |File reference: |Referenced (?:terminal tab|page|conversation): )/;

function isCliNoteStartAt(body: string, pos: number): boolean {
	if (pos >= body.length) return true;
	const lineEnd = body.indexOf("\n", pos);
	const line = (lineEnd < 0 ? body.slice(pos) : body.slice(pos, lineEnd)).replace(/\r$/, "");
	return CLI_NOTE_START_RE.test(line);
}

/** 解析 [Attachments] 区块正文；要求整段都能识别为合法笔记，否则返回 null（宁可不拆也不误伤正文） */
function parseCliAttachmentNotesBody(body: string): PromptAttachment[] | null {
	const attachments: PromptAttachment[] = [];
	let pos = 0;
	const len = body.length;
	while (pos < len) {
		// 跳过笔记之间的换行分隔
		if (body[pos] === "\n") {
			pos += 1;
			continue;
		}
		if (body[pos] === "\r" && body[pos + 1] === "\n") {
			pos += 2;
			continue;
		}
		if (body.startsWith("<quote>", pos)) {
			const openEnd = pos + "<quote>".length;
			let contentStart = openEnd;
			if (body.startsWith("\r\n", contentStart)) contentStart += 2;
			else if (body[contentStart] === "\n") contentStart += 1;
			let searchFrom = contentStart;
			let found: { text: string; nextPos: number } | null = null;
			while (searchFrom <= len) {
				const closeIdx = body.indexOf("</quote>", searchFrom);
				if (closeIdx < 0) break;
				const afterClose = closeIdx + "</quote>".length;
				const boundaryOk = afterClose >= len || body[afterClose] === "\n" || body[afterClose] === "\r";
				if (boundaryOk) {
					let textEnd = closeIdx;
					// describeCliAttachment 固定写入 \n</quote>，去掉闭合标签前紧邻的分隔换行
					if (textEnd > contentStart && body[textEnd - 1] === "\n") {
						textEnd -= 1;
						if (textEnd > contentStart && body[textEnd - 1] === "\r") textEnd -= 1;
					}
					let nextPos = afterClose;
					if (body.startsWith("\r\n", nextPos)) nextPos += 2;
					else if (body[nextPos] === "\n") nextPos += 1;
					if (nextPos >= len || isCliNoteStartAt(body, nextPos)) {
						found = { text: body.slice(contentStart, textEnd), nextPos };
						break;
					}
				}
				searchFrom = closeIdx + 1;
			}
			if (!found) return null;
			attachments.push({
				path: "",
				mode: "quote",
				// transcript 只保留被引用正文，原始 messageId/role 已丢失，留空串明示未知
				quote: { text: found.text, messageId: "", role: "" },
			});
			pos = found.nextPos;
			continue;
		}
		const lineEnd = body.indexOf("\n", pos);
		const rawLine = lineEnd < 0 ? body.slice(pos) : body.slice(pos, lineEnd);
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const att = parseCliAttachmentNoteLine(line);
		if (!att) return null;
		attachments.push(att);
		pos = lineEnd < 0 ? len : lineEnd + 1;
	}
	return attachments.length > 0 ? attachments : null;
}

/**
 * 拆解 CLI 引擎发送提示词时追加在末尾的 `[Attachments]` 区块（`describeCliAttachment` 的逆操作）。
 * 仅当末尾 `[Attachments]` 段能完整解析为合法附件说明时才拆分；否则原样返回，避免误伤用户正文。
 */
export function parseCliPromptAttachments(prompt: string): { text: string; attachments: PromptAttachment[] } {
	if (!prompt || !prompt.includes("[Attachments]")) return { text: prompt, attachments: [] };
	const markerRe = /(?:^|\n\n)\[Attachments\]\r?\n/g;
	let best: { text: string; attachments: PromptAttachment[] } | null = null;
	let match: RegExpExecArray | null;
	while ((match = markerRe.exec(prompt)) !== null) {
		const bodyStart = match.index + match[0].length;
		const attachments = parseCliAttachmentNotesBody(prompt.slice(bodyStart));
		if (!attachments || attachments.length === 0) continue;
		const text = prompt.slice(0, match.index).replace(/\s+$/, "");
		best = { text, attachments };
	}
	return best ?? { text: prompt, attachments: [] };
}

export interface ScanResult {
	detectedAttachments: PromptAttachment[];
	detectedSkills: DiscoveredSkill[];
}

export function scanAtMentions(
	text: string,
	cwd: string,
	availableSkills: readonly DiscoveredSkill[] = [],
	existingAttachments: readonly PromptAttachment[] = [],
): ScanResult {
	const detectedAttachments: PromptAttachment[] = [];
	const detectedSkills: DiscoveredSkill[] = [];
	if (!text.includes("@")) {
		return { detectedAttachments, detectedSkills };
	}
	const existingPaths = new Set(existingAttachments.map((a) => a.path).filter(Boolean));
	// 跳过 Markdown 行内代码与围栏代码块，避免把正文示例代码中的 @路径 / @skill 误判为真实引用
	const scannableText = text.includes("`") || text.includes("~") ? maskMarkdownCodeSpans(text) : text;

	const skillRegex = /@skill:([A-Za-z0-9_-]+)/g;
	let sm: RegExpExecArray | null;
	const matchedSkillNames = new Set<string>();
	while ((sm = skillRegex.exec(scannableText)) !== null) {
		matchedSkillNames.add(sm[1].toLowerCase());
	}

	for (const sk of availableSkills) {
		const bareName = sk.name.startsWith("skill:") ? sk.name.slice(6) : sk.name;
		if (matchedSkillNames.has(bareName.toLowerCase()) || matchedSkillNames.has(sk.name.toLowerCase())) {
			detectedSkills.push(sk);
		}
	}

	if (isRemoteWorkspaceUri(cwd)) {
		return { detectedAttachments, detectedSkills };
	}

	const pathRegex = /(?:^|\s)@([^\s@:"'<>|?*]+)/g;
	let pm: RegExpExecArray | null;
	const root = resolve(cwd);

	let pathText = scannableText;
	for (const att of existingAttachments) {
		if (att.mode !== "canvas" || !att.name) continue;
		const escaped = att.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		pathText = pathText.replace(new RegExp(`(^|\\s)@${escaped}(?=$|\\s)`, "g"), "$1");
	}
	while ((pm = pathRegex.exec(pathText)) !== null) {
		const rawCandidate = pm[1].trim();
		if (!rawCandidate || rawCandidate.startsWith("skill:")) continue;

		const candidate = rawCandidate.replace(/^[/\\]+/, "");
		const absPath = isAbsolute(rawCandidate) ? rawCandidate : resolve(root, candidate);

		if (existsSync(absPath)) {
			try {
				const rel = relative(root, absPath).replace(/\\/g, "/");
				if (!existingPaths.has(rel) && !existingPaths.has(rawCandidate)) {
					existingPaths.add(rel);
					detectedAttachments.push({
						path: rel,
						name: basename(absPath),
						mode: "reference",
					});
				}
			} catch {}
		}
	}

	return { detectedAttachments, detectedSkills };
}

export function createAttachmentUiMessages(
	attachments: PromptAttachment[],
	timestamp = Date.now(),
	cwd?: string,
): UiMessage[] {
	const out: UiMessage[] = [];

	for (const att of attachments) {
		const card = buildAttachmentUiMessage(att, {
			id: `u-att-${timestamp}-${randomUUID().slice(0, 6)}`,
			timestamp,
			estimateBase64Bytes: (raw) => Buffer.byteLength(raw, "base64"),
			resolveUploadSize: (uploadPath) => {
				try {
					return statSync(uploadPath).size;
				} catch {
					return undefined;
				}
			},
			resolvePathMeta: (filePath) => {
				let isDir = false;
				let size: number | undefined;
				try {
					const absPath = isAbsolute(filePath) ? filePath : cwd ? resolve(cwd, filePath) : filePath;
					if (existsSync(absPath)) {
						const st = statSync(absPath);
						isDir = st.isDirectory();
						if (!isDir) size = st.size;
					}
				} catch {}
				return { isDir, size };
			},
			formatCanvasText: () => formatUnavailableCanvasReference(att),
		});
		if (card) out.push(card as UiMessage);
	}

	return out;
}

/**
 * 纯内存构建附件 UI 卡片（不读盘、不生成随机 ID），供 agy transcript / 历史回放使用。
 * 与 `createAttachmentUiMessages` 共用 `buildAttachmentUiMessage` 单源；ID 由调用方按用户消息派生以保证幂等。
 */
export function buildAttachmentUiMessagesWithIds(
	attachments: readonly PromptAttachment[],
	opts: { timestamp: number; idPrefix: string },
): UiMessage[] {
	const out: UiMessage[] = [];
	for (let i = 0; i < attachments.length; i++) {
		const att = attachments[i]!;
		const card = buildAttachmentUiMessage(att, {
			id: `${opts.idPrefix}-${i}`,
			timestamp: opts.timestamp,
			formatCanvasText: () => formatUnavailableCanvasReference(att),
		});
		if (card) out.push(card as UiMessage);
	}
	return out;
}

/**
 * 归一化历史会话中的用户消息：把旧版 transcript 同步写进正文的 `[Attachments]` 区块
 * 拆回「纯正文 + 紧邻的附件卡片消息」，重复执行幂等。
 */
export function normalizeCliPromptAttachmentMessages(messages: readonly UiMessage[]): {
	messages: UiMessage[];
	changed: boolean;
} {
	let changed = false;
	const knownIds = new Set(messages.map((m) => m.id));
	const out: UiMessage[] = [];
	for (const msg of messages) {
		if (msg.role !== "user" || !Array.isArray(msg.content)) {
			out.push(msg);
			continue;
		}
		const attachments: PromptAttachment[] = [];
		let msgChanged = false;
		const nextContent = msg.content.map((block) => {
			if (!block || typeof block !== "object" || block.type !== "text") return block;
			const text = (block as { text?: unknown }).text;
			if (typeof text !== "string") return block;
			const parsed = parseCliPromptAttachments(text);
			if (parsed.attachments.length === 0) return block;
			msgChanged = true;
			attachments.push(...parsed.attachments);
			return { ...block, text: parsed.text };
		});
		if (!msgChanged) {
			out.push(msg);
			continue;
		}
		changed = true;
		out.push({ ...msg, content: nextContent });
		const cards = buildAttachmentUiMessagesWithIds(attachments, {
			timestamp: typeof msg.timestamp === "number" ? msg.timestamp : 0,
			idPrefix: `${msg.id}-att`,
		});
		for (const card of cards) {
			if (knownIds.has(card.id)) continue;
			knownIds.add(card.id);
			out.push(card);
		}
	}
	return changed ? { messages: out, changed: true } : { messages: messages as UiMessage[], changed: false };
}

export function formatPromptWithSkills(rawPrompt: string, skills: readonly DiscoveredSkill[]): string {
	if (!skills || skills.length === 0) return rawPrompt;

	const skillSnippets: string[] = [];
	for (const sk of skills) {
		const body = readSkillInstruction(sk.filePath);
		if (body) {
			const title = sk.name.startsWith("skill:") ? sk.name.slice(6) : sk.name;
			skillSnippets.push(`[Skill: ${title}]\n${body}`);
		}
	}

	if (skillSnippets.length === 0) return rawPrompt;

	return `${skillSnippets.join("\n\n")}\n\n[User Prompt]\n${rawPrompt}`;
}
