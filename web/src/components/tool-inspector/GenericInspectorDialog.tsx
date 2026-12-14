import { useMemo, useState, type ReactNode } from "react";
import { FiCheck, FiCopy, FiMaximize2, FiMinimize2, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import { useCopyFeedback } from "../../use-copy-feedback";
import { closeToolInspector, type ToolInspectorState } from "../../tool-inspector-state";
import {
	isQuestionnaireToolName,
	parseCodemodeArgs,
	parseDelegateArgs,
	parseQuestionnaireArgs,
	resolveToolHeadline,
	toolArgHints,
} from "../../tool-args";
import { parsePresentArgs } from "../../present-items";
import { openImageLightbox } from "../../image-lightbox-bridge";
import { appResourceCrossOrigin, appResourceUrl } from "../../base-url";
import { PresentedFiles } from "../PresentedFiles";
import { QuestionnaireCard } from "../QuestionnaireCard";
import { CodemodeCard, DelegateBrief } from "../ToolCallBlock";
import { SubagentInspectorView } from "../SubagentInspectorView";
import { InspectorTimeText, resolveInspectorStatus, useInspectorAutoScroll } from "./inspector-shared";
export function GenericInspectorDialog({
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
	const copyAll = useCopyFeedback({ duration: 1200 });

	const { name = "tool", args = "", details, output = "", isError = false, duration, images } = state;
	const hints = state.hints || toolArgHints(args);
	const headline = resolveToolHeadline({ name, argumentsText: args, hints });
	const displayTitle = headline ? `${name}(${headline.text})` : name ? `${name}()` : t("toolInspectorTitle");

	const formattedDetails = useMemo(() => {
		if (!details || typeof details !== "object") return "";
		try {
			return JSON.stringify(details, null, 2);
		} catch {
			return "";
		}
	}, [details]);

	const statusMeta = resolveInspectorStatus(state, t);
	const bodyScrollProps = useInspectorAutoScroll<HTMLDivElement>({
		active: statusMeta.isRunning && viewMode === "preview",
		content: output,
		resetKey: state.toolCallId,
	});
	const detailsKeysCount =
		details && typeof details === "object" ? Object.keys(details as Record<string, unknown>).length : 0;

	const isPresent = name === "present_files";
	const presentArgs = useMemo(() => (isPresent && args ? parsePresentArgs(args) : null), [isPresent, args]);

	const isDelegate = name === "delegate_task";
	const delegateArgs = useMemo(() => (isDelegate && args ? parseDelegateArgs(args) : {}), [isDelegate, args]);

	const isCodemode = name === "codemode";
	const codemodeArgs = useMemo(() => (isCodemode && args ? parseCodemodeArgs(args) : null), [isCodemode, args]);

	const isQuestionnaire = isQuestionnaireToolName(name);
	const questionnaireArgs = useMemo(
		() => (isQuestionnaire && args ? parseQuestionnaireArgs(args) : null),
		[isQuestionnaire, args],
	);

	const isSubagent = name === "conversation";

	const hasRichView = Boolean(
		(isPresent && presentArgs) ||
		(isDelegate && Object.keys(delegateArgs).length > 0) ||
		(isCodemode && codemodeArgs?.code) ||
		(isQuestionnaire && questionnaireArgs) ||
		isSubagent,
	);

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
						<span className="file-diff-path" title={displayTitle}>
							{displayTitle}
						</span>
						<span className={`file-diff-status-pill ${statusMeta.badgeClass}`}>
							{statusMeta.statusIcon} {statusMeta.badgeText}
						</span>
					</div>

					<div className="file-diff-inspector-actions">
						{hasRichView && (
							<div className="btn-group-diff" role="group">
								<button
									type="button"
									className={`btn-tag${viewMode === "preview" ? " active" : ""}`}
									onClick={(e) => {
										e.stopPropagation();
										setViewMode("preview");
									}}
								>
									{t("toolInspectorTabView")}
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
						)}

						<button
							type="button"
							className={`file-diff-action-btn${copyAll.copied ? " copied" : ""}`}
							title={copyAll.copied ? t("toolInspectorCopied") : t("toolInspectorCopyAll")}
							onClick={(e) => {
								e.stopPropagation();
								void copyAll.copy(`[Arguments]\n${args}\n\n[Output]\n${output}`);
							}}
						>
							{copyAll.copied ? <FiCheck /> : <FiCopy />}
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

				<div className="file-diff-inspector-body" {...bodyScrollProps}>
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
						<div className="generic-inspector-viewport">
							{isPresent && presentArgs && (
								<PresentedFiles
									args={presentArgs}
									details={details}
									toolCallId={state.toolCallId ?? ""}
									resultTimestamp={state.resultTimestamp}
								/>
							)}
							{isDelegate && <DelegateBrief args={delegateArgs} />}
							{isCodemode && codemodeArgs?.code && (
								<CodemodeCard
									code={codemodeArgs.code}
									options={codemodeArgs.options}
									details={details}
									output={output}
								/>
							)}
							{isQuestionnaire && questionnaireArgs && (
								<QuestionnaireCard
									questions={questionnaireArgs.questions}
									details={details}
									output={output}
									isError={isError}
									waiting={state.statusClass === "run"}
								/>
							)}
							{isSubagent && (
								<SubagentInspectorView
									name={name}
									args={args}
									details={details}
									output={output}
									duration={duration}
									statusClass={state.statusClass}
									isError={isError}
								/>
							)}

							{images && images.length > 0 && (
								<div className="tool-inspector-section pi-we-inspector-section" style={{ padding: "8px 14px" }}>
									<div className="tool-inspector-label-row">
										<span className="tool-inspector-label pi-we-inspector-label">
											{t("toolInspectorImages")} ({images.length})
										</span>
									</div>
									<div className="tool-inspector-images">
										{images.map((image, i) => {
											const src = image.startsWith("/") ? appResourceUrl(image) : image;
											return (
												<button
													key={i}
													type="button"
													className="image-preview-trigger"
													title={t("toolImageZoom")}
													onClick={() => openImageLightbox({ src, alt: `output image ${i + 1}` })}
												>
													<img
														crossOrigin={appResourceCrossOrigin(src)}
														src={src}
														alt={`output image ${i + 1}`}
														loading="lazy"
													/>
												</button>
											);
										})}
									</div>
								</div>
							)}

							{!hasRichView && (
								<pre className="generic-output-pre">
									{output ||
										(state.statusClass === "run" ? t("toolInspectorRunningOutput") : t("toolInspectorEmptyOutput"))}
								</pre>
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
							{statusMeta.isRunning
								? statusMeta.footerText
								: output
									? t("toolInspectorOutputStats", { lines: output.split("\n").length, chars: output.length })
									: statusMeta.footerText}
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
							{viewMode === "raw" ? t("toolInspectorBackToView") : t("toolInspectorViewRawArgsDetails")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
