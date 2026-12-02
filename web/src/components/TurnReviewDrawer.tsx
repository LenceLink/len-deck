import "../styles/turn-review.css";
import { useEffect, useMemo, useState } from "react";
import type { UiTurnDiff, UiTurnDiffFile } from "../../../server/protocol";
import { appSend } from "../app-globals";
import { withToken } from "../auth-token";
import { appUrl } from "../base-url";
import { isFilePreviewOpen, openFilePreview } from "../file-preview-bridge";
import { useI18n } from "../i18n";
import { getClientId } from "../use-chat";
import { appConfirm } from "./AppDialog";

export const OPEN_TURN_REVIEW_EVENT = "pi:open-turn-review";

export function dispatchOpenTurnReview(turnId?: string, filePath?: string) {
	window.dispatchEvent(new CustomEvent(OPEN_TURN_REVIEW_EVENT, { detail: { turnId, filePath } }));
}

interface DiffLine {
	type: "ctx" | "add" | "del" | "meta";
	oldNum?: number;
	newNum?: number;
	text: string;
	inlineParts?: Array<{ text: string; changed: boolean }>;
}

interface DiffHunk {
	header: string;
	oldStart: number;
	newStart: number;
	lines: DiffLine[];
	gapBefore?: number;
	gapOldStart?: number;
	gapNewStart?: number;
}

function tokenizeForWordDiff(line: string): string[] {
	return line.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]+/g) ?? [line];
}

/**
 * 对相邻的删除行与新增行做轻量词级 LCS 高亮
 */
function computeInlineWordDiff(
	oldLine: string,
	newLine: string,
): { oldParts: Array<{ text: string; changed: boolean }>; newParts: Array<{ text: string; changed: boolean }> } | null {
	if (oldLine.length > 400 || newLine.length > 400) return null;
	const a = tokenizeForWordDiff(oldLine);
	const b = tokenizeForWordDiff(newLine);
	if (a.length * b.length > 4000) return null;

	const m = a.length;
	const n = b.length;
	const dp = new Int32Array((m + 1) * (n + 1));
	const w = n + 1;
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			if (a[i] === b[j]) dp[i * w + j] = dp[(i + 1) * w + (j + 1)] + 1;
			else dp[i * w + j] = Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
		}
	}

	const oldParts: Array<{ text: string; changed: boolean }> = [];
	const newParts: Array<{ text: string; changed: boolean }> = [];
	const pushPart = (arr: Array<{ text: string; changed: boolean }>, text: string, changed: boolean) => {
		const last = arr[arr.length - 1];
		if (last && last.changed === changed) last.text += text;
		else arr.push({ text, changed });
	};

	let i = 0;
	let j = 0;
	while (i < m && j < n) {
		if (a[i] === b[j]) {
			pushPart(oldParts, a[i], false);
			pushPart(newParts, b[j], false);
			i++;
			j++;
		} else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
			pushPart(oldParts, a[i], true);
			i++;
		} else {
			pushPart(newParts, b[j], true);
			j++;
		}
	}
	while (i < m) {
		pushPart(oldParts, a[i], true);
		i++;
	}
	while (j < n) {
		pushPart(newParts, b[j], true);
		j++;
	}
	return { oldParts, newParts };
}

