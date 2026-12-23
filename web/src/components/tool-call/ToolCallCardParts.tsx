import { useRef, type ComponentType, type RefObject } from "react";
import { FiArrowRight, FiCheckCircle, FiClock, FiCopy, FiFileText, FiImage, FiSquare } from "react-icons/fi";
import { appResourceCrossOrigin, appResourceUrl } from "../../base-url";
import type { FileDiffData } from "../../file-diff";
import { openFilePreview } from "../../file-preview-bridge";
import { openImageLightbox } from "../../image-lightbox-bridge";
import { useT } from "../../i18n";
import type { ToolArgHints, ToolHeadline } from "../../tool-args";
import { formatDuration as formatDurationShared, formatTimeFull, type ResolvedTimeRange } from "../../tool-time";
import type { UiImageBlock } from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import { dispatchOpenToolDiff } from "../tool-diff-events";
import { slotIcon } from "../slot-icon";

/** 工具结果图片九宫格（点击放大）。 */
export function ToolResultImages({ images }: { images: UiImageBlock[] }) {
	const t = useT();
	return (
		<div className="toolcall-images">
			{images.map((img, i) => {
				const src = (img.dataUrl as string).startsWith("/")
					? appResourceUrl(img.dataUrl as string)
					: (img.dataUrl as string);
				return (
					<button
						key={i}
						type="button"
						className="toolcall-image"
						title={t("toolImageZoom")}
						aria-label={t("toolImageZoom")}
						onClick={(e) => {
							e.stopPropagation();
							openImageLightbox({ src, alt: `tool result image ${i + 1}` });
						}}
					>
						<img
							crossOrigin={appResourceCrossOrigin(src)}
							src={src}
							loading="lazy"
							decoding="async"
							alt={`tool result image ${i + 1}`}
						/>
					</button>
				);
			})}
		</div>
	);
}

/** 工具输出正文区：标题 + 复制键 + 可自动吸底滚动的 pre。 */
export function ToolCallOutput({
	output,
	isError,
	isActive,
	copied,
	onCopy,
	preRef,
	stickRef,
}: {
	output: string;
	isError: boolean;
	isActive: boolean;
	copied: boolean;
	onCopy: () => void;
	preRef: RefObject<HTMLPreElement | null>;
	stickRef: RefObject<boolean>;
}) {
	const t = useT();
	const touchLastYRef = useRef<number | null>(null);
	const lastScrollTopRef = useRef(0);
	return (
		<div className="toolcall-output">
			<div className="toolcall-output-label">
				<span>
					{isError ? t("errorOutput") : t("output")}
					{isActive && <span className="cursor" />}
				</span>
				<button
					type="button"
					className={`chead-copy toolcall-output-copy${copied ? " copied" : ""}`}
					title={copied ? t("copied") : t("copy")}
					aria-label={copied ? t("copied") : t("copy")}
					onClick={(e) => {
						e.stopPropagation();
						onCopy();
					}}
				>
					{copied ? <FiCheckCircle /> : <FiCopy />}
				</button>
			</div>
			<pre
				ref={preRef}
				onWheel={(e) => {
					if (e.deltaY < 0) {
						stickRef.current = false;
					} else if (e.deltaY > 0 && preRef.current) {
						const el = preRef.current;
						if (el.scrollHeight - el.scrollTop - el.clientHeight < 32) {
							stickRef.current = true;
						}
					}
				}}
				onTouchStart={(e) => {
					touchLastYRef.current = e.touches.length > 0 ? e.touches[0].clientY : null;
				}}
				onTouchMove={(e) => {
					if (e.touches.length === 0 || touchLastYRef.current === null) return;
					const curY = e.touches[0].clientY;
					const dy = curY - touchLastYRef.current;
					if (dy > 4) {
						// 手指向下划（内容向上翻看历史）：关闭内层自动吸底
						stickRef.current = false;
						touchLastYRef.current = curY;
					} else if (dy < -4 && preRef.current) {
						const el = preRef.current;
						if (el.scrollHeight - el.scrollTop - el.clientHeight < 32) {
							stickRef.current = true;
						}
						touchLastYRef.current = curY;
					}
				}}
				onTouchEnd={() => {
					touchLastYRef.current = null;
				}}
				onTouchCancel={() => {
					touchLastYRef.current = null;
				}}
				onKeyDown={(e) => {
					if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey)) {
						stickRef.current = false;
					} else if (e.key === "End") {
						stickRef.current = true;
					}
				}}
				onScroll={(e) => {
					const el = e.currentTarget;
					const prevTop = lastScrollTopRef.current;
					lastScrollTopRef.current = el.scrollTop;
					const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
					if (gap < 24) {
						stickRef.current = true;
					} else if (el.scrollTop < prevTop - 2) {
						// 用户拖动滚动条滑块向上翻看时脱离自动吸底
						stickRef.current = false;
					}
				}}
			>
				{output}
			</pre>
		</div>
	);
}

