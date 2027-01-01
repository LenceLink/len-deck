import "../../styles/turn-review.css";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import type { ScmCommit, ScmFile, StatInfo } from "../scm-diff-utils";
import type { ScmFileDiff } from "./ScmDiffPanel";
import {
	computePatchTrailingGap,
	countUnifiedPatchStats,
	inferScmFileStatus,
	resolveScmFilePath,
	splitCommitPatchByFile,
	type ScmReviewStatus,
} from "./scm-review-diff";
import type { ScmBlameLine } from "./scm-text-parsers";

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
	/** 当前仓库全部变更文件（变更模式下全部平铺展示在抽屉里，默认只展开点开的那个） */
	files: ScmFile[];
	statMap: Map<string, StatInfo>;
	selected: ScmFile | null;
	selectedCommit: ScmCommit | null;
	commitDetail: string;
	commitLoading: boolean;
	diffLoading: boolean;
	fileDiff: ScmFileDiff | null;
	fileDiffCache: Record<string, ScmFileDiff>;
	loadingDiffPaths: Record<string, boolean>;
	onRequestFileDiff: (file: ScmFile) => void;
	showBlame: boolean;
	onToggleBlame: () => void;
	error: string | null;
	blameLoading: boolean;
	blameLines: ScmBlameLine[] | null;
	blameError: string | null;
	onClose: () => void;
}

interface DiffSection {
	key: string;
	label?: string;
	patch?: string;
	hunks: DiffHunk[];
	canExpandOmitted: boolean;
}

