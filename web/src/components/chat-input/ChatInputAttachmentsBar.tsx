// 输入框附件/图片/文件/引用预览条：从 ChatInput.tsx 抽离的高内聚展示组件。
// 仅负责渲染 attach-row 及其内部 chip，交互通过 props 回调回主组件。
import type { RefObject } from "react";
import { useT } from "../../i18n";
import { appResourceCrossOrigin } from "../../base-url";
import { attachmentKey } from "../../composer-gate";
import { openImageLightbox } from "../../image-lightbox-bridge";
import { openFilePreview } from "../../file-preview-bridge";
import { resolveWorkspaceFileUrl } from "../../workspace-file-url";
import { TextQuoteCard } from "../TextQuoteCard";
import type { ChatInputAttachment } from "./types";

export function ChatInputAttachmentsBar({
	attachments,
	onRemoveAttachment,
	onAnnotateImage,
	rowRef,
}: {
	attachments: ChatInputAttachment[];
	onRemoveAttachment: (path: string) => void;
	onAnnotateImage?: (attachment: ChatInputAttachment, dataUrl: string) => void | Promise<void>;
	rowRef: RefObject<HTMLDivElement | null>;
}) {
	const t = useT();
	return (
		<div className="attach-row" ref={rowRef}>
			{attachments.map((a) => {
				if (a.mode === "quote" && a.quote) {
					return <TextQuoteCard key={a.key} quote={a.quote} onRemove={() => onRemoveAttachment(attachmentKey(a))} />;
				}
				const isImage = Boolean(a.imageData || (a.path && /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(a.path)));
				const isFile = Boolean(
					a.path && !a.isDir && a.mode !== "conversation" && a.mode !== "page" && a.mode !== "canvas",
				);
				const isPreviewable = Boolean(a.imageData || isFile);
				const imgSrc = a.imageData
					? a.imageData.startsWith("data:")
						? a.imageData
						: `data:${a.mimeType ?? "image/png"};base64,${a.imageData}`
					: isImage && a.path
						? resolveWorkspaceFileUrl(a.path)
						: undefined;
				const handlePreview = () => {
					if (imgSrc) {
						openImageLightbox({
							src: imgSrc,
							alt: a.name,
							onSaveAnnotation: onAnnotateImage ? (dataUrl) => onAnnotateImage(a, dataUrl) : undefined,
						});
					} else if (isFile && a.path) {
						openFilePreview({ path: a.path, name: a.name });
					}
				};
				const isLocalFile = Boolean(a.fileData || a.file || a.uploadPath);
				const baseTitle = a.imageData
					? t("attachImage", { name: a.name })
					: isLocalFile
						? t("attachFile", { name: a.name })
						: a.isDir
							? t("folderRef", { path: a.path })
							: a.mode === "page"
								? t("attachPage", { name: a.name })
								: a.mode === "canvas"
									? `${t("canvasTab")} · ${a.name}`
									: a.mode === "terminal"
										? t("attachTerminal", { name: a.name })
										: a.mode === "conversation"
											? t("attachConversation", { name: a.name })
											: a.mode === "reference"
												? t("refOnly", { path: a.path })
												: a.mode === "lines" && a.lines
													? t("attachLines", {
															path: a.path,
															start: a.lines.start,
															end: a.lines.end,
														})
													: t("attachContent", { path: a.path });
				return (
					<span
						key={
							a.key ??
							(a.mode === "conversation"
								? `conv|${a.conversationId ?? ""}|${a.sessionPath ?? ""}`
								: `${a.path}|${a.mode}|${a.lines ? `${a.lines.start}-${a.lines.end}` : ""}`)
						}
						className={`attach-chip ${a.imageData ? "image" : isLocalFile ? "file" : a.mode}${isPreviewable ? " previewable" : ""}`}
						title={baseTitle + (isPreviewable ? ` (${isImage ? t("toolImageZoom") : t("fileOpenPreview")})` : "")}
						onClick={isPreviewable ? handlePreview : undefined}
						role={isPreviewable ? "button" : undefined}
						tabIndex={isPreviewable ? 0 : undefined}
						onKeyDown={
							isPreviewable
								? (e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											handlePreview();
										}
									}
								: undefined
						}
					>
						{imgSrc ? (
							<img crossOrigin={appResourceCrossOrigin(imgSrc)} src={imgSrc} alt={a.name} className="attach-thumb" />
						) : isLocalFile ? (
							"📄"
						) : a.isDir ? (
							"📁"
						) : a.mode === "page" ? (
							"🌐"
						) : a.mode === "canvas" ? (
							"◇"
						) : a.mode === "terminal" ? (
							"🖥"
						) : a.mode === "conversation" ? (
							"💬"
						) : a.mode === "reference" ? (
							"🔗"
						) : (
							"📎"
						)}
						<span className="attach-label attach-name" title={a.name}>
							{a.name}
						</span>
						{a.mode === "lines" && a.lines && (
							<span className="attach-range">
								L{a.lines.start}-{a.lines.end}
							</span>
						)}
						<button
							type="button"
							className="attach-remove"
							title={t("removeAttachment")}
							aria-label={t("removeAttachment")}
							onClick={(e) => {
								e.stopPropagation();
								onRemoveAttachment(attachmentKey(a));
							}}
						>
							×
						</button>
					</span>
				);
			})}
			<span className="attach-hint">{t("attachHint")}</span>
		</div>
	);
}
