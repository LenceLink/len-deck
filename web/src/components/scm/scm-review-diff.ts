import type { DiffHunk } from "../turn-review-diff";

export type ScmReviewStatus = "added" | "modified" | "deleted" | "renamed";

export interface ScmReviewPatchFile {
	path: string;
	status: ScmReviewStatus;
	additions: number;
	deletions: number;
	patch: string;
}

/** 拼接仓库根目录与相对路径，供文件预览与 /api/file 展开省略行使用 */
export function resolveScmFilePath(repoRoot: string | null | undefined, relPath: string): string {
	const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
	if (!repoRoot) return cleaned;
	const normRoot = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
	return normRoot ? `${normRoot}/${cleaned}` : cleaned;
}

/** 根据 git status 两列状态码（x=暂存区，y=工作区）推导审查卡片徽章状态 */
export function inferScmFileStatus(file: { x?: string; y?: string }): ScmReviewStatus {
	const x = (file.x ?? "").trim();
	const y = (file.y ?? "").trim();
	if (x === "?" || y === "?" || x === "A" || y === "A") return "added";
	if (x === "D" || y === "D") return "deleted";
	if (x === "R" || y === "R") return "renamed";
	return "modified";
}

/** 统计 unified patch 的新增/删除行数 */
export function countUnifiedPatchStats(patch: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const line of patch.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++ ")) additions++;
		else if (line.startsWith("-") && !line.startsWith("--- ")) deletions++;
	}
	return { additions, deletions };
}

/**
 * 将 `git show` 输出拆分为「提交头文本 + 按文件分组的 unified patch 列表」，
 * 以便在统一审查抽屉里逐文件渲染 `.turn-review-file-card`。
 */
export function splitCommitPatchByFile(commitDetail: string): {
	headerText: string;
	files: ScmReviewPatchFile[];
} {
	if (!commitDetail) return { headerText: "", files: [] };
	const lines = commitDetail.split("\n");
	const headerLines: string[] = [];
	const chunks: string[][] = [];
	let current: string[] | null = null;

	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			current = [line];
			chunks.push(current);
		} else if (current) {
			current.push(line);
		} else {
			headerLines.push(line);
		}
	}

	const files: ScmReviewPatchFile[] = chunks.map((chunk) => {
		const first = chunk[0] ?? "";
		const m = first.match(/^diff --git a\/(.+?) b\/(.+)$/);
		let path = m ? m[2] : "";
		let status: ScmReviewStatus = "modified";
		let additions = 0;
		let deletions = 0;
		for (const line of chunk) {
			if (line.startsWith("new file mode ")) status = "added";
			else if (line.startsWith("deleted file mode ")) status = "deleted";
			else if (line.startsWith("rename to ")) {
				status = "renamed";
				path = line.slice("rename to ".length).trim() || path;
			} else if (line.startsWith("+++ b/") && !path) {
				path = line.slice("+++ b/".length).trim();
			} else if (line.startsWith("+") && !line.startsWith("+++ ")) {
				additions++;
			} else if (line.startsWith("-") && !line.startsWith("--- ")) {
				deletions++;
			}
		}
		return {
			path: path || "(unknown)",
			status,
			additions,
			deletions,
			patch: chunk.join("\n"),
		};
	});

	return {
		headerText: headerLines.join("\n").trim(),
		files,
	};
}

/**
 * 计算最后一个 hunk 之后的尾部省略行区间：
 * - 若已加载文件完整行数组 `fileLines`：返回精确剩余行数（已到底则返回 null）
 * - 若尚未加载 `fileLines`：返回 `count: null`（提示“展开后续未改动代码”）
 */
export function computePatchTrailingGap(
	lastHunk: DiffHunk | undefined,
	fileLines: string[] | null | undefined,
): { oldStart: number; newStart: number; count: number | null } | null {
	if (!lastHunk || lastHunk.lines.length === 0) return null;
	let lastOld: number | undefined;
	let lastNew: number | undefined;
	for (const ln of lastHunk.lines) {
		if (ln.oldNum !== undefined) lastOld = ln.oldNum;
		if (ln.newNum !== undefined) lastNew = ln.newNum;
	}
	if (lastNew === undefined) return null;
	const newStart = lastNew + 1;
	const oldStart = lastOld !== undefined ? lastOld + 1 : newStart;
	if (!Array.isArray(fileLines)) {
		return { oldStart, newStart, count: null };
	}
	const totalLines =
		fileLines.length > 0 && fileLines[fileLines.length - 1] === "" ? fileLines.length - 1 : fileLines.length;
	const remaining = totalLines - lastNew;
	if (remaining <= 0) return null;
	return { oldStart, newStart, count: remaining };
}
