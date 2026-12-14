import "../styles/turn-review.css";
import { useEffect, useMemo, useState } from "react";
import { withToken } from "../auth-token";
import { appUrl } from "../base-url";
import type { DiffWordToken, FileDiffData } from "../file-diff";
import { isFilePreviewOpen, openFilePreview } from "../file-preview-bridge";
import { useI18n } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import { getClientId } from "../chat/chat-storage";
import { highlightDiffHunkLines, renderHighlightedDiffLine, useCodeHighlighter } from "../code-highlight";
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
}

function splitDirAndBase(displayPath: string): { base: string; dir: string } {
	const norm = displayPath.replace(/\\/g, "/");
	const slash = norm.lastIndexOf("/");
	if (slash < 0) return { base: norm, dir: "" };
	return { base: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

/**
 * 将 FileDiffData（edit/write 解析结果）转换为与 TurnReviewDrawer 一致的 Hunk 结构
 */
export function buildReviewHunks(data: FileDiffData, lineOffset = 0): ReviewHunk[] {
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

	for (const hunk of sourceHunks) {
		const lines: ReviewLine[] = [];
		const rawLines = Array.isArray(hunk.lines) ? hunk.lines : [];
		let fallbackOld = 1;
		let fallbackNew = 1;

		for (const line of rawLines) {
			if (line.type === "header") continue;
			if (line.type === "add") {
				const baseNew = line.newLineNum ?? fallbackNew++;
				lines.push({
					type: "add",
					newNum: baseNew + lineOffset,
					text: line.content,
					tokens: line.tokens,
				});
			} else if (line.type === "del") {
				const baseOld = line.oldLineNum ?? fallbackOld++;
				lines.push({
					type: "del",
					oldNum: baseOld + lineOffset,
					text: line.content,
					tokens: line.tokens,
				});
			} else {
				const baseOld = line.oldLineNum ?? fallbackOld++;
				const baseNew = line.newLineNum ?? fallbackNew++;
				lines.push({
					type: "ctx",
					oldNum: baseOld + lineOffset,
					newNum: baseNew + lineOffset,
					text: line.content,
				});
			}
		}

		if (lines.length > 0) {
			hunks.push({ header: hunk.header, lines });
		}
	}

	return hunks;
}

/**
 * 尝试在当前磁盘文件中定位修改后的新文本所在行号（1-based），用于将局部 edit_file diff 映射到真实文件行号
 */
export function findSnippetStartLine(fileContent: string, data: FileDiffData): number | null {
	if (data.isWrite) return 1;
	const firstHunk = Array.isArray(data.hunks) ? data.hunks[0] : undefined;
	if (!firstHunk || !Array.isArray(firstHunk.lines)) return null;
	const newLines = firstHunk.lines.filter((l) => l.type === "add" || l.type === "context").map((l) => l.content);
	if (newLines.length === 0) return null;
	const normFile = fileContent.replace(/\r\n/g, "\n");
	const needle = newLines.join("\n");
	if (!needle.trim()) return null;
	const idx = normFile.indexOf(needle);
	if (idx < 0) return null;
	let line = 1;
	for (let i = 0; i < idx; i++) {
		if (normFile.charCodeAt(i) === 10) line++;
	}
	return line;
}

export function ToolDiffDrawer() {
	const { locale, t } = useI18n();
	const zh = locale.startsWith("zh");
	const [data, setData] = useState<FileDiffData | null>(null);
	const drawerZIndex = useOverlayZIndex(data !== null);
	const [resolvedStartLine, setResolvedStartLine] = useState<number | null>(null);
	const hljs = useCodeHighlighter(data?.filePath || "", Boolean(data));

	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (ev as CustomEvent<FileDiffData>).detail;
			if (!detail) return;
			setData(detail);
			setResolvedStartLine(null);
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

	// 尝试拉取当前文件内容，将无显式行号的局部 edit_file diff 映射到文件真实行号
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
				if (cancelled || text == null) return;
				const start = findSnippetStartLine(text, data);
				if (start != null) setResolvedStartLine(start);
			})
			.catch(() => {});

		return () => {
			cancelled = true;
		};
	}, [data]);

	const hunks = useMemo(() => {
		if (!data) return [];
		const offset = resolvedStartLine != null ? Math.max(0, resolvedStartLine - 1) : 0;
		return buildReviewHunks(data, offset);
	}, [data, resolvedStartLine]);

	if (!data) return null;

	const filePath = data.filePath || "";
	const { base, dir } = splitDirAndBase(filePath || "(unknown)");
	const status = data.isWrite ? "added" : "modified";
	const firstChangedLine = (() => {
		for (const h of hunks) {
			for (const ln of h.lines) {
				if (ln.type === "add" && ln.newNum != null) return ln.newNum;
			}
		}
		return resolvedStartLine ?? undefined;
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
							<span className="turn-review-caret">▾</span>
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
										return (
											<div key={hi} className="turn-review-hunk">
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
								</div>
							)}
						</div>
					</div>
				</div>
			</aside>
		</div>
	);
}
