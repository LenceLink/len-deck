export interface DiffWordToken {
	type: "same" | "add" | "del";
	text: string;
}

export interface DiffLine {
	type: "add" | "del" | "context" | "header";
	oldLineNum?: number;
	newLineNum?: number;
	content: string;
	tokens?: DiffWordToken[];
}

export interface DiffHunk {
	header: string;
	lines: DiffLine[];
}

export interface FileDiffStats {
	additions: number;
	deletions: number;
	totalLines?: number;
	isNewFile?: boolean;
}

export interface FileDiffData {
	filePath: string;
	toolName: string;
	isWrite: boolean;
	language: string;
	stats: FileDiffStats;
	hunks: DiffHunk[];
	content?: string;
	isStreamingPartial?: boolean;
}

const EXT_LANG_MAP: Record<string, string> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	html: "html",
	htm: "html",
	css: "css",
	scss: "scss",
	less: "less",
	py: "python",
	rs: "rust",
	go: "go",
	java: "java",
	c: "c",
	cpp: "cpp",
	h: "c",
	hpp: "cpp",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	yml: "yaml",
	yaml: "yaml",
	toml: "toml",
	md: "markdown",
	sql: "sql",
	xml: "xml",
	svg: "svg",
};

export function detectLanguage(filePath?: string): string {
	if (!filePath) return "plaintext";
	const ext = filePath.split(".").pop()?.toLowerCase();
	return (ext && EXT_LANG_MAP[ext]) || "plaintext";
}

/** 识别文件读取类工具名（兼容 pi / agy / claude-code 等多引擎命名） */
export function isFileReadTool(toolName: string): boolean {
	const lower = toolName.toLowerCase();
	return lower === "read" || lower === "read_file" || lower === "view_file";
}

/** 识别文件写入类工具名 */
export function isFileWriteTool(toolName: string): boolean {
	const lower = toolName.toLowerCase();
	return lower === "write" || lower === "write_file" || lower === "write_to_file" || lower === "create_file";
}

/** 识别文件编辑/补丁类工具名 */
export function isFileEditTool(toolName: string): boolean {
	const lower = toolName.toLowerCase();
	return (
		lower === "edit" ||
		lower === "edit_file" ||
		lower === "patch" ||
		lower === "replace_file_content" ||
		lower === "multi_replace_file_content" ||
		lower === "str_replace_editor"
	);
}

/** 识别文件变更类工具名（写入或编辑） */
export function isFileMutationTool(toolName: string): boolean {
	return isFileWriteTool(toolName) || isFileEditTool(toolName);
}

const TOKEN_SPLIT_REGEX = /\s+|[a-zA-Z0-9_$]+|[^\s\w]/g;

