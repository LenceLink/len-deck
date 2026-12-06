import { useMemo, useState } from "react";
import { FiCheck, FiCopy, FiFileText, FiFolder, FiMaximize2, FiMinimize2, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import { useCopyFeedback } from "../../use-copy-feedback";
import { closeToolInspector, type ToolInspectorState } from "../../tool-inspector-state";
import { parseFileMutationArgs } from "../../file-diff";
import { openFilePreview } from "../../file-preview-bridge";
import { SplitDiffView, UnifiedDiffView, WriteCodeView } from "../FileChangeCard";
import { InspectorTimeText, resolveInspectorStatus } from "./inspector-shared";
export function FileDiffInspectorDialog({
	state,
	isMaximized,
	onToggleMaximize,
}: {
	state: ToolInspectorState;
	isMaximized: boolean;
	onToggleMaximize: () => void;
}) {
	const t = useT();
	const [viewMode, setViewMode] = useState<"unified" | "split" | "raw">("unified");
	const { copied, copy } = useCopyFeedback({ duration: 1200 });

	const { name = "edit", args = "", details, output = "", isError = false, status, duration } = state;
	const isEdit = name === "edit" || name === "patch";
	const data = useMemo(() => parseFileMutationArgs(name, args, details, output), [name, args, details, output]);

	const detailsKeysCount =
		details && typeof details === "object" ? Object.keys(details as Record<string, unknown>).length : 0;

	const formattedDetails = useMemo(() => {
		if (!details || typeof details !== "object") return "";
		try {
			return JSON.stringify(details, null, 2);
		} catch {
			return "";
		}
	}, [details]);

	const statusMeta = resolveInspectorStatus(state, t);

	const handleCopy = (e: React.MouseEvent) => {
		e.stopPropagation();
		if (data?.isWrite && data.content) {
			void copy(data.content);
		} else if (args) {
			void copy(args);
		}
	};

	const handleOpenFile = (e: React.MouseEvent) => {
		e.stopPropagation();
		if (!data?.filePath) return;
		const fileName = data.filePath.split("/").pop() || data.filePath;
		openFilePreview({ path: data.filePath, name: fileName });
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
						<FiFileText className="file-diff-file-icon" />
						<span className="file-diff-path" title={data?.filePath || name}>
							{data?.filePath || name}
						</span>
						{data?.language && data.language !== "plaintext" && <span className="file-diff-lang">{data.language}</span>}
						{data?.stats.isNewFile ? (
							<span className="file-diff-stat-new">{t("diffNewFile")}</span>
						) : (
							data?.stats.additions !== undefined &&
							(data.stats.additions > 0 || data.stats.deletions > 0) && (
								<span className="file-diff-stat-badge">
									{data.stats.additions > 0 && <span className="add">+{data.stats.additions}</span>}
									{data.stats.deletions > 0 && <span className="del">-{data.stats.deletions}</span>}
								</span>
							)
						)}
						<span className={`file-diff-status-pill ${statusMeta.badgeClass}`}>
							{statusMeta.statusIcon} {statusMeta.badgeText}
						</span>
					</div>

					<div className="file-diff-inspector-actions">
						<div className="btn-group-diff" role="group">
							<button
								type="button"
								className={`btn-tag${viewMode === "unified" ? " active" : ""}`}
								onClick={(e) => {
									e.stopPropagation();
									setViewMode("unified");
								}}
							>
								{t("diffViewUnified")}
							</button>
							{!data?.isWrite && (
								<button
									type="button"
									className={`btn-tag${viewMode === "split" ? " active" : ""}`}
									onClick={(e) => {
										e.stopPropagation();
										setViewMode("split");
									}}
								>
									{t("diffViewSplit")}
								</button>
							)}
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

						<button
							type="button"
							className={`file-diff-action-btn${copied ? " copied" : ""}`}
							title={data?.isWrite ? t("diffCopyContent") : t("diffCopyPatch")}
							aria-label={data?.isWrite ? t("diffCopyContent") : t("diffCopyPatch")}
							onClick={handleCopy}
						>
							{copied ? <FiCheck /> : <FiCopy />}
						</button>

						{data?.filePath && (
							<button
								type="button"
								className="file-diff-action-btn"
								title={t("diffOpenFile")}
								aria-label={t("diffOpenFile")}
								onClick={handleOpenFile}
							>
								<FiFolder />
							</button>
						)}

						<button
							type="button"
							className="file-diff-action-btn"
							title={isMaximized ? t("diffRestoreScreen") : t("diffFullscreen")}
							aria-label={isMaximized ? t("diffRestoreScreen") : t("diffFullscreen")}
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
							aria-label={t("close")}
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
					) : data?.isWrite ? (
						<WriteCodeView content={data.content || ""} />
					) : viewMode === "split" ? (
						<SplitDiffView hunks={data?.hunks || []} isStreaming={data?.isStreamingPartial} fallbackText={args} />
					) : (
						<UnifiedDiffView hunks={data?.hunks || []} isStreaming={data?.isStreamingPartial} fallbackText={args} />
					)}
				</div>

				<div className="file-diff-inspector-footer">
					<div className={`file-diff-footer-status ${statusMeta.badgeClass}`}>
						<span className={`file-diff-status-icon${statusMeta.isRunning ? " spin" : ""}`}>
							{statusMeta.statusIcon}
						</span>
						<span className="file-diff-status-text">
							{statusMeta.isRunning
								? statusMeta.footerText
								: output || (isEdit ? t("toolInspectorPatchApplied") : t("toolInspectorFileWritten"))}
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
								setViewMode(viewMode === "raw" ? "unified" : "raw");
							}}
						>
							{viewMode === "raw" ? t("toolInspectorBackToDiff") : t("toolInspectorViewRawLogs")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
