import { isAbsolute, relative } from "node:path";

/**
 * turn-diff 纯函数辅助模块：只做路径比较、展示路径生成与文本反推，
 * 不持有轮次状态、不触碰文件系统，便于独立测试与复用。
 */

/** 跨平台路径比较归一化（Windows 下大小写不敏感） */
export function normalizeCmpPath(p: string): string {
	return process.platform === "win32" ? p.toLowerCase() : p;
}

/** 判断 targetAbs 是否位于 dirAbs 内（含目录自身） */
export function isInsideDir(targetAbs: string, dirAbs: string): boolean {
	const rel = relative(normalizeCmpPath(dirAbs), normalizeCmpPath(targetAbs));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** 生成面向用户的展示路径：优先相对 Git 根/工作目录，越界时保留绝对路径 */
export function formatDisplayPath(absPath: string, cwd: string, gitRoot: string | null): string {
	const base = gitRoot || cwd;
	if (isInsideDir(absPath, base)) {
		const rel = relative(base, absPath).replace(/\\/g, "/");
		return rel || absPath;
	}
	return absPath;
}

/** 从编辑工具参数中提取目标文件路径（兼容各引擎的字段命名） */
export function extractTargetPath(args: Record<string, unknown>): string | null {
	const raw =
		args.Path ?? args.TargetFile ?? args.path ?? args.filePath ?? args.file_path ?? args.filename ?? args.target_file;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed ? trimmed : null;
}

/**
 * 当外部 CLI 在 tool_call 通知到达前已抢先落盘时，尝试依据 edit 工具的 Target/Replacement 反推改前文本
 */
export function reconstructOldTextFromEditArgs(currentText: string, args: Record<string, unknown>): string | null {
	const pairs: Array<[string, string]> = [];
	const target = args.Target ?? args.old_string ?? args.oldText ?? args.old_str ?? args.TargetContent;
	const replacement = args.Replacement ?? args.new_string ?? args.newText ?? args.new_str ?? args.ReplacementContent;
	if (typeof target === "string" && typeof replacement === "string" && target !== replacement) {
		pairs.push([target, replacement]);
	}
	const edits = Array.isArray(args.Edits) ? args.Edits : Array.isArray(args.edits) ? args.edits : null;
	if (edits) {
		for (let i = edits.length - 1; i >= 0; i--) {
			const item = edits[i] as Record<string, unknown> | null;
			if (!item || typeof item !== "object") continue;
			const t = item.Target ?? item.old_string ?? item.oldText;
			const r = item.Replacement ?? item.new_string ?? item.newText;
			if (typeof t === "string" && typeof r === "string" && t !== r) {
				pairs.push([t, r]);
			}
		}
	}
	if (pairs.length === 0) return null;
	let text = currentText;
	let changed = false;
	for (const [t, r] of pairs) {
		if (r === "") continue;
		const idx = text.indexOf(r);
		if (idx !== -1) {
			text = text.slice(0, idx) + t + text.slice(idx + r.length);
			changed = true;
		}
	}
	return changed ? text : null;
}

/** 按文件拆分 git unified diff（每个片段以 diff --git 开头） */
export function splitGitUnifiedDiffByFile(rawDiff: string): Map<string, string> {
	const result = new Map<string, string>();
	if (!rawDiff.trim()) return result;
	const parts = rawDiff.split(/(?=^diff --git )/m);
	for (const chunk of parts) {
		const trimmed = chunk.trim();
		if (!trimmed.startsWith("diff --git ")) continue;
		const firstLineEnd = chunk.indexOf("\n");
		const firstLine = firstLineEnd === -1 ? chunk : chunk.slice(0, firstLineEnd);
		const match = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
		const relPath = match?.[2] || match?.[1];
		if (relPath) {
			result.set(relPath, chunk);
		}
	}
	return result;
}