export function unescapeJsonString(text: string): string {
	if (!text) return "";
	return text.replace(/\\([nrtbfv\\/"]|u[0-9a-fA-F]{4})/g, (_, escapeSeq: string) => {
		switch (escapeSeq) {
			case "n":
				return "\n";
			case "r":
				return "\r";
			case "t":
				return "\t";
			case "b":
				return "\b";
			case "f":
				return "\f";
			case "v":
				return "\v";
			case "\\":
				return "\\";
			case "/":
				return "/";
			case '"':
				return '"';
			default:
				if (escapeSeq.startsWith("u")) {
					try {
						return String.fromCharCode(parseInt(escapeSeq.slice(1), 16));
					} catch {
						return `\\${escapeSeq}`;
					}
				}
				return `\\${escapeSeq}`;
		}
	});
}

export function computeWordDiff(
	oldText: string,
	newText: string,
): { oldTokens: DiffWordToken[]; newTokens: DiffWordToken[] } {
	if (!oldText || !newText || oldText.length > 800 || newText.length > 800) {
		return {
			oldTokens: [{ type: "del", text: oldText }],
			newTokens: [{ type: "add", text: newText }],
		};
	}

	const oldWords = oldText.match(TOKEN_SPLIT_REGEX) || [oldText];
	const newWords = newText.match(TOKEN_SPLIT_REGEX) || [newText];

	const n = oldWords.length;
	const m = newWords.length;

	if (n * m > 4000) {
		return {
			oldTokens: [{ type: "del", text: oldText }],
			newTokens: [{ type: "add", text: newText }],
		};
	}

	const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = 1; i <= n; i++) {
		for (let j = 1; j <= m; j++) {
			if (oldWords[i - 1] === newWords[j - 1]) {
				dp[i][j] = dp[i - 1][j - 1] + 1;
			} else {
				dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
			}
		}
	}

	const commonCount = dp[n][m];
	const maxLen = Math.max(n, m);
	if (maxLen > 0 && commonCount / maxLen < 0.25) {
		return {
			oldTokens: [{ type: "del", text: oldText }],
			newTokens: [{ type: "add", text: newText }],
		};
	}

	const oldTokens: DiffWordToken[] = [];
	const newTokens: DiffWordToken[] = [];

	let i = n;
	let j = m;
	const oldAcc: DiffWordToken[] = [];
	const newAcc: DiffWordToken[] = [];

	while (i > 0 || j > 0) {
		if (i > 0 && j > 0 && oldWords[i - 1] === newWords[j - 1]) {
			oldAcc.push({ type: "same", text: oldWords[i - 1] });
			newAcc.push({ type: "same", text: newWords[j - 1] });
			i--;
			j--;
		} else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
			newAcc.push({ type: "add", text: newWords[j - 1] });
			j--;
		} else if (i > 0) {
			oldAcc.push({ type: "del", text: oldWords[i - 1] });
			i--;
		}
	}

	oldAcc.reverse();
	newAcc.reverse();

	for (const token of oldAcc) {
		const last = oldTokens[oldTokens.length - 1];
		if (last && last.type === token.type) {
			last.text += token.text;
		} else {
			oldTokens.push({ ...token });
		}
	}
	for (const token of newAcc) {
		const last = newTokens[newTokens.length - 1];
		if (last && last.type === token.type) {
			last.text += token.text;
		} else {
			newTokens.push({ ...token });
		}
	}

	return { oldTokens, newTokens };
}

const SDK_DISPLAY_DIFF_RE = /^([+\- ])(\s*\d+)?\s(.*)$/;

export function parseUnifiedDiffText(diffText: string): { hunks: DiffHunk[]; stats: FileDiffStats } {
	const hunks: DiffHunk[] = [];
	let currentHunk: DiffHunk | null = null;
	let additions = 0;
	let deletions = 0;

	let oldLine = 1;
	let newLine = 1;

	const rawLines = diffText.split("\n");

	let pendingDels: DiffLine[] = [];
	let pendingAdds: DiffLine[] = [];

	const flushWordDiff = () => {
		if (pendingDels.length === 1 && pendingAdds.length === 1) {
			const { oldTokens, newTokens } = computeWordDiff(pendingDels[0].content, pendingAdds[0].content);
			pendingDels[0].tokens = oldTokens;
			pendingAdds[0].tokens = newTokens;
		}
		pendingDels = [];
		pendingAdds = [];
	};

	const ensureHunk = (header = "@@ Changes @@") => {
		if (!currentHunk) {
			currentHunk = {
				header,
				lines: [],
			};
			hunks.push(currentHunk);
		}
		return currentHunk;
	};

	for (const raw of rawLines) {
		if (raw.startsWith("---") || raw.startsWith("+++") || raw.startsWith("===") || raw.startsWith("Index:")) {
			continue;
		}

		if (raw.startsWith("@@")) {
			flushWordDiff();
			const match = /@@\s*-(\d+)(?:,\d+)?\s*\+(\d+)(?:,\d+)?\s*@@(.*)/.exec(raw);
			if (match) {
				oldLine = parseInt(match[1], 10);
				newLine = parseInt(match[2], 10);
			}
			currentHunk = {
				header: raw.trim(),
				lines: [],
			};
			hunks.push(currentHunk);
			continue;
		}

		if (/^\s+\.\.\.\s*$/.test(raw)) {
			flushWordDiff();
			currentHunk = {
				header: "@@ ... @@",
				lines: [],
			};
			hunks.push(currentHunk);
			continue;
		}

		const sdkMatch = SDK_DISPLAY_DIFF_RE.exec(raw);
		if (sdkMatch) {
			const prefix = sdkMatch[1];
			const numStr = sdkMatch[2] ? sdkMatch[2].trim() : undefined;
			const explicitLineNum = numStr ? parseInt(numStr, 10) : undefined;
			const text = sdkMatch[3];

			const hunk = ensureHunk();

			if (prefix === "+") {
				additions++;
				const lineNum = explicitLineNum ?? newLine++;
				const line: DiffLine = {
					type: "add",
					newLineNum: lineNum,
					content: text,
				};
				hunk.lines.push(line);
				pendingAdds.push(line);
			} else if (prefix === "-") {
				deletions++;
				const lineNum = explicitLineNum ?? oldLine++;
				const line: DiffLine = {
					type: "del",
					oldLineNum: lineNum,
					content: text,
				};
				hunk.lines.push(line);
				pendingDels.push(line);
			} else {
				flushWordDiff();
				const lineNum = explicitLineNum ?? oldLine++;
				if (!explicitLineNum) newLine++;
				const line: DiffLine = {
					type: "context",
					oldLineNum: lineNum,
					newLineNum: lineNum,
					content: text,
				};
				hunk.lines.push(line);
			}
			continue;
		}

		if (raw.length > 0) {
			const prefix = raw[0];
			const text = raw.slice(1);
			const hunk = ensureHunk();

			if (prefix === "+") {
				additions++;
				const line: DiffLine = {
					type: "add",
					newLineNum: newLine++,
					content: text,
				};
				hunk.lines.push(line);
				pendingAdds.push(line);
			} else if (prefix === "-") {
				deletions++;
				const line: DiffLine = {
					type: "del",
					oldLineNum: oldLine++,
					content: text,
				};
				hunk.lines.push(line);
				pendingDels.push(line);
			} else if (prefix === " ") {
				flushWordDiff();
				const line: DiffLine = {
					type: "context",
					oldLineNum: oldLine++,
					newLineNum: newLine++,
					content: text,
				};
				hunk.lines.push(line);
			}
		}
	}

	flushWordDiff();

	return {
		hunks,
		stats: { additions, deletions },
	};
}