function parseUnifiedPatch(patch: string): DiffHunk[] {
	if (!patch) return [];
	const rawLines = patch.split("\n");
	const hunks: DiffHunk[] = [];
	let cur: DiffHunk | null = null;
	let oldLine = 0;
	let newLine = 0;
	let prevOldEnd = 1;
	let prevNewEnd = 1;

	for (const raw of rawLines) {
		if (
			raw.startsWith("diff --git ") ||
			raw.startsWith("index ") ||
			raw.startsWith("--- ") ||
			raw.startsWith("+++ ") ||
			raw.startsWith("new file mode") ||
			raw.startsWith("deleted file mode")
		) {
			continue;
		}
		const hunkMatch = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
		if (hunkMatch) {
			const oldStart = Number.parseInt(hunkMatch[1], 10) || 1;
			const newStart = Number.parseInt(hunkMatch[2], 10) || 1;
			const gap: number = cur ? Math.max(0, oldStart - prevOldEnd) : Math.max(0, oldStart - 1);
			cur = {
				header: raw,
				oldStart,
				newStart,
				lines: [],
				gapBefore: gap,
				gapOldStart: cur ? prevOldEnd : 1,
				gapNewStart: cur ? prevNewEnd : 1,
			};
			hunks.push(cur);
			oldLine = oldStart;
			newLine = newStart;
			prevOldEnd = oldStart;
			prevNewEnd = newStart;
			continue;
		}
		if (!cur) continue;
		if (raw.startsWith("+")) {
			cur.lines.push({ type: "add", newNum: newLine++, text: raw.slice(1) });
			prevNewEnd = newLine;
		} else if (raw.startsWith("-")) {
			cur.lines.push({ type: "del", oldNum: oldLine++, text: raw.slice(1) });
			prevOldEnd = oldLine;
		} else if (raw.startsWith("\\")) {
			cur.lines.push({ type: "meta", text: raw });
		} else {
			const content = raw.startsWith(" ") ? raw.slice(1) : raw;
			if (raw === "" && cur.lines.length > 0 && rawLines[rawLines.length - 1] === raw) continue;
			cur.lines.push({ type: "ctx", oldNum: oldLine++, newNum: newLine++, text: content });
			prevOldEnd = oldLine;
			prevNewEnd = newLine;
		}
	}

	// 为成对的 del/add 块计算词级高亮
	for (const hunk of hunks) {
		let idx = 0;
		while (idx < hunk.lines.length) {
			if (hunk.lines[idx].type !== "del") {
				idx++;
				continue;
			}
			const delStart = idx;
			while (idx < hunk.lines.length && hunk.lines[idx].type === "del") idx++;
			const addStart = idx;
			while (idx < hunk.lines.length && hunk.lines[idx].type === "add") idx++;
			const delCount = addStart - delStart;
			const addCount = idx - addStart;
			const pairCount = Math.min(delCount, addCount);
			for (let k = 0; k < pairCount; k++) {
				const dLine = hunk.lines[delStart + k];
				const aLine = hunk.lines[addStart + k];
				const wordDiff = computeInlineWordDiff(dLine.text, aLine.text);
				if (wordDiff) {
					dLine.inlineParts = wordDiff.oldParts;
					aLine.inlineParts = wordDiff.newParts;
				}
			}
		}
	}

	return hunks;
}

