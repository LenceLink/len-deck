import type { PointerEvent as ReactPointerEvent } from "react";
import { FiChevronLeft, FiMaximize, FiMinimize, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import {
	buildSideRows,
	estimateDiffStats,
	isDiffMetaLine,
	type ScmCommit,
	type ScmFile,
	type SideCell,
} from "../scm-diff-utils";
import type { ScmBlameLine } from "./scm-text-parsers";

/** 当前文件 diff 的加载结果：staged / worktree 两段文本 + 未跟踪/缺失标记。 */
export interface ScmFileDiff {
	file: ScmFile;
	staged: string;
	worktree: string;
	untracked: boolean;
	missing: boolean;
}

export interface ScmDiffPanelProps {
	viewMode: "changes" | "history" | "stash";
	selected: ScmFile | null;
	selectedCommit: ScmCommit | null;
	commitDetail: string;
	commitLoading: boolean;
	diffLoading: boolean;
	fileDiff: ScmFileDiff | null;
	fileAdd: number;
	fileDel: number;
	fileHunks: number;
	prevFile: ScmFile | null;
	nextFile: ScmFile | null;
	onShowFileDiff: (f: ScmFile) => void;
	effectiveDiffView: "inline" | "side";
	onChangeDiffView: (v: "inline" | "side") => void;
	isNarrow: boolean;
	showLineNos: boolean;
	onChangeShowLineNos: (v: boolean) => void;
	showBlame: boolean;
	onToggleBlame: () => void;
	error: string | null;
	blameLoading: boolean;
	blameLines: ScmBlameLine[] | null;
	blameError: string | null;
	onBack: () => void;
	/** 浮窗模式下渲染头部关闭按钮（并隐藏左侧返回箭头） */
	onClose?: () => void;
	/** 浮窗模式下标题栏拖拽移动处理 */
	onHeaderPointerDown?: (e: ReactPointerEvent<HTMLElement>) => void;
	/** 浮窗模式下双击标题栏切换全屏 */
	onHeaderDoubleClick?: () => void;
	fullscreen?: boolean;
	onToggleFullscreen?: () => void;
}

/**
 * 右侧 diff 查看面板：提交详情 / 文件改动的内联与并排渲染、blame、行号、前后文件切换。
 * 纯展示组件，所有状态与副作用由父组件 SCMPanel 通过 props 注入。
 */
export function ScmDiffPanel(props: ScmDiffPanelProps) {
	const t = useT();
	const {
		viewMode,
		selected,
		selectedCommit,
		commitDetail,
		commitLoading,
		diffLoading,
		fileDiff,
		fileAdd,
		fileDel,
		fileHunks,
		prevFile,
		nextFile,
		onShowFileDiff,
		effectiveDiffView,
		onChangeDiffView,
		isNarrow,
		showLineNos,
		onChangeShowLineNos,
		showBlame,
		onToggleBlame,
		error,
		blameLoading,
		blameLines,
		blameError,
		onBack,
		onClose,
		onHeaderPointerDown,
		onHeaderDoubleClick,
		fullscreen = false,
		onToggleFullscreen,
	} = props;

	const commitStats = commitDetail ? estimateDiffStats(commitDetail) : null;

	const renderDiff = (text: string) => {
		const lines = text.split("\n");
		return (
			<pre className="scm-diff-pre">
				{lines.map((ln, i) => {
					let cls = "";
					if (isDiffMetaLine(ln)) {
						cls = "hdr";
					} else if (ln.startsWith("@@")) {
						cls = "hunk";
					} else if (ln.startsWith("+")) {
						cls = "add";
					} else if (ln.startsWith("-")) {
						cls = "del";
					}
					return (
						<div key={i} className={`scm-diff-line ${cls}`}>
							{ln || " "}
						</div>
					);
				})}
			</pre>
		);
	};

	const renderSideCell = (cell: SideCell, showNos: boolean, key: string | number) => {
		if (cell.kind === "empty") {
			return <div key={key} style={{ flex: 1, minWidth: 0 }} />;
		}
		const bg = cell.kind === "del" ? "var(--red-soft)" : cell.kind === "add" ? "var(--green-soft)" : "transparent";
		const fg = cell.kind === "del" ? "var(--red)" : cell.kind === "add" ? "var(--green)" : "var(--text-dim)";
		const sign = cell.kind === "del" ? "-" : cell.kind === "add" ? "+" : " ";
		return (
			<div
				key={key}
				style={{
					flex: 1,
					minWidth: 0,
					display: "flex",
					gap: 6,
					padding: "0 6px",
					borderRadius: 4,
					background: bg,
					color: fg,
					fontFamily: "var(--mono)",
					fontSize: "12.5px",
					lineHeight: 1.55,
				}}
			>
				{showNos && (
					<span
						style={{
							flexShrink: 0,
							width: 30,
							textAlign: "right",
							color: "var(--text-faint)",
							userSelect: "none",
						}}
					>
						{cell.no ?? ""}
					</span>
				)}
				<span style={{ flex: 1, minWidth: 0, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
					{`${sign}${cell.text}` || " "}
				</span>
			</div>
		);
	};

	const renderSideBySide = (text: string, showNos: boolean) => {
		const rows = buildSideRows(text);
		return (
			<div style={{ display: "flex", flexDirection: "column", gap: 2, paddingBottom: 8 }}>
				{rows.map((row, i) => {
					if (row.kind !== "pair") {
						return (
							<div key={i} className={`scm-diff-line ${row.kind === "hunk" ? "hunk" : "hdr"}`}>
								{row.text || " "}
							</div>
						);
					}
					return (
						<div key={i} style={{ display: "flex", gap: 8, padding: "0 14px" }}>
							{renderSideCell(row.left, showNos, `l${i}`)}
							{renderSideCell(row.right, showNos, `r${i}`)}
						</div>
					);
				})}
			</div>
		);
	};

	const renderText = (text: string) =>
		effectiveDiffView === "side" ? renderSideBySide(text, showLineNos) : renderDiff(text);

	return (
		<div className="scm-diff">
			<div
				className="scm-diff-header"
				onPointerDown={onHeaderPointerDown}
				onDoubleClick={(e) => {
					if (!onHeaderDoubleClick) return;
					const target = e.target as HTMLElement | null;
					if (target && target.closest("button, a, input, label, select")) return;
					onHeaderDoubleClick();
				}}
			>
				{!onClose && (
					<button type="button" className="scm-back" title={t("scmBackToList")} onClick={onBack}>
						<FiChevronLeft />
					</button>
				)}
				<span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
					{viewMode === "history"
						? selectedCommit
							? `${selectedCommit.shortHash} ${selectedCommit.subject}`
							: t("scmCommitDetail")
						: selected
							? selected.path
							: t("scmDiff")}
				</span>
				{(viewMode === "history" ? commitLoading : diffLoading) && (
					<span className="scm-diff-loading">{t("scmLoading")}</span>
				)}
				{viewMode === "history"
					? selectedCommit &&
						!commitLoading &&
						commitStats &&
						(commitStats.add > 0 || commitStats.del > 0) && (
							<span className="scm-file-stat" style={{ flexShrink: 0 }}>
								{commitStats.add > 0 && <span className="add">+{commitStats.add}</span>}{" "}
								{commitStats.del > 0 && <span className="del">-{commitStats.del}</span>}{" "}
								{commitStats.hunks > 0 && <span>{t("scmDiffHunks", { n: commitStats.hunks })}</span>}
							</span>
						)
					: selected &&
						fileDiff &&
						!fileDiff.untracked &&
						!fileDiff.missing &&
						(fileAdd > 0 || fileDel > 0 || fileHunks > 0) && (
							<span className="scm-file-stat" style={{ flexShrink: 0 }}>
								{fileAdd > 0 && <span className="add">+{fileAdd}</span>}{" "}
								{fileDel > 0 && <span className="del">-{fileDel}</span>}{" "}
								{fileHunks > 0 && <span>{t("scmDiffHunks", { n: fileHunks })}</span>}
							</span>
						)}
				{viewMode !== "history" && selected && (
					<span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
						<button
							type="button"
							className="scm-act"
							style={{ width: "auto", padding: "0 6px", fontSize: 11 }}
							title={t("scmDiffPrevTip")}
							aria-label={t("scmDiffPrev")}
							disabled={!prevFile}
							onClick={() => prevFile && onShowFileDiff(prevFile)}
						>
							↑
						</button>
						<button
							type="button"
							className="scm-act"
							style={{ width: "auto", padding: "0 6px", fontSize: 11 }}
							title={t("scmDiffNextTip")}
							aria-label={t("scmDiffNext")}
							disabled={!nextFile}
							onClick={() => nextFile && onShowFileDiff(nextFile)}
						>
							↓
						</button>
					</span>
				)}
				<span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
					<button
						type="button"
						className="scm-act"
						style={{
							width: "auto",
							padding: "0 6px",
							fontSize: 11,
							...(effectiveDiffView === "inline"
								? { background: "var(--accent-soft)", borderColor: "var(--accent)" }
								: {}),
						}}
						title={t("scmDiffInlineTip")}
						onClick={() => onChangeDiffView("inline")}
					>
						{t("scmDiffInline")}
					</button>
					<button
						type="button"
						className="scm-act"
						style={{
							width: "auto",
							padding: "0 6px",
							fontSize: 11,
							...(effectiveDiffView === "side"
								? { background: "var(--accent-soft)", borderColor: "var(--accent)" }
								: {}),
						}}
						title={t("scmDiffSideBySideTip")}
						disabled={isNarrow}
						onClick={() => onChangeDiffView("side")}
					>
						{t("scmDiffSideBySide")}
					</button>
					{effectiveDiffView === "side" && (
						<label
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: 4,
								fontSize: 11,
								fontWeight: 400,
								cursor: "pointer",
							}}
						>
							<input type="checkbox" checked={showLineNos} onChange={(e) => onChangeShowLineNos(e.target.checked)} />
							{t("scmDiffLineNumbers")}
						</label>
					)}
					{viewMode !== "history" && selected && (
						<button
							type="button"
							className="scm-act"
							style={{
								width: "auto",
								padding: "0 6px",
								fontSize: 11,
								...(showBlame ? { background: "var(--accent-soft)", borderColor: "var(--accent)" } : {}),
							}}
							title={t("scmBlameTip")}
							onClick={onToggleBlame}
						>
							{showBlame ? t("scmBlameHide") : t("scmBlame")}
						</button>
					)}
					{onToggleFullscreen && (
						<button
							type="button"
							className="scm-act scm-diff-win-btn"
							title={fullscreen ? t("exitFullscreen") : t("fullscreen")}
							aria-label={fullscreen ? t("exitFullscreen") : t("fullscreen")}
							onClick={onToggleFullscreen}
						>
							{fullscreen ? <FiMinimize /> : <FiMaximize />}
						</button>
					)}
					{onClose && (
						<button
							type="button"
							className="scm-act scm-diff-win-btn"
							title={t("close")}
							aria-label={t("close")}
							onClick={onClose}
						>
							<FiX />
						</button>
					)}
				</span>
			</div>
			<div className="scm-diff-body">
				{viewMode === "history" ? (
					<>
						{error && <div className="scm-error">{error}</div>}
						{!selectedCommit && !error && <div className="scm-empty">{t("scmSelectCommitHint")}</div>}
						{selectedCommit && commitLoading && !error && <div className="scm-empty">{t("scmLoading")}</div>}
						{selectedCommit && !commitLoading && !error && commitDetail ? renderText(commitDetail) : null}
					</>
				) : (
					<>
						{error && <div className="scm-error">{error}</div>}
						{!selected && !error && <div className="scm-empty">{t("scmSelectFileHint")}</div>}
						{selected && !fileDiff && !error && <div className="scm-empty">{t("scmLoading")}</div>}
						{selected && fileDiff && fileDiff.missing && <div className="scm-empty">{t("scmMissingNote")}</div>}
						{selected && fileDiff && fileDiff.untracked && <div className="scm-empty">{t("scmUntrackedNote")}</div>}
						{selected && fileDiff && !fileDiff.untracked && !fileDiff.missing && (
							<>
								{showBlame && (
									<>
										<div className="scm-diff-section">
											{t("scmBlame")}
											{blameLoading && <span style={{ marginLeft: 8, fontWeight: 400 }}>· {t("scmBlameLoading")}</span>}
										</div>
										{blameLoading && !blameLines && <div className="scm-empty">{t("scmBlameLoading")}</div>}
										{!blameLoading && blameError && <div className="scm-error">{blameError}</div>}
										{!blameLoading && !blameError && (!blameLines || blameLines.length === 0) && (
											<div className="scm-empty">{t("scmBlameEmpty")}</div>
										)}
										{!blameError && blameLines && blameLines.length > 0 && (
											<pre className="scm-diff-pre" style={{ maxHeight: 260, overflowY: "auto" }}>
												{blameLines.map((bl) => (
													<div
														key={bl.lineNo}
														className="scm-diff-line"
														style={{ display: "flex", gap: 8 }}
														title={`${bl.hash} · ${bl.author} · ${bl.date}`}
													>
														<span
															style={{
																flexShrink: 0,
																width: 36,
																textAlign: "right",
																color: "var(--text-faint)",
																userSelect: "none",
															}}
														>
															{bl.lineNo}
														</span>
														<span
															style={{
																flexShrink: 0,
																width: 62,
																fontFamily: "var(--mono)",
																color: "var(--accent)",
															}}
														>
															{bl.shortHash}
														</span>
														<span
															style={{
																flexShrink: 0,
																maxWidth: 120,
																overflow: "hidden",
																textOverflow: "ellipsis",
																whiteSpace: "nowrap",
															}}
														>
															{bl.author}
														</span>
														<span style={{ flexShrink: 0, color: "var(--text-faint)" }}>{bl.date}</span>
														<span style={{ flex: 1, minWidth: 0, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
															{bl.content || " "}
														</span>
													</div>
												))}
											</pre>
										)}
									</>
								)}
								{fileDiff.staged && (
									<>
										<div className="scm-diff-section">{t("scmStaged")}</div>
										{renderText(fileDiff.staged)}
									</>
								)}
								{fileDiff.worktree && (
									<>
										<div className="scm-diff-section">{t("scmUnstaged")}</div>
										{renderText(fileDiff.worktree)}
									</>
								)}
								{!fileDiff.staged && !fileDiff.worktree && <div className="scm-empty">{t("scmNoDiff")}</div>}
							</>
						)}
					</>
				)}
			</div>
		</div>
	);
}
