import { useMemo, useState, type ReactNode } from "react";
import { FiCheck, FiCopy, FiFolder, FiMaximize2, FiMinimize2, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import { useCopyFeedback } from "../../use-copy-feedback";
import { closeToolInspector, type ToolInspectorState } from "../../tool-inspector-state";
import { toolArgHints } from "../../tool-args";
import { openFilePreview } from "../../file-preview-bridge";
import { appResourceCrossOrigin, appResourceUrl } from "../../base-url";
import { openImageLightbox } from "../../image-lightbox-bridge";
import { ToolSearchDetails } from "../ToolCallBlock";
import { WriteCodeView } from "../FileChangeCard";
import { InspectorTimeText, resolveInspectorStatus } from "./inspector-shared";
export function ReadInspectorDialog({
	state,
	isMaximized,
	onToggleMaximize,
	toolIcon,
}: {
	state: ToolInspectorState;
	isMaximized: boolean;
	onToggleMaximize: () => void;
	toolIcon: (name: string) => ReactNode;
}) {
	const t = useT();
	const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");
	const copyOut = useCopyFeedback({ duration: 1200 });

	const { name = "read", args = "", output = "", details, images } = state;
	const hints = state.hints || toolArgHints(args);
	const targetPath = hints.path || "";
	const targetQuery = hints.query || "";
	const titleText = targetQuery ? (targetPath ? `${targetQuery} (${targetPath})` : targetQuery) : targetPath || name;

	const isImage = useMemo(() => {
		if (images && images.length > 0) return true;
		if (targetPath) {
			const ext = targetPath.split(".").pop()?.toLowerCase();
			return ext && ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp"].includes(ext);
		}
		return false;
	}, [images, targetPath]);

	const startLine = useMemo(() => {
		if (!args) return 1;
		try {
			const parsed = JSON.parse(args);
			if (typeof parsed?.offset === "number" && parsed.offset > 0) {
				return parsed.offset;
			}
			if (typeof parsed?.startLine === "number" && parsed.startLine > 0) {
				return parsed.startLine;
			}
		} catch {
			const match = /"(?:offset|startLine|start)"\s*:\s*(\d+)/.exec(args);
			if (match) {
				const n = parseInt(match[1], 10);
				if (n > 0) return n;
			}
		}
		return 1;
	}, [args]);

	const formattedDetails = useMemo(() => {
		if (!details || typeof details !== "object") return "";
		try {
			return JSON.stringify(details, null, 2);
		} catch {
			return "";
		}
	}, [details]);

	const statusMeta = resolveInspectorStatus(state, t);

	const lines = output ? output.split("\n").length : 0;
	const detailsKeysCount =
		details && typeof details === "object" ? Object.keys(details as Record<string, unknown>).length : 0;

	const handleOpenFile = (e: React.MouseEvent) => {
		e.stopPropagation();
		if (!targetPath) return;
		const fileName = targetPath.split("/").pop() || targetPath;
		// 预览按读取位置定位：startLine 为 1 时无需跳转，避免把 Markdown/HTML 强制切到源码视图
		const startLineHint = startLine > 1 ? startLine : undefined;
		const endLineHint = startLineHint ? startLineHint + Math.max(0, lines - 1) : undefined;
		openFilePreview({ path: targetPath, name: fileName, startLine: startLineHint, endLine: endLineHint });
	};

	return (
		<div
			className={`tool-inspector-backdrop pi-we-inspector-backdrop open${isMaximized ? " is-maximized" : ""}`}
			onClick={(e) => {
				if (e.target === e.currentTarget) closeToolInspector();
			}}
		>
			<div
				className={`tool-inspector-dialog pi-we-inspector-dialog is-file-diff${isMaximized ? " is-maximized" : ""}`}
				role="dialog"
				aria-modal="true"
			>
				<div className="file-diff-inspector-header" onDoubleClick={onToggleMaximize}>
					<div className="file-diff-inspector-title-group">
						<span className="file-diff-file-icon">{toolIcon(name)}</span>
						<span className="file-diff-path" title={titleText}>
							{titleText}
						</span>
						{targetQuery && (
							<span className="file-diff-pattern" title={t("toolInspectorPatternTitle", { query: targetQuery })}>
								{name === "grep" ? "REGEX" : "QUERY"}
							</span>
						)}
						{targetPath && (
							<span className="file-diff-lang">{targetPath.split(".").pop()?.toUpperCase() || "FILE"}</span>
						)}
						{startLine > 1 && (
							<span className="file-diff-lang" title={t("toolInspectorStartOffsetTitle", { line: startLine })}>
								L{startLine}~L{startLine + lines - 1}
							</span>
						)}
						<span className={`file-diff-status-pill ${statusMeta.badgeClass}`}>
							{statusMeta.statusIcon} {statusMeta.badgeText}
						</span>
					</div>

					<div className="file-diff-inspector-actions">
						<div className="btn-group-diff" role="group">
							<button
								type="button"
								className={`btn-tag${viewMode === "preview" ? " active" : ""}`}
								onClick={(e) => {
									e.stopPropagation();
									setViewMode("preview");
								}}
							>
								{t("toolInspectorTabContent")}
							</button>
							<button
								type="button"
								className={`btn-tag${viewMode === "raw" ? " active" : ""}`}
								onClick={(e) => {
									e.stopPropagation();
									setViewMode("raw");
								}}
							>
								{t("diffViewRaw")}
							</button>
						</div>

						{targetPath && (
							<button type="button" className="file-diff-action-btn" title={t("diffOpenFile")} onClick={handleOpenFile}>
								<FiFolder />
							</button>
						)}

						<button
							type="button"
							className={`file-diff-action-btn${copyOut.copied ? " copied" : ""}`}
							title={copyOut.copied ? t("toolInspectorCopied") : t("toolInspectorCopyOutput")}
							onClick={(e) => {
								e.stopPropagation();
								void copyOut.copy(output);
							}}
						>
							{copyOut.copied ? <FiCheck /> : <FiCopy />}
						</button>

						<button
							type="button"
							className="file-diff-action-btn"
							title={isMaximized ? t("diffRestoreScreen") : t("diffFullscreen")}
							onClick={(e) => {
								e.stopPropagation();
								onToggleMaximize();
							}}
						>
							{isMaximized ? <FiMinimize2 /> : <FiMaximize2 />}
						</button>

						<button
							type="button"
							className="file-diff-action-btn"
							title={`${t("close")} (ESC)`}
							onClick={(e) => {
								e.stopPropagation();
								closeToolInspector();
							}}
						>
							<FiX />
						</button>
					</div>
				</div>

				<div className="file-diff-inspector-body">
					{viewMode === "raw" ? (
						<div className="file-diff-raw-body">
							<div className="file-diff-raw-section">
								<div className="file-diff-raw-title">⚡ {t("toolInspectorArgs")}</div>
								<pre className="file-diff-pre">{args || t("toolInspectorNoArgs")}</pre>
							</div>
							{formattedDetails && (
								<div className="file-diff-raw-section">
									<div className="file-diff-raw-title">
										<span>⚙ {t("toolInspectorDetails")}</span>
										<span className="file-diff-raw-count">{detailsKeysCount} keys</span>
									</div>
									<pre className="file-diff-pre">{formattedDetails}</pre>
								</div>
							)}
						</div>
					) : (
						<div className="read-inspector-viewport">
							{name === "tool_search" && <ToolSearchDetails details={details} />}
							{isImage && images && images.length > 0 ? (
								<div className="read-image-viewport">
									{images.map((img, i) => {
										const src = img.startsWith("/") ? appResourceUrl(img) : img;
										return (
											<div key={i} className="read-image-container">
												<button
													type="button"
													className="image-preview-trigger"
													title={t("toolImageZoom")}
													onClick={() => openImageLightbox({ src, alt: targetPath || `Image ${i + 1}` })}
												>
													<img
														crossOrigin={appResourceCrossOrigin(src)}
														src={src}
														alt={targetPath || `Image ${i + 1}`}
														className="read-image-item"
													/>
												</button>
											</div>
										);
									})}
									{output && <div className="read-image-caption">{output}</div>}
								</div>
							) : output ? (
								<WriteCodeView content={output} startLine={startLine} />
							) : (
								<div className="diff-empty-tip">
									{state.statusClass === "run" ? t("toolInspectorRunningOutput") : t("toolInspectorEmptyOutput")}
								</div>
							)}
						</div>
					)}
				</div>

				<div className="file-diff-inspector-footer">
					<div className={`file-diff-footer-status ${statusMeta.badgeClass}`}>
						<span className={`file-diff-status-icon${statusMeta.isRunning ? " spin" : ""}`}>
							{statusMeta.statusIcon}
						</span>
						<span className="file-diff-status-text">
							{statusMeta.isRunning ? statusMeta.footerText : t("toolInspectorStats", { chars: output.length, lines })}
						</span>
					</div>
					<div className="file-diff-footer-meta">
						<InspectorTimeText state={state} />
						{detailsKeysCount > 0 && <span>details: {detailsKeysCount} keys</span>}
						{detailsKeysCount > 0 && <span className="meta-sep">|</span>}
						<button
							type="button"
							className="file-diff-footer-link"
							onClick={(e) => {
								e.stopPropagation();
								setViewMode(viewMode === "raw" ? "preview" : "raw");
							}}
						>
							{viewMode === "raw" ? t("toolInspectorBackToContent") : t("toolInspectorViewRawArgs")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