/** 对单组 oldLines/newLines 做行级 LCS diff，还原真实上下文行与增删统计 */
function diffLinesLcs(oldLines: string[], newLines: string[]): { lines: DiffLine[]; additions: number; deletions: number } {
	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
		prefix++;
	}
	let suffix = 0;
	while (
		suffix < oldLines.length - prefix &&
		suffix < newLines.length - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	) {
		suffix++;
	}

	const midOld = oldLines.slice(prefix, oldLines.length - suffix);
	const midNew = newLines.slice(prefix, newLines.length - suffix);
	const lines: DiffLine[] = [];
	let additions = 0;
	let deletions = 0;

	for (let i = 0; i < prefix; i++) {
		lines.push({ type: "context", content: oldLines[i] });
	}

	const pendingDels: DiffLine[] = [];
	const pendingAdds: DiffLine[] = [];
	const flushWordDiff = () => {
		if (pendingDels.length === 1 && pendingAdds.length === 1) {
			const { oldTokens, newTokens } = computeWordDiff(pendingDels[0].content, pendingAdds[0].content);
			pendingDels[0].tokens = oldTokens;
			pendingAdds[0].tokens = newTokens;
		}
		pendingDels.length = 0;
		pendingAdds.length = 0;
	};

	const n = midOld.length;
	const m = midNew.length;
	if (n === 0 && m === 0) {
		// 无差异
	} else if (n * m > 200_000) {
		// 超大改动块保护，避免浏览器主线程卡顿
		for (const line of midOld) {
			deletions++;
			lines.push({ type: "del", content: line });
		}
		for (const line of midNew) {
			additions++;
			lines.push({ type: "add", content: line });
		}
	} else {
		const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
		for (let i = 1; i <= n; i++) {
			const row = dp[i];
			const prevRow = dp[i - 1];
			const oLine = midOld[i - 1];
			for (let j = 1; j <= m; j++) {
				if (oLine === midNew[j - 1]) {
					row[j] = prevRow[j - 1] + 1;
				} else {
					row[j] = prevRow[j] >= row[j - 1] ? prevRow[j] : row[j - 1];
				}
			}
		}

		const midOps: Array<{ type: "context" | "del" | "add"; content: string }> = [];
		let i = n;
		let j = m;
		while (i > 0 || j > 0) {
			if (i > 0 && j > 0 && midOld[i - 1] === midNew[j - 1]) {
				midOps.push({ type: "context", content: midOld[i - 1] });
				i--;
				j--;
			} else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
				midOps.push({ type: "add", content: midNew[j - 1] });
				j--;
			} else {
				midOps.push({ type: "del", content: midOld[i - 1] });
				i--;
			}
		}
		midOps.reverse();

		for (const op of midOps) {
			if (op.type === "context") {
				flushWordDiff();
				lines.push({ type: "context", content: op.content });
			} else if (op.type === "del") {
				deletions++;
				const line: DiffLine = { type: "del", content: op.content };
				lines.push(line);
				pendingDels.push(line);
			} else {
				additions++;
				const line: DiffLine = { type: "add", content: op.content };
				lines.push(line);
				pendingAdds.push(line);
			}
		}
		flushWordDiff();
	}

	for (let i = oldLines.length - suffix; i < oldLines.length; i++) {
		lines.push({ type: "context", content: oldLines[i] });
	}

	return { lines, additions, deletions };
}

