import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { UiTurnDiff, UiTurnDiffFile } from "../protocol.js";
import { buildUnifiedPatch } from "../unified-patch.js";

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
	/** 外部 CLI 在工具事件到达前已抢先落盘且无法反推旧内容时，仍保留在变更列表中 */
	lateCaptured?: boolean;
}

export interface TurnDiffMeta {
	userMessageId?: string;
	anchorUserMessageId?: string;
	userPreview?: string;
}

export interface TurnDiffCaptureState {
	turnId: string;
	convId: string;
	cwd: string;
	backupDir: string;
	startedAt: number;
	isGit: boolean;
	gitRoot: string | null;
	preTreeHash: string | null;
	externalFiles: Map<string, ExternalFileBackup>;
	/** 仓库内路径的异步 .gitignore 检查任务队列（计算 diff 前等待落定） */
	pendingIgnoreChecks?: Promise<void>[];
	/** 本轮已派发过 .gitignore 检查的归一化路径，避免重复检查 */
	checkedGitPaths?: Set<string>;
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
		startedAt: Date.now(),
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
 * 当外部 CLI 在 tool_call 通知到达前已抢先落盘时，尝试依据 edit 工具的 Target/Replacement 反推改前文本
 */
function reconstructOldTextFromEditArgs(currentText: string, args: Record<string, unknown>): string | null {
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

/**
 * 异步检查仓库内相对路径是否被 .gitignore 忽略（仅忽略未跟踪且匹配规则的文件，已跟踪文件返回 false）
 */
async function isGitIgnored(gitRoot: string, relPath: string): Promise<boolean> {
	try {
		await gitExec(gitRoot, ["check-ignore", "-q", "--", relPath]);
		return true;
	} catch {
		return false;
	}
}

interface CapturedPreEditSnapshot {
	existedBefore: boolean;
	buffer?: Buffer;
	binary?: boolean;
	lateCaptured?: boolean;
}

/**
 * 同步捕获编辑工具改前的文件快照（纯内存与 stat 判定，不写磁盘）
 */
function capturePreEditSnapshot(
	state: TurnDiffCaptureState,
	normName: string,
	absPath: string,
	args: Record<string, unknown>,
): CapturedPreEditSnapshot | null {
	if (!existsSync(absPath)) {
		return { existedBefore: false };
	}
	try {
		const st = statSync(absPath);
		if (!st.isFile()) return null;
		const modifiedDuringTurn = st.mtimeMs > state.startedAt;
		const hasBirthtime = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0;
		const createdDuringTurn = hasBirthtime && st.birthtimeMs > state.startedAt;
		const isPureCreateTool =
			(normName === "write_file" || normName === "create_file" || normName === "write") &&
			args.Overwrite !== true &&
			args.overwrite !== true &&
			args.Append !== true &&
			args.append !== true;
		// 外部 CLI（如 agy-acp/claude）的 tool_call 事件可能晚于磁盘写入：
		// 仅当文件明确创建于本轮内，或文件系统无 birthtime 时才用纯新建工具兜底；
		// 若 birthtimeMs <= startedAt（轮前已存在），绝不误判为新建，避免撤回时误删原文件
		if (modifiedDuringTurn && (createdDuringTurn || (!hasBirthtime && isPureCreateTool))) {
			return { existedBefore: false };
		}
		if (st.size > MAX_BACKUP_FILE_BYTES) {
			return { existedBefore: true, binary: true };
		}
		const buf = readFileSync(absPath);
		if (buf.includes(0)) {
			return { existedBefore: true, binary: true };
		}
		if (modifiedDuringTurn) {
			const restoredOld = reconstructOldTextFromEditArgs(buf.toString("utf8"), args);
			if (restoredOld !== null) {
				return { existedBefore: true, buffer: Buffer.from(restoredOld, "utf8") };
			}
			// 外部 CLI 抢先覆盖且无法反推旧内容：仍记录到变更列表中，避免整张卡片消失
			return { existedBefore: true, lateCaptured: true };
		}
		return { existedBefore: true, buffer: buf };
	} catch {
		return null;
	}
}

/**
 * 将已捕获的改前快照落盘并登记到 externalFiles
 */
function commitExternalBackup(
	state: TurnDiffCaptureState,
	key: string,
	absPath: string,
	snapshot: CapturedPreEditSnapshot,
): void {
	if (state.externalFiles.has(key)) return;
	if (!snapshot.existedBefore) {
		state.externalFiles.set(key, { absPath, existedBefore: false });
		return;
	}
	if (snapshot.binary) {
		state.externalFiles.set(key, { absPath, existedBefore: true, binary: true });
		return;
	}
	if (snapshot.lateCaptured) {
		state.externalFiles.set(key, { absPath, existedBefore: true, lateCaptured: true });
		return;
	}
	try {
		mkdirSync(state.backupDir, { recursive: true });
		const backupPath = join(state.backupDir, `f-${state.externalFiles.size}.bak`);
		writeFileSync(backupPath, snapshot.buffer ?? Buffer.alloc(0));
		state.externalFiles.set(key, { absPath, existedBefore: true, backupPath });
	} catch {}
}

/**
 * 工具调用开始前同步记录跨目录/非 Git/被 .gitignore 忽略文件的轮前备份，保障变更展示与回滚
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
	const key = normalizeCmpPath(absPath);

	// 在当前 Git 仓库目录内时：常规文件由 Git 幽灵快照处理，但被 .gitignore 忽略的文件会被 git add -A 跳过，
	// 因此先同步捕获改前内容，再异步确认是否被忽略，被忽略时才落盘纳入 externalFiles
	if (state.isGit && state.gitRoot && state.preTreeHash && isInsideDir(absPath, state.gitRoot)) {
		if (state.externalFiles.has(key) || state.checkedGitPaths?.has(key)) return;
		const relPath = relative(state.gitRoot, absPath).replace(/\\/g, "/");
		if (!relPath || relPath === ".") return;
		const snapshot = capturePreEditSnapshot(state, normName, absPath, args);
		if (!snapshot) return;
		const checked = state.checkedGitPaths ?? (state.checkedGitPaths = new Set());
		checked.add(key);
		const pending = state.pendingIgnoreChecks ?? (state.pendingIgnoreChecks = []);
		const gitRoot = state.gitRoot;
		pending.push(
			isGitIgnored(gitRoot, relPath)
				.then((ignored) => {
					if (!ignored) return;
					commitExternalBackup(state, key, absPath, snapshot);
				})
				.catch(() => {}),
		);
		return;
	}

	if (state.externalFiles.has(key)) return;
	const snapshot = capturePreEditSnapshot(state, normName, absPath, args);
	if (snapshot) {
		commitExternalBackup(state, key, absPath, snapshot);
	}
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
	if (state.pendingIgnoreChecks && state.pendingIgnoreChecks.length > 0) {
		const checks = state.pendingIgnoreChecks.splice(0);
		await Promise.all(checks).catch(() => {});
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
		if (ext.lateCaptured) {
			files.push({
				path: ext.absPath,
				displayPath,
				status: !existsAfter ? "deleted" : "modified",
				additions: 0,
				deletions: 0,
				patch: "(外部引擎已抢先写入，缺少改前备份，已省略逐行 Diff)",
				truncated: true,
				isGit: false,
				existedBefore: ext.existedBefore,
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
		...(meta.anchorUserMessageId ? { anchorUserMessageId: meta.anchorUserMessageId } : {}),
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
