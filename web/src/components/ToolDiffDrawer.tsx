import "../styles/turn-review.css";
import { useEffect, useMemo, useState } from "react";
import { FiChevronDown } from "react-icons/fi";
import { withToken } from "../auth-token";
import { appUrl } from "../base-url";
import type { DiffWordToken, FileDiffData } from "../file-diff";
import { isFilePreviewOpen, openFilePreview } from "../file-preview-bridge";
import { useI18n } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import { getClientId } from "../chat/chat-storage";
import {
	highlightDiffHunkLines,
	highlightTextToLines,
	renderHighlightedDiffLine,
	useCodeHighlighter,
} from "../code-highlight";
import {
	CLOSE_TOOL_DIFF_EVENT,
	dispatchCloseToolDiff,
	dispatchOpenToolDiff,
	OPEN_TOOL_DIFF_EVENT,
} from "./tool-diff-events";

// 事件桥已拆到 tool-diff-events.ts；此处 re-export 保持既有导入路径兼容。
export { CLOSE_TOOL_DIFF_EVENT, OPEN_TOOL_DIFF_EVENT, dispatchCloseToolDiff, dispatchOpenToolDiff };

interface ReviewLine {
	type: "ctx" | "add" | "del";
	oldNum?: number;
	newNum?: number;
	text: string;
	tokens?: DiffWordToken[];
}

interface ReviewHunk {
	header: string;
	lines: ReviewLine[];
	/** 该 hunk 之前省略的未改动行数（有真实行号且大于 0 时可展开） */
	gapBefore?: number;
	gapOldStart?: number;
	gapNewStart?: number;
}

