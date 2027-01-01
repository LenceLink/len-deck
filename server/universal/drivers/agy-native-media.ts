/**
 * Antigravity (agy) 原生驱动多模态附件分流子模块：
 * - 维护图片 MIME 推断表、大小阈值常量与 base64 解包纯逻辑；
 * - 实现附件两层分流（图片内联 inlineData / 非图片与兜底统一走文本路径引用，交由模型通过 read_file 按需读取）；
 * - 不走 media.uri，避免 agy server 移走 uploads 原文件及对 video/* 触发同步 video_summarization 阻塞与额外 token 消耗；
 * - 所有读盘均走异步 fs/promises，严禁引入同步 I/O 或同步子进程。
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type { PromptAttachment } from "../../protocol.js";
import { describeCliAttachment } from "../../domains/attachments.js";
import type { AgyMediaPayload } from "../agy/agy-connect-client.js";

/** 图片原生内联大小上限（与原生 TUI 的 maxSizeForMIME 对齐） */
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const STANDARD_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** 常见图片扩展名 → MIME 推断表（仅用于附件缺少 mimeType 时判定是否可走图片内联） */
const AGY_IMAGE_MIME_BY_EXT: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	avif: "image/avif",
	bmp: "image/bmp",
	heic: "image/heic",
	heif: "image/heif",
	tif: "image/tiff",
	tiff: "image/tiff",
};

/** 附件分流所需的最小模型能力视图 */
export interface AgyAttachmentModelCaps {
	supportsImages?: boolean;
	supportedMimeTypes?: Record<string, boolean>;
	known: boolean;
}

export function inferMimeFromNameOrPath(name?: string, filePath?: string): string {
	for (const candidate of [name, filePath]) {
		if (!candidate) continue;
		const clean = candidate.split(/[?#]/)[0];
		const dot = clean.lastIndexOf(".");
		if (dot < 0) continue;
		const ext = clean.slice(dot + 1).toLowerCase();
		const mime = AGY_IMAGE_MIME_BY_EXT[ext];
		if (mime) return mime;
	}
	return "";
}

/** 提取 base64 负载（兼容带参数如 ;charset=utf-8 的 data URL 前缀与空白字符） */
export function extractBase64Payload(raw: string | undefined): string {
	if (!raw) return "";
	const trimmed = raw.trim();
	const match = /^data:[^,]+;base64,([\s\S]+)$/i.exec(trimmed);
	return (match ? match[1] : trimmed).replace(/\s+/g, "");
}

/** 判定模型是否支持该图片 MIME 内联 */
export function modelSupportsImageInline(mime: string, caps: AgyAttachmentModelCaps): boolean {
	if (caps.supportedMimeTypes && typeof caps.supportedMimeTypes[mime] === "boolean") {
		return caps.supportedMimeTypes[mime] === true;
	}
	if (caps.supportsImages === false) return false;
	return STANDARD_IMAGE_MIMES.has(mime);
}

/**
 * 多模态两层分流（异步读盘，严禁同步 I/O）：
 * 1) 图片（排除 image/svg+xml）且模型支持、≤10 MiB → media.inlineData；
 * 2) 所有非图片文件（视频/音频/PDF/Office/代码/纯文本等）、超限图片、模型不支持或读盘失败 → 返回 null 交由文本路径引用，绝不静默丢弃。
 */
export async function prepareSingleAttachmentMedia(params: {
	/** 当前会话工作目录，用于解析附件相对路径 */
	cwd: string;
	att: PromptAttachment;
	getCaps: () => Promise<AgyAttachmentModelCaps>;
}): Promise<AgyMediaPayload | null> {
	const { cwd, att, getCaps } = params;
	// 引用类附件（quote/canvas/terminal/page/conversation/lines）始终走文本引用
	if (
		att.mode === "quote" ||
		att.mode === "canvas" ||
		att.mode === "terminal" ||
		att.mode === "page" ||
		att.mode === "conversation" ||
		att.mode === "lines"
	) {
		return null;
	}
	const rawLocalPath = att.uploadPath || att.path || "";
	const isLocalFile = Boolean(rawLocalPath && !/^[a-z][a-z0-9+.-]*:\/\//i.test(rawLocalPath));
	// 相对路径按当前会话工作目录 cwd 解析，避免依赖宿主 process.cwd()
	const localPath = isLocalFile ? (isAbsolute(rawLocalPath) ? rawLocalPath : resolvePath(cwd, rawLocalPath)) : "";
	const rawMime = (att.mimeType || inferMimeFromNameOrPath(att.name, localPath) || "").toLowerCase();
	const mime = rawMime.split(";")[0].trim();

	// 仅位图图片走原生 media.inlineData；SVG 与所有非图片文件统一走文本路径引用
	if (!mime || !mime.startsWith("image/") || mime === "image/svg+xml") {
		return null;
	}

	const caps = await getCaps();
	if (!modelSupportsImageInline(mime, caps)) return null;
	if (att.imageData) {
		const base64 = extractBase64Payload(att.imageData);
		if (!base64) return null;
		const bytes = Math.floor((base64.length * 3) / 4);
		if (bytes <= 0 || bytes > MAX_INLINE_IMAGE_BYTES) return null;
		return { mimeType: mime, inlineData: base64 };
	}
	if (!isLocalFile) return null;
	try {
		const st = await stat(localPath);
		if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) return null;
		const buf = await readFile(localPath);
		if (buf.byteLength <= 0 || buf.byteLength > MAX_INLINE_IMAGE_BYTES) return null;
		return { mimeType: mime, inlineData: buf.toString("base64") };
	} catch {
		return null;
	}
}

/** 组装本轮文本与原生 media（图片走 inlineData，其余附件统一走文本路径引用；已内联图片不重复拼接文本引用） */
export async function preparePromptAndMedia(params: {
	/** 当前会话工作目录，用于解析附件相对路径 */
	cwd: string;
	prompt: string;
	attachments?: PromptAttachment[];
	resolveCaps: () => Promise<AgyAttachmentModelCaps>;
}): Promise<{ text: string; media: AgyMediaPayload[] }> {
	const { cwd, prompt, attachments, resolveCaps } = params;
	const list = Array.isArray(attachments) ? attachments : [];
	if (list.length === 0) return { text: prompt, media: [] };
	let capsCache: AgyAttachmentModelCaps | null = null;
	const getCaps = async () => {
		if (!capsCache) capsCache = await resolveCaps();
		return capsCache;
	};
	const media: AgyMediaPayload[] = [];
	const notes: string[] = [];
	for (const att of list) {
		const prepared = await prepareSingleAttachmentMedia({
			cwd,
			att,
			getCaps,
		});
		if (prepared) {
			media.push(prepared);
			continue;
		}
		const described = describeCliAttachment(att);
		if (described) notes.push(described);
		else if (att.imageData) notes.push(`Attached image: ${JSON.stringify(att.name || "image")}.`);
		else if (att.fileData || att.name) {
			notes.push(`Attached file: ${JSON.stringify(att.name || "attachment")}.`);
		}
	}
	let text = prompt;
	if (notes.length > 0) {
		text = prompt ? `${prompt}\n\n[Attachments]\n${notes.join("\n")}` : `[Attachments]\n${notes.join("\n")}`;
	}
	if (!text.trim() && media.length > 0) {
		text = media.every((item) => item.mimeType.startsWith("image/")) ? "[图片]" : "[附件]";
	}
	return { text, media };
}
