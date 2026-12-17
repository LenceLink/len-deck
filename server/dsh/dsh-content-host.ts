/**
 * DSH 内容块 / 乐观消息 / 会话目录清理辅助。
 *
 * 从 dsh-agent-service.ts 抽出的大段自包含逻辑，保持主文件行数在架构基线下。
 */
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatUnavailableCanvasReference } from "../domains/attachments.js";
import { workspacePath } from "../files-service.js";
import { pick } from "../i18n.js";
import type { PromptAttachment, ServerMessage, UiMessage } from "../protocol.js";
import { previewKind } from "../text-sniff.js";
import { formatTextQuote, readTextQuote } from "../text-quote.js";
import { resolveClientUploadPath, saveUpload } from "../uploads.js";

export interface DshContentHost {
	clientId: string;
	cwd: string;
	dataDir: string;
	stateStore: { getSettingsSnapshot(clientId: string): { chatUploadMaxMb?: number } };
	runtime: {
		attachmentSave(
			mediaType: string,
			base64: string,
			name?: string,
		): Promise<{ ref?: { attachmentId?: string; mediaType?: string } }>;
	};
	emit(msg: ServerMessage): void;
	getLang(): Parameters<typeof pick>[0];
}

export function splitImageDataUrl(data: string): { mediaType: string; base64: string } {
	const m = /^data:([^;,]+);base64,([\s\S]*)$/u.exec(data);
	if (m && m[2]) return { mediaType: m[1] ?? "image/png", base64: m[2] };
	return { mediaType: "image/png", base64: data };
}

/** 把用户文本与附件（引用/画布/图片/上传文件/文件引用）组装成 DSH contentBlocks。 */
export async function buildDshContentBlocks(
	host: DshContentHost,
	text: string,
	attachments?: PromptAttachment[],
): Promise<Record<string, unknown>[]> {
	const blocks: Record<string, unknown>[] = [{ type: "text", text }];
	const lang = host.getLang();
	if (!Array.isArray(attachments)) return blocks;
	for (const a of attachments) {
		if (a.mode === "quote") {
			const quote = readTextQuote(a.quote);
			if (quote) blocks.push({ type: "text", text: formatTextQuote(quote) });
			else
				host.emit({
					type: "notice",
					level: "warning",
					text: "引用内容无效，请重新选择文字",
					textEn: "Select the text again to add a quote.",
				});
			continue;
		}
		if (a.mode === "canvas") {
			blocks.push({ type: "text", text: formatUnavailableCanvasReference(a) });
			continue;
		}
		const resolved = a.path ? workspacePath(host.cwd, a.path) : null;
		if (a.imageData) {
			try {
				const { mediaType, base64 } = splitImageDataUrl(a.imageData);
				const saved = await host.runtime.attachmentSave(mediaType, base64, a.name);
				blocks.push({ type: "image", attachment: saved.ref });
			} catch (err) {
				blocks.push({
					type: "text",
					text: pick(
						lang,
						`\n[图片附件: ${a.name ?? "image"}（保存失败 ${(err as Error).message}）]`,
						`\n[Image attachment: ${a.name ?? "image"} (save failed: ${(err as Error).message})]`,
						"dsh.attach.image.save.failed",
						{ 'a.name ?? "image"': a.name ?? "image", "(err as Error).message": (err as Error).message },
					),
				});
			}
		} else if (a.fileData) {
			try {
				const maxBytes = (host.stateStore.getSettingsSnapshot(host.clientId).chatUploadMaxMb ?? 20) * 1024 * 1024;
				if (a.fileData.length > Math.ceil(maxBytes / 3) * 4)
					throw new Error(`File too large (max ${maxBytes / 1024 / 1024} MB)`);
				const buffer = Buffer.from(a.fileData, "base64");
				if (buffer.length > maxBytes) throw new Error(`File too large (max ${maxBytes / 1024 / 1024} MB)`);
				const saved = saveUpload(host.clientId, a.name ?? "upload", buffer, host.dataDir);
				blocks.push({
					type: "text",
					text: pick(lang, `\n[上传文件: ${saved.abs}]`, `\n[Uploaded file: ${saved.abs}]`, "dsh.attach.upload.saved", {
						"saved.abs": saved.abs,
					}),
				});
			} catch (err) {
				blocks.push({
					type: "text",
					text: pick(
						lang,
						`\n[上传文件: ${a.name ?? "upload"}（落盘失败 ${(err as Error).message}）]`,
						`\n[Uploaded file: ${a.name ?? "upload"} (failed to save: ${(err as Error).message})]`,
						"dsh.attach.upload.save.failed",
						{ 'a.name ?? "upload"': a.name ?? "upload", "(err as Error).message": (err as Error).message },
					),
				});
			}
		} else if (a.uploadPath) {
			const maxChatBytes = (host.stateStore.getSettingsSnapshot(host.clientId).chatUploadMaxMb ?? 20) * 1024 * 1024;
			const checked = resolveClientUploadPath(host.clientId, a.uploadPath, host.dataDir, maxChatBytes);
			if (checked.ok) {
				blocks.push({
					type: "text",
					text: pick(
						lang,
						`\n[上传文件: ${checked.abs}]`,
						`\n[Uploaded file: ${checked.abs}]`,
						"dsh.attach.upload.saved",
						{ "saved.abs": checked.abs },
					),
				});
			} else {
				host.emit({
					type: "notice",
					level: "warning",
					text:
						checked.reason === "too_large"
							? `附件过大已跳过：${a.name ?? a.uploadPath}`
							: `无法恢复已上传文件（已失效或路径不可访问）：${a.name ?? a.uploadPath}`,
					textEn:
						checked.reason === "too_large"
							? `Attachment too large, skipped: ${a.name ?? a.uploadPath}`
							: `Cannot restore uploaded file (missing or inaccessible): ${a.name ?? a.uploadPath}`,
				});
			}
		} else if (resolved) {
			const refText =
				pick(lang, `\n[文件引用: ${resolved.rel}]`, `\n[File reference: ${resolved.rel}]`, "dsh.attach.file.ref", {
					"resolved.rel": resolved.rel,
				}) +
				(a.mode === "lines" && a.lines
					? pick(lang, `（第 ${a.lines.start}-${a.lines.end} 行）`, ` (lines ${a.lines.start}-${a.lines.end})`)
					: "");
			let isImage = false;
			try {
				const st = statSync(resolved.abs);
				isImage = st.isFile() && st.size > 0 && st.size <= 512 * 1024 && previewKind(resolved.abs) === "image";
			} catch {}
			if (isImage) {
				try {
					const buf = readFileSync(resolved.abs);
					const ext = (resolved.rel.match(/\.([a-z0-9]+)$/iu)?.[1] ?? "png").toLowerCase();
					const mediaType =
						ext === "jpg" || ext === "jpeg"
							? "image/jpeg"
							: ext === "webp"
								? "image/webp"
								: ext === "gif"
									? "image/gif"
									: "image/png";
					const saved = await host.runtime.attachmentSave(mediaType, buf.toString("base64"), resolved.rel);
					blocks.push({ type: "image", attachment: saved.ref });
				} catch {
					blocks.push({
						type: "text",
						text: pick(
							lang,
							`\n[图片附件: ${resolved.rel}]`,
							`\n[Image attachment: ${resolved.rel}]`,
							"dsh.attach.image.ref",
							{ "resolved.rel": resolved.rel },
						),
					});
				}
			} else {
				blocks.push({ type: "text", text: refText });
			}
		} else if (a.name) {
			blocks.push({
				type: "text",
				text: pick(lang, `\n[附件: ${a.name}]`, `\n[Attachment: ${a.name}]`, "dsh.attach.generic", { name: a.name }),
			});
		}
	}
	return blocks;
}

