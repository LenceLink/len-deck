import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { UiTurnDiff, UiTurnDiffFile } from "../protocol.js";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 4500;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const MAX_PATCH_CHARS_PER_FILE = 120_000;
const MAX_BACKUP_FILE_BYTES = 512 * 1024;
const MAX_FILES_PER_TURN = 60;

const EDIT_TOOL_NAMES = new Set(
	"edit write edit_file write_file create_file delete_file replace_file_content multi_replace_file_content multi_edit notebook_edit patch apply_patch".split(
		" ",
	),
);
const SHELL_TOOL_NAMES = new Set("bash powershell shell run_command execute_command terminal cmd".split(" "));

export interface ExternalFileBackup {
	absPath: string;
	existedBefore: boolean;
	backupPath?: string;
	binary?: boolean;
}

export interface TurnDiffMeta {
	userMessageId?: string;
	userPreview?: string;
}

export interface TurnDiffCaptureState {
	turnId: string;
	convId: string;
	cwd: string;
	backupDir: string;
	isGit: boolean;
	gitRoot: string | null;
	preTreeHash: string | null;
	externalFiles: Map<string, ExternalFileBackup>;
	readyPromise?: Promise<void>;
	/** 运行中实时刷新并发控制（仅内存态） */
	liveInFlight?: boolean;
	liveDirty?: boolean;
	finalized?: boolean;
}

function normalizeCmpPath(p: string): string {
	return process.platform === "win32" ? p.toLowerCase() : p;
}

function isInsideDir(targetAbs: string, dirAbs: string): boolean {
	const rel = relative(normalizeCmpPath(dirAbs), normalizeCmpPath(targetAbs));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function formatDisplayPath(absPath: string, cwd: string, gitRoot: string | null): string {
	const base = gitRoot || cwd;
	if (isInsideDir(absPath, base)) {
		const rel = relative(base, absPath).replace(/\\/g, "/");
		return rel || absPath;
	}
	return absPath;
}

async function gitExec(cwd: string, args: string[], envExtra?: Record<string, string>): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER,
		env: envExtra ? { ...process.env, ...envExtra } : process.env,
	});
	return stdout;
}

