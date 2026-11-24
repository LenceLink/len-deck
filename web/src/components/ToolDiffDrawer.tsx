import { useEffect, useMemo, useState } from "react";
import { withToken } from "../auth-token";
import { appUrl } from "../base-url";
import type { FileChangeData } from "../file-diff";
import { openFilePreview } from "../file-preview-bridge";
import { useI18n } from "../i18n";
import { getClientId } from "../use-chat";

export const OPEN_TOOL_DIFF_EVENT = "pi:open-tool-diff";

/**
 * 触发打开工具编辑差异抽屉（样式与「审查」抽屉一致）
 */
export function dispatchOpenToolDiff(data: FileChangeData): void {
	window.dispatchEvent(new CustomEvent<FileChangeData>(OPEN_TOOL_DIFF_EVENT, { detail: data }));
}

interface ReviewLine {
	type: "ctx" | "add" | "del";
	oldNum?: number;
	newNum?: number;
	text: string;
	inlineParts?: Array<{ text: string; changed: boolean }>;
}

interface ReviewHunk {
	header: string;
	lines: ReviewLine[];
}

function tokenizeForWordDiff(line: string): string[] {
	return line.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]+/g) ?? [line];
}

/**
 * 对相邻删除行与新增行计算词级 LCS 高亮，复用与 TurnReviewDrawer 一致的视觉效果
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

function splitDirAndBase(displayPath: string): { base: string; dir: string } {
	const norm = displayPath.replace(/\\/g, "/");
	const slash = norm.lastIndexOf("/");
	if (slash < 0) return { base: norm, dir: "" };
	return { base: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

/**
 * 将 FileChangeData 的 diff 行转换为与 TurnReviewDrawer 一致的 Hunk 结构，并附带词级高亮
 */
function buildReviewHunks(data: FileChangeData, lineOffset: number): ReviewHunk[] {
	const hunks: ReviewHunk[] = [];
	let cur: ReviewHunk | null = null;
	let fallbackOld = 1;
	let fallbackNew = 1;

	for (const line of data.lines) {
		if (line.type === "hunk") {
			cur = { header: line.content, lines: [] };
			hunks.push(cur);
			continue;
		}
		if (!cur) {
			cur = { header: "", lines: [] };
			hunks.push(cur);
		}
		if (line.type === "add") {
			const baseNew = line.newLine ?? fallbackNew++;
			cur.lines.push({
				type: "add",
				newNum: baseNew + lineOffset,
				text: line.content,
			});
		} else if (line.type === "remove") {
			const baseOld = line.oldLine ?? fallbackOld++;
			cur.lines.push({
				type: "del",
				oldNum: baseOld + lineOffset,
				text: line.content,
			});
		} else {
			const baseOld = line.oldLine ?? fallbackOld++;
			const baseNew = line.newLine ?? fallbackNew++;
			cur.lines.push({
				type: "ctx",
				oldNum: baseOld + lineOffset,
				newNum: baseNew + lineOffset,
				text: line.content,
			});
		}
	}

	// 为相邻 del/add 块计算词级高亮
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
			const pairCount = Math.min(addStart - delStart, idx - addStart);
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

/**
 * 尝试在当前磁盘文件中定位修改后的新文本所在行号（1-based），用于将局部 edit diff 映射到真实文件行号
 */
function findSnippetStartLine(fileContent: string, data: FileChangeData): number | null {
	if (data.kind === "write") return 1;
	const newLines = data.lines.filter((l) => l.type === "add" || l.type === "context").map((l) => l.content);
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
	const { locale } = useI18n();
	const zh = locale.startsWith("zh");
	const [data, setData] = useState<FileChangeData | null>(null);
	const [resolvedStartLine, setResolvedStartLine] = useState<number | null>(null);

	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (ev as CustomEvent<FileChangeData>).detail;
			if (!detail) return;
			setData(detail);
			setResolvedStartLine(null);
		};
		window.addEventListener(OPEN_TOOL_DIFF_EVENT, onOpen);
		return () => window.removeEventListener(OPEN_TOOL_DIFF_EVENT, onOpen);
	}, []);

	useEffect(() => {
		if (!data) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setData(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [data]);

	// 尝试拉取当前文件内容，将无行号的局部 edit_file diff 映射到文件真实行号
	useEffect(() => {
		if (!data?.path) return;
		const hasExplicitLine = data.lines.some((l) => l.type !== "hunk" && (l.newLine !== undefined || l.oldLine !== undefined));
		if (hasExplicitLine || data.kind === "write") return;
		let cancelled = false;
		const url = withToken(
			appUrl(`/api/file?clientId=${encodeURIComponent(getClientId())}&path=${encodeURIComponent(data.path)}`),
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

	const { base, dir } = splitDirAndBase(data.path || "(unknown)");
	const status = data.kind === "write" ? "added" : "modified";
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
		if (!data.path) return;
		setData(null);
		openFilePreview({
			path: data.path,
			name: base || data.path,
			startLine: firstChangedLine,
			endLine: lastChangedLine && firstChangedLine && lastChangedLine >= firstChangedLine ? lastChangedLine : firstChangedLine,
		});
	};

	return (
		<div className="turn-review-backdrop" onClick={() => setData(null)}>
			<aside
				className="turn-review-drawer"
				onClick={(e) => e.stopPropagation()}
				aria-label={zh ? "文件变更差异" : "File Diff"}
			>
				<header className="turn-review-header">
					<div className="turn-review-title-wrap">
						<span className="turn-review-title">{zh ? "审查" : "Review"}</span>
						<span className="turn-diff-stat-add">+{data.stats.additions}</span>
						<span className="turn-diff-stat-del">-{data.stats.deletions}</span>
					</div>
					<div className="turn-review-header-actions">
						{data.path && (
							<button type="button" className="turn-diff-btn subtle" onClick={handleOpenFile}>
								{zh ? "打开文件" : "Open File"}
							</button>
						)}
						<button type="button" className="turn-review-close" onClick={() => setData(null)} aria-label="Close">
							✕
						</button>
					</div>
				</header>

				<div className="turn-review-body">
					<div className="turn-review-file-card">
						<div className="turn-review-file-head" style={{ cursor: "default" }}>
							<span className="turn-review-caret">▾</span>
							<span className={`turn-diff-status-dot status-${status}`}>
								{status === "added" ? "A" : "M"}
							</span>
							<div className="turn-review-file-path-wrap" title={data.path}>
								<span className="turn-review-file-base">{base}</span>
								{dir && <span className="turn-review-file-dir">{dir}</span>}
							</div>
							<span className="turn-diff-stat-add">+{data.stats.additions}</span>
							<span className="turn-diff-stat-del">-{data.stats.deletions}</span>
						</div>

						<div className="turn-review-diff-box">
							{hunks.length === 0 ? (
								<div className="turn-review-diff-raw">{zh ? "无文本差异" : "No text diff"}</div>
							) : (
								hunks.map((hunk, hi) => (
									<div key={hi} className="turn-review-hunk">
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
								))
							)}
						</div>
					</div>
				</div>
			</aside>
		</div>
	);
}