function splitDirAndBase(displayPath: string): { base: string; dir: string } {
	const norm = displayPath.replace(/\\/g, "/");
	const slash = norm.lastIndexOf("/");
	if (slash < 0) return { base: norm, dir: "" };
	return { base: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

/**
 * 将 FileDiffData（edit/write 解析结果）转换为与 TurnReviewDrawer 一致的 Hunk 结构。
 * lineOffsetOrStarts:
 * - number：兼容旧调用，所有无显式行号 hunk 共用该 0-based 行偏移
 * - ReadonlyArray<number | null>：逐 hunk 的 1-based 真实起始行号；为 null 时留空不显示伪造行号
 * - null / undefined：未定位到真实行号时，无显式行号的 hunk 留空不显示
 */
export function buildReviewHunks(
	data: FileDiffData,
	lineOffsetOrStarts: number | ReadonlyArray<number | null> | null = null,
): ReviewHunk[] {
	// 新建/覆写文件且无 hunks 时，直接按 content 逐行渲染为新增行
	if (data.isWrite && (!Array.isArray(data.hunks) || data.hunks.length === 0) && typeof data.content === "string") {
		const rawLines = data.content.replace(/\r\n/g, "\n").split("\n");
		return [
			{
				header: "",
				lines: rawLines.map((text, idx) => ({
					type: "add",
					newNum: idx + 1,
					text,
				})),
			},
		];
	}

	const sourceHunks = Array.isArray(data.hunks) ? data.hunks : [];
	const hunks: ReviewHunk[] = [];

	// 当传入逐 hunk 的新文件起始行号时，按新行号升序累计增删净差，推算每个 hunk 对应的旧文件起始行号
	const oldStartByIndex = new Map<number, number>();
	if (Array.isArray(lineOffsetOrStarts)) {
		const located = sourceHunks
			.map((hunk, idx) => {
				const newStart = lineOffsetOrStarts[idx];
				if (typeof newStart !== "number" || newStart < 1) return null;
				const rawLines = Array.isArray(hunk.lines) ? hunk.lines : [];
				let addCount = 0;
				let delCount = 0;
				for (const line of rawLines) {
					if (line.type === "add") addCount++;
					else if (line.type === "del") delCount++;
				}
				return { idx, newStart, delta: addCount - delCount };
			})
			.filter((item): item is { idx: number; newStart: number; delta: number } => item !== null)
			.sort((a, b) => a.newStart - b.newStart || a.idx - b.idx);

		let cumulativeDelta = 0;
		for (const item of located) {
			oldStartByIndex.set(item.idx, Math.max(1, item.newStart - cumulativeDelta));
			cumulativeDelta += item.delta;
		}
	}

	for (let hi = 0; hi < sourceHunks.length; hi++) {
		const hunk = sourceHunks[hi];
		const lines: ReviewLine[] = [];
		const rawLines = Array.isArray(hunk.lines) ? hunk.lines : [];
		const hasExplicitLine = rawLines.some(
			(l) => l.type !== "header" && (l.newLineNum !== undefined || l.oldLineNum !== undefined),
		);

		let curOld: number | null = null;
		let curNew: number | null = null;
		const fixedOffset = typeof lineOffsetOrStarts === "number" ? lineOffsetOrStarts : 0;

		if (hasExplicitLine) {
			curOld = 1;
			curNew = 1;
		} else if (typeof lineOffsetOrStarts === "number") {
			curOld = 1 + fixedOffset;
			curNew = 1 + fixedOffset;
		} else if (Array.isArray(lineOffsetOrStarts)) {
			const resolvedNew = lineOffsetOrStarts[hi];
			if (typeof resolvedNew === "number" && resolvedNew >= 1) {
				curNew = resolvedNew;
				curOld = oldStartByIndex.get(hi) ?? resolvedNew;
			}
		}

		for (const line of rawLines) {
			if (line.type === "header") continue;
			if (line.type === "add") {
				const newNum =
					line.newLineNum !== undefined ? line.newLineNum + fixedOffset : curNew !== null ? curNew++ : undefined;
				lines.push({
					type: "add",
					newNum,
					text: line.content,
					tokens: line.tokens,
				});
			} else if (line.type === "del") {
				const oldNum =
					line.oldLineNum !== undefined ? line.oldLineNum + fixedOffset : curOld !== null ? curOld++ : undefined;
				lines.push({
					type: "del",
					oldNum,
					text: line.content,
					tokens: line.tokens,
				});
			} else {
				const oldNum =
					line.oldLineNum !== undefined ? line.oldLineNum + fixedOffset : curOld !== null ? curOld++ : undefined;
				const newNum =
					line.newLineNum !== undefined ? line.newLineNum + fixedOffset : curNew !== null ? curNew++ : undefined;
				lines.push({
					type: "ctx",
					oldNum,
					newNum,
					text: line.content,
				});
			}
		}

		if (lines.length > 0) {
			hunks.push({ header: hunk.header, lines });
		}
	}

	// 计算各 hunk 之前的省略行数（以新文件行号为主，避免纯新增 hunk 之后漏算间距）
	let prevEndOld: number | undefined;
	let prevEndNew: number | undefined;
	for (let i = 0; i < hunks.length; i++) {
		const hunk = hunks[i];
		let firstOld: number | undefined;
		let firstNew: number | undefined;
		let endOld: number | undefined;
		let endNew: number | undefined;
		for (const ln of hunk.lines) {
			if (ln.oldNum !== undefined) {
				if (firstOld === undefined) firstOld = ln.oldNum;
				endOld = ln.oldNum + 1;
			}
			if (ln.newNum !== undefined) {
				if (firstNew === undefined) firstNew = ln.newNum;
				endNew = ln.newNum + 1;
			}
		}
		if (i === 0) {
			if (!data.isWrite && firstNew !== undefined && firstNew > 1) {
				hunk.gapBefore = firstNew - 1;
				hunk.gapOldStart = 1;
				hunk.gapNewStart = 1;
			}
		} else if (prevEndNew !== undefined && firstNew !== undefined && firstNew > prevEndNew) {
			hunk.gapBefore = firstNew - prevEndNew;
			hunk.gapOldStart = prevEndOld ?? firstOld;
			hunk.gapNewStart = prevEndNew;
		} else if (
			prevEndNew === undefined &&
			prevEndOld !== undefined &&
			firstOld !== undefined &&
			firstOld > prevEndOld
		) {
			hunk.gapBefore = firstOld - prevEndOld;
			hunk.gapOldStart = prevEndOld;
		}
		if (endOld !== undefined) prevEndOld = endOld;
		if (endNew !== undefined) prevEndNew = endNew;
	}

	return hunks;
}

/**
 * 在文件行数组中按整行精确匹配目标行序列，返回 1-based 起始行号；未命中返回 null
 */
function findLineBlock(fileLines: string[], targetLines: string[], startIndex = 0): number | null {
	if (targetLines.length === 0 || targetLines.length > fileLines.length) return null;
	if (!targetLines.some((line) => line.trim().length > 0)) return null;
	const maxStart = fileLines.length - targetLines.length;
	const search = (from: number, to: number): number | null => {
		for (let i = from; i <= to; i++) {
			let matched = true;
			for (let j = 0; j < targetLines.length; j++) {
				if (fileLines[i + j] !== targetLines[j]) {
					matched = false;
					break;
				}
			}
			if (matched) return i + 1;
		}
		return null;
	};
	const clampedStart = Math.max(0, Math.min(startIndex, maxStart));
	return search(clampedStart, maxStart) ?? (clampedStart > 0 ? search(0, clampedStart - 1) : null);
}

/**
 * 逐个 hunk 在当前磁盘文件中定位修改后片段的真实起始行号（1-based），未命中项为 null
 */
export function findHunkStartLines(fileContent: string, data: FileDiffData): Array<number | null> {
	if (data.isWrite) return [1];
	const sourceHunks = Array.isArray(data.hunks) ? data.hunks : [];
	if (sourceHunks.length === 0) return [];
	const fileLines = fileContent.replace(/\r\n/g, "\n").split("\n");
	const results: Array<number | null> = [];
	let searchFrom = 0;

	for (const hunk of sourceHunks) {
		const rawLines = Array.isArray(hunk.lines) ? hunk.lines : [];
		const newLines = rawLines.filter((l) => l.type === "add" || l.type === "context").map((l) => l.content);
		let found = findLineBlock(fileLines, newLines, searchFrom);
		if (found === null) {
			// 纯删除或文件尚未写入/已回滚时，退化尝试匹配旧文本行
			const oldLines = rawLines.filter((l) => l.type === "del" || l.type === "context").map((l) => l.content);
			found = findLineBlock(fileLines, oldLines, searchFrom);
		}
		results.push(found);
		if (found !== null) {
			searchFrom = found - 1 + Math.max(1, newLines.length);
		}
	}

	return results;
}

export interface TrailingGapInfo {
	oldStart?: number;
	newStart: number;
	/** 已知文件总行数时给出精确剩余行数；尚未加载文件时为 null（展开至文件末尾） */
	count: number | null;
}

/**
 * 计算最后一个 hunk 之后的尾部省略行信息。
 * - 无真实新文件行号时返回 null；
 * - 已加载 fileLines 且已到文件末尾（剩余 <= 0）时返回 null；
 * - 已加载 fileLines 且有剩余行时返回精确 count；
 * - 尚未加载 fileLines 时返回 count: null（点击后按需拉取并展开至末尾）。
 */
export function computeTrailingGap(
	lastHunk: Pick<ReviewHunk, "lines"> | undefined,
	fileLines: string[] | null | undefined,
): TrailingGapInfo | null {
	if (!lastHunk) return null;
	let tailOldStart: number | undefined;
	let tailNewStart: number | undefined;
	for (const ln of lastHunk.lines) {
		if (typeof ln.oldNum === "number") tailOldStart = ln.oldNum + 1;
		if (typeof ln.newNum === "number") tailNewStart = ln.newNum + 1;
	}
	if (tailNewStart === undefined) return null;
	if (Array.isArray(fileLines)) {
		const totalLines =
			fileLines.length > 0 && fileLines[fileLines.length - 1] === "" ? fileLines.length - 1 : fileLines.length;
		const remaining = totalLines - tailNewStart + 1;
		if (remaining <= 0) return null;
		return { oldStart: tailOldStart, newStart: tailNewStart, count: remaining };
	}
	return { oldStart: tailOldStart, newStart: tailNewStart, count: null };
}

/**
 * 尝试在当前磁盘文件中定位首个修改片段所在行号（1-based），用于将局部 edit_file diff 映射到真实文件行号
 */
export function findSnippetStartLine(fileContent: string, data: FileDiffData): number | null {
	return findHunkStartLines(fileContent, data)[0] ?? null;
}

export function ToolDiffDrawer() {
	const { locale, t } = useI18n();
	const zh = locale.startsWith("zh");
	const [data, setData] = useState<FileDiffData | null>(null);
	const drawerZIndex = useOverlayZIndex(data !== null);
	const [resolvedHunkStarts, setResolvedHunkStarts] = useState<Array<number | null> | null>(null);
	// 当前打开文件的行缓存与省略行展开态
	const [fileLines, setFileLines] = useState<string[] | null | undefined>(undefined);
	const [expandedGaps, setExpandedGaps] = useState<Record<string, boolean>>({});
	const [loadingGaps, setLoadingGaps] = useState<Record<string, boolean>>({});
	const hljs = useCodeHighlighter(data?.filePath || "", Boolean(data));

	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (ev as CustomEvent<FileDiffData>).detail;
			if (!detail) return;
			setData(detail);
			setResolvedHunkStarts(null);
			setFileLines(undefined);
			setExpandedGaps({});
			setLoadingGaps({});
		};
		const onClose = () => {
			setData(null);
		};
		window.addEventListener(OPEN_TOOL_DIFF_EVENT, onOpen);
		window.addEventListener(CLOSE_TOOL_DIFF_EVENT, onClose);

		return () => {
			window.removeEventListener(OPEN_TOOL_DIFF_EVENT, onOpen);
			window.removeEventListener(CLOSE_TOOL_DIFF_EVENT, onClose);
		};
	}, []);

	useEffect(() => {
		if (!data) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				if (e.defaultPrevented || isFilePreviewOpen()) return;
				setData(null);
			}
		};
		window.addEventListener("keydown", onKey);

		return () => window.removeEventListener("keydown", onKey);
	}, [data]);

	// 尝试拉取当前文件内容，将无显式行号的局部 edit_file diff 逐 hunk 映射到文件真实行号
	useEffect(() => {
		if (!data?.filePath || data.isWrite) return;
		const hasExplicitLine =
			Array.isArray(data.hunks) &&
			data.hunks.some(
				(h) =>
					Array.isArray(h.lines) &&
					h.lines.some((l) => l.type !== "header" && (l.newLineNum !== undefined || l.oldLineNum !== undefined)),
			);
		if (hasExplicitLine) return;
		let cancelled = false;
		const url = withToken(
			appUrl(`/api/file?clientId=${encodeURIComponent(getClientId())}&path=${encodeURIComponent(data.filePath)}`),
		);
		fetch(url)
			.then((res) => (res.ok ? res.text() : null))
			.then((text) => {
				if (cancelled) return;
				if (text == null) {
					setFileLines(null);
					return;
				}
				setFileLines(text.replace(/\r\n/g, "\n").split("\n"));
				const starts = findHunkStartLines(text, data);
				if (starts.some((s) => s !== null)) setResolvedHunkStarts(starts);
			})
			.catch(() => {
				if (!cancelled) setFileLines(null);
			});

		return () => {
			cancelled = true;
		};
	}, [data]);

	const hunks = useMemo(() => {
		if (!data) return [];
		return buildReviewHunks(data, resolvedHunkStarts);
	}, [data, resolvedHunkStarts]);

	if (!data) return null;

	const filePath = data.filePath || "";

	const handleToggleGap = async (gapKey: string) => {
		if (expandedGaps[gapKey]) {
			setExpandedGaps((prev) => ({ ...prev, [gapKey]: false }));
			return;
		}
		if (fileLines !== undefined || !filePath) {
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
				setFileLines(null);
			} else {
				const text = await res.text();
				setFileLines(text.replace(/\r\n/g, "\n").split("\n"));
			}
			setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }));
		} catch {
			setFileLines(null);
			setExpandedGaps((prev) => ({ ...prev, [gapKey]: true }));
		} finally {
			setLoadingGaps((prev) => ({ ...prev, [gapKey]: false }));
		}
	};

	const renderOmittedGap = (
		gapKey: string,
		oldStart: number | undefined,
		newStart: number | undefined,
		count: number | null,
	) => {
		const canExpand = Boolean(filePath && newStart !== undefined);
		if (!canExpand) {
			if (count === null) return null;
			return <div className="turn-review-gap">{t("turnReviewExpandUnchanged", { n: count })}</div>;
		}
		const isGapExpanded = !!expandedGaps[gapKey];
		const isGapLoading = !!loadingGaps[gapKey];
		let slice: string[] | null = null;
		if (isGapExpanded && Array.isArray(fileLines)) {
			if (count !== null) {
				slice = fileLines.slice(Math.max(0, newStart! - 1), Math.max(0, newStart! - 1 + count));
			} else {
				const end =
					fileLines.length > 0 && fileLines[fileLines.length - 1] === "" ? fileLines.length - 1 : fileLines.length;
				slice = end >= newStart! ? fileLines.slice(Math.max(0, newStart! - 1), end) : [];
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
					onClick={() => void handleToggleGap(gapKey)}
				>
					{label}
				</button>
				{isGapExpanded &&
					(slice ? (
						slice.map((text, idx) => (
							<div key={`gap-${idx}`} className="turn-review-line line-ctx turn-review-line-expanded">
								<span className="turn-review-ln">{oldStart !== undefined ? oldStart + idx : ""}</span>
								<span className="turn-review-ln">{newStart! + idx}</span>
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

	const { base, dir } = splitDirAndBase(filePath || "(unknown)");
	const status = data.isWrite ? "added" : "modified";
	const firstChangedLine = (() => {
		for (const h of hunks) {
			for (const ln of h.lines) {
				if (ln.type === "add" && ln.newNum != null) return ln.newNum;
			}
		}
		return resolvedHunkStarts?.find((s): s is number => s !== null) ?? undefined;
	})();
	const lastChangedLine = (() => {
		let last: number | undefined;
		for (const h of hunks) {
			for (const ln of h.lines) {
				if (ln.type === "add" && ln.newNum != null) last = ln.newNum;
			}
		}
		return last;
	})();

	const handleOpenFile = () => {
		if (!filePath) return;
		openFilePreview({
			path: filePath,
			name: base || filePath,
			startLine: firstChangedLine,
			endLine:
				lastChangedLine && firstChangedLine && lastChangedLine >= firstChangedLine ? lastChangedLine : firstChangedLine,
		});
	};

	return (
		<div className="turn-review-backdrop" style={{ zIndex: drawerZIndex }} onClick={() => setData(null)}>
			<aside className="turn-review-drawer" onClick={(e) => e.stopPropagation()} aria-label={t("toolDiffFileDiff")}>
				<header className="turn-review-header">
					<div className="turn-review-title-wrap">
						<span className="turn-review-title">{t("toolDiffReview")}</span>
						<span className="turn-diff-stat-add">+{data.stats?.additions ?? 0}</span>
						<span className="turn-diff-stat-del">-{data.stats?.deletions ?? 0}</span>
					</div>
					<div className="turn-review-header-actions">
						<button type="button" className="turn-review-close" onClick={() => setData(null)} aria-label="Close">
							✕
						</button>
					</div>
				</header>

				<div className="turn-review-body">
					<div className="turn-review-file-card">
						<div className="turn-review-file-head" style={{ cursor: "default" }}>
							<span className="turn-review-caret">
								<FiChevronDown />
							</span>
							<span className={`turn-diff-status-dot status-${status}`}>{status === "added" ? "A" : "M"}</span>
							<div className="turn-review-file-path-wrap" title={filePath}>
								<span className="turn-review-file-base">{base}</span>
								{dir && <span className="turn-review-file-dir">{dir}</span>}
							</div>
							<span className="turn-diff-stat-add">+{data.stats?.additions ?? 0}</span>
							<span className="turn-diff-stat-del">-{data.stats?.deletions ?? 0}</span>
							{filePath && (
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

						<div className="turn-review-diff-box">
							{hunks.length === 0 ? (
								<div className="turn-review-diff-raw">{t("toolDiffNoTextDiff")}</div>
							) : (
								<div className="turn-review-diff-inner">
									{hunks.map((hunk, hi) => {
										const highlighted = hljs ? highlightDiffHunkLines(hljs, filePath, hunk.lines) : null;
										const gapCount = typeof hunk.gapBefore === "number" ? hunk.gapBefore : 0;
										return (
											<div key={hi} className="turn-review-hunk">
												{gapCount > 0
													? renderOmittedGap(`hunk-${hi}`, hunk.gapOldStart, hunk.gapNewStart, gapCount)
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
																ln.tokens?.map((part) => ({
																	text: part.text,
																	changed: part.type !== "same",
																	markClassName: `turn-review-word-${part.type}`,
																})),
															)}
														</code>
													</div>
												))}
											</div>
										);
									})}
									{!data.isWrite &&
										filePath &&
										(() => {
											const tailGap = computeTrailingGap(hunks[hunks.length - 1], fileLines);
											if (!tailGap) return null;
											return (
												<div className="turn-review-hunk">
													{renderOmittedGap("hunk-tail", tailGap.oldStart, tailGap.newStart, tailGap.count)}
												</div>
											);
										})()}
								</div>
							)}
						</div>
					</div>
				</div>
			</aside>
		</div>
	);
}
