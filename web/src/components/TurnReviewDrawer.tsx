import "../styles/turn-review.css";
import { useEffect, useMemo, useState } from "react";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import type { UiTurnDiff, UiTurnDiffFile } from "../../../server/protocol";
import { appSend } from "../app-globals";
import { fetchTurnDiff, getTurnDiffEntry, useTurnDiffStoreVersion } from "../turn-diff-state";
import { withToken } from "../auth-token";
import { appUrl } from "../base-url";
import { isFilePreviewOpen, openFilePreview } from "../file-preview-bridge";
import { useOverlayZIndex } from "../overlay-stack";
import { useI18n } from "../i18n";
import { getClientId } from "../chat/chat-storage";
import { appConfirm } from "./AppDialog";
import { extractFirstChangedLineRange, parseUnifiedPatch, splitDirAndBase } from "./turn-review-diff";
import {
	highlightDiffHunkLines,
	highlightTextToLines,
	renderHighlightedDiffLine,
	useCodeHighlighter,
} from "../code-highlight";
import {
	CLOSE_TURN_REVIEW_EVENT,
	dispatchCloseTurnReview,
	dispatchOpenTurnReview,
	OPEN_TURN_REVIEW_EVENT,
	TurnDiffSummaryCard,
} from "./TurnDiffSummaryCard";

// 事件与摘要卡片已拆到 TurnDiffSummaryCard.tsx；此处 re-export 保持既有导入路径兼容。
export {
	CLOSE_TURN_REVIEW_EVENT,
	OPEN_TURN_REVIEW_EVENT,
	dispatchCloseTurnReview,
	dispatchOpenTurnReview,
	TurnDiffSummaryCard,
};

