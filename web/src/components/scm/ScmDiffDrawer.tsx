import "../../styles/turn-review.css";
import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import { withToken } from "../../auth-token";
import { appUrl } from "../../base-url";
import { getClientId } from "../../chat/chat-storage";
import {
	highlightDiffHunkLines,
	highlightTextToLines,
	renderHighlightedDiffLine,
	useCodeHighlighter,
} from "../../code-highlight";
import { isFilePreviewOpen, openFilePreview } from "../../file-preview-bridge";
import { useT } from "../../i18n";
import { useOverlayZIndex } from "../../overlay-stack";
import { shouldUseScmDiffDrawer } from "../../scm-sidebar";
import { useEscapeKey } from "../../shortcut-stack";
import { extractFirstChangedLineRange, parseUnifiedPatch, splitDirAndBase, type DiffHunk } from "../turn-review-diff";
import {
	computePatchTrailingGap,
	countUnifiedPatchStats,
	inferScmFileStatus,
	resolveScmFilePath,
	splitCommitPatchByFile,
	type ScmReviewStatus,
} from "./scm-review-diff";
import type { ScmBlameLine } from "./scm-text-parsers";
import type { ScmCommit, ScmFile } from "../scm-diff-utils";

/**
 * 监测 SCM 主体容器宽度：
 * 桌面端右栏较窄（< 680px）时切换为单栏列表 + 审查抽屉看 Diff，拉宽后自动恢复栏内并列分栏。
 */
