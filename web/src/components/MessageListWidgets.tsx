// MessageList 的独立无状态展示子块：排队消息、压缩横幅、懒加载工具簇。
// 仅从 MessageList.tsx 原样搬运，不含滚动判定/状态机逻辑；hooks 调用链留在 MessageList。
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FiCornerUpLeft, FiSend, FiX } from "react-icons/fi";
import type { PromptAttachment, UiState } from "../types";
import { Markdown } from "./Markdown";
import { appResourceUrl } from "../base-url";
import { openImageLightbox } from "../image-lightbox-bridge";
import { openFilePreview } from "../file-preview-bridge";
import { TextQuoteCard } from "./TextQuoteCard";
import { readTextQuote, splitQuotedPrompt, type TextQuote } from "../../../server/text-quote.js";
import { useT } from "../i18n";
import { useAppField } from "../app-globals";
import { useUserMessageFold } from "../hooks/useUserMessageFold";

export function QueuedMessage({
	kind,
	text,
	index,
	id,
	committed,
	attachments,
	onRemoveQueued,
	onRecallQueued,
	onSendQueuedNow,
}: {
	kind: "steer" | "followUp";
	text: string;
	index: number;
	id?: string;
	committed?: boolean;
	attachments?: PromptAttachment[];
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
	onRecallQueued?: (
		kind: "steer" | "followUp",
		text: string,
		index: number,
		id?: string,
		attachments?: PromptAttachment[],
	) => void;
	onSendQueuedNow?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
}) {
	const t = useT();
	const engine = useAppField("engine");
	const parsed = splitQuotedPrompt(text);
	const structuredAtts = Array.isArray(attachments) ? attachments : [];
	// pi 引擎的 steer 没有缓冲延迟，「立即发送」只能重排队首，单条时无任何可见效果；
	// 该按钮只对 universal/agy 的 1.5s 插队缓冲有意义。
	const canSendNow = !committed && Boolean(onSendQueuedNow) && !(kind === "steer" && engine === "pi");
	const sendNowTip = kind === "steer" ? t("queueSendNowTip") : t("queueFollowSendNowTip");
	const canEdit = !committed && (canSendNow || Boolean(onRecallQueued) || Boolean(onRemoveQueued));
	const imageThumbs = structuredAtts
		.map((att, i) => {
			const name = att.name || att.path?.split(/[\\/]/).pop() || `image-${i + 1}`;
			const isImg = Boolean(
				att.imageData ||
				att.mimeType?.startsWith("image/") ||
				/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name || att.path || ""),
			);
			if (!isImg) return null;
			const src = att.uploadPath
				? appResourceUrl(att.uploadPath)
				: att.imageData
					? att.imageData.startsWith("data:")
						? att.imageData
						: `data:${att.mimeType || "image/png"};base64,${att.imageData}`
					: att.path?.startsWith("/")
						? appResourceUrl(att.path)
						: undefined;
			return src ? { key: `qimg-${i}`, src, name } : null;
		})
		.filter((item): item is { key: string; src: string; name: string } => item !== null);
	const nonImageAtts = structuredAtts.filter((att) => {
		if (att.mode === "quote") return false;
		const name = att.name || att.path?.split(/[\\/]/).pop() || "";
		return !(
			att.imageData ||
			att.mimeType?.startsWith("image/") ||
			/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name || att.path || "")
		);
	});
	// 合并来自 text(<quoted-text>) 与结构化 attachments(mode==="quote") 的文字引用并去重，确保 entries 渲染也能展示引用卡
	const displayQuotes: TextQuote[] = [...parsed.quotes];
	const seenQuoteKeys = new Set(displayQuotes.map((q) => `${q.role}:${q.messageId}:${q.text.trim()}`));
	for (const att of structuredAtts) {
		if (att.mode !== "quote") continue;
		const q = readTextQuote(att.quote);
		if (!q) continue;
		const key = `${q.role}:${q.messageId}:${q.text.trim()}`;
		if (seenQuoteKeys.has(key)) continue;
		seenQuoteKeys.add(key);
		displayQuotes.push(q);
	}
	// 正文长消息折叠：与正式消息共用同一判定；引用卡 / 附件 / 图片不参与折叠
	const fold = useUserMessageFold(parsed.text || undefined);
	return (
		<div className="msg msg-user msg-queued" data-role="user">
			<div className="msg-meta">
				<span className="msg-role">{t("role.user")}</span>
				<span className={`queued-tag ${kind === "steer" ? "steer" : "follow"}`}>
					{kind === "steer" ? t("queueSteerTag") : t("queueFollowTag")}
				</span>
				{canEdit && (
					<div className="msg-queued-actions">
						{canSendNow && onSendQueuedNow && (
							<button
								type="button"
								className="msg-queued-send-now"
								title={sendNowTip}
								aria-label={sendNowTip}
								onClick={() => onSendQueuedNow(kind, text, index, id)}
							>
								<FiSend aria-hidden="true" />
							</button>
						)}
						{onRecallQueued && (
							<button
								type="button"
								className="msg-queued-recall"
								title={t("queueRecallTip")}
								aria-label={t("queueRecallTip")}
								onClick={() => onRecallQueued(kind, text, index, id, structuredAtts)}
							>
								<FiCornerUpLeft aria-hidden="true" />
							</button>
						)}
						{onRemoveQueued && (
							<button
								type="button"
								className="msg-queued-remove"
								title={t("queueRemoveTip")}
								aria-label={t("queueRemoveTip")}
								onClick={() => onRemoveQueued(kind, text, index, id)}
							>
								<FiX aria-hidden="true" />
							</button>
						)}
					</div>
				)}
			</div>
			<div className="msg-body">
				<div className="msg-text">
					{displayQuotes.map((quote, i) => (
						<TextQuoteCard key={`quote-${i}`} quote={quote} />
					))}
					{((parsed.attachments && parsed.attachments.length > 0) || nonImageAtts.length > 0) && (
						<div className="queued-attachments">
							{parsed.attachments?.map((att, i) => {
								const hasPath = Boolean(
									att.path && att.type !== "page" && att.type !== "conversation" && att.type !== "canvas",
								);
								const canPreview = Boolean(att.url || hasPath);
								const handleClick = () => {
									if (att.url) {
										openImageLightbox({
											src: att.url.startsWith("/") ? appResourceUrl(att.url) : att.url,
											alt: att.name,
										});
									} else if (hasPath && att.path) {
										openFilePreview({ path: att.path, name: att.name });
									}
								};
								return (
									<span
										key={`att-${i}`}
										className={`queued-att-chip${canPreview ? " previewable" : ""}`}
										title={
											canPreview ? `${att.name} (${att.url ? t("toolImageZoom") : t("fileOpenPreview")})` : att.name
										}
										onClick={canPreview ? handleClick : undefined}
										role={canPreview ? "button" : undefined}
										tabIndex={canPreview ? 0 : undefined}
										onKeyDown={
											canPreview
												? (e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															handleClick();
														}
													}
												: undefined
										}
									>
										<span className="queued-att-icon">
											{att.type === "image" || att.type === "vision-bridge"
												? "🖼️"
												: att.type === "folder"
													? "📁"
													: att.type === "page"
														? "🌐"
														: att.type === "conversation"
															? "💬"
															: "📎"}
										</span>
										<span className="queued-att-name">{att.name}</span>
									</span>
								);
							})}
							{nonImageAtts.map((att, i) => {
								const name = att.name || att.path?.split(/[\\/]/).pop() || `attachment-${i + 1}`;
								const hasPath = Boolean(
									att.path &&
									att.mode !== "page" &&
									att.mode !== "conversation" &&
									att.mode !== "canvas" &&
									att.mode !== "terminal",
								);
								const handleClick = () => {
									if (hasPath && att.path) openFilePreview({ path: att.path, name });
								};
								return (
									<span
										key={`satt-${i}`}
										className={`queued-att-chip${hasPath ? " previewable" : ""}`}
										title={hasPath ? `${name} (${t("fileOpenPreview")})` : name}
										onClick={hasPath ? handleClick : undefined}
										role={hasPath ? "button" : undefined}
										tabIndex={hasPath ? 0 : undefined}
										onKeyDown={
											hasPath
												? (e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															handleClick();
														}
													}
												: undefined
										}
									>
										<span className="queued-att-icon">
											{att.mode === "page"
												? "🌐"
												: att.mode === "conversation"
													? "💬"
													: att.mode === "terminal"
														? "💻"
														: "📎"}
										</span>
										<span className="queued-att-name">{name}</span>
									</span>
								);
							})}
						</div>
					)}
					{imageThumbs.length > 0 && (
						<div className="msg-images" style={{ marginTop: 6, marginBottom: parsed.text ? 6 : 0 }}>
							{imageThumbs.map((img) => (
								<img
									key={img.key}
									src={img.src}
									alt={img.name}
									title={`${img.name} (${t("toolImageZoom")})`}
									className="msg-image-thumb"
									style={{ maxHeight: 120, maxWidth: 180, borderRadius: 8, cursor: "zoom-in", objectFit: "cover" }}
									onClick={() => openImageLightbox({ src: img.src, alt: img.name })}
								/>
							))}
						</div>
					)}
					{parsed.text ? (
						<>
							<div
								ref={fold.ref}
								className={`user-msg-fold-wrap${fold.folded ? " is-folded" : fold.clamped ? " is-clamped" : ""}`}
							>
								<Markdown text={parsed.text} hardBreaks />
							</div>
							{fold.long && (
								<button type="button" className="user-msg-fold-btn" onClick={fold.toggle}>
									{fold.expanded ? t("collapseMsg") : `${t("expandMsg")} (${parsed.text.length})`}
								</button>
							)}
						</>
					) : null}
				</div>
			</div>
		</div>
	);
}