export function createDshOptimisticUserMessage(
	conv: { deltaSeq: number },
	text: string,
	attachments?: PromptAttachment[],
	clientTurnId?: string,
): UiMessage {
	const seq = conv.deltaSeq ?? 0;
	conv.deltaSeq = seq + 1;
	return {
		id: `u-pending-${Date.now()}-${seq}`,
		role: "user",
		content: [
			{ type: "text", text },
			...(Array.isArray(attachments)
				? attachments.filter((a) => a.imageData).map((a) => ({ type: "image" as const, dataUrl: a.imageData! }))
				: []),
		],
		...(clientTurnId ? { clientTurnId } : {}),
		timestamp: Date.now(),
		details: {
			quotes: (attachments ?? [])
				.filter((a) => a.mode === "quote")
				.map((a) => readTextQuote(a.quote))
				.filter((q) => q !== null),
		},
	};
}

export function removeDshOptimisticMessage(
	conv: { messages: UiMessage[]; messageIds: Set<string> },
	optimisticId?: string,
): void {
	if (!optimisticId) return;
	const optIdx = conv.messages.findIndex((m) => m.id === optimisticId);
	if (optIdx !== -1) {
		conv.messages.splice(optIdx, 1);
		conv.messageIds.delete(optimisticId);
	}
}

/** 清理超过保留期的 DSH 会话目录（有活跃子项则剪枝保留），返回删除数量。 */
export async function cleanupExpiredDshSessionDirs(sessionRoot: string, retentionMs: number): Promise<number> {
	const cutoff = Date.now() - retentionMs;
	const dirLastModified = (dir: string, cutoffMs: number): number => {
		let max = 0;
		try {
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				const p = join(dir, e.name);
				try {
					if (e.isDirectory()) {
						const subMax = dirLastModified(p, cutoffMs);
						if (subMax >= cutoffMs) return subMax;
						max = Math.max(max, subMax);
					} else {
						const m = statSync(p).mtimeMs;
						if (m >= cutoffMs) return m;
						max = Math.max(max, m);
					}
				} catch {}
			}
		} catch {}
		return max;
	};
	let removed = 0;
	const scan = (dir: string): void => {
		let entries: { name: string; isDirectory: () => boolean }[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = join(dir, e.name);
			if (!e.isDirectory()) continue;
			const lastMod = dirLastModified(p, cutoff);
			if (lastMod === 0) continue;
			if (lastMod < cutoff) {
				rmSync(p, { recursive: true, force: true });
				removed++;
			} else {
				scan(p);
			}
		}
	};
	scan(sessionRoot);
	return removed;
}
