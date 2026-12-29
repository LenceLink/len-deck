import { useEffect, useRef, useState } from "react";
import {
	FiArchive,
	FiCheckCircle,
	FiChevronDown,
	FiChevronRight,
	FiClock,
	FiCopy,
	FiEye,
	FiFolder,
	FiRefreshCw,
} from "react-icons/fi";
import type { UiMessage } from "../types";
import { Markdown } from "./Markdown";
import { CollapsibleHead } from "./CollapsibleHead";
import { noteUserLayoutChange } from "./scroll-viewport-controller";
import { appResourceCrossOrigin, appResourceUrl } from "../base-url";
import { useI18n, useT } from "../i18n";
import { fetchCompactedHistory, useCompactedHistory } from "../compacted-history-state";
import { formatSize } from "../format-bytes";
import { useCopyFeedback } from "../use-copy-feedback";
import { openFilePreview, openFolderInBrowser } from "../file-preview-bridge";
import { openImageLightbox } from "../image-lightbox-bridge";
import { appSend } from "../app-globals";
import {
	asText,
	formatTime,
	MessageTime,
	CompactedHistoryStream,
	type CompactedHistoryMessageRenderer,
} from "./MessageContentBlock";

export function BackgroundJobCard({
	details,
}: {
	details: {
		jobId?: string;
		ok?: boolean;
		exitCode?: number | null;
		reason?: string;
		reasonText?: string;
		reasonEn?: string;
		command?: string;
		logPath?: string;
		tail?: string;
	};
}) {
	const t = useT();
	const { locale } = useI18n();
	const ok = details.ok ?? details.exitCode === 0;
	const reason = locale.startsWith("zh")
		? details.reasonText || details.reasonEn || details.reason
		: details.reasonEn || details.reasonText || details.reason;
	return (
		<div className="bashblock">
			<div className="bashblock-command">
				<span className="bashblock-prompt">$</span>
				<code>{details.command || details.jobId}</code>
				<span className={`bashblock-exit ${ok ? "ok" : "err"}`}>{ok ? t("done") : t("error")}</span>
				{details.exitCode !== undefined && details.exitCode !== null && (
					<span className={`bashblock-exit ${ok ? "ok" : "err"}`}>{t("exitCode", { code: details.exitCode })}</span>
				)}
			</div>
			{reason && <div className="trunc-note">{reason}</div>}
			{details.tail && <pre className="bashblock-output">{details.tail}</pre>}
			{details.logPath && <div className="trunc-note mono">{details.logPath}</div>}
		</div>
	);
}