export function buildHunksFromEdits(edits: Array<{ oldText?: string; newText?: string }>): {
	hunks: DiffHunk[];
	stats: FileDiffStats;
} {
	const hunks: DiffHunk[] = [];
	let additions = 0;
	let deletions = 0;

	edits.forEach((edit, idx) => {
		const oldText = typeof edit.oldText === "string" ? edit.oldText : "";
		const newText = typeof edit.newText === "string" ? edit.newText : "";

		const oldLines = oldText ? oldText.split("\n") : [];
		const newLines = newText ? newText.split("\n") : [];

		const diff = diffLinesLcs(oldLines, newLines);
		additions += diff.additions;
		deletions += diff.deletions;

		hunks.push({
			header: `@@ Hunk #${idx + 1} (${oldLines.length} lines -> ${newLines.length} lines) @@`,
			lines: diff.lines,
		});
	});

	return {
		hunks,
		stats: { additions, deletions },
	};
}

export function parseFileMutationArgs(
	toolName: string,
	argsText?: string,
	details?: unknown,
	output?: string,
): FileDiffData | null {
	const isWrite = isFileWriteTool(toolName);
	const isEdit = isFileEditTool(toolName);

	if (!isWrite && !isEdit) {
		return null;
	}

	let path = "";
	let isStreamingPartial = false;

	let parsedArgs: Record<string, unknown> | null = null;
	if (argsText) {
		try {
			parsedArgs = JSON.parse(argsText) as Record<string, unknown>;
			for (const key of ["path", "file_path", "filePath", "Path", "TargetFile", "AbsolutePath"]) {
				if (typeof parsedArgs[key] === "string" && (parsedArgs[key] as string).trim()) {
					path = parsedArgs[key] as string;
					break;
				}
			}
		} catch {
			isStreamingPartial = true;
			const match = /"(?:path|file_path|filePath|Path|TargetFile|AbsolutePath)"\s*:\s*"((?:[^"\\\n]|\\.){0,2000})"/.exec(
				argsText,
			);
			if (match) {
				try {
					path = JSON.parse(`"${match[1]}"`) as string;
				} catch {
					path = match[1];
				}
			}
		}
	}

	if (!path && output) {
		const outMatch =
			/(?:Successfully (?:wrote to|replaced \d+ block\(s\) in)|written to|Created|Made \d+ replacement(?:s)? in)\s+([^\s\n\r"']+)/i.exec(
				output,
			);
		if (outMatch) {
			path = outMatch[1].trim();
		}
	}

	const language = detectLanguage(path);

	if (isWrite) {
		let content = "";
		if (parsedArgs) {
			for (const key of ["content", "Content", "CodeContent"]) {
				if (typeof parsedArgs[key] === "string") {
					content = parsedArgs[key] as string;
					break;
				}
			}
		} else if (argsText) {
			const contentMatch = /"(?:content|Content|CodeContent)"\s*:\s*"/.exec(argsText);
			if (contentMatch) {
				const start = contentMatch.index + contentMatch[0].length;
				let rawSlice = argsText.slice(start);
				const nextKeyMatch = /",\s*"(?:path|file_path|filePath|Path|TargetFile|AbsolutePath|Overwrite|Append)"/i.exec(
					rawSlice,
				);
				if (nextKeyMatch) {
					rawSlice = rawSlice.slice(0, nextKeyMatch.index);
				} else {
					rawSlice = rawSlice.replace(/\s*(?:\.\.\.\s*\[truncated\])?\s*"?\s*}?\s*$/, "");
				}
				content = unescapeJsonString(rawSlice);
			} else {
				content = unescapeJsonString(argsText);
			}
		}

		const totalLines = content ? content.split("\n").length : 0;
		return {
			filePath: path,
			toolName,
			isWrite: true,
			language,
			content,
			isStreamingPartial,
			stats: {
				additions: totalLines,
				deletions: 0,
				totalLines,
				isNewFile: true,
			},
			hunks: [],
		};
	}

	const detailsPatch =
		details && typeof details === "object" && typeof (details as { patch?: unknown }).patch === "string"
			? (details as { patch: string }).patch
			: undefined;

	if (detailsPatch) {
		const res = parseUnifiedDiffText(detailsPatch);
		if (res.hunks.length > 0 && res.hunks.some((h) => h.lines.length > 0)) {
			return {
				filePath: path,
				toolName,
				isWrite: false,
				language,
				stats: res.stats,
				hunks: res.hunks,
				isStreamingPartial: false,
			};
		}
	}

	const detailsDiff =
		details && typeof details === "object" && typeof (details as { diff?: unknown }).diff === "string"
			? (details as { diff: string }).diff
			: undefined;

	if (detailsDiff) {
		const res = parseUnifiedDiffText(detailsDiff);
		if (res.hunks.length > 0 && res.hunks.some((h) => h.lines.length > 0)) {
			return {
				filePath: path,
				toolName,
				isWrite: false,
				language,
				stats: res.stats,
				hunks: res.hunks,
				isStreamingPartial: false,
			};
		}
	}

	let edits: Array<{ oldText?: string; newText?: string }> = [];
	if (parsedArgs) {
		if (Array.isArray(parsedArgs.edits)) {
			edits = parsedArgs.edits as Array<{ oldText?: string; newText?: string }>;
		} else if (Array.isArray(parsedArgs.ReplacementChunks)) {
			// 兼容 multi_replace_file_content 参数格式
			edits = (parsedArgs.ReplacementChunks as Array<Record<string, unknown>>).map((chunk) => ({
				oldText: typeof chunk.TargetContent === "string" ? chunk.TargetContent : "",
				newText: typeof chunk.ReplacementContent === "string" ? chunk.ReplacementContent : "",
			}));
		} else if (Array.isArray(parsedArgs.Edits)) {
			// 兼容 agy edit_file 多段编辑参数 Edits: [{ Target, Replacement }]
			edits = (parsedArgs.Edits as Array<Record<string, unknown>>)
				.map((chunk) => ({
					oldText: typeof chunk?.Target === "string" ? chunk.Target : "",
					newText: typeof chunk?.Replacement === "string" ? chunk.Replacement : "",
				}))
				.filter((e) => e.oldText !== "" || e.newText !== "");
		} else if (typeof parsedArgs.Target === "string" || typeof parsedArgs.Replacement === "string") {
			// 兼容 agy edit_file 参数格式
			edits = [
				{
					oldText: typeof parsedArgs.Target === "string" ? parsedArgs.Target : "",
					newText: typeof parsedArgs.Replacement === "string" ? parsedArgs.Replacement : "",
				},
			];
		} else if (typeof parsedArgs.old_string === "string" || typeof parsedArgs.new_string === "string") {
			// 兼容 Claude Code Edit 参数格式
			edits = [
				{
					oldText: typeof parsedArgs.old_string === "string" ? parsedArgs.old_string : "",
					newText: typeof parsedArgs.new_string === "string" ? parsedArgs.new_string : "",
				},
			];
		} else if (typeof parsedArgs.TargetContent === "string" || typeof parsedArgs.ReplacementContent === "string") {
			// 兼容 replace_file_content 参数格式
			edits = [
				{
					oldText: typeof parsedArgs.TargetContent === "string" ? parsedArgs.TargetContent : "",
					newText: typeof parsedArgs.ReplacementContent === "string" ? parsedArgs.ReplacementContent : "",
				},
			];
		} else if (typeof parsedArgs.oldText === "string" || typeof parsedArgs.newText === "string") {
			edits = [
				{
					oldText: typeof parsedArgs.oldText === "string" ? parsedArgs.oldText : "",
					newText: typeof parsedArgs.newText === "string" ? parsedArgs.newText : "",
				},
			];
		}
	}

	if (edits.length > 0) {
		const { hunks, stats } = buildHunksFromEdits(edits);
		return {
			filePath: path,
			toolName,
			isWrite: false,
			language,
			stats,
			hunks,
			isStreamingPartial,
		};
	}

	return {
		filePath: path,
		toolName,
		isWrite: false,
		language,
		stats: { additions: 0, deletions: 0 },
		hunks: [],
		isStreamingPartial: true,
	};
}
