/**
 * 前后端同构的附件 UI 卡片构造与模型显示名归一化纯模块（零 Node API / 零 DOM 依赖）
 *
 * 服务端 `createAttachmentUiMessages` 与前端首帧乐观回显 `buildEchoMessages` 共用同一份构造逻辑，
 * 从源头杜绝首帧渲染结构与服务端落账结构不一致导致的跳动、展开/折叠闪烁或字段缺失。
 */

export interface AttachmentUiQuote {
	text: string;
	messageId?: string;
	role?: string;
	source?: string;
	author?: string;
}

export interface AttachmentUiInput {
	path?: string;
	name?: string;
	mode?: string;
	imageData?: string;
	mimeType?: string;
	size?: number;
	uploadPath?: string;
	lines?: { start: number; end: number };
	quote?: unknown;
}

export interface AttachmentUiMessage {
	id: string;
	role: "custom";
	customType: "file";
	timestamp: number;
	content: Array<{ type: "text"; text: string } | { type: "image"; dataUrl: string }>;
	details: Record<string, unknown>;
}

export interface BuildAttachmentUiOptions {
	id: string;
	timestamp: number;
	/** 可选：读取规范化后的文本引用（前端可传入 readTextQuote 做容错校验） */
	readQuote?: (raw: unknown) => AttachmentUiQuote | null;
	/** 可选：计算 base64 原始字节数（服务端可传入 Buffer.byteLength，前端默认按 base64 长度估算） */
	estimateBase64Bytes?: (rawBase64: string) => number;
	/** 可选：服务端解析 uploadPath 文件大小 */
	resolveUploadSize?: (uploadPath: string) => number | undefined;
	/** 可选：服务端解析本地路径是否目录与文件大小 */
	resolvePathMeta?: (filePath: string) => { isDir: boolean; size?: number };
	/** 可选：服务端生成 canvas 不可用占位文本 */
	formatCanvasText?: (att: AttachmentUiInput) => string;
}

function defaultBaseName(p: string): string {
	const parts = p.split(/[\\/]/);
	return parts[parts.length - 1] || p;
}

function defaultEstimateBase64Bytes(raw: string): number {
	return Math.floor((raw.length * 3) / 4);
}

function defaultReadQuote(raw: unknown): AttachmentUiQuote | null {
	if (!raw || typeof raw !== "object") return null;
	const q = raw as Record<string, unknown>;
	if (typeof q.text !== "string") return null;
	return { ...q, text: q.text };
}

/**
 * 将单条 PromptAttachment 构造为标准折叠展示卡片（`role: "custom", customType: "file"`）。
 * 无法构造有效卡片时返回 null。
 */
export function buildAttachmentUiMessage(
	att: AttachmentUiInput,
	opts: BuildAttachmentUiOptions,
): AttachmentUiMessage | null {
	const { id, timestamp } = opts;

	if (att.imageData) {
		const dataUrl = att.imageData.startsWith("data:")
			? att.imageData
			: `data:${att.mimeType || "image/png"};base64,${att.imageData}`;
		const raw = att.imageData.replace(/^data:[^;,]+;base64,/, "");
		const size =
			typeof att.size === "number" ? att.size : (opts.estimateBase64Bytes ?? defaultEstimateBase64Bytes)(raw);
		return {
			id,
			role: "custom",
			customType: "file",
			timestamp,
			content: [{ type: "image", dataUrl }],
			details: {
				name: att.name || "image.png",
				// 内联图片必须标记为 image，否则前端会走「仅引用」卡片逻辑而隐藏图片且无法点击预览
				mode: "image",
				size,
			},
		};
	}

	if (att.mode === "quote") {
		const quote = (opts.readQuote ?? defaultReadQuote)(att.quote);
		if (!quote) return null;
		return {
			id,
			role: "custom",
			customType: "file",
			timestamp,
			content: [{ type: "text", text: quote.text }],
			details: {
				mode: "quote",
				quote,
			},
		};
	}

	if (att.mode === "page") {
		const url = att.path || "";
		return {
			id,
			role: "custom",
			customType: "file",
			timestamp,
			content: [{ type: "text", text: `<browser-page url="${url}" title="${att.name || url}" />` }],
			details: {
				name: att.name || url,
				path: url,
				mode: "page",
			},
		};
	}

	if (att.uploadPath) {
		const size = typeof att.size === "number" ? att.size : opts.resolveUploadSize?.(att.uploadPath);
		return {
			id,
			role: "custom",
			customType: "file",
			timestamp,
			content: [{ type: "text", text: `<file path="${att.uploadPath}" />` }],
			details: {
				name: att.name || defaultBaseName(att.uploadPath),
				path: att.uploadPath,
				mode: "reference",
				isDir: false,
				...(size !== undefined ? { size } : {}),
			},
		};
	}

	if (att.mode === "canvas") {
		const title = att.name || att.path || "canvas";
		const text = opts.formatCanvasText
			? opts.formatCanvasText(att)
			: `<canvas path="${att.path || ""}" title="${title}" />`;
		return {
			id,
			role: "custom",
			customType: "file",
			timestamp,
			content: [{ type: "text", text }],
			details: {
				mode: "canvas",
				path: att.path,
				name: title,
				title,
			},
		};
	}

	if (att.path || att.name) {
		const filePath = att.path || att.name || "file";
		const isLines = att.mode === "lines" && Boolean(att.lines);
		const meta = att.path && opts.resolvePathMeta ? opts.resolvePathMeta(att.path) : { isDir: false, size: att.size };
		const isDir = meta.isDir;
		const size = meta.size ?? (typeof att.size === "number" ? att.size : undefined);
		const text = isLines
			? `<file path="${filePath}" lines="${att.lines!.start}-${att.lines!.end}" />`
			: isDir
				? `<folder path="${filePath}" />`
				: `<file path="${filePath}" />`;
		return {
			id,
			role: "custom",
			customType: "file",
			timestamp,
			content: [{ type: "text", text }],
			details: {
				name: att.name || defaultBaseName(filePath),
				...(att.path ? { path: att.path } : {}),
				mode: isLines ? "lines" : att.mode && att.mode !== "reference" ? att.mode : "reference",
				isDir,
				...(isDir ? { type: "folder" as const } : {}),
				...(size !== undefined ? { size } : {}),
				...(isLines ? { startLine: att.lines!.start, endLine: att.lines!.end } : {}),
			},
		};
	}

	return null;
}