export function AttachmentCard({ message, forceOpen = false }: { message: UiMessage; forceOpen?: boolean }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const shown = open || forceOpen;
	const details = (message.details ?? {}) as {
		name?: string;
		path?: string;
		mode?: "inline" | "reference" | "lines" | "image" | "bridged" | "page" | "conversation" | "canvas" | "terminal";
		size?: number;
		lines?: number;
		startLine?: number;
		endLine?: number;
		type?: "folder";
		isDir?: boolean;
	};
	const name = details.name ?? details.path ?? t("attachment");
	const text = message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
	const isFolder = details.type === "folder" || details.isDir === true || text.trimStart().startsWith("<folder ");
	const isCanvas = details.mode === "canvas";
	const isTerminal = details.mode === "terminal";
	const isReference = details.mode === "reference" || isCanvas || isTerminal;
	const isBridged = details.mode === "bridged";
	const isPage = details.mode === "page";
	const isConversation = details.mode === "conversation";
	const safePageHref = details.path && /^https?:\/\//i.test(details.path.trim()) ? details.path.trim() : null;
	const sizeText = formatSize(details.size);

	const clean = stripFileWrapper(text);
	const image = message.content.find((b) => b.type === "image") as { type: "image"; dataUrl?: string } | undefined;
	const lines = clean.split("\n").length;
	const canCopy = !isReference && !isPage && !isConversation && clean.length > 0;

	return (
		<div
			className={`attachcard ${isReference ? "reference" : ""}${isPage ? " page" : ""}${isConversation ? " conversation" : ""}`}
		>
			<CollapsibleHead
				open={shown}
				headClassName="attachcard-head"
				titleText={shown ? t("collapseMsg") : t("expandMsg")}
				onToggle={() => setOpen((v) => (forceOpen ? true : !v))}
				toggle={
					!isReference && !isPage && !isConversation ? (
						<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>
					) : null
				}
				icon={isCanvas ? "◈" : isTerminal ? "🖥" : isFolder ? "📁" : isPage ? "🌐" : isConversation ? "💬" : "📎"}
				iconClassName="attachcard-icon"
				titleClassName="attachcard-name"
				after={
					<>
						{details.path &&
							(isPage && safePageHref ? (
								<a className="attachcard-path attachcard-link" href={safePageHref} target="_blank" rel="noreferrer">
									{details.path}
								</a>
							) : isFolder ? (
								<span
									className="attachcard-path attachcard-path-clickable"
									title={t("folderOpenDir")}
									onClick={(e) => {
										e.stopPropagation();
										openFolderInBrowser(details.path!);
									}}
								>
									{details.path}
								</span>
							) : !isPage && !isConversation ? (
								<span
									className="attachcard-path attachcard-path-clickable"
									title={t("fileOpenPreview")}
									onClick={(e) => {
										e.stopPropagation();
										openFilePreview({ path: details.path!, name });
									}}
								>
									{details.path}
								</span>
							) : (
								<span className="attachcard-path">{details.path}</span>
							))}
						<span
							className={`attachcard-mode ${details.mode === "lines" ? "lines" : isReference ? "ref" : isPage ? "page" : isConversation ? "conversation" : isBridged ? "bridged" : "inline"}`}
						>
							{isCanvas
								? t("canvasTab")
								: isPage
									? t("attachPageShort")
									: isConversation
										? t("attachConversationShort")
										: isReference
											? isFolder
												? t("folderRefShort")
												: sizeText
													? `${t("refOnlyShort")} · ${sizeText}`
													: t("refOnlyShort")
											: isBridged
												? t("bridgedVision")
												: image
													? t("image")
													: details.mode === "lines"
														? t("inlineLinesRange", {
																start: details.startLine ?? 1,
																end: details.endLine ?? details.lines ?? 1,
															})
														: t("inlineLines", { n: details.lines ?? lines })}
						</span>
						{canCopy && (
							<button
								type="button"
								className="chead-copy"
								title={copied ? t("copied") : t("copyMessage")}
								aria-label={t("copyMessage")}
								onClick={(e) => {
									e.stopPropagation();
									void copy(clean);
								}}
							>
								{copied ? <FiCheckCircle /> : <FiCopy />}
							</button>
						)}
					</>
				}
			>
				{name}
			</CollapsibleHead>
			{!isReference &&
				shown &&
				(() => {
					const imgSrc = image?.dataUrl
						? image.dataUrl.startsWith("/")
							? appResourceUrl(image.dataUrl)
							: image.dataUrl
						: undefined;
					return isBridged ? (
						<>
							<div className="attachcard-bridgenote">{t("bridgedVisionDetail")}</div>
							{imgSrc && (
								<div className="attachcard-image">
									<img
										crossOrigin={appResourceCrossOrigin(imgSrc)}
										src={imgSrc}
										loading="lazy"
										decoding="async"
										alt={name}
										className="attachcard-image-clickable"
										title={t("toolImageZoom")}
										onClick={() => openImageLightbox({ src: imgSrc, alt: name })}
									/>
								</div>
							)}
							{clean && <pre className="attachcard-content">{clean}</pre>}
						</>
					) : imgSrc ? (
						<div className="attachcard-image">
							<img
								crossOrigin={appResourceCrossOrigin(imgSrc)}
								src={imgSrc}
								loading="lazy"
								decoding="async"
								alt={name}
								className="attachcard-image-clickable"
								title={t("toolImageZoom")}
								onClick={() => openImageLightbox({ src: imgSrc, alt: name })}
							/>
						</div>
					) : (
						<pre className="attachcard-content">{clean}</pre>
					);
				})()}
			{isReference && (
				<div className="attachcard-refnote">
					<span>
						{isFolder
							? t("folderNotExpanded")
							: sizeText
								? t("fileNotExpanded", { size: sizeText })
								: t("fileRefNotExpanded")}
					</span>
					{isFolder && details.path && (
						<button type="button" className="attachcard-ref-open" onClick={() => openFolderInBrowser(details.path!)}>
							<FiFolder /> {t("folderOpenDir")}
						</button>
					)}
					{!isFolder && details.path && (
						<button
							type="button"
							className="attachcard-ref-open"
							onClick={() => openFilePreview({ path: details.path!, name })}
						>
							<FiEye /> {t("fileOpenPreview")}
						</button>
					)}
				</div>
			)}
		</div>
	);
}