/** 工具卡底部时间范围脚注。 */
export function ToolCallTimeFooter({ timeRange }: { timeRange: ResolvedTimeRange }) {
	const t = useT();
	return (
		<div className="toolcall-time-footer">
			<FiClock className="toolcall-time-icon" />
			<span className="toolcall-time-text">
				{timeRange.start !== undefined && timeRange.end !== undefined && timeRange.durationMs !== undefined
					? t("toolTimeRange", {
							start: formatTimeFull(timeRange.start),
							end: formatTimeFull(timeRange.end),
							duration: formatDurationShared(timeRange.durationMs),
						})
					: timeRange.end !== undefined
						? formatTimeFull(timeRange.end)
						: timeRange.start !== undefined
							? formatTimeFull(timeRange.start)
							: ""}
			</span>
		</div>
	);
}

/** 插件注入的工具卡底部按钮/徽标区。 */
export function ToolCallFooter({
	footer,
	onUiAction,
}: {
	footer: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}) {
	return (
		<div className="toolcall-footer">
			{footer
				.filter((e) => e && e.hidden !== true)
				.map((entry, idx) => {
					const label = entry.label || entry.id;
					if (entry.kind === "badge") {
						return (
							<span key={`${entry.id}#${idx}`} className="toolcall-footer-badge" title={label}>
								{entry.badge ?? label}
							</span>
						);
					}
					return (
						<button
							key={`${entry.id}#${idx}`}
							type="button"
							className="toolcall-footer-item"
							title={label}
							onClick={() => onUiAction?.(entry)}
						>
							{entry.icon && slotIcon(entry.icon)}
							<span>{label}</span>
						</button>
					);
				})}
		</div>
	);
}

