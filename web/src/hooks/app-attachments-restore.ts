import { appResourceUrl } from "../base-url";
import { randomUuid } from "../uuid";
import type { PendingAttachment } from "./useAppHostBridges";
import type { PromptAttachment } from "../types";
import type { RefObject } from "react";

export interface RestoreQueuedAttachmentsContext {
	/** 当前附件归属会话的实时引用：异步拉图完成后按发起会话写回，防止切会话串台。 */
	currentAttachSessionIdRef: RefObject<string>;
	appendAttachmentForSession: (originSessionId: string | undefined, items: PendingAttachment[]) => void;
}

/**
 * 队列撤回恢复：把持久化的 PromptAttachment 列表还原为待发送附件。
 * 纯结构抽离，保持与拆分前完全一致的分支顺序与异步补图语义。
 */
export function restoreQueuedAttachmentsFromQueue(
	queuedAtts: PromptAttachment[] | undefined,
	{ currentAttachSessionIdRef, appendAttachmentForSession }: RestoreQueuedAttachmentsContext,
): PendingAttachment[] {
	if (!Array.isArray(queuedAtts) || queuedAtts.length === 0) return [];
	const out: PendingAttachment[] = [];
	for (const att of queuedAtts) {
		if (!att) continue;
		const anyAtt = att as PromptAttachment & { imageUrl?: string; uploadPath?: string };
		if (att.mode === "quote" && att.quote) {
			out.push({ path: "", name: "", mode: "quote", quote: att.quote, key: randomUuid() });
			continue;
		}
		if (att.imageData) {
			out.push({
				path: att.path || "",
				name: att.name || "image.png",
				imageData: att.imageData,
				mimeType: att.mimeType,
				size: att.size,
				key: randomUuid(),
			});
			continue;
		}
		if (att.fileData) {
			out.push({
				path: att.path || "",
				name: att.name || "file",
				fileData: att.fileData,
				mimeType: att.mimeType,
				size: att.size,
				key: randomUuid(),
			});
			continue;
		}
		const fetchableImageUrl = anyAtt.imageUrl;
		if (fetchableImageUrl) {
			// 异步拉取落盘图片转回 base64 缩略图，避免队列撤回后丢图；绑定发起时会话防止切会话串台
			const originSessionId = currentAttachSessionIdRef.current;
			const key = randomUuid();
			const imgName = att.name || "image.png";
			const imgMime = att.mimeType;
			void fetch(appResourceUrl(fetchableImageUrl))
				.then((res) => (res.ok ? res.blob() : null))
				.then((blob) => {
					if (!blob) return;
					const reader = new FileReader();
					reader.onload = () => {
						const dataUrl = String(reader.result || "");
						const idx = dataUrl.indexOf(",");
						if (idx < 0) return;
						appendAttachmentForSession(originSessionId, [
							{
								path: "",
								name: imgName,
								imageData: dataUrl.slice(idx + 1),
								mimeType: blob.type || imgMime,
								size: blob.size,
								key,
							},
						]);
					};
					reader.readAsDataURL(blob);
				})
				.catch(() => {});
			continue;
		}
		if (att.mode === "terminal" && att.terminalId) {
			out.push({
				path: att.path || "",
				name: att.name || att.terminalId,
				mode: "terminal",
				terminalId: att.terminalId,
				key: (att as PromptAttachment & { key?: string }).key || randomUuid(),
			});
			continue;
		}
		if (att.mode === "conversation" && (att.conversationId || att.sessionPath)) {
			out.push({
				path: att.path || "",
				name: att.name || att.conversationId || att.sessionPath || "",
				mode: "conversation",
				...(att.conversationId ? { conversationId: att.conversationId } : {}),
				...(att.sessionPath ? { sessionPath: att.sessionPath } : {}),
				key: (att as PromptAttachment & { key?: string }).key || randomUuid(),
			});
			continue;
		}
		if (anyAtt.uploadPath && !att.path) {
			out.push({
				path: "",
				uploadPath: anyAtt.uploadPath,
				name: att.name || anyAtt.uploadPath.split(/[\\/]/).pop() || "file",
				size: att.size,
				mimeType: att.mimeType,
				key: randomUuid(),
			});
			continue;
		}
		if (att.path) {
			out.push({
				path: att.path,
				name: att.name || att.path.split("/").pop() || "file",
				mode: att.mode,
				lines: att.lines,
				terminalId: att.terminalId,
				conversationId: att.conversationId,
				sessionPath: att.sessionPath,
				key: randomUuid(),
			});
		}
	}
	return out;
}