export function stripFileWrapper(text: string): string {
	const m = text.match(/^\s*<file path="[^"]*"(?:\s+lines="[^"]*")?>\s*```\s*\n?([\s\S]*?)\n?```\s*<\/file>\s*$/);
	if (m) return m[1].trim();
	const vb = text.match(/^\s*<vision-bridge>\s*([\s\S]*?)\s*<\/vision-bridge>\s*$/);
	return vb ? vb[1].trim() : text.trim();
}

/** Antigravity 模型配额卡片（渲染 /usage 返回的分组配额与重置倒计时） */
export function AgyUsageCard({ message }: { message: UiMessage }) {
	const t = useT();
	const { locale } = useI18n();
	const zh = locale.toLowerCase().startsWith("zh");
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const [noteOpen, setNoteOpen] = useState(false);
	const [collapsed, setCollapsed] = useState(true);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef<number>(0);

	useEffect(
		() => () => {
			if (busyRef.current) window.clearTimeout(busyRef.current);
		},
		[],
	);

	const onRefresh = () => {
		if (busy) return;
		setBusy(true);
		appSend({ type: "prompt", text: "/usage", queue: false });
		busyRef.current = window.setTimeout(() => setBusy(false), 3000);
	};

	const data =
		(
			message.details as
				| {
						usage?: {
							description?: string;
							groups?: Array<{
								name?: string;
								description?: string;
								buckets?: Array<{
									id?: string;
									name?: string;
									remaining_fraction?: number;
									reset_time?: string;
								}>;
							}>;
						};
				  }
				| undefined
		)?.usage ?? {};
	const groups = Array.isArray(data.groups) ? data.groups : [];
	const rawText = message.content
		.map((b) => asText(b)?.text ?? "")
		.filter(Boolean)
		.join("\n");

	const fmtReset = (ts: string): string => {
		if (!ts) return "";
		const ms = Date.parse(ts);
		if (!Number.isFinite(ms)) return String(ts);
		const d = new Date(ms);
		const pad = (n: number) => String(n).padStart(2, "0");
		const localStr = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
		const diff = ms - Date.now();
		if (diff <= 0) return localStr + t("agyQuotaDue");
		const mins = Math.floor(diff / 60000);
		const days = Math.floor(mins / 1440);
		const hrs = Math.floor((mins % 1440) / 60);
		const rm = mins % 60;
		const rel: string[] = [];
		if (days > 0) rel.push(days + t("agyQuotaDayUnit"));
		if (hrs > 0) rel.push(hrs + t("agyQuotaHourUnit"));
		if ((days === 0 && rm > 0) || rel.length === 0) rel.push(rm + t("agyQuotaMinuteUnit"));
		return `${localStr} · ${t("agyQuotaResetsIn", { span: rel.join(zh ? "" : " ") })}`;
	};

	return (
		<div className={`agy-usage-card${collapsed ? " is-collapsed" : ""}`}>
			<div className="agy-usage-head">
				<button
					type="button"
					className="agy-usage-head-toggle"
					title={collapsed ? t("agyQuotaExpand") : t("agyQuotaCollapse")}
					aria-expanded={!collapsed}
					onClick={() => {
						// 展开/收起是用户显式改布局：不参与自由浏览阅读锚点补偿
						noteUserLayoutChange();
						setCollapsed((v) => !v);
					}}
				>
					{collapsed ? <FiChevronRight /> : <FiChevronDown />}
					<span className="agy-usage-title">{t("agyQuotaTitle")}</span>
				</button>
				<div className="agy-usage-actions">
					<button
						type="button"
						className="agy-usage-btn"
						disabled={busy}
						title={t("agyQuotaRefreshTip")}
						onClick={onRefresh}
					>
						<FiRefreshCw />
						<span>{busy ? t("agyQuotaLoading") : t("agyQuotaRefresh")}</span>
					</button>
					{rawText && (
						<button
							type="button"
							className="chead-copy"
							title={t(copied ? "copied" : "copyMessage")}
							aria-label={t("copyMessage")}
							onClick={() => copy(rawText)}
						>
							{copied ? <FiCheckCircle /> : <FiCopy />}
						</button>
					)}
				</div>
			</div>
			{!collapsed && (
				<div className="agy-usage-groups">
					{groups.map((g, gi) => {
						const desc =
							typeof g?.description === "string" ? g.description.replace(/^Models within this group:\s*/i, "") : "";
						const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
						return (
							<div className="agy-usage-group" key={g?.name || gi}>
								<div className="agy-usage-group-head">
									<span className="agy-usage-group-name">{g?.name || "Group"}</span>
									{desc && <span className="agy-usage-group-models">{desc}</span>}
								</div>
								<div className="agy-usage-buckets">
									{buckets.map((b, bi) => {
										const frac =
											typeof b?.remaining_fraction === "number" ? Math.max(0, Math.min(1, b.remaining_fraction)) : 0;
										const pct = frac * 100;
										const pctLabel = `${pct.toFixed(2)}%`;
										const tone = pct <= 20 ? "is-low" : pct <= 50 ? "is-mid" : "is-ok";
										const bLabel = b?.name || b?.id || "Quota";
										return (
											<div className="agy-usage-bucket" key={b?.id || bi}>
												<div className="agy-usage-bucket-top">
													<span className="agy-usage-bucket-name">{bLabel}</span>
													<span className={`agy-usage-bucket-pct ${tone}`}>{pctLabel}</span>
												</div>
												<div className="agy-usage-bar">
													<div className={`agy-usage-bar-fill ${tone}`} style={{ width: `${pct.toFixed(2)}%` }} />
												</div>
												{b?.reset_time && <div className="agy-usage-reset">{fmtReset(b.reset_time)}</div>}
											</div>
										);
									})}
								</div>
							</div>
						);
					})}
				</div>
			)}
			{!collapsed && data.description && (
				<div className="agy-usage-note-wrap">
					<button
						type="button"
						className="agy-usage-note-toggle"
						onClick={() => {
							noteUserLayoutChange();
							setNoteOpen((v) => !v);
						}}
					>
						{noteOpen ? <FiChevronDown /> : <FiChevronRight />}
						<span>{t("agyQuotaDetails")}</span>
					</button>
					{noteOpen && <div className="agy-usage-note">{data.description}</div>}
				</div>
			)}
		</div>
	);
}

