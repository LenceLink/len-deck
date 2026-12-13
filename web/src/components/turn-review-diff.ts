export interface DiffLine {
	type: "ctx" | "add" | "del" | "meta";
	oldNum?: number;
	newNum?: number;
	text: string;
	inlineParts?: Array<{ text: string; changed: boolean }>;
}

export interface DiffHunk {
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
export function computeInlineWordDiff(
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

export function parseUnifiedPatch(patch: string): DiffHunk[] {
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
			!cur &&
			(raw.startsWith("diff --git ") ||
				raw.startsWith("index ") ||
				raw.startsWith("--- ") ||
				raw.startsWith("+++ ") ||
				raw.startsWith("new file mode") ||
				raw.startsWith("deleted file mode"))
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

export function splitDirAndBase(displayPath: string): { base: string; dir: string } {
	const norm = displayPath.replace(/\\/g, "/");
	const slash = norm.lastIndexOf("/");
	if (slash < 0) return { base: norm, dir: "" };
	return { base: norm.slice(slash + 1), dir: norm.slice(0, slash) };
}

/**
 * 从 unified patch 中提取首个改动行区间（1-based），用于打开文件预览时自动定位并高亮
 */
export function extractFirstChangedLineRange(patch: string): { startLine: number; endLine: number } | null {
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