async function captureGitTree(gitRoot: string): Promise<string | null> {
	const tmpIndex = join(
		tmpdir(),
		`pi-web-turn-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
	);
	try {
		const env = { GIT_INDEX_FILE: tmpIndex };
		// 若仓库尚无 HEAD（首次提交前），read-tree 会失败，忽略即可
		try {
			await gitExec(gitRoot, ["read-tree", "HEAD"], env);
		} catch {}
		await gitExec(gitRoot, ["add", "-A"], env);
		const tree = (await gitExec(gitRoot, ["write-tree"], env)).trim();
		return tree || null;
	} catch {
		return null;
	} finally {
		try {
			if (existsSync(tmpIndex)) unlinkSync(tmpIndex);
		} catch {}
	}
}

/**
 * 判断工具是否可能修改磁盘文件（编辑类工具或命令执行类工具），用于运行途中按需触发实时 diff 汇总
 */
export function isPotentialFileMutatingTool(toolName: string | null | undefined): boolean {
	if (!toolName) return false;
	const norm = toolName.trim().toLowerCase();
	return EDIT_TOOL_NAMES.has(norm) || SHELL_TOOL_NAMES.has(norm);
}

/**
 * 在轮次开始前异步捕获工作区幽灵快照（Git 使用临时 index write-tree，不触碰用户分支与 HEAD）
 */
export function startTurnDiffCapture(
	cwd: string,
	convId: string,
	turnId: string,
	backupRootDir: string,
): TurnDiffCaptureState {
	const state: TurnDiffCaptureState = {
		turnId,
		convId,
		cwd,
		backupDir: join(backupRootDir, convId, turnId),
		isGit: false,
		gitRoot: null,
		preTreeHash: null,
		externalFiles: new Map(),
	};
	state.readyPromise = (async () => {
		try {
			const top = (await gitExec(cwd, ["rev-parse", "--show-toplevel"])).trim();
			if (!top) return;
			state.isGit = true;
			state.gitRoot = top;
			state.preTreeHash = await captureGitTree(top);
		} catch {
			state.isGit = false;
			state.gitRoot = null;
			state.preTreeHash = null;
		}
	})();
	return state;
}

function extractTargetPath(args: Record<string, unknown>): string | null {
	const raw =
		args.Path ?? args.TargetFile ?? args.path ?? args.filePath ?? args.file_path ?? args.filename ?? args.target_file;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed ? trimmed : null;
}

/**
 * 工具调用开始前同步记录跨目录/非 Git 文件的轮前备份，保障非 Git 目录与跨仓库改动也能展示与回滚
 */
export function recordToolPreEdit(
	state: TurnDiffCaptureState | null | undefined,
	toolName: string,
	args: Record<string, unknown>,
): void {
	if (!state || state.finalized) return;
	const normName = toolName.trim().toLowerCase();
	if (!EDIT_TOOL_NAMES.has(normName)) return;
	const rawPath = extractTargetPath(args);
	if (!rawPath) return;
	const absPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(state.cwd, rawPath);
	// 若已知在当前 Git 仓库快照覆盖范围内，由 Git 幽灵快照统一处理
	if (state.isGit && state.gitRoot && state.preTreeHash && isInsideDir(absPath, state.gitRoot)) {
		return;
	}
	const key = normalizeCmpPath(absPath);
	if (state.externalFiles.has(key)) return;

	if (!existsSync(absPath)) {
		state.externalFiles.set(key, { absPath, existedBefore: false });
		return;
	}
	try {
		const st = statSync(absPath);
		if (!st.isFile()) return;
		if (st.size > MAX_BACKUP_FILE_BYTES) {
			state.externalFiles.set(key, { absPath, existedBefore: true, binary: true });
			return;
		}
		const buf = readFileSync(absPath);
		if (buf.includes(0)) {
			state.externalFiles.set(key, { absPath, existedBefore: true, binary: true });
			return;
		}
		mkdirSync(state.backupDir, { recursive: true });
		const backupPath = join(state.backupDir, `f-${state.externalFiles.size}.bak`);
		writeFileSync(backupPath, buf);
		state.externalFiles.set(key, { absPath, existedBefore: true, backupPath });
	} catch {}
}

/**
 * 基于行序列计算轻量 unified diff（用于非 Git / 跨目录文件对比）
 */
function buildUnifiedPatch(
	displayPath: string,
	oldText: string,
	newText: string,
): {
	patch: string;
	additions: number;
	deletions: number;
	truncated: boolean;
} {
	const oldLines = oldText === "" ? [] : oldText.replace(/\r\n/g, "\n").split("\n");
	const newLines = newText === "" ? [] : newText.replace(/\r\n/g, "\n").split("\n");
	if (oldLines.length > 4000 || newLines.length > 4000) {
		const additions = Math.max(0, newLines.length - oldLines.length);
		const deletions = Math.max(0, oldLines.length - newLines.length);
		return {
			patch: `--- a/${displayPath}\n+++ b/${displayPath}\n@@ -1,${oldLines.length} +1,${newLines.length} @@\n (文件过大，已省略逐行 Diff)\n`,
			additions,
			deletions,
			truncated: true,
		};
	}

	const m = oldLines.length;
	const n = newLines.length;
	let prefix = 0;
	while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) prefix++;
	let suffix = 0;
	while (suffix < m - prefix && suffix < n - prefix && oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]) {
		suffix++;
	}

	const midOld = oldLines.slice(prefix, m - suffix);
	const midNew = newLines.slice(prefix, n - suffix);
	const mo = midOld.length;
	const mn = midNew.length;

	type Op = { type: "eq" | "del" | "add"; oldIdx: number; newIdx: number; line: string };
	const midOps: Op[] = [];
	if (mo * mn <= 2_500_000) {
		const dp = new Int32Array((mo + 1) * (mn + 1));
		const w = mn + 1;
		for (let i = mo - 1; i >= 0; i--) {
			for (let j = mn - 1; j >= 0; j--) {
				if (midOld[i] === midNew[j]) {
					dp[i * w + j] = dp[(i + 1) * w + (j + 1)] + 1;
				} else {
					const a = dp[(i + 1) * w + j];
					const b = dp[i * w + (j + 1)];
					dp[i * w + j] = a >= b ? a : b;
				}
			}
		}
		let i = 0;
		let j = 0;
		while (i < mo && j < mn) {
			if (midOld[i] === midNew[j]) {
				midOps.push({ type: "eq", oldIdx: prefix + i, newIdx: prefix + j, line: midOld[i] });
				i++;
				j++;
			} else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
				midOps.push({ type: "del", oldIdx: prefix + i, newIdx: prefix + j, line: midOld[i] });
				i++;
			} else {
				midOps.push({ type: "add", oldIdx: prefix + i, newIdx: prefix + j, line: midNew[j] });
				j++;
			}
		}
		while (i < mo) {
			midOps.push({ type: "del", oldIdx: prefix + i, newIdx: prefix + j, line: midOld[i] });
			i++;
		}
		while (j < mn) {
			midOps.push({ type: "add", oldIdx: prefix + i, newIdx: prefix + j, line: midNew[j] });
			j++;
		}
	} else {
		for (let i = 0; i < mo; i++) midOps.push({ type: "del", oldIdx: prefix + i, newIdx: prefix, line: midOld[i] });
		for (let j = 0; j < mn; j++) midOps.push({ type: "add", oldIdx: prefix + mo, newIdx: prefix + j, line: midNew[j] });
	}

	const allOps: Op[] = [];
	for (let i = 0; i < prefix; i++) allOps.push({ type: "eq", oldIdx: i, newIdx: i, line: oldLines[i] });
	allOps.push(...midOps);
	for (let s = 0; s < suffix; s++) {
		allOps.push({ type: "eq", oldIdx: m - suffix + s, newIdx: n - suffix + s, line: oldLines[m - suffix + s] });
	}

	let additions = 0;
	let deletions = 0;
	const changeIndices: number[] = [];
	allOps.forEach((op, idx) => {
		if (op.type === "add") {
			additions++;
			changeIndices.push(idx);
		} else if (op.type === "del") {
			deletions++;
			changeIndices.push(idx);
		}
	});
	if (changeIndices.length === 0) {
		return { patch: "", additions: 0, deletions: 0, truncated: false };
	}

	const ctx = 3;
	const ranges: Array<[number, number]> = [];
	for (const idx of changeIndices) {
		const start = Math.max(0, idx - ctx);
		const end = Math.min(allOps.length - 1, idx + ctx);
		if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
			ranges[ranges.length - 1][1] = end;
		} else {
			ranges.push([start, end]);
		}
	}

	const out: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
	for (const [start, end] of ranges) {
		const slice = allOps.slice(start, end + 1);
		const firstOld = slice.find((x) => x.type !== "add")?.oldIdx ?? slice[0].oldIdx;
		const firstNew = slice.find((x) => x.type !== "del")?.newIdx ?? slice[0].newIdx;
		const oldCount = slice.filter((x) => x.type !== "add").length;
		const newCount = slice.filter((x) => x.type !== "del").length;
		out.push(
			`@@ -${oldCount === 0 ? firstOld : firstOld + 1},${oldCount} +${newCount === 0 ? firstNew : firstNew + 1},${newCount} @@`,
		);
		for (const op of slice) {
			const prefixChar = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
			out.push(`${prefixChar}${op.line}`);
		}
	}

	let patch = out.join("\n") + "\n";
	let truncated = false;
	if (patch.length > MAX_PATCH_CHARS_PER_FILE) {
		patch = patch.slice(0, MAX_PATCH_CHARS_PER_FILE) + "\n... (Diff 已截断)\n";
		truncated = true;
	}
	return { patch, additions, deletions, truncated };
}

function splitGitUnifiedDiffByFile(rawDiff: string): Map<string, string> {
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

async function computeTurnDiff(
	state: TurnDiffCaptureState | null | undefined,
	meta: TurnDiffMeta,
	cleanupIfEmpty: boolean,
): Promise<UiTurnDiff | null> {
	if (!state) return null;
	if (state.readyPromise) {
		await state.readyPromise.catch(() => {});
	}

	const files: UiTurnDiffFile[] = [];
	const seen = new Set<string>();

	// 1. Git 仓库内精确 diff
	if (state.isGit && state.gitRoot && state.preTreeHash) {
		const postTreeHash = await captureGitTree(state.gitRoot);
		if (postTreeHash && postTreeHash !== state.preTreeHash) {
			try {
				const [numstatRaw, diffRaw, nameStatusRaw] = await Promise.all([
					gitExec(state.gitRoot, ["diff", "--numstat", state.preTreeHash, postTreeHash]),
					gitExec(state.gitRoot, ["diff", "-U3", "--no-color", state.preTreeHash, postTreeHash]),
					gitExec(state.gitRoot, ["diff", "--name-status", state.preTreeHash, postTreeHash]),
				]);
				const patchMap = splitGitUnifiedDiffByFile(diffRaw);
				const statusMap = new Map<string, UiTurnDiffFile["status"]>();
				for (const line of nameStatusRaw.split("\n")) {
					if (!line.trim()) continue;
					const [st, ...rest] = line.split("\t");
					const p = rest[rest.length - 1]?.trim();
					if (!p) continue;
					if (st.startsWith("A")) statusMap.set(p, "added");
					else if (st.startsWith("D")) statusMap.set(p, "deleted");
					else statusMap.set(p, "modified");
				}
				for (const line of numstatRaw.split("\n")) {
					if (!line.trim() || files.length >= MAX_FILES_PER_TURN) continue;
					const [addStr, delStr, ...pathParts] = line.split("\t");
					const relPath = pathParts.join("\t").trim();
					if (!relPath) continue;
					const absPath = resolve(state.gitRoot, relPath);
					const cmp = normalizeCmpPath(absPath);
					if (seen.has(cmp)) continue;
					seen.add(cmp);

					const additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
					const deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;
					let patch = patchMap.get(relPath) ?? "";
					let truncated = false;
					if (patch.length > MAX_PATCH_CHARS_PER_FILE) {
						patch = patch.slice(0, MAX_PATCH_CHARS_PER_FILE) + "\n... (Diff 已截断)\n";
						truncated = true;
					}
					files.push({
						path: absPath,
						displayPath: formatDisplayPath(absPath, state.cwd, state.gitRoot),
						relPath,
						status: statusMap.get(relPath) ?? "modified",
						additions,
						deletions,
						patch,
						truncated,
						isGit: true,
					});
				}
			} catch {}
		}
	}

	// 2. 跨目录 / 非 Git 工具改动兜底 diff
	for (const [cmp, ext] of state.externalFiles.entries()) {
		if (seen.has(cmp) || files.length >= MAX_FILES_PER_TURN) continue;
		seen.add(cmp);
		const displayPath = formatDisplayPath(ext.absPath, state.cwd, state.gitRoot);
		const existsAfter = existsSync(ext.absPath);
		if (!ext.existedBefore && !existsAfter) continue;
		if (ext.binary) {
			files.push({
				path: ext.absPath,
				displayPath,
				status: !ext.existedBefore ? "added" : !existsAfter ? "deleted" : "modified",
				additions: 0,
				deletions: 0,
				patch: "(二进制或超大文件，已省略逐行 Diff)",
				truncated: true,
				isGit: false,
				existedBefore: ext.existedBefore,
				backupPath: ext.backupPath,
			});
			continue;
		}
		const oldText =
			ext.existedBefore && ext.backupPath && existsSync(ext.backupPath) ? readFileSync(ext.backupPath, "utf8") : "";
		let newText = "";
		if (existsAfter) {
			try {
				const st = statSync(ext.absPath);
				if (st.size <= MAX_BACKUP_FILE_BYTES) {
					newText = readFileSync(ext.absPath, "utf8");
				}
			} catch {}
		}
		if (oldText === newText && ext.existedBefore === existsAfter) continue;
		const diffRes = buildUnifiedPatch(displayPath, oldText, newText);
		files.push({
			path: ext.absPath,
			displayPath,
			status: !ext.existedBefore ? "added" : !existsAfter ? "deleted" : "modified",
			additions: diffRes.additions,
			deletions: diffRes.deletions,
			patch: diffRes.patch,
			truncated: diffRes.truncated,
			isGit: false,
			existedBefore: ext.existedBefore,
			backupPath: ext.backupPath,
		});
	}

	if (files.length === 0) {
		if (cleanupIfEmpty) {
			try {
				if (existsSync(state.backupDir)) rmSync(state.backupDir, { recursive: true, force: true });
			} catch {}
		}
		return null;
	}

	return {
		turnId: state.turnId,
		userMessageId: meta.userMessageId,
		userPreview: meta.userPreview,
		createdAt: Date.now(),
		gitRoot: state.gitRoot ?? undefined,
		preTreeHash: state.preTreeHash ?? undefined,
		files,
	};
}

/**
 * 运行途中采样当前轮次的累计文件变更汇总（不清理备份目录，可多次调用）
 */
export async function snapshotTurnDiff(
	state: TurnDiffCaptureState | null | undefined,
	meta: TurnDiffMeta,
): Promise<UiTurnDiff | null> {
	if (!state || state.finalized) return null;
	return computeTurnDiff(state, meta, false);
}

/**
 * 串行调度运行途中的实时 diff 刷新：并行工具结束时合并为单次最新采样，轮次结束后自动丢弃在途回调
 */
export function scheduleLiveTurnDiff(
	state: TurnDiffCaptureState | null | undefined,
	getMeta: () => TurnDiffMeta,
	onUpdate: (diff: UiTurnDiff | null, turnId: string) => void,
): void {
	if (!state || state.finalized) return;
	if (state.liveInFlight) {
		state.liveDirty = true;
		return;
	}
	state.liveInFlight = true;
	const run = async () => {
		try {
			do {
				state.liveDirty = false;
				if (state.finalized) return;
				const diff = await snapshotTurnDiff(state, getMeta());
				if (state.finalized) return;
				onUpdate(diff, state.turnId);
			} while (state.liveDirty && !state.finalized);
		} catch {
			// 实时预览采样失败不影响主对话流程
		} finally {
			state.liveInFlight = false;
		}
	};
	void run();
}

/**
 * 在轮次结束时对比轮前/轮后快照，生成本轮文件变更汇总（无改动返回 null 并清理临时备份）
 */
export async function finalizeTurnDiff(
	state: TurnDiffCaptureState | null | undefined,
	meta: TurnDiffMeta,
): Promise<UiTurnDiff | null> {
	if (!state) return null;
	state.finalized = true;
	return computeTurnDiff(state, meta, true);
}

/**
 * 按轮次快照精确回滚单个或多个文件修改
 */
export async function revertTurnFiles(
	turnDiff: UiTurnDiff,
	targetPaths?: string[],
): Promise<{ revertedCount: number; errors: string[] }> {
	const filterSet = targetPaths && targetPaths.length > 0 ? new Set(targetPaths.map(normalizeCmpPath)) : null;
	let revertedCount = 0;
	const errors: string[] = [];

	for (const file of turnDiff.files) {
		if (filterSet && !filterSet.has(normalizeCmpPath(file.path))) continue;
		if (file.reverted) continue;
		try {
			if (file.isGit && turnDiff.gitRoot && turnDiff.preTreeHash && file.relPath) {
				let existedInPreTree = false;
				try {
					await gitExec(turnDiff.gitRoot, ["cat-file", "-e", `${turnDiff.preTreeHash}:${file.relPath}`]);
					existedInPreTree = true;
				} catch {
					existedInPreTree = false;
				}
				if (existedInPreTree) {
					await gitExec(turnDiff.gitRoot, ["checkout", turnDiff.preTreeHash, "--", file.relPath]);
				} else if (existsSync(file.path)) {
					unlinkSync(file.path);
				}
			} else {
				if (file.existedBefore === false) {
					if (existsSync(file.path)) unlinkSync(file.path);
				} else if (file.backupPath && existsSync(file.backupPath)) {
					mkdirSync(dirname(file.path), { recursive: true });
					writeFileSync(file.path, readFileSync(file.backupPath));
				} else {
					errors.push(`${file.displayPath}: 缺少轮前备份，无法回滚`);
					continue;
				}
			}
			file.reverted = true;
			revertedCount++;
		} catch (err) {
			errors.push(`${file.displayPath}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	return { revertedCount, errors };
}