/** 工具卡卡头右侧扩展区：状态、类型徽标、时长、路径/命令预览、diff 统计、停止/打开/复制等操作。 */
export function ToolCallCardHead({
	isError,
	done,
	isActive,
	statusLabel,
	exitHint,
	StatusBadge,
	hasImages,
	hasMarkdown,
	duration,
	headline,
	isFileRead,
	isFileChange,
	hints,
	fileChangeData,
	copied,
	onCopyArgs,
	isBashRunning,
	onKillBash,
	isDelegate,
	delegateConvId,
}: {
	isError: boolean;
	done: boolean;
	isActive: boolean;
	statusLabel: string;
	exitHint: string;
	StatusBadge: ComponentType<{
		isError: boolean;
		done: boolean;
		isActive: boolean;
		statusLabel: string;
		exitHint: string;
	}>;
	hasImages: boolean;
	hasMarkdown: boolean;
	duration: string;
	headline: ToolHeadline | null;
	isFileRead: boolean;
	isFileChange: boolean;
	hints: ToolArgHints;
	fileChangeData: FileDiffData | null;
	copied: boolean;
	onCopyArgs: () => void;
	isBashRunning: boolean;
	onKillBash?: () => void;
	isDelegate: boolean;
	delegateConvId?: string;
}) {
	const t = useT();
	return (
		<>
			<StatusBadge isError={isError} done={done} isActive={isActive} statusLabel={statusLabel} exitHint={exitHint} />
			{hasImages && (
				<span className="toolcall-out-badge img" title={t("toolImageZoom")} aria-label="image output">
					<FiImage />
				</span>
			)}
			{hasMarkdown && (
				<span className="toolcall-out-badge md" title={t("toolCallContainsMarkdown")} aria-label="markdown output">
					<FiFileText />
				</span>
			)}
			{duration && (
				<span
					className="toolcall-duration"
					style={{ fontFamily: "var(--mono)" }}
					title={exitHint ? `${statusLabel} · ${exitHint}` : statusLabel}
				>
					{duration}
				</span>
			)}
			{headline &&
				(isFileRead && hints.path ? (
					<button
						type="button"
						className={`${headline.className} toolcall-path-link`}
						title={headline.title ?? headline.text}
						style={{
							background: "none",
							border: "none",
							padding: 0,
							font: "inherit",
							cursor: "pointer",
							textAlign: "left",
						}}
						onClick={(e) => {
							e.stopPropagation();
							const targetPath = hints.path;
							if (!targetPath) return;
							const base =
								targetPath
									.split(/[\\/]+/)
									.filter(Boolean)
									.pop() || targetPath;
							openFilePreview({
								path: targetPath,
								name: base,
								startLine: hints.startLine,
								endLine: hints.endLine,
							});
						}}
					>
						{headline.prefix}
						{headline.text}
					</button>
				) : isFileChange && fileChangeData ? (
					<button
						type="button"
						className={`${headline.className} toolcall-path-link`}
						title={headline.title ?? headline.text}
						style={{
							background: "none",
							border: "none",
							padding: 0,
							font: "inherit",
							cursor: "pointer",
							textAlign: "left",
						}}
						onClick={(e) => {
							e.stopPropagation();
							dispatchOpenToolDiff(fileChangeData);
						}}
					>
						{headline.prefix}
						{headline.text}
					</button>
				) : (
					<span className={headline.className} title={headline.title ?? headline.text}>
						{headline.prefix}
						{headline.text}
					</span>
				))}
			{fileChangeData && (fileChangeData.stats.additions > 0 || fileChangeData.stats.deletions > 0) && (
				<span
					className="toolcall-diff-badge"
					style={{ cursor: "pointer" }}
					title={`+${fileChangeData.stats.additions} -${fileChangeData.stats.deletions}`}
					onClick={(e) => {
						e.stopPropagation();
						dispatchOpenToolDiff(fileChangeData);
					}}
				>
					{fileChangeData.stats.additions > 0 && <span className="add">+{fileChangeData.stats.additions}</span>}
					{fileChangeData.stats.deletions > 0 && <span className="del">-{fileChangeData.stats.deletions}</span>}
				</span>
			)}
			{/* 9ch 上限下极端超时（≥7 位秒数）会被省略号收尾，完整值放悬浮提示 */}
			{hints.timeout && (
				<span className="toolcall-timeout" title={`⏱ ${hints.timeout}`}>
					⏱ {hints.timeout}
				</span>
			)}
			{/* 命令行预览自身会占满剩余宽度（与思考块头部对齐），无需 spacer 再抢占空白 */}
			{headline?.className !== "toolcall-cmd" && <span className="toolcall-spacer" />}
			{isBashRunning && onKillBash && (
				<button
					type="button"
					className="toolcall-kill"
					title={t("stopBashTip")}
					onClick={(e) => {
						e.stopPropagation();
						onKillBash?.();
					}}
				>
					<FiSquare />
					<span>{t("stopBash")}</span>
				</button>
			)}
			{isDelegate && done && delegateConvId && (
				<button
					type="button"
					className="toolcall-open"
					title={t("delegateOpenSubagent")}
					onClick={(e) => {
						e.stopPropagation();
						window.dispatchEvent(new CustomEvent<string>("pi-web-ui:switch-conversation", { detail: delegateConvId }));
					}}
				>
					<FiArrowRight />
					<span>{t("delegateOpenSubagent")}</span>
				</button>
			)}
			<button
				type="button"
				className={`chead-copy toolcall-copy${copied ? " copied" : ""}`}
				title={t("copyArgs")}
				aria-label={t("copyArgs")}
				onClick={(e) => {
					e.stopPropagation();
					onCopyArgs();
				}}
			>
				{copied ? <FiCheckCircle /> : <FiCopy />}
			</button>
		</>
	);
}
