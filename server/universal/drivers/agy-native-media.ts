/**
 * Antigravity (agy) 原生驱动多模态附件分流子模块：
 * - 维护 MIME 推断表、大小阈值常量与 base64 解包纯逻辑；
 * - 实现附件三层分流（图片内联 / 富媒体 uri 或小体积 inlineData / 文本引用兜底）；
 * - 所有读盘均走异步 fs/promises，严禁引入同步 I/O 或同步子进程。
 */
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import type { PromptAttachment } from "../../protocol.js";
import { describeCliAttachment } from "../../domains/attachments.js";
import type { AgyMediaPayload } from "../agy-connect-client.js";

/** 多模态原生分流阈值（与原生 TUI 的 maxSizeForMIME 对齐） */
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_DOC_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_MEMORY_INLINE_MEDIA_BYTES = 4 * 1024 * 1024;
const STANDARD_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const CODE_OR_TEXT_MIMES = new Set([
	"application/json",
	"application/xml",
	"application/javascript",
	"application/x-javascript",
	"application/typescript",
	"application/x-typescript",
	"application/x-yaml",
	"application/yaml",
	"application/toml",
	"application/x-sh",
	"application/sql",
	"application/graphql",
	"application/csv",
]);

/** 常见扩展名 → MIME 推断表（仅用于附件缺少 mimeType 时判定分流层级） */
const AGY_MIME_BY_EXT: Record<string, string> = {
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
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	avi: "video/x-msvideo",
	mkv: "video/x-matroska",
	mpeg: "video/mpeg",
	mpg: "video/mpeg",
	flv: "video/x-flv",
	wmv: "video/x-ms-wmv",
	"3gp": "video/3gpp",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	opus: "audio/opus",
	flac: "audio/flac",
	pdf: "application/pdf",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	ppt: "application/vnd.ms-powerpoint",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	odt: "application/vnd.oasis.opendocument.text",
	ods: "application/vnd.oasis.opendocument.spreadsheet",
	odp: "application/vnd.oasis.opendocument.presentation",
	rtf: "application/rtf",
	txt: "text/plain",
	md: "text/markdown",
	json: "application/json",
	xml: "application/xml",
	yaml: "application/x-yaml",
	yml: "application/x-yaml",
	toml: "application/toml",
	js: "application/javascript",
	mjs: "application/javascript",
	cjs: "application/javascript",
	ts: "application/typescript",
	tsx: "application/typescript",
	jsx: "application/javascript",
	py: "text/plain",
	go: "text/plain",
	rs: "text/plain",
	java: "text/plain",
	c: "text/plain",
	cpp: "text/plain",
	h: "text/plain",
	css: "text/plain",
	html: "text/plain",
	htm: "text/plain",
	sh: "application/x-sh",
	sql: "application/sql",
	csv: "application/csv",
	ipynb: "application/json",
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
		const mime = AGY_MIME_BY_EXT[ext];
		if (mime) return mime;
	}
	return "";
}

/** 判断是否为代码/纯文本类 MIME（一律不塞 media，走文本路径引用） */
export function isCodeOrPlainTextMime(mime: string): boolean {
	const m = (mime || "").toLowerCase();
	if (!m) return false;
	if (m === "image/svg+xml") return true;
	if (m.startsWith("text/")) return true;
	return CODE_OR_TEXT_MIMES.has(m) || /\+(?:json|xml)$/i.test(m);
}

/** 判断是否 Office 文档类 MIME */
export function isOfficeDocumentMime(mime: string): boolean {
	const m = mime.toLowerCase();
	return (
		m.startsWith("application/vnd.openxmlformats-officedocument.") ||
		m.startsWith("application/vnd.oasis.opendocument.") ||
		m === "application/msword" ||
		m === "application/vnd.ms-excel" ||
		m === "application/vnd.ms-powerpoint" ||
		m === "application/rtf"
	);
}

/** 富媒体（第 2 层）大小上限：视频 50 MiB，其余音频/PDF/Office 20 MiB；未归类返回 undefined */
export function richMediaSizeLimitForMime(mime: string): number | undefined {
	const m = mime.toLowerCase();
	if (m.startsWith("video/")) return MAX_VIDEO_MEDIA_BYTES;
	if (m.startsWith("audio/")) return MAX_DOC_MEDIA_BYTES;
	if (m === "application/pdf") return MAX_DOC_MEDIA_BYTES;
	if (isOfficeDocumentMime(m)) return MAX_DOC_MEDIA_BYTES;
	return undefined;
}

/** 提取 base64 负载（兼容带参数如 ;charset=utf-8 的 data URL 前缀与空白字符） */
export function extractBase64Payload(raw: string | undefined): string {
	if (!raw) return "";
	const trimmed = raw.trim();
	const match = /^data:[^,]+;base64,([\s\S]+)$/i.exec(trimmed);
	return (match ? match[1] : trimmed).replace(/\s+/g, "");
}

