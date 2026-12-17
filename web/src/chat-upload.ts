/**
 * 聊天附件 HTTP 二进制上传单源。
 *
 * 超过阈值的非图片文件不再在前端转 base64 塞进单个 WebSocket prompt 帧
 * （弱网/代理下容易在中途触发 WS 断连丢帧），而是点击发送前经由 `/api/chat-upload`
 * 上传二进制流，拿到服务端落盘的 `uploadPath` 后再走轻量 WS `prompt` 发送。
 */
import { ApiError, apiFetch, readApiFailure } from "./api-client";
import type { ChatInputAttachment } from "./components/chat-input/types";
import type { PromptAttachment } from "./types";

/** 超过 256 KB 的非图片文件走 HTTP 二进制上传，避免撑爆单个 WS 帧。 */
export const CHAT_HTTP_UPLOAD_THRESHOLD_BYTES = 256 * 1024;

/** 单个大文件上传默认超时（毫秒），防止弱网挂起永久锁死发送按钮。 */
export const CHAT_HTTP_UPLOAD_TIMEOUT_MS = 60_000;

export interface UploadedChatFile {
	uploadPath: string;
	name: string;
	size: number;
}

function combineUploadSignal(signal?: AbortSignal, timeoutMs = CHAT_HTTP_UPLOAD_TIMEOUT_MS): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!signal) return timeoutSignal;
	if (typeof AbortSignal.any === "function") {
		return AbortSignal.any([signal, timeoutSignal]);
	}
	return signal;
}

export async function uploadChatFile(
	file: File,
	opts: { clientId: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<UploadedChatFile> {
	const clientId = opts.clientId.trim();
	if (!clientId) {
		throw new ApiError(400, "Missing clientId");
	}
	const name = file.name || "file";
	const url = `/api/chat-upload?clientId=${encodeURIComponent(clientId)}&name=${encodeURIComponent(name)}`;
	const res = await apiFetch(url, {
		method: "POST",
		body: file,
		headers: {
			"Content-Type": "application/octet-stream",
			"X-Chat-Upload": "1",
		},
		signal: combineUploadSignal(opts.signal, opts.timeoutMs),
	});
	if (!res.ok) {
		const failure = await readApiFailure(res);
		throw new ApiError(failure.status, failure.error, failure.code, failure.detail, failure.body);
	}
	const data = (await res.json()) as Partial<UploadedChatFile>;
	if (typeof data.uploadPath !== "string" || !data.uploadPath) {
		throw new ApiError(500, "Server returned invalid uploadPath");
	}
	return {
		uploadPath: data.uploadPath,
		name: typeof data.name === "string" && data.name ? data.name : name,
		size: typeof data.size === "number" ? data.size : file.size,
	};
}

export function hasPendingFileUploads(attachments: readonly ChatInputAttachment[]): boolean {
	return attachments.some((a) => Boolean(a.file && !a.uploadPath));
}

export function mapChatAttachmentToPrompt(a: ChatInputAttachment): PromptAttachment {
	if (a.mode === "quote") return { path: "", mode: "quote" as const, quote: a.quote };
	if (a.imageData) {
		return {
			path: "",
			imageData: a.imageData,
			mimeType: a.mimeType,
			name: a.name,
		};
	}
	if (a.uploadPath) {
		return {
			path: "",
			uploadPath: a.uploadPath,
			mimeType: a.mimeType,
			name: a.name,
			size: a.size,
		};
	}
	if (a.fileData) {
		return {
			path: "",
			fileData: a.fileData,
			mimeType: a.mimeType,
			name: a.name,
			size: a.size,
		};
	}
	if (a.file) {
		throw new Error(`Attachment "${a.name || a.file.name}" must be uploaded before sending`);
	}
	return {
		path: a.path,
		mode: a.mode,
		...(a.lines ? { lines: a.lines } : {}),
		...(a.mode === "page" || a.mode === "canvas" || a.mode === "terminal" ? { name: a.name } : {}),
		...(a.mode === "terminal" && a.terminalId ? { terminalId: a.terminalId } : {}),
		...(a.mode === "conversation"
			? {
					name: a.name,
					...(a.conversationId ? { conversationId: a.conversationId } : {}),
					...(a.sessionPath ? { sessionPath: a.sessionPath } : {}),
				}
			: {}),
	};
}

/**
 * 发送前将待上传的大文件附件通过 HTTP 上传并替换为 `uploadPath` 引用；
 * 小文件及其他附件按原样投影，零额外请求。
 * 支持 `onUploaded` 回调，在多附件逐个上传时即时回写 `uploadPath`，避免部分失败重试时重复上传留孤儿。
 */
export async function preparePromptAttachmentsForSend(
	attachments: readonly ChatInputAttachment[],
	opts: {
		clientId: string;
		signal?: AbortSignal;
		timeoutMs?: number;
		onUploaded?: (index: number, uploaded: UploadedChatFile) => void;
	},
): Promise<PromptAttachment[]> {
	const out: PromptAttachment[] = [];
	for (let i = 0; i < attachments.length; i++) {
		const a = attachments[i]!;
		if (a.file && !a.uploadPath) {
			const uploaded = await uploadChatFile(a.file, opts);
			opts.onUploaded?.(i, uploaded);
			out.push({
				path: "",
				uploadPath: uploaded.uploadPath,
				mimeType: a.mimeType,
				name: uploaded.name || a.name,
				size: uploaded.size ?? a.size,
			});
			continue;
		}
		out.push(mapChatAttachmentToPrompt(a));
	}
	return out;
}
