import { useMemo, useState } from "react";
import { FiCheck, FiCode, FiCopy, FiMaximize2, FiMinimize2, FiSquare, FiTerminal, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import { useCopyFeedback } from "../../use-copy-feedback";
import { closeToolInspector, type ToolInspectorState } from "../../tool-inspector-state";
import { openContextMenu } from "../../context-menu-state";
import { openToolInfo } from "../../tool-info-state";
import { createHostSlotEntry, type UiSlotEntry } from "../../ui-slots";
import { toolArgHints } from "../../tool-args";
import { TerminalCommand } from "../ToolCallBlock";
import { InspectorTimeText, resolveInspectorStatus, useInspectorAutoScroll } from "./inspector-shared";
export function BashInspectorDialog({
	state,
	isMaximized,
	onToggleMaximize,
}: {
	state: ToolInspectorState;
	isMaximized: boolean;
	onToggleMaximize: () => void;
}) {
	const t = useT();
	const [viewMode, setViewMode] = useState<"preview" | "raw">("preview");
	const copyCmd = useCopyFeedback({ duration: 1200 });
	const copyOut = useCopyFeedback({ duration: 1200 });

	const { args = "", output = "", details, exitHint } = state;
	const hints = state.hints || toolArgHints(args);
	const command = hints.command || (args && !args.startsWith("{") ? args : "");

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

	const lines = output ? output.split("\n").length : 0;
	const detailsKeysCount =
		details && typeof details === "object" ? Object.keys(details as Record<string, unknown>).length : 0;

	const handleContextMenu = (e: React.MouseEvent) => {
		const sel = window.getSelection?.()?.toString();
		if (sel && sel.trim().length > 0) return;

		e.preventDefault();
		e.stopPropagation();

		const entries: UiSlotEntry[] = [];
		if (state.onKillBash) {
			entries.push(
				createHostSlotEntry({
					id: "host:kill-bash",
					slot: "contextmenu.toolcall",
					label: t("toolInspectorStopBash"),
					icon: "■",
					kind: "action",
					order: -1,
					when: statusMeta.isRunning ? undefined : ["disabled"],
				}),
			);
		}
		if (command) {
			entries.push(
				createHostSlotEntry({
					id: "host:copy-command",
					slot: "contextmenu.toolcall",
					label: t("toolInspectorCopyCommand"),
					icon: "copy",
					kind: "action",
					order: 1,
				}),
			);
		}
		if (output) {
			entries.push(
				createHostSlotEntry({
					id: "host:copy-output",
					slot: "contextmenu.toolcall",
					label: t("toolInspectorCopyTerminalOutput"),
					icon: "copy",
					kind: "action",
					order: 2,
				}),
			);
		}
		entries.push(
			createHostSlotEntry({
				id: "host:tool-info",
				slot: "contextmenu.toolcall",
				label: t("toolInfoTitle"),
				icon: "info",
				kind: "action",
				order: 3,
			}),
		);

		openContextMenu({
			x: e.clientX,
			y: e.clientY,
			slot: "contextmenu.toolcall",
			target: { id: state.toolCallId || "bash", kind: "toolcall", label: "bash" },
			entries,
			onHostAction: (entry) => {
				if (entry.id === "host:kill-bash") {
					state.onKillBash?.();
					return undefined;
				}
				if (entry.id === "host:copy-command") {
					void copyCmd.copy(command);
					return undefined;
				}
				if (entry.id === "host:copy-output") {
					void copyOut.copy(output);
					return undefined;
				}
				if (entry.id === "host:tool-info") {
					openToolInfo("bash");
					return undefined;
				}
				return undefined;
			},
		});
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
						<FiTerminal className="file-diff-file-icon" />
						<span className="file-diff-path" title={command || "bash"}>
							{command ? `$ ${command}` : "bash"}
						</span>
						{exitHint && <span className="file-diff-lang">{exitHint}</span>}
						<span className={`file-diff-status-pill ${statusMeta.badgeClass}`}>
							{statusMeta.statusIcon} {statusMeta.badgeText}
						</span>
					</div>

					<div className="file-diff-inspector-actions">
						{statusMeta.isRunning && state.onKillBash && (
							<button
								type="button"
								className="file-diff-action-btn kill-btn"
								title={t("toolInspectorStopBashTitle")}
								onClick={(e) => {
									e.stopPropagation();
									state.onKillBash?.();
								}}
							>
								<FiSquare />
								<span className="kill-btn-label">{t("toolInspectorStop")}</span>
							</button>
						)}
						<div className="btn-group-diff" role="group">
							<button
								type="button"
								className={`btn-tag${viewMode === "preview" ? " active" : ""}`}
								onClick={(e) => {
									e.stopPropagation();
									setViewMode("preview");
								}}
							>
								{t("toolInspectorTabTerminal")}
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

						{command && (
							<button
								type="button"
								className={`file-diff-action-btn${copyCmd.copied ? " copied" : ""}`}
								title={copyCmd.copied ? t("toolInspectorCopied") : t("toolInspectorCopyArgs")}
								onClick={(e) => {
									e.stopPropagation();
									void copyCmd.copy(command);
								}}
							>
								{copyCmd.copied ? <FiCheck /> : <FiCode />}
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
						<div className="bash-terminal-viewport" onContextMenu={handleContextMenu}>
							{command && <TerminalCommand command={command} />}
							<pre className="bash-output-pre">
								{output ||
									(state.statusClass === "run" ? t("toolInspectorRunningOutput") : t("toolInspectorEmptyOutput"))}
							</pre>
						</div>
					)}
				</div>

				<div className="file-diff-inspector-footer">
					<div className={`file-diff-footer-status ${statusMeta.badgeClass}`}>
						<span className={`file-diff-status-icon${statusMeta.isRunning ? " spin" : ""}`}>
							{statusMeta.statusIcon}
						</span>
						<span className="file-diff-status-text">
							{statusMeta.footerText} · {t("toolInspectorOutputStats", { lines, chars: output.length })}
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
							{viewMode === "raw" ? t("toolInspectorBackToTerminal") : t("toolInspectorViewRawLogsDetails")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