function splitDirAndBase(displayPath: string): { base: string; dir: string } {
	const norm = displayPath.replace(/\\/g, "/");
	const slash = norm.lastIndexOf("/");
	if (slash < 0) return { base: norm, dir: "" };
	return { base: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

/**
 * 从 unified patch 中提取首个改动行区间（1-based），用于打开文件预览时自动定位并高亮
 */
function extractFirstChangedLineRange(patch: string): { startLine: number; endLine: number } | null {
	const hunks = parseUnifiedPatch(patch);
	for (const hunk of hunks) {
		let startLine: number | undefined;
		let endLine: number | undefined;
		for (const ln of hunk.lines) {
			if (ln.type === "add" && ln.newNum != null) {
				if (startLine === undefined) startLine = ln.newNum;
				endLine = ln.newNum;
			} else if (startLine !== undefined) {
				break;
			}
		}
		if (startLine !== undefined) {
			return { startLine, endLine: endLine ?? startLine };
		}
		if (hunk.newStart > 0) {
			return { startLine: hunk.newStart, endLine: hunk.newStart };
		}
	}
	return null;
}

export function TurnDiffSummaryCard({
	diff,
	isStreaming,
}: {
	diff: UiTurnDiff;
	isStreaming?: boolean;
}) {
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const [collapsed, setCollapsed] = useState(true);

	const totals = useMemo(() => {
		let additions = 0;
		let deletions = 0;
		let activeCount = 0;
		for (const f of diff.files) {
			additions += f.additions;
			deletions += f.deletions;
			if (!f.reverted) activeCount++;
		}
		return { additions, deletions, activeCount };
	}, [diff.files]);

	const handleRevertTurn = async () => {
		if (isStreaming || totals.activeCount === 0) return;
		const ok = await appConfirm(
			zh
				? `确定将本轮修改的 ${totals.activeCount} 个文件恢复到修改前状态吗？`
				: `Revert ${totals.activeCount} modified file(s) from this turn?`,
			{
				title: zh ? "撤回本轮文件更改" : "Revert Turn Changes",
				confirmText: zh ? "确认撤回" : "Revert",
				danger: true,
			},
		);
		if (!ok) return;
		appSend({ type: "revert_turn_files", turnId: diff.turnId });
	};

	const previewFiles = diff.files.slice(0, 6);
	const hiddenCount = Math.max(0, diff.files.length - previewFiles.length);

	return (
		<div className="turn-diff-card">
			<div className="turn-diff-card-head">
				<button
					type="button"
					className="turn-diff-card-toggle"
					onClick={() => setCollapsed((v) => !v)}
					title={zh ? "展开/折叠变更列表" : "Toggle changed files"}
				>
					<span className="turn-diff-card-caret">{collapsed ? "▸" : "▾"}</span>
					<span className="turn-diff-card-title">
						{zh ? `已更改 ${diff.files.length} 个文件` : `${diff.files.length} file${diff.files.length > 1 ? "s" : ""} changed`}
					</span>
					<span className="turn-diff-stat-add">+{totals.additions}</span>
					<span className="turn-diff-stat-del">-{totals.deletions}</span>
				</button>
				<div className="turn-diff-card-actions">
					{totals.activeCount > 0 ? (
						<button
							type="button"
							className="turn-diff-btn subtle"
							disabled={isStreaming}
							onClick={() => void handleRevertTurn()}
							title={zh ? "将本轮所有文件恢复至修改前" : "Revert all files in this turn"}
						>
							{zh ? "撤回本轮" : "Undo"}
						</button>
					) : (
						<span className="turn-diff-reverted-pill">{zh ? "已全部撤回" : "Reverted"}</span>
					)}
					<button
						type="button"
						className="turn-diff-btn primary"
						onClick={() => dispatchOpenTurnReview(diff.turnId)}
					>
						{zh ? "审查 ›" : "Review ›"}
					</button>
				</div>
			</div>
			{!collapsed && (
				<div className="turn-diff-file-list">
					{previewFiles.map((f) => {
						const fullPath = f.path || f.displayPath;
						const { base, dir } = splitDirAndBase(fullPath);
						return (
							<button
								key={f.path}
								type="button"
								className={`turn-diff-file-row ${f.reverted ? "reverted" : ""}`}
								title={fullPath}
								onClick={() => dispatchOpenTurnReview(diff.turnId, f.path)}
							>
								<span className={`turn-diff-status-dot status-${f.status}`}>
									{f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"}
								</span>
								<span className="turn-diff-file-name">{base}</span>
								{dir && <span className="turn-diff-file-dir">{dir}</span>}
								<span className="turn-diff-file-stats">
									{f.reverted ? (
										<span className="turn-diff-reverted-tag">{zh ? "已撤回" : "Reverted"}</span>
									) : (
										<>
											<span className="turn-diff-stat-add">+{f.additions}</span>
											<span className="turn-diff-stat-del">-{f.deletions}</span>
										</>
									)}
								</span>
							</button>
						);
					})}
					{hiddenCount > 0 && (
						<button
							type="button"
							className="turn-diff-more-row"
							onClick={() => dispatchOpenTurnReview(diff.turnId)}
						>
							{zh ? `查看全部 ${diff.files.length} 个文件（还有 ${hiddenCount} 个）›` : `View all ${diff.files.length} files ›`}
						</button>
					)}
				</div>
			)}
		</div>
	);
}

export function TurnReviewDrawer({
	turnDiffs,
	isStreaming,
}: {
	turnDiffs?: UiTurnDiff[];
	isStreaming?: boolean;
}) {
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const [open, setOpen] = useState(false);
	const [selectedTurnId, setSelectedTurnId] = useState<string>("all");
	const [focusFilePath, setFocusFilePath] = useState<string | null>(null);
	const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => new Set());
	// 省略行展开状态与文件内容缓存（按需通过 /api/file 拉取）
	const [expandedGaps, setExpandedGaps] = useState<Record<string, boolean>>({});
	const [loadingGaps, setLoadingGaps] = useState<Record<string, boolean>>({});
	const [fileLinesCache, setFileLinesCache] = useState<Record<string, string[] | null>>({});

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
		window.addEventListener(OPEN_TURN_REVIEW_EVENT, onOpen);
		return () => window.removeEventListener(OPEN_TURN_REVIEW_EVENT, onOpen);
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
		return target.files.map((file) => ({ turnId: target.turnId, turnIndex: (idx >= 0 ? idx : list.length - 1) + 1, file }));
	}, [list, selectedTurnId]);

	// 默认展开焦点文件或前 3 个文件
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
		if (next.size === 0) {
			for (const item of visibleItems.slice(0, 3)) {
				next.add(`${item.turnId}:${item.file.path}`);
			}
		}
		setExpandedFiles(next);
	}, [open, selectedTurnId, focusFilePath, visibleItems.length]);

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
		if (isStreaming || file.reverted) return;
		const ok = await appConfirm(
			zh
				? `确定将 ${file.displayPath} 恢复到该轮修改前状态吗？`
				: `Revert ${file.displayPath} to its state before this turn?`,
			{
				title: zh ? "撤回此文件改动" : "Revert File",
				confirmText: zh ? "确认撤回" : "Revert",
				danger: true,
			},
		);
		if (!ok) return;
		appSend({ type: "revert_turn_files", turnId, paths: [file.path] });
	};

	const activeTurn = selectedTurnId !== "all" ? list.find((d) => d.turnId === selectedTurnId) : null;
	const canRevertActiveTurn = Boolean(activeTurn && activeTurn.files.some((f) => !f.reverted));

	const handleRevertSelectedTurn = async () => {
		if (!activeTurn || isStreaming || !canRevertActiveTurn) return;
		const count = activeTurn.files.filter((f) => !f.reverted).length;
		const ok = await appConfirm(
			zh ? `确定撤回该轮的 ${count} 个文件改动吗？` : `Revert ${count} file(s) from this turn?`,
			{
				title: zh ? "撤回整轮改动" : "Revert Turn",
				confirmText: zh ? "确认撤回" : "Revert",
				danger: true,
			},
		);
		if (!ok) return;
		appSend({ type: "revert_turn_files", turnId: activeTurn.turnId });
	};

	return (
		<div className="turn-review-backdrop" onClick={() => setOpen(false)}>
			<aside className="turn-review-drawer" onClick={(e) => e.stopPropagation()} aria-label={zh ? "代码变更审查" : "Code Review"}>
				<header className="turn-review-header">
					<div className="turn-review-title-wrap">
						<span className="turn-review-title">{zh ? "审查" : "Review"}</span>
						<span className="turn-diff-stat-add">+{totals.additions}</span>
						<span className="turn-diff-stat-del">-{totals.deletions}</span>
					</div>
					<div className="turn-review-header-actions">
						{canRevertActiveTurn && (
							<button
								type="button"
								className="turn-diff-btn subtle"
								disabled={isStreaming}
								onClick={() => void handleRevertSelectedTurn()}
							>
								{zh ? "撤回本轮" : "Revert Turn"}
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
						<option value="all">{zh ? `所有轮次（共 ${list.length} 轮）` : `All turns (${list.length})`}</option>
						{list.map((td, idx) => (
							<option key={td.turnId} value={td.turnId}>
								{zh ? `第 ${idx + 1} 轮 · ${td.files.length} 个文件` : `Turn ${idx + 1} · ${td.files.length} files`}
								{td.userPreview ? ` — ${td.userPreview.slice(0, 26)}` : ""}
							</option>
						))}
					</select>
				</div>

				<div className="turn-review-body">
					{visibleItems.length === 0 ? (
						<div className="turn-review-empty">{zh ? "暂无文件更改记录" : "No file changes recorded"}</div>
					) : (
						visibleItems.map(({ turnId, turnIndex, file }) => {
							const key = `${turnId}:${file.path}`;
							const isOpen = expandedFiles.has(key);
							const hunks = isOpen ? parseUnifiedPatch(file.patch) : [];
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
										<span className="turn-review-caret">{isOpen ? "▾" : "▸"}</span>
										<span className={`turn-diff-status-dot status-${file.status}`}>
											{file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M"}
										</span>
										<div className="turn-review-file-path-wrap" title={fullPath}>
											<span className="turn-review-file-base">{base}</span>
											{dir && <span className="turn-review-file-dir">{dir}</span>}
										</div>
										{selectedTurnId === "all" && (
											<span className="turn-review-turn-badge">{zh ? `第${turnIndex}轮` : `T${turnIndex}`}</span>
										)}
										<span className="turn-diff-stat-add">+{file.additions}</span>
										<span className="turn-diff-stat-del">-{file.deletions}</span>
										{!file.reverted ? (
											<button
												type="button"
												className="turn-diff-btn mini"
												style={{ flexShrink: 0, whiteSpace: "nowrap" }}
												disabled={isStreaming}
												onClick={(e) => {
													e.stopPropagation();
													void handleRevertSingle(turnId, file);
												}}
												title={zh ? "撤回此文件" : "Revert this file"}
											>
												{zh ? "撤回" : "Undo"}
											</button>
										) : (
											<span className="turn-diff-reverted-tag">{zh ? "已撤回" : "Reverted"}</span>
										)}
										{file.status !== "deleted" && fullPath && (
											<button
												type="button"
												className="turn-diff-btn mini"
												style={{ flexShrink: 0, whiteSpace: "nowrap" }}
												onClick={(e) => {
													e.stopPropagation();
													const range = extractFirstChangedLineRange(file.patch);
													openFilePreview({
														path: fullPath,
														name: base || fullPath,
														startLine: range?.startLine,
														endLine: range?.endLine,
													});
												}}
												title={zh ? "打开文件并定位改动位置" : "Open file at changed lines"}
											>
												{zh ? "打开" : "Open"}
											</button>
										)}
									</div>

									{isOpen && (
										<div className="turn-review-diff-box">
											{hunks.length === 0 ? (
												<div className="turn-review-diff-raw">{file.patch || (zh ? "无文本差异" : "No text diff")}</div>
											) : (
												hunks.map((hunk, hi) => {
													const gapKey = `${turnId}:${file.path}:${hi}`;
													const isGapExpanded = !!expandedGaps[gapKey];
													const isGapLoading = !!loadingGaps[gapKey];
													const cachedLines = fileLinesCache[file.path];
													const gapCount = typeof hunk.gapBefore === "number" ? hunk.gapBefore : 0;
													const gapOldStart = hunk.gapOldStart ?? 1;
													const gapNewStart = hunk.gapNewStart ?? 1;
													const expandedSlice =
														isGapExpanded && Array.isArray(cachedLines) && gapCount > 0
															? cachedLines.slice(Math.max(0, gapNewStart - 1), Math.max(0, gapNewStart - 1 + gapCount))
															: null;
													return (
														<div key={hi} className="turn-review-hunk">
															{gapCount > 0 && (
																<>
																	<button
																		type="button"
																		className="turn-review-gap turn-review-gap-btn"
																		disabled={isGapLoading}
																		onClick={() => void handleToggleGap(gapKey, file.path)}
																	>
																		{isGapLoading
																			? zh
																				? "··· 正在加载省略代码 ···"
																				: "··· Loading omitted lines ···"
																			: isGapExpanded
																				? zh
																					? `··· 收起 ${gapCount} 行未改动代码 ···`
																					: `··· Collapse ${gapCount} unchanged lines ···`
																				: zh
																					? `··· 展开省略的 ${gapCount} 行未改动代码 ···`
																					: `··· Expand ${gapCount} unchanged lines ···`}
																	</button>
																	{isGapExpanded &&
																		(expandedSlice ? (
																			expandedSlice.map((text, idx) => (
																				<div key={`gap-${idx}`} className="turn-review-line line-ctx turn-review-line-expanded">
																					<span className="turn-review-ln">{gapOldStart + idx}</span>
																					<span className="turn-review-ln">{gapNewStart + idx}</span>
																					<span className="turn-review-sign"> </span>
																					<code className="turn-review-code">{text}</code>
																				</div>
																			))
																		) : (
																			<div className="turn-review-gap">
																				{zh ? "无法读取当前文件内容（文件可能已删除或移动）" : "Unable to load current file content"}
																			</div>
																		))}
																</>
															)}
														{hunk.lines.map((ln, li) => (
															<div key={li} className={`turn-review-line line-${ln.type}`}>
																<span className="turn-review-ln">{ln.oldNum ?? ""}</span>
																<span className="turn-review-ln">{ln.newNum ?? ""}</span>
																<span className="turn-review-sign">
																	{ln.type === "add" ? "+" : ln.type === "del" ? "-" : " "}
																</span>
																<code className="turn-review-code">
																	{ln.inlineParts
																		? ln.inlineParts.map((part, pi) =>
																				part.changed ? (
																					<mark key={pi} className={`turn-review-word-${ln.type}`}>
																						{part.text}
																					</mark>
																				) : (
																					<span key={pi}>{part.text}</span>
																				),
																			)
																		: ln.text}
																</code>
															</div>
														))}
														</div>
													);
												})
											)}
											{file.truncated && (
												<div className="turn-review-truncated">{zh ? "（差异内容过长，已截断展示）" : "(Diff truncated)"}</div>
											)}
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