export function CompactionCard({
	message,
	forceOpen = false,
	autoExpand = false,
	renderHistoryMessage,
}: {
	message: UiMessage;
	forceOpen?: boolean;
	autoExpand?: boolean;
	renderHistoryMessage: CompactedHistoryMessageRenderer;
}) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const [prevAuto, setPrevAuto] = useState(autoExpand);
	if (autoExpand !== prevAuto) {
		setPrevAuto(autoExpand);
		if (autoExpand) setExpanded(true);
	}
	const shown = expanded || forceOpen;
	const historyState = useCompactedHistory(message.id);
	const [historyOpen, setHistoryOpen] = useState(false);
	const toggleHistory = () => {
		// 展开/收起压缩历史是用户显式改布局：不参与自由浏览阅读锚点补偿
		noteUserLayoutChange();
		if (!historyOpen) {
			setHistoryOpen(true);
			if (historyState.status === "idle") {
				fetchCompactedHistory(message.id);
			}
		} else {
			setHistoryOpen(false);
		}
	};
	const text = message.content
		.map((b) => asText(b)?.text ?? "")
		.filter(Boolean)
		.join("\n");
	const tokens = typeof message.tokensBefore === "number" ? message.tokensBefore.toLocaleString() : null;
	return (
		<div className="msg msg-compactionSummary" data-role={message.role} data-msg-id={message.id}>
			<div className="msg-meta">
				<span className="msg-role">{t("role.compaction")}</span>
				{message.timestamp && <MessageTime timestamp={message.timestamp} />}
			</div>
			<div className={`compaction-card${expanded ? " expanded" : ""}`}>
				<CollapsibleHead
					open={shown}
					headClassName="compaction-head"
					titleText={shown ? t("collapseMsg") : t("expandMsg")}
					onToggle={() => setExpanded((v) => (forceOpen ? true : !v))}
					toggle={<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>}
					icon={<FiArchive />}
					iconClassName="compaction-icon"
					titleClassName="compaction-title"
					after={
						text && (
							<button
								type="button"
								className="chead-copy"
								title={copied ? t("copied") : t("copyMessage")}
								aria-label={t("copyMessage")}
								onClick={(e) => {
									e.stopPropagation();
									void copy(text);
								}}
							>
								{copied ? <FiCheckCircle /> : <FiCopy />}
							</button>
						)
					}
				>
					{tokens ? t("compactionFrom", { tokens }) : t("role.compaction")}
				</CollapsibleHead>
				{shown && (
					<div className="compaction-body">
						<div className="compaction-summary">
							<Markdown text={text} />
						</div>
						<div className="compaction-hint">{t("compactionKeptHint")}</div>
						<div className="compacted-history-action">
							<button
								type="button"
								className="compacted-history-toggle-btn"
								data-disclosure=""
								onClick={toggleHistory}
								aria-expanded={historyOpen}
							>
								<span className="compacted-history-chevron">
									{historyOpen ? <FiChevronDown /> : <FiChevronRight />}
								</span>
								<FiClock className="compacted-history-clock-icon" />
								<span className="compacted-history-btn-text">
									{historyOpen ? t("hideCompactedHistory") : t("viewCompactedHistory")}
								</span>
								{historyState.status === "ready" && historyState.messages.length > 0 && (
									<span className="compacted-history-count-pill">
										{t("compactedHistoryTurns", { count: historyState.messages.length })}
									</span>
								)}
							</button>
						</div>
						{historyOpen && (
							<div className="compacted-history-panel">
								{historyState.status === "loading" && (
									<div className="compacted-history-loading">
										<span className="compact-pulse" />
										<span>{t("compactedHistoryLoading")}</span>
									</div>
								)}
								{historyState.status === "error" && (
									<div className="compacted-history-error">
										<span>
											{historyState.error === "compactedHistoryNotFound" ||
											historyState.error === "Compaction entry not found"
												? t("compactedHistoryNotFound")
												: historyState.error || t("compactedHistoryEmpty")}
										</span>
									</div>
								)}
								{historyState.status === "ready" && historyState.messages.length === 0 && (
									<div className="compacted-history-empty">{t("compactedHistoryEmpty")}</div>
								)}
								{historyState.status === "ready" && historyState.messages.length > 0 && (
									<CompactedHistoryStream messages={historyState.messages} renderMessage={renderHistoryMessage} />
								)}
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