interface FileCardModel {
	key: string;
	file?: ScmFile;
	relPath: string;
	fullPath: string;
	status: ScmReviewStatus;
	additions: number;
	deletions: number;
	loading: boolean;
	missing: boolean;
	untracked: boolean;
	hasLoadedDiff: boolean;
	sections: DiffSection[];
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
 * 与 TurnReviewDrawer / ToolDiffDrawer 完全统一的右侧「审查」抽屉：
 * - 变更模式下将所有变更文件以折叠卡片平铺展示，自动展开点开的文件并滚入视野，其余默认收起；
 * - 点击任意收起卡片时按需拉取 diff 并展开，支持同时展开多个文件；
 * - 支持词级行内高亮、语法高亮、段间与尾部省略行展开、右上角「打开」跳转到改动行。
 */
export function ScmDiffDrawer(props: ScmDiffDrawerProps) {
	const {
		open,
		escapeDisabled = false,
		repoRoot,
		viewMode,
		files,
		statMap,
		selected,
		selectedCommit,
		commitDetail,
		commitLoading,
		diffLoading,
		fileDiff,
		fileDiffCache,
		loadingDiffPaths,
		onRequestFileDiff,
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
	const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
	const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

	const hljs = useCodeHighlighter("", open);

	const handleEscape = useCallback(() => {
		if (isFilePreviewOpen()) return;
		onClose();
	}, [onClose]);

	useEscapeKey(handleEscape, open && !escapeDisabled);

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

	// 拆解历史提交多文件 patch
	const commitParsed = useMemo(
		() => (viewMode === "history" && commitDetail ? splitCommitPatchByFile(commitDetail) : null),
		[viewMode, commitDetail],
	);

	// 打开抽屉或切换点开的目标时：仅自动展开目标卡片，其余默认收起，并将目标卡滚入视野
	const selectedFileKey = selected ? `file:${selected.path}` : "";
	const commitFirstKey =
		viewMode === "history" && commitParsed && commitParsed.files.length > 0
			? `commit:0:${commitParsed.files[0].path}`
			: "";

	useEffect(() => {
		if (!open) return;
		setExpandedGaps({});
		setLoadingGaps({});
		if (viewMode === "history") {
			setExpandedKeys(commitFirstKey ? new Set([commitFirstKey]) : new Set());
			return;
		}
		if (selectedFileKey) {
			setExpandedKeys(new Set([selectedFileKey]));
			const timer = window.setTimeout(() => {
				cardRefs.current[selectedFileKey]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
			}, 40);
			return () => window.clearTimeout(timer);
		}
		setExpandedKeys(new Set());
	}, [open, viewMode, selectedFileKey, commitFirstKey]);

	// 对当前所有展开中的变更文件卡片，按需预拉取文件内容以精确展示尾部省略行与未跟踪新文件
	useEffect(() => {
		if (!open || viewMode === "history") return;
		let cancelled = false;
		for (const key of expandedKeys) {
			if (!key.startsWith("file:")) continue;
			const relPath = key.slice("file:".length);
			const diffEntry = (fileDiff && fileDiff.file.path === relPath ? fileDiff : null) ?? fileDiffCache[relPath];
			if (diffEntry?.missing) continue;
			const fullPath = resolveScmFilePath(repoRoot, relPath);
			if (!fullPath || fullPath in fileLinesCache) continue;
			void fetchFileLines(fullPath).then((lines) => {
				if (cancelled) return;
				setFileLinesCache((prev) => (fullPath in prev ? prev : { ...prev, [fullPath]: lines }));
			});
		}
		return () => {
			cancelled = true;
		};
	}, [open, viewMode, expandedKeys, fileDiff, fileDiffCache, repoRoot, fileLinesCache, fetchFileLines]);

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

	// 组装全部卡片模型（历史提交多文件 / 变更模式全部改动文件）
	const cards = useMemo<FileCardModel[]>(() => {
		if (viewMode === "history") {
			if (!commitParsed) return [];
			return commitParsed.files.map((f, idx) => ({
				key: `commit:${idx}:${f.path}`,
				relPath: f.path,
				fullPath: resolveScmFilePath(repoRoot, f.path),
				status: f.status,
				additions: f.additions,
				deletions: f.deletions,
				loading: false,
				missing: false,
				untracked: false,
				hasLoadedDiff: true,
				sections: [
					{
						key: `commit-sec-${idx}`,
						patch: f.patch,
						hunks: parseUnifiedPatch(f.patch),
						canExpandOmitted: false,
					},
				],
			}));
		}

		// 若选中文件不在 files 中也兜底补上，保证不会空白
		const list: ScmFile[] = selected && !files.some((f) => f.path === selected.path) ? [selected, ...files] : files;

		return list.map((f) => {
			const fullPath = resolveScmFilePath(repoRoot, f.path);
			const status = inferScmFileStatus(f);
			const diffEntry = (fileDiff && fileDiff.file.path === f.path ? fileDiff : null) ?? fileDiffCache[f.path] ?? null;
			const isSelected = selected?.path === f.path;
			const loading = Boolean(loadingDiffPaths[f.path] || (isSelected && diffLoading && !diffEntry));
			const stat = statMap.get(f.path);

			const sections: DiffSection[] = [];
			let computedAdd = 0;
			let computedDel = 0;

			if (diffEntry && !diffEntry.missing) {
				if (diffEntry.untracked) {
					const cached = fileLinesCache[fullPath];
					if (Array.isArray(cached)) {
						const trimmed = cached.length > 0 && cached[cached.length - 1] === "" ? cached.slice(0, -1) : cached;
						computedAdd = trimmed.length;
						sections.push({
							key: `untracked-${f.path}`,
							hunks: [
								{
									header: "",
									oldStart: 1,
									newStart: 1,
									lines: trimmed.map((text, idx) => ({ type: "add", newNum: idx + 1, text })),
								},
							],
							canExpandOmitted: false,
						});
					}
				} else {
					const both = Boolean(diffEntry.staged && diffEntry.worktree);
					if (diffEntry.staged) {
						const st = countUnifiedPatchStats(diffEntry.staged);
						computedAdd += st.additions;
						computedDel += st.deletions;
						sections.push({
							key: `staged-${f.path}`,
							label: both ? t("scmStaged") : undefined,
							patch: diffEntry.staged,
							hunks: parseUnifiedPatch(diffEntry.staged),
							canExpandOmitted: !both,
						});
					}
					if (diffEntry.worktree) {
						const st = countUnifiedPatchStats(diffEntry.worktree);
						computedAdd += st.additions;
						computedDel += st.deletions;
						sections.push({
							key: `worktree-${f.path}`,
							label: both ? t("scmUnstaged") : undefined,
							patch: diffEntry.worktree,
							hunks: parseUnifiedPatch(diffEntry.worktree),
							canExpandOmitted: true,
						});
					}
				}
			}

			return {
				key: `file:${f.path}`,
				file: f,
				relPath: f.path,
				fullPath,
				status,
				additions: stat ? stat.add : computedAdd,
				deletions: stat ? stat.del : computedDel,
				loading,
				missing: Boolean(diffEntry?.missing),
				untracked: Boolean(diffEntry?.untracked),
				hasLoadedDiff: Boolean(diffEntry),
				sections,
			};
		});
	}, [
		viewMode,
		commitParsed,
		files,
		selected,
		repoRoot,
		fileDiff,
		fileDiffCache,
		loadingDiffPaths,
		diffLoading,
		statMap,
		fileLinesCache,
		t,
	]);

	const headerStats = useMemo(() => {
		let add = 0;
		let del = 0;
		for (const c of cards) {
			add += c.additions;
			del += c.deletions;
		}
		return { add, del };
	}, [cards]);

	const toggleCard = useCallback(
		(card: FileCardModel) => {
			setExpandedKeys((prev) => {
				const next = new Set(prev);
				if (next.has(card.key)) {
					next.delete(card.key);
				} else {
					next.add(card.key);
					if (card.file && !card.hasLoadedDiff && !card.loading) {
						onRequestFileDiff(card.file);
					}
				}
				return next;
			});
		},
		[onRequestFileDiff],
	);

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
	const isHeaderLoading = viewMode === "history" ? commitLoading : diffLoading && cards.length === 0;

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
						{isHeaderLoading && <span className="scm-diff-loading">{t("scmLoading")}</span>}
					</div>
					<div className="turn-review-header-actions">
						{viewMode !== "history" && selected && !fileDiff?.untracked && !fileDiff?.missing && (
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
								<span className="turn-review-file-base">
									{t("scmBlame")} · {selected.path}
								</span>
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
					{viewMode !== "history" && cards.length === 0 && !error && (
						<div className="turn-review-empty">{t("scmSelectFileHint")}</div>
					)}

					{cards.map((card) => {
						const { base, dir } = splitDirAndBase(card.fullPath || card.relPath);
						const isExpanded = expandedKeys.has(card.key);
						const cachedLines = fileLinesCache[card.fullPath];

						const handleOpenFile = () => {
							if (!card.fullPath || card.status === "deleted") return;
							const firstPatch = card.sections.find((s) => s.patch)?.patch;
							const range = firstPatch
								? extractFirstChangedLineRange(firstPatch)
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
							<div
								key={card.key}
								ref={(el) => {
									cardRefs.current[card.key] = el;
								}}
								className="turn-review-file-card"
							>
								<div className="turn-review-file-head" onClick={() => toggleCard(card)}>
									<span className="turn-review-caret">{isExpanded ? <FiChevronDown /> : <FiChevronRight />}</span>
									<span className={`turn-diff-status-dot ${statusDotClass(card.status)}`}>
										{statusLetter(card.status)}
									</span>
									<div className="turn-review-file-path-wrap" title={card.fullPath}>
										<span className="turn-review-file-base">{base}</span>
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

								{isExpanded && (
									<div className="turn-review-diff-box">
										{card.loading ? (
											<div className="turn-review-diff-raw">{t("scmLoading")}</div>
										) : card.missing ? (
											<div className="turn-review-diff-raw">{t("scmMissingNote")}</div>
										) : card.untracked && card.sections.length === 0 ? (
											<div className="turn-review-diff-raw">
												{card.fullPath in fileLinesCache ? t("scmUntrackedNote") : t("scmLoading")}
											</div>
										) : !card.hasLoadedDiff ? (
											<div className="turn-review-diff-raw">{t("scmLoading")}</div>
										) : card.sections.length === 0 ? (
											<div className="turn-review-diff-raw">{t("scmNoDiff")}</div>
										) : (
											card.sections.map((sec) => {
												const tailGap =
													sec.canExpandOmitted && card.status !== "added" && card.status !== "deleted"
														? computePatchTrailingGap(sec.hunks[sec.hunks.length - 1], cachedLines)
														: null;
												return (
													<div key={sec.key}>
														{sec.label && <div className="scm-diff-section">{sec.label}</div>}
														{sec.hunks.length === 0 ? (
															<div className="turn-review-diff-raw">{t("toolDiffNoTextDiff")}</div>
														) : (
															<div className="turn-review-diff-inner">
																{sec.hunks.map((hunk, hi) => {
																	const highlighted = hljs
																		? highlightDiffHunkLines(hljs, card.fullPath, hunk.lines)
																		: null;
																	const gapCount = typeof hunk.gapBefore === "number" ? hunk.gapBefore : 0;
																	return (
																		<div key={hi} className="turn-review-hunk">
																			{sec.canExpandOmitted && gapCount > 0 && hunk.gapNewStart !== undefined
																				? renderOmittedGap(
																						`${card.key}-${sec.key}-hunk-${hi}`,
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
																			`${card.key}-${sec.key}-hunk-tail`,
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
												);
											})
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