/** 第 1 层判定：模型是否支持该图片 MIME 内联 */
export function modelSupportsImageInline(mime: string, caps: AgyAttachmentModelCaps): boolean {
	if (caps.supportedMimeTypes && typeof caps.supportedMimeTypes[mime] === "boolean") {
		return caps.supportedMimeTypes[mime] === true;
	}
	if (caps.supportsImages === false) return false;
	return STANDARD_IMAGE_MIMES.has(mime);
}

/**
 * 为传给 agy server 的富媒体创建临时副本，避免 agy server 将原始 uploads 文件移走导致原路径 ENOENT。
 * 返回副本绝对路径；调用方必须在 SendUserCascadeMessage 结束后调用 cleanupStagedMedia。
 */
async function stageRichMediaCopy(localPath: string): Promise<string> {
	const stagingDir = await mkdtemp(join(tmpdir(), "lendeck-agy-media-"));
	const stagedPath = join(stagingDir, basename(localPath));
	try {
		await copyFile(localPath, stagedPath);
		return stagedPath;
	} catch (err) {
		await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
}

/** 清理 stageRichMediaCopy 创建的临时目录（兼容 agy server 移走或复制两种行为） */
export async function cleanupStagedMedia(stagedPaths: string[]): Promise<void> {
	if (stagedPaths.length === 0) return;
	const dirs = new Set(stagedPaths.map((p) => dirname(p)));
	await Promise.all([...dirs].map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
}

/**
 * 多模态三层分流（异步读盘，严禁同步 I/O）：
 * 1) 图片且模型支持、≤10 MiB → media.inlineData；
 * 2) 视频/音频/PDF/Office 且模型显式支持、大小达标 → 复制临时副本后走 media.uri（无本地路径的小体积内存内容走 inlineData）；
 * 3) 代码/纯文本、超限、模型不支持或读盘失败 → 返回 null 交由文本路径引用，绝不静默丢弃。
 */
export async function prepareSingleAttachmentMedia(params: {
	/** 当前会话工作目录，用于解析附件相对路径 */
	cwd: string;
	att: PromptAttachment;
	getCaps: () => Promise<AgyAttachmentModelCaps>;
	/** 记录已创建的富媒体临时副本路径，供调用方在发送结束后统一清理 */
	onStagedPath?: (stagedPath: string) => void;
}): Promise<AgyMediaPayload | null> {
	const { cwd, att, getCaps, onStagedPath } = params;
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
	if (!mime || isCodeOrPlainTextMime(mime)) return null;

	// 第 1 层：图片内联（≤ 10 MiB，拒绝空文件）
	if (mime.startsWith("image/")) {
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

	// 第 2 层：视频/音频/PDF/Office 富媒体（需模型显式声明支持该 MIME，拒绝空文件）
	const caps = await getCaps();
	if (caps.supportedMimeTypes?.[mime] !== true) return null;
	const sizeLimit = richMediaSizeLimitForMime(mime);
	if (sizeLimit === undefined) return null;
	if (isLocalFile) {
		try {
			const st = await stat(localPath);
			if (!st.isFile() || st.size <= 0 || st.size > sizeLimit) return null;
			const stagedPath = await stageRichMediaCopy(localPath);
			onStagedPath?.(stagedPath);
			return { mimeType: mime, uri: pathToFileURL(stagedPath).href };
		} catch {
			return null;
		}
	}
	// 无本地路径时仅允许小体积内存内容走 inlineData（≤ 4 MiB）
	const memoryBase64 = att.imageData
		? extractBase64Payload(att.imageData)
		: att.fileData
			? extractBase64Payload(att.fileData)
			: "";
	if (!memoryBase64) return null;
	const bytes = Math.floor((memoryBase64.length * 3) / 4);
	if (bytes > Math.min(sizeLimit, MAX_MEMORY_INLINE_MEDIA_BYTES)) return null;
	return { mimeType: mime, inlineData: memoryBase64 };
}

/** 组装本轮文本与原生 media（附件三层分流；成功走 media 的附件不再重复拼接文本引用） */
export async function preparePromptAndMedia(params: {
	/** 当前会话工作目录，用于解析附件相对路径 */
	cwd: string;
	prompt: string;
	attachments?: PromptAttachment[];
	resolveCaps: () => Promise<AgyAttachmentModelCaps>;
}): Promise<{ text: string; media: AgyMediaPayload[]; stagedPaths: string[] }> {
	const { cwd, prompt, attachments, resolveCaps } = params;
	const list = Array.isArray(attachments) ? attachments : [];
	if (list.length === 0) return { text: prompt, media: [], stagedPaths: [] };
	let capsCache: AgyAttachmentModelCaps | null = null;
	const getCaps = async () => {
		if (!capsCache) capsCache = await resolveCaps();
		return capsCache;
	};
	const media: AgyMediaPayload[] = [];
	const notes: string[] = [];
	const stagedPaths: string[] = [];
	for (const att of list) {
		const prepared = await prepareSingleAttachmentMedia({
			cwd,
			att,
			getCaps,
			onStagedPath: (stagedPath) => stagedPaths.push(stagedPath),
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
	return { text, media, stagedPaths };
}