export function TurnReviewDrawer({
	turnDiffs,
	isStreaming,
	readOnly,
}: {
	turnDiffs?: UiTurnDiff[];
	isStreaming?: boolean;
	readOnly?: boolean;
}) {
	const { locale, t } = useI18n();
	const zh = locale.startsWith("zh");
	const [open, setOpen] = useState(false);
	const drawerZIndex = useOverlayZIndex(open);
	const [selectedTurnId, setSelectedTurnId] = useState<string>("all");
	const [focusFilePath, setFocusFilePath] = useState<string | null>(null);
	const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => new Set());
	// 省略行展开状态与文件内容缓存（按需通过 /api/file 拉取）
	const [expandedGaps, setExpandedGaps] = useState<Record<string, boolean>>({});
	const [loadingGaps, setLoadingGaps] = useState<Record<string, boolean>>({});
	const [fileLinesCache, setFileLinesCache] = useState<Record<string, string[] | null>>({});
	useTurnDiffStoreVersion();
	const hljs = useCodeHighlighter("", open && (turnDiffs?.length ?? 0) > 0);

	const handleToggleGap = async (gapKey: string, filePath: string) => {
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
			const url = withToken(
				appUrl(`/api/file?clientId=${encodeURIComponent(getClientId())}&path=${encodeURIComponent(filePath)}`),
			);
			const res = await fetch(url);
			if (!res.ok) {
				setFileLinesCache((prev) => ({ ...prev, [filePath]: null }));
			} else {
				const text = await res.text();
				setFileLinesCache((prev) => ({ ...prev, [filePath]: text.replace(/\r\n/g, "\n").split("\n") }));
			}
			setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }));
		} catch {
			setFileLinesCache((prev) => ({ ...prev, [filePath]: null }));
			setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }));
		} finally {
			setLoadingGaps((prev) => ({ ...prev, [gapKey]: false }));
		}
	};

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

	const list = turnDiffs ?? [];

	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (ev as CustomEvent<{ turnId?: string; filePath?: string }>).detail ?? {};
			if (detail.turnId) {
				setSelectedTurnId(detail.turnId);
			} else if (list.length > 0) {
				setSelectedTurnId(list[list.length - 1].turnId);
			}
			setFocusFilePath(detail.filePath ?? null);
			setOpen(true);
		};
		const onClose = () => {
			setOpen(false);
		};
		window.addEventListener(OPEN_TURN_REVIEW_EVENT, onOpen);
		window.addEventListener(CLOSE_TURN_REVIEW_EVENT, onClose);
		return () => {
			window.removeEventListener(OPEN_TURN_REVIEW_EVENT, onOpen);
			window.removeEventListener(CLOSE_TURN_REVIEW_EVENT, onClose);
		};
	}, [list]);

	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				if (e.defaultPrevented || isFilePreviewOpen()) return;
				setOpen(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);

	const visibleItems = useMemo(() => {
		if (selectedTurnId === "all") {
			const out: Array<{ turnId: string; turnIndex: number; file: UiTurnDiffFile }> = [];
			list.forEach((td, idx) => {
				for (const file of td.files) {
					out.push({ turnId: td.turnId, turnIndex: idx + 1, file });
				}
			});
			return out.reverse();
		}
		const idx = list.findIndex((td) => td.turnId === selectedTurnId);
		const target = idx >= 0 ? list[idx] : list[list.length - 1];
		if (!target) return [];
		return target.files.map((file) => ({
			turnId: target.turnId,
			turnIndex: (idx >= 0 ? idx : list.length - 1) + 1,
			file,
		}));
	}, [list, selectedTurnId]);

	// 仅在点击具体文件进入时展开焦点文件；直接点「查看全部 / 审查」时默认全部收起
	useEffect(() => {
		if (!open) return;
		const next = new Set<string>();
		if (focusFilePath) {
			for (const item of visibleItems) {
				if (item.file.path === focusFilePath) {
					next.add(`${item.turnId}:${item.file.path}`);
				}
			}
		}
		setExpandedFiles(next);
	}, [open, selectedTurnId, focusFilePath, visibleItems.length]);

	// 按需拉取被快照省略的 patch：单轮视图预取当前轮，全部视图仅拉已展开文件所在轮次
	useEffect(() => {
		if (!open) return;
		const toFetch = new Set<string>();
		if (selectedTurnId !== "all") {
			for (const item of visibleItems) {
				if (item.file.patchOmitted && !item.file.patch) {
					toFetch.add(item.turnId);
				}
			}
		}
		for (const item of visibleItems) {
			if (!item.file.patchOmitted || item.file.patch) continue;
			if (expandedFiles.has(`${item.turnId}:${item.file.path}`)) {
				toFetch.add(item.turnId);
			}
		}
		for (const turnId of toFetch) {
			fetchTurnDiff(turnId);
		}
	}, [open, selectedTurnId, visibleItems, expandedFiles]);

	if (!open) return null;

	const totals = visibleItems.reduce(
		(acc, item) => {
			acc.additions += item.file.additions;
			acc.deletions += item.file.deletions;
			return acc;
		},
		{ additions: 0, deletions: 0 },
	);

	const toggleFile = (key: string) => {
		setExpandedFiles((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const handleRevertSingle = async (turnId: string, file: UiTurnDiffFile) => {
		if (readOnly || isStreaming || file.reverted) return;
		const ok = await appConfirm(
			zh
				? t("turnReviewRevertFileConfirm", { path: file.displayPath })
				: `Revert ${file.displayPath} to its state before this turn?`,
			{
				title: t("turnReviewRevertFileTitle"),
				confirmText: t("turnDiffRevertConfirmText"),
				danger: true,
			},
		);
		if (!ok) return;
		appSend({ type: "revert_turn_files", turnId, paths: [file.path] });
	};

	const activeTurn = selectedTurnId !== "all" ? list.find((d) => d.turnId === selectedTurnId) : null;
	const canRevertActiveTurn = Boolean(activeTurn && activeTurn.files.some((f) => !f.reverted));

	const handleRevertSelectedTurn = async () => {
		if (readOnly || !activeTurn || isStreaming || !canRevertActiveTurn) return;
		const count = activeTurn.files.filter((f) => !f.reverted).length;
		const ok = await appConfirm(
			zh ? t("turnReviewRevertTurnConfirm", { n: count }) : `Revert ${count} file(s) from this turn?`,
			{
				title: t("turnReviewRevertTurnTitle"),
				confirmText: t("turnDiffRevertConfirmText"),
				danger: true,
			},
		);
		if (!ok) return;
		appSend({ type: "revert_turn_files", turnId: activeTurn.turnId });
	};

	return (
		<div className="turn-review-backdrop" style={{ zIndex: drawerZIndex }} onClick={() => setOpen(false)}>
			<aside
				className="turn-review-drawer"
				onClick={(e) => e.stopPropagation()}
				aria-label={t("turnReviewCodeDiffAria")}
			>
				<header className="turn-review-header">
					<div className="turn-review-title-wrap">
						<span className="turn-review-title">{t("toolDiffReview")}</span>
						<span className="turn-diff-stat-add">+{totals.additions}</span>
						<span className="turn-diff-stat-del">-{totals.deletions}</span>
					</div>
					<div className="turn-review-header-actions">
						{!readOnly && canRevertActiveTurn && (
							<button
								type="button"
								className="turn-diff-btn subtle"
								disabled={isStreaming}
								onClick={() => void handleRevertSelectedTurn()}
							>
								{t("turnReviewRevertTurnBtn")}
							</button>
						)}
						<button type="button" className="turn-review-close" onClick={() => setOpen(false)} aria-label="Close">
							✕
						</button>
					</div>
				</header>

				<div className="turn-review-filter-bar">
					<select
						className="turn-review-turn-select"
						value={selectedTurnId}
						onChange={(e) => {
							setFocusFilePath(null);
							setSelectedTurnId(e.target.value);
						}}
					>
						<option value="all">
							{zh ? t("turnReviewAllTurns", { n: list.length }) : `All turns (${list.length})`}
						</option>
						{list.map((td, idx) => (
							<option key={td.turnId} value={td.turnId}>
								{zh
									? t("turnReviewTurnOption", { idx: idx + 1, n: td.files.length })
									: `Turn ${idx + 1} · ${td.files.length} files`}
								{td.userPreview ? ` — ${td.userPreview.slice(0, 26)}` : ""}
							</option>
						))}
					</select>
				</div>

				<div className="turn-review-body">
					{visibleItems.length === 0 ? (
						<div className="turn-review-empty">{t("turnReviewEmpty")}</div>
					) : (
						visibleItems.map(({ turnId, turnIndex, file }) => {
							const key = `${turnId}:${file.path}`;
							const isOpen = expandedFiles.has(key);
							const cachedEntry = getTurnDiffEntry(turnId);
							const cachedFile = cachedEntry.turnDiff?.files.find((f) => f.path === file.path);
							const resolvedPatch = file.patch || cachedFile?.patch || "";
							const waitingPatch = Boolean(file.patchOmitted && !resolvedPatch);
							const hunks = isOpen && !waitingPatch ? parseUnifiedPatch(resolvedPatch) : [];
							const fullPath = file.path || file.displayPath;
							const { base, dir } = splitDirAndBase(fullPath);
							return (
								<div key={key} className={`turn-review-file-card ${file.reverted ? "reverted" : ""}`}>
									<div
										className="turn-review-file-head"
										onClick={() => {
											if (window.getSelection()?.toString()) return;
											toggleFile(key);
										}}
									>
										<span className="turn-review-caret">{isOpen ? <FiChevronDown /> : <FiChevronRight />}</span>
										<span className={`turn-diff-status-dot status-${file.status}`}>
											{file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M"}
										</span>
										<div className="turn-review-file-path-wrap" title={fullPath}>
											<span className="turn-review-file-base">{base}</span>
											{dir && <span className="turn-review-file-dir">{dir}</span>}
										</div>
										{selectedTurnId === "all" && (
											<span className="turn-review-turn-badge">
												{zh ? t("turnReviewTurnBadge", { idx: turnIndex }) : `T${turnIndex}`}
											</span>
										)}
										<span className="turn-diff-stat-add">+{file.additions}</span>
										<span className="turn-diff-stat-del">-{file.deletions}</span>
										{!file.reverted ? (
											!readOnly && (
												<button
													type="button"
													className="turn-diff-btn mini"
													style={{ flexShrink: 0, whiteSpace: "nowrap" }}
													disabled={isStreaming}
													onClick={(e) => {
														e.stopPropagation();
														void handleRevertSingle(turnId, file);
													}}
													title={t("turnReviewRevertFileTip")}
												>
													{t("turnReviewUndo")}
												</button>
											)
										) : (
											<span className="turn-diff-reverted-tag">{t("turnDiffRevertedTag")}</span>
										)}
										{file.status !== "deleted" && fullPath && (
											<button
												type="button"
												className="turn-diff-btn mini"
												style={{ flexShrink: 0, whiteSpace: "nowrap" }}
												onClick={(e) => {
													e.stopPropagation();
													const range = extractFirstChangedLineRange(resolvedPatch);
													openFilePreview({
														path: fullPath,
														name: base || fullPath,
														startLine: range?.startLine,
														endLine: range?.endLine,
													});
												}}
												title={t("toolDiffOpenAtChange")}
											>
												{t("toolDiffOpen")}
											</button>
										)}
									</div>

									{isOpen && (
										<div className="turn-review-diff-box">
											{waitingPatch ? (
												<div className="turn-review-diff-raw">
													{cachedEntry.status === "error" ? (
														<>
															<span>{cachedEntry.error || (zh ? "加载变更失败" : "Failed to load diff")}</span>{" "}
															<button
																type="button"
																className="turn-diff-btn mini"
																onClick={() => fetchTurnDiff(turnId, undefined, true)}
															>
																{zh ? "重试" : "Retry"}
															</button>
														</>
													) : zh ? (
														"正在加载变更内容…"
													) : (
														"Loading diff…"
													)}
												</div>
											) : hunks.length === 0 ? (
												<div className="turn-review-diff-raw">{resolvedPatch || t("toolDiffNoTextDiff")}</div>
											) : (
												<div className="turn-review-diff-inner">
													{hunks.map((hunk, hi) => {
														const gapCount = typeof hunk.gapBefore === "number" ? hunk.gapBefore : 0;
														const highlighted = hljs ? highlightDiffHunkLines(hljs, file.path, hunk.lines) : null;
														return (
															<div key={hi} className="turn-review-hunk">
																{gapCount > 0 &&
																	renderOmittedGap(
																		`${turnId}:${file.path}:${hi}`,
																		file.path,
																		hunk.gapOldStart ?? 1,
																		hunk.gapNewStart ?? 1,
																		gapCount,
																	)}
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
																					markClassName: `turn-review-word-${ln.type}`,
																				})),
																			)}
																		</code>
																	</div>
																))}
															</div>
														);
													})}
													{!file.truncated &&
														file.status !== "deleted" &&
														(() => {
															const lastHunk = hunks[hunks.length - 1];
															let tailOldStart = lastHunk.oldStart;
															let tailNewStart = lastHunk.newStart;
															for (const ln of lastHunk.lines) {
																if (typeof ln.oldNum === "number") tailOldStart = ln.oldNum + 1;
																if (typeof ln.newNum === "number") tailNewStart = ln.newNum + 1;
															}
															return (
																<div className="turn-review-hunk">
																	{renderOmittedGap(
																		`${turnId}:${file.path}:tail`,
																		file.path,
																		tailOldStart,
																		tailNewStart,
																		null,
																	)}
																</div>
															);
														})()}
												</div>
											)}
											{file.truncated && <div className="turn-review-truncated">{t("turnReviewDiffTruncated")}</div>}
										</div>
									)}
								</div>
							);
						})
					)}
				</div>
			</aside>
		</div>
	);
}