export function CompactionBanner({ compaction }: { compaction: NonNullable<UiState["compaction"]> }) {
	const t = useT();
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, []);
	const elapsed = Math.max(0, Math.floor((Date.now() - compaction.startedAt) / 1000));
	const reason =
		compaction.reason === "manual"
			? t("compactingReasonManual")
			: compaction.reason === "overflow"
				? t("compactingReasonOverflow")
				: t("compactingReasonThreshold");
	return (
		<div className="compact-notice" role="status">
			<span className="compact-pulse" />
			<span className="compact-text">
				{t("compactingContext")} · {elapsed}s
			</span>
			<span className="compact-reason">{reason}</span>
		</div>
	);
}

export interface LazyToolClusterProps {
	id: string;
	show: boolean;
	placeholderHeight: number;
	attachEl: (el: HTMLDivElement | null) => void;
	onMeasured?: (id: string, h: number) => void;
	variant?: "trail" | "flow" | "contents";
	children: ReactNode;
}

export const LazyToolCluster = memo(function LazyToolCluster({
	id,
	show,
	placeholderHeight,
	attachEl,
	onMeasured,
	variant = "trail",
	children,
}: LazyToolClusterProps) {
	const trailRef = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		if (!show) return;
		const el = trailRef.current;
		if (!el) return;
		const boxes = Array.from(el.children, (child) => child.getBoundingClientRect());
		const h =
			variant === "contents" && boxes.length
				? Math.max(...boxes.map((box) => box.bottom)) - Math.min(...boxes.map((box) => box.top))
				: el.offsetHeight;
		if (h > 0) onMeasured?.(id, h);
	}, [show, id, onMeasured, variant]);

	if (!show) {
		return (
			<div
				ref={attachEl}
				className="msg-lazy-ph msg-lazy-ph-cluster"
				data-cluster-id={id}
				data-lazy-id={id}
				style={{ height: placeholderHeight }}
				aria-hidden="true"
			/>
		);
	}

	return (
		<div
			ref={(el) => {
				trailRef.current = el;
				attachEl(el);
			}}
			className={variant === "flow" ? "flow-turn" : variant === "trail" ? "turn-tools-trail" : undefined}
			style={variant === "contents" ? { display: "contents" } : undefined}
			data-cluster-id={id}
			data-lazy-id={id}
		>
			{children}
		</div>
	);
});