export function useScmCompactLayout(
	bodyRef: RefObject<HTMLDivElement | null>,
	active: boolean,
	isNarrow: boolean,
): { useDiffDrawer: boolean } {
	const [width, setWidth] = useState(0);

	useEffect(() => {
		const el = bodyRef.current;
		if (!el) return;
		const measure = () => {
			const next = Math.round(el.getBoundingClientRect().width);
			setWidth((prev) => (prev === next ? prev : next));
		};
		measure();
		const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
		ro?.observe(el);
		window.addEventListener("resize", measure);
		return () => {
			ro?.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [bodyRef, active]);

	return {
		useDiffDrawer: shouldUseScmDiffDrawer(width, isNarrow),
	};
}

export interface ScmDiffDrawerProps {
	open: boolean;
	/** 命令面板打开时暂不抢占 Escape 键 */
	escapeDisabled?: boolean;
	repoRoot?: string | null;
	viewMode: "changes" | "history" | "stash";
	selected: ScmFile | null;
	selectedCommit: ScmCommit | null;
	commitDetail: string;
	commitLoading: boolean;
	diffLoading: boolean;
	fileDiff: {
		file: ScmFile;
		worktree: string;
		staged: string;
		untracked: boolean;
		missing?: boolean;
	} | null;
	fileAdd: number;
	fileDel: number;
	prevFile: ScmFile | null;
	nextFile: ScmFile | null;
	onShowFileDiff: (file: ScmFile) => void;
	showBlame: boolean;
	onToggleBlame: () => void;
	error: string | null;
	blameLoading: boolean;
	blameLines: ScmBlameLine[] | null;
	blameError: string | null;
	onClose: () => void;
}

interface ReviewCardItem {
	key: string;
	relPath: string;
	fullPath: string;
	status: ScmReviewStatus;
	sectionTag?: string;
	additions: number;
	deletions: number;
	patch?: string;
	hunks: DiffHunk[];
	canExpandOmitted: boolean;
}

function statusLetter(status: ScmReviewStatus): string {
	if (status === "added") return "A";
	if (status === "deleted") return "D";
	if (status === "renamed") return "R";
	return "M";
}

function statusDotClass(status: ScmReviewStatus): string {
	return status === "renamed" ? "status-modified" : `status-${status}`;
}

/**
 * 与 ToolDiffDrawer / TurnReviewDrawer 视觉与交互完全统一的右侧「审查」抽屉：
 * - 复用 `.turn-review-backdrop` / `.turn-review-drawer` / `.turn-review-file-card` 样式体系；
 * - 支持词级行内高亮、语法高亮、段间与尾部省略行按需展开、右上角「打开」跳转到改动行；
 * - 保留代码管理常用的上下文件切换（↑/↓）与 Git 追溯开关。
 */
export function ScmDiffDrawer(props: ScmDiffDrawerProps) {
	const {
		open,
		escapeDisabled = false,
		repoRoot,
		viewMode,
		selected,
		selectedCommit,
		commitDetail,
		commitLoading,
		diffLoading,
		fileDiff,
		fileAdd,
		fileDel,
		prevFile,
		nextFile,
		onShowFileDiff,
		showBlame,
		onToggleBlame,
		error,
		blameLoading,
		blameLines,
		blameError,
		onClose,
	} = props;

	const t = useT();
	const drawerZIndex = useOverlayZIndex(open);
	const [expandedGaps, setExpandedGaps] = useState<Record<string, boolean>>({});
	const [loadingGaps, setLoadingGaps] = useState<Record<string, boolean>>({});
	const [fileLinesCache, setFileLinesCache] = useState<Record<string, string[] | null>>({});
	const [collapsedCards, setCollapsedCards] = useState<Record<string, boolean>>({});

	const hljs = useCodeHighlighter("", open);

	const handleEscape = useCallback(() => {
		// 若文件预览弹窗叠加在上层，优先让预览弹窗响应 Esc
		if (isFilePreviewOpen()) return;
		onClose();
	}, [onClose]);

	useEscapeKey(handleEscape, open && !escapeDisabled);

	// 切换文件或提交时重置展开与折叠状态
	const activeTargetKey =
		viewMode === "history" ? `commit:${selectedCommit?.hash ?? ""}` : `file:${selected?.path ?? ""}`;
	useEffect(() => {
		setExpandedGaps({});
		setLoadingGaps({});
		setCollapsedCards({});
	}, [activeTargetKey, open]);

	// 单文件模式下预拉取文件内容，使尾部省略行直接显示精确剩余行数，同时支持未跟踪新文件预览
	const singleFullPath = useMemo(
		() => (viewMode !== "history" && selected ? resolveScmFilePath(repoRoot, selected.path) : ""),
		[viewMode, selected, repoRoot],
	);

	const fetchFileLines = useCallback(async (filePath: string): Promise<string[] | null> => {
		try {
			const url = withToken(
				appUrl(`/api/file?clientId=${encodeURIComponent(getClientId())}&path=${encodeURIComponent(filePath)}`),
			);
			const res = await fetch(url);
			if (!res.ok) return null;
			const text = await res.text();
			return text.replace(/\r\n/g, "\n").split("\n");
		} catch {
			return null;
		}
	}, []);

	useEffect(() => {
		if (!open || !singleFullPath) return;
		if (fileDiff?.missing) return;
		let cancelled = false;
		void fetchFileLines(singleFullPath).then((lines) => {
			if (cancelled) return;
			setFileLinesCache((prev) => ({ ...prev, [singleFullPath]: lines }));
		});
		return () => {
			cancelled = true;
		};
	}, [open, singleFullPath, fileDiff?.missing, fileDiff?.worktree, fileDiff?.staged, fetchFileLines]);

	const handleToggleGap = useCallback(
		async (gapKey: string, filePath: string) => {
			if (expandedGaps[gapKey]) {
				setExpandedGaps((prev) => ({ ...prev, [gapKey]: false }));
				return;
			}
			if (filePath in fileLinesCache) {
				setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }));
				return;
			}
			setLoadingGaps((prev) => ({ ...prev, [gapKey]: true }));
			try {
				const lines = await fetchFileLines(filePath);
				setFileLinesCache((prev) => ({ ...prev, [filePath]: lines }));
				setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }));
			} finally {
				setLoadingGaps((prev) => ({ ...prev, [gapKey]: false }));
			}
		},
		[expandedGaps, fileLinesCache, fetchFileLines],
	);

	// 组装历史提交 / 单文件对应的审查卡片列表
	const commitParsed = useMemo(
		() => (viewMode === "history" && commitDetail ? splitCommitPatchByFile(commitDetail) : null),
		[viewMode, commitDetail],
	);

	const cards = useMemo<ReviewCardItem[]>(() => {
		if (viewMode === "history") {
			if (!commitParsed) return [];
			return commitParsed.files.map((f, idx) => ({
				key: `commit-${idx}-${f.path}`,
				relPath: f.path,
				fullPath: resolveScmFilePath(repoRoot, f.path),
				status: f.status,
				additions: f.additions,
				deletions: f.deletions,
				patch: f.patch,
				hunks: parseUnifiedPatch(f.patch),
				canExpandOmitted: false,
			}));
		}

		if (!selected || !fileDiff || fileDiff.missing) return [];
		const fullPath = resolveScmFilePath(repoRoot, selected.path);
		const status = inferScmFileStatus(selected);

		// 未跟踪新文件：若已加载文件内容，直接按全量新增行渲染
		if (fileDiff.untracked) {
			const cached = fileLinesCache[fullPath];
			if (!Array.isArray(cached)) return [];
			const trimmed = cached.length > 0 && cached[cached.length - 1] === "" ? cached.slice(0, -1) : cached;
			const hunk: DiffHunk = {
				header: "",
				oldStart: 1,
				newStart: 1,
				lines: trimmed.map((text, idx) => ({ type: "add", newNum: idx + 1, text })),
			};
			return [
				{
					key: `untracked-${selected.path}`,
					relPath: selected.path,
					fullPath,
					status: "added",
					additions: trimmed.length,
					deletions: 0,
					hunks: [hunk],
					canExpandOmitted: false,
				},
			];
		}

		const result: ReviewCardItem[] = [];
		const both = Boolean(fileDiff.staged && fileDiff.worktree);
		if (fileDiff.staged) {
			const stats = countUnifiedPatchStats(fileDiff.staged);
			result.push({
				key: `staged-${selected.path}`,
				relPath: selected.path,
				fullPath,
				status,
				sectionTag: both ? t("scmStaged") : undefined,
				additions: stats.additions,
				deletions: stats.deletions,
				patch: fileDiff.staged,
				hunks: parseUnifiedPatch(fileDiff.staged),
				canExpandOmitted: !both,
			});
		}
		if (fileDiff.worktree) {
			const stats = countUnifiedPatchStats(fileDiff.worktree);
			result.push({
				key: `worktree-${selected.path}`,
				relPath: selected.path,
				fullPath,
				status,
				sectionTag: both ? t("scmUnstaged") : undefined,
				additions: stats.additions,
				deletions: stats.deletions,
				patch: fileDiff.worktree,
				hunks: parseUnifiedPatch(fileDiff.worktree),
				canExpandOmitted: true,
			});
		}
		return result;
	}, [viewMode, commitParsed, selected, fileDiff, repoRoot, fileLinesCache, t]);

	const headerStats = useMemo(() => {
		if (viewMode === "history") {
			let add = 0;
			let del = 0;
			for (const c of cards) {
				add += c.additions;
				del += c.deletions;
			}
			return { add, del };
		}
		if (fileDiff?.untracked && cards.length > 0) {
			return { add: cards[0].additions, del: 0 };
		}
		if (cards.length > 0) {
			let add = 0;
			let del = 0;
			for (const c of cards) {
				add += c.additions;
				del += c.deletions;
			}
			return { add, del };
		}
		return { add: fileAdd, del: fileDel };
	}, [viewMode, cards, fileDiff?.untracked, fileAdd, fileDel]);

	const renderOmittedGap = (
		gapKey: string,
		filePath: string,
		oldStart: number,
		newStart: number,
		count: number | null,
	) => {
		const isGapExpanded = !!expandedGaps[gapKey];
		const isGapLoading = !!loadingGaps[gapKey];
		const cachedLines = fileLinesCache[filePath];
		let slice: string[] | null = null;
		if (isGapExpanded && Array.isArray(cachedLines)) {
			if (count !== null) {
				slice = cachedLines.slice(Math.max(0, newStart - 1), Math.max(0, newStart - 1 + count));
			} else {
				const end =
					cachedLines.length > 0 && cachedLines[cachedLines.length - 1] === ""
						? cachedLines.length - 1
						: cachedLines.length;
				slice = end >= newStart ? cachedLines.slice(Math.max(0, newStart - 1), end) : [];
			}
		}
		const label = isGapLoading
			? t("turnReviewLoadingOmitted")
			: isGapExpanded
				? count === null && slice && slice.length === 0
					? t("turnReviewEndOfFile")
					: t("turnReviewCollapseUnchanged", { n: slice ? slice.length : (count ?? "") })
				: count !== null
					? t("turnReviewExpandUnchanged", { n: count })
					: t("turnReviewExpandFollowing");
		const gapHighlighted =
			isGapExpanded && slice && slice.length > 0 && hljs
				? highlightTextToLines(hljs, slice.join("\n"), filePath, slice.length)
				: null;

		return (
			<>
				<button
					type="button"
					className="turn-review-gap turn-review-gap-btn"
					disabled={isGapLoading}
					onClick={() => void handleToggleGap(gapKey, filePath)}
				>
					{label}
				</button>
				{isGapExpanded &&
					(slice ? (
						slice.map((text, idx) => (
							<div key={`gap-${idx}`} className="turn-review-line line-ctx turn-review-line-expanded">
								<span className="turn-review-ln">{oldStart + idx}</span>
								<span className="turn-review-ln">{newStart + idx}</span>
								<span className="turn-review-sign"> </span>
								<code className={gapHighlighted ? "turn-review-code hljs" : "turn-review-code"}>
									{gapHighlighted ? gapHighlighted[idx] : text}
								</code>
							</div>
						))
					) : (
						<div className="turn-review-gap">{t("turnReviewFileUnreadable")}</div>
					))}
			</>
		);
	};

	if (!open || typeof document === "undefined") return null;

	const headerTitle =
		viewMode === "history" && selectedCommit
			? `${selectedCommit.shortHash} ${selectedCommit.subject}`
			: t("toolDiffReview");
	const isLoading = viewMode === "history" ? commitLoading : diffLoading;
	const multiCard = cards.length > 1;

	return createPortal(
		<div className="turn-review-backdrop" style={{ zIndex: drawerZIndex }} onClick={onClose}>
			<aside
				className="turn-review-drawer"
				role="dialog"
				aria-label={t("toolDiffFileDiff")}
				onClick={(e) => e.stopPropagation()}
			>
				<header className="turn-review-header">
					<div className="turn-review-title-wrap" style={{ minWidth: 0 }}>
						<span
							className="turn-review-title"
							style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
							title={headerTitle}
						>
							{headerTitle}
						</span>
						{headerStats.add > 0 && <span className="turn-diff-stat-add">+{headerStats.add}</span>}
						{headerStats.del > 0 && <span className="turn-diff-stat-del">-{headerStats.del}</span>}
						{isLoading && <span className="scm-diff-loading">{t("scmLoading")}</span>}
					</div>
					<div className="turn-review-header-actions">
						{viewMode !== "history" && selected && (
							<>
								<button
									type="button"
									className="turn-diff-btn mini"
									title={t("scmDiffPrevTip")}
									aria-label={t("scmDiffPrev")}
									disabled={!prevFile}
									onClick={() => prevFile && onShowFileDiff(prevFile)}
								>
									↑
								</button>
								<button
									type="button"
									className="turn-diff-btn mini"
									title={t("scmDiffNextTip")}
									aria-label={t("scmDiffNext")}
									disabled={!nextFile}
									onClick={() => nextFile && onShowFileDiff(nextFile)}
								>
									↓
								</button>
								{!fileDiff?.untracked && !fileDiff?.missing && (
									<button
										type="button"
										className="turn-diff-btn mini"
										style={showBlame ? { borderColor: "var(--accent)", color: "var(--accent)" } : undefined}
										title={t("scmBlameTip")}
										onClick={onToggleBlame}
									>
										{showBlame ? t("scmBlameHide") : t("scmBlame")}
									</button>
								)}
							</>
						)}
						<button type="button" className="turn-review-close" onClick={onClose} aria-label={t("close")}>
							✕
						</button>
					</div>
				</header>

				<div className="turn-review-body">
					{error && <div className="scm-error">{error}</div>}

					{viewMode === "history" && commitParsed?.headerText && !commitLoading && !error && (
						<pre
							className="turn-review-diff-raw"
							style={{ margin: 0, borderRadius: 10, border: "1px solid var(--border-soft)" }}
						>
							{commitParsed.headerText}
						</pre>
					)}

					{viewMode !== "history" && showBlame && selected && !fileDiff?.untracked && !fileDiff?.missing && (
						<div className="turn-review-file-card">
							<div className="turn-review-file-head" style={{ cursor: "default" }}>
								<span className="turn-review-file-base">{t("scmBlame")}</span>
								{blameLoading && <span className="scm-diff-loading">{t("scmBlameLoading")}</span>}
							</div>
							<div className="turn-review-diff-box" style={{ maxHeight: 240, overflowY: "auto" }}>
								{blameLoading && !blameLines && <div className="turn-review-empty">{t("scmBlameLoading")}</div>}
								{!blameLoading && blameError && <div className="scm-error">{blameError}</div>}
								{!blameLoading && !blameError && (!blameLines || blameLines.length === 0) && (
									<div className="turn-review-empty">{t("scmBlameEmpty")}</div>
								)}
								{!blameError && blameLines && blameLines.length > 0 && (
									<pre className="scm-diff-pre" style={{ margin: 0 }}>
										{blameLines.map((bl) => (
											<div
												key={bl.lineNo}
												className="scm-diff-line"
												style={{ display: "flex", gap: 8 }}
												title={`${bl.hash} · ${bl.author} · ${bl.date}`}
											>
												<span style={{ flexShrink: 0, width: 36, textAlign: "right", color: "var(--text-faint)" }}>
													{bl.lineNo}
												</span>
												<span style={{ flexShrink: 0, width: 62, fontFamily: "var(--mono)", color: "var(--accent)" }}>
													{bl.shortHash}
												</span>
												<span
													style={{
														flexShrink: 0,
														maxWidth: 110,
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
							</div>
						</div>
					)}

					{viewMode === "history" && !selectedCommit && !error && (
						<div className="turn-review-empty">{t("scmSelectCommitHint")}</div>
					)}
					{viewMode === "history" && selectedCommit && commitLoading && !error && (
						<div className="turn-review-empty">{t("scmLoading")}</div>
					)}

					{viewMode !== "history" && !selected && !error && (
						<div className="turn-review-empty">{t("scmSelectFileHint")}</div>
					)}
					{viewMode !== "history" && selected && !fileDiff && !error && (
						<div className="turn-review-empty">{t("scmLoading")}</div>
					)}
					{viewMode !== "history" && selected && fileDiff?.missing && (
						<div className="turn-review-empty">{t("scmMissingNote")}</div>
					)}
					{viewMode !== "history" &&
						selected &&
						fileDiff?.untracked &&
						cards.length === 0 &&
						(singleFullPath in fileLinesCache ? (
							<div className="turn-review-empty">{t("scmUntrackedNote")}</div>
						) : (
							<div className="turn-review-empty">{t("scmLoading")}</div>
						))}
					{viewMode !== "history" &&
						selected &&
						fileDiff &&
						!fileDiff.untracked &&
						!fileDiff.missing &&
						cards.length === 0 && <div className="turn-review-empty">{t("scmNoDiff")}</div>}

					{cards.map((card) => {
						const { base, dir } = splitDirAndBase(card.fullPath || card.relPath);
						const isCollapsed = !!collapsedCards[card.key];
						const cachedLines = fileLinesCache[card.fullPath];
						const tailGap =
							card.canExpandOmitted && card.status !== "added" && card.status !== "deleted"
								? computePatchTrailingGap(card.hunks[card.hunks.length - 1], cachedLines)
								: null;

						const handleOpenFile = () => {
							if (!card.fullPath || card.status === "deleted") return;
							const range = card.patch
								? extractFirstChangedLineRange(card.patch)
								: card.status === "added"
									? { startLine: 1, endLine: 1 }
									: null;
							openFilePreview({
								path: card.fullPath,
								name: base || card.relPath,
								startLine: range?.startLine,
								endLine: range?.endLine,
							});
						};

						return (
							<div key={card.key} className="turn-review-file-card">
								<div
									className="turn-review-file-head"
									style={{ cursor: multiCard ? "pointer" : "default" }}
									onClick={() => {
										if (!multiCard) return;
										setCollapsedCards((prev) => ({ ...prev, [card.key]: !prev[card.key] }));
									}}
								>
									<span className="turn-review-caret">{isCollapsed ? <FiChevronRight /> : <FiChevronDown />}</span>
									<span className={`turn-diff-status-dot ${statusDotClass(card.status)}`}>
										{statusLetter(card.status)}
									</span>
									<div className="turn-review-file-path-wrap" title={card.fullPath}>
										<span className="turn-review-file-base">
											{base}
											{card.sectionTag && (
												<span
													style={{
														marginLeft: 6,
														fontSize: 11,
														fontWeight: 500,
														color: "var(--text-muted)",
													}}
												>
													· {card.sectionTag}
												</span>
											)}
										</span>
										{dir && <span className="turn-review-file-dir">{dir}</span>}
									</div>
									{card.additions > 0 && <span className="turn-diff-stat-add">+{card.additions}</span>}
									{card.deletions > 0 && <span className="turn-diff-stat-del">-{card.deletions}</span>}
									{card.fullPath && card.status !== "deleted" && (
										<button
											type="button"
											className="turn-diff-btn mini"
											style={{ flexShrink: 0, whiteSpace: "nowrap" }}
											onClick={(e) => {
												e.stopPropagation();
												handleOpenFile();
											}}
											title={t("toolDiffOpenAtChange")}
										>
											{t("toolDiffOpen")}
										</button>
									)}
								</div>

								{!isCollapsed && (
									<div className="turn-review-diff-box">
										{card.hunks.length === 0 ? (
											<div className="turn-review-diff-raw">{t("toolDiffNoTextDiff")}</div>
										) : (
											<div className="turn-review-diff-inner">
												{card.hunks.map((hunk, hi) => {
													const highlighted = hljs ? highlightDiffHunkLines(hljs, card.fullPath, hunk.lines) : null;
													const gapCount = typeof hunk.gapBefore === "number" ? hunk.gapBefore : 0;
													return (
														<div key={hi} className="turn-review-hunk">
															{card.canExpandOmitted && gapCount > 0 && hunk.gapNewStart !== undefined
																? renderOmittedGap(
																		`${card.key}-hunk-${hi}`,
																		card.fullPath,
																		hunk.gapOldStart ?? hunk.gapNewStart,
																		hunk.gapNewStart,
																		gapCount,
																	)
																: hi > 0 && <div className="turn-review-gap">···</div>}
															{hunk.lines.map((ln, li) => (
																<div key={li} className={`turn-review-line line-${ln.type}`}>
																	<span className="turn-review-ln">{ln.oldNum ?? ""}</span>
																	<span className="turn-review-ln">{ln.newNum ?? ""}</span>
																	<span className="turn-review-sign">
																		{ln.type === "add" ? "+" : ln.type === "del" ? "-" : " "}
																	</span>
																	<code className={highlighted ? "turn-review-code hljs" : "turn-review-code"}>
																		{renderHighlightedDiffLine(
																			highlighted?.[li],
																			ln.text,
																			ln.inlineParts?.map((part) => ({
																				text: part.text,
																				changed: part.changed,
																				markClassName: `turn-review-word-${ln.type === "del" ? "del" : "add"}`,
																			})),
																		)}
																	</code>
																</div>
															))}
														</div>
													);
												})}
												{tailGap && (
													<div className="turn-review-hunk">
														{renderOmittedGap(
															`${card.key}-hunk-tail`,
															card.fullPath,
															tailGap.oldStart,
															tailGap.newStart,
															tailGap.count,
														)}
													</div>
												)}
											</div>
										)}
									</div>
								)}
							</div>
						);
					})}
				</div>
			</aside>
		</div>,
		document.body,
	);
}
