import type { PromptAttachment } from "../types";
import type { Translate } from "../i18n";
import type { EditPromptAttachment } from "../question-attachments";

/**
 * 模型错误分类 → 文案 key（issue #978）。分类判据只在 `server/model-error.ts`，
 * 这里只负责挑词；认不出的 kind 一律走 unknown。
 */
export const MODEL_ERROR_KIND_KEYS: Readonly<Record<string, Parameters<Translate>[0]>> = {
	gateway: "modelError.gateway",
	auth: "modelError.auth",
	quota: "modelError.quota",
	model: "modelError.model",
	unknown: "modelError.unknown",
};

type EditAttKind = "image" | "upload" | "file" | "path";
export function editAttKind(att: PromptAttachment): EditAttKind {
	if (att.imageData || (att as EditPromptAttachment).imageUrl) return "image";
	if (att.uploadPath) return "upload";
	if (att.fileData) return "file";
	return "path";
}

export function editAttLabel(att: PromptAttachment, t: Translate): string {
	if (att.mode === "quote" && att.quote) return att.quote.text;
	if (att.imageData || (att as EditPromptAttachment).imageUrl) return t("attachImage", { name: att.name ?? "image" });
	if (att.uploadPath) return t("attachFile", { name: att.name ?? att.uploadPath });
	if (att.fileData) return t("attachFile", { name: att.name ?? "file" });
	const base = att.path.split("/").pop() ?? att.path;
	if (att.mode === "lines" && att.lines)
		return t("attachLines", {
			path: base,
			start: att.lines.start,
			end: att.lines.end,
		});
	if (att.mode === "page") return t("attachPage", { name: att.name ?? att.path });
	if (att.mode === "conversation") return t("attachConversation", { name: att.name ?? att.path });
	if (att.mode === "reference") return t("refOnly", { path: base });
	return t("attachContent", { path: base });
}

export function truncateText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
