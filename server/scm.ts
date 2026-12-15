import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { GIT_DEFAULT_TIMEOUT_MS, runGit } from "./git-run.js";
import { pick, type ServerLang } from "./i18n.js";
import { getGlobalRemoteSshService, isRemoteWorkspaceUri, shellQuotePosix } from "./remote-ssh-service.js";
import { firstLine } from "./run-process.js";

export interface ScmFileEntry {
	path: string;
	x: string;
	y: string;
}

export interface ScmBranchEntry {
	name: string;
	current: boolean;
	remote?: string | boolean;
}

export interface ScmCommitEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	subject: string;
	decorations: string;
	graph: string;
}

export interface ScmStatusData {
	notRepo: boolean;
	repoRoot?: string;
	branch: string;
	detached: boolean;
	upstream: string | null;
	ahead: number;
	behind: number;
	upstreamGone: boolean;
	files: ScmFileEntry[];
	branches: ScmBranchEntry[];
	stats: Record<string, [number, number]>;
}

/**
 * 本地 git 失败 → 本地化错误：保持旧的 `exec` 分支语义（spawn 失败 / 超时 / stderr 首行 / 兜底文案）。
 */
/** git 原始结果：保留退出码与原始 stdout/stderr，给「退出码 1 也算正常」的调用方（`diff --no-index`）判定。 */
interface GitRawResult {
	code: number | null;
	stdout: string;
	stderr: string;
	spawnError?: string;
	timedOut: boolean;
}

function gitError(result: GitRawResult, l: ServerLang): Error {
	if (result.spawnError) {
		return /ENOENT/.test(result.spawnError)
			? new Error(
					pick(
						l,
						"未找到 git 命令——请确认已安装 Git 并在 PATH 中",
						"git command not found — make sure Git is installed and on PATH",
						"scm.git.not.found",
					),
				)
			: new Error(firstLine(result.spawnError));
	}
	if (result.timedOut) return new Error(pick(l, "git 命令超时", "git command timed out", "scm.git.timeout"));
	return new Error(firstLine(result.stderr) || pick(l, "git 命令失败", "git command failed", "scm.git.failed"));
}

/** 执行 git 并原样返回退出码与输出（本地走 runGit，远程走 SSH），不做成功/失败判定。 */
async function gitRaw(cwd: string, args: string[]): Promise<GitRawResult> {
	if (isRemoteWorkspaceUri(cwd)) {
		const sshSvc = getGlobalRemoteSshService();
		if (!sshSvc) {
			throw new Error("Remote SSH service is not initialized");
		}
		const cmd = `git -c core.quotepath=false ${args.map(shellQuotePosix).join(" ")}`;
		const res = await sshSvc.execInWorkspace(cwd, cmd, { timeoutMs: GIT_DEFAULT_TIMEOUT_MS });
		return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr, timedOut: false };
	}
	// 默认 15s / 16MB，与旧的本地常量一致；quotepath 由 runGit 统一注入。
	// trim:false —— 旧 `exec` 分支返回原样 stdout（调用方自己按行解析），不要在这里多剪一刀。
	const result = await runGit(args, { cwd, trim: false });
	return {
		code: result.code,
		stdout: result.stdout,
		stderr: result.stderr,
		spawnError: result.spawnError,
		timedOut: result.timedOut,
	};
}

async function git(cwd: string, args: string[], lang?: () => ServerLang): Promise<string> {
	const l = lang?.() ?? "en";
	const result = await gitRaw(cwd, args);
	if (result.code === 0) return result.stdout;
	throw gitError(result, l);
}

export async function gitDirOf(cwd: string): Promise<string | null> {
	if (isRemoteWorkspaceUri(cwd)) return null;
	const result = await runGit(["rev-parse", "--absolute-git-dir"], { cwd, timeoutMs: 5_000 });
	return result.ok ? result.stdout || null : null;
}

export function isNotRepoError(err: unknown): boolean {
	return /not a git repository/i.test(err instanceof Error ? err.message : String(err));
}

function unquotePath(s: string): string {
	if (!s.startsWith('"')) return s;
	const inner = s.endsWith('"') ? s.slice(1, -1) : s.slice(1);
	return inner.replace(/\\(.)/g, (_m, c: string) => {
		switch (c) {
			case "n":
				return "\n";
			case "t":
				return "\t";
			case "r":
				return "\r";
			case "b":
				return "\b";
			case "a":
				// eslint-disable-next-line no-useless-escape -- bell escape for git C-style quoting
				return "\a";
			case "f":
				return "\f";
			case "v":
				return "\v";
			case "\\":
				return "\\";
			case '"':
				return '"';
			default:
				return c;
		}
	});
}

interface StatusHeader {
	branch: string;
	detached: boolean;
	upstream: string | null;
	ahead: number;
	behind: number;
	upstreamGone: boolean;
}

function parseStatusHeader(rest: string): StatusHeader {
	const out: StatusHeader = {
		branch: "HEAD",
		detached: false,
		upstream: null,
		ahead: 0,
		behind: 0,
		upstreamGone: false,
	};
	let branchPart = rest;
	let flags = "";
	const bi = rest.indexOf(" [");
	if (bi >= 0) {
		branchPart = rest.slice(0, bi);
		flags = rest.slice(bi + 2);
		if (flags.endsWith("]")) flags = flags.slice(0, -1);
	}
	if (branchPart === "HEAD (no branch)" || branchPart === "HEAD") {
		out.detached = true;
	} else {
		if (branchPart.startsWith("No commits yet on ")) branchPart = branchPart.slice("No commits yet on ".length);
		const up = branchPart.indexOf("...");
		if (up >= 0) {
			out.branch = branchPart.slice(0, up);
			out.upstream = branchPart.slice(up + 3);
		} else {
			out.branch = branchPart;
		}
	}
	if (flags) {
		for (const part of flags.split(",")) {
			const p = part.trim();
			const m = p.match(/^(ahead|behind) (\d+)$/);
			if (m) {
				if (m[1] === "ahead") out.ahead = Number(m[2]);
				else out.behind = Number(m[2]);
			} else if (p === "gone") {
				out.upstreamGone = true;
			}
		}
	}
	return out;
}

function parseStatusFiles(text: string): ScmFileEntry[] {
	const out: ScmFileEntry[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trimEnd();
		if (!line || line.startsWith("## ")) continue;
		if (line.length >= 3) {
			let path = line.slice(3);
			const arrow = path.indexOf(" -> ");
			if (arrow >= 0) path = path.slice(arrow + 4);
			out.push({ path: unquotePath(path), x: line[0], y: line[1] });
		}
	}
	return out;
}

function parseBranches(text: string): ScmBranchEntry[] {
	const out: ScmBranchEntry[] = [];
	for (const line of text.split("\n")) {
		const parts = line.split("\t");
		if (parts.length < 2) continue;
		const ref = parts[0];
		const isHead = parts[1] === "*";
		if (ref.startsWith("refs/heads/")) {
			out.push({ name: ref.slice("refs/heads/".length), current: isHead });
		} else if (ref.startsWith("refs/remotes/")) {
			const short = ref.slice("refs/remotes/".length);
			if (short.endsWith("/HEAD")) continue;
			const slash = short.indexOf("/");
			out.push({
				name: short,
				current: false,
				remote: slash > 0 ? short.slice(0, slash) : true,
			});
		}
	}
	return out;
}

function parseCommitHistory(text: string): ScmCommitEntry[] {
	const out: ScmCommitEntry[] = [];
	for (const line of text.split("\n")) {
		const tab = line.indexOf("\t");
		if (tab < 0) continue;
		const prefixAndHash = line.slice(0, tab);
		const match = prefixAndHash.match(/([0-9a-f]{7,40})$/i);
		if (!match || match.index === undefined) continue;
		const fields = line.slice(tab + 1).split("\t");
		if (fields.length < 4) continue;
		out.push({
			hash: match[1],
			shortHash: fields[0],
			author: fields[1],
			date: fields[2],
			subject: fields[3],
			decorations: fields[4] ?? "",
			graph: prefixAndHash.slice(0, match.index),
		});
	}
	return out;
}

function parseNumStat(text: string): Record<string, [number, number]> {
	const stats: Record<string, [number, number]> = {};
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const tab1 = line.indexOf("\t");
		const tab2 = tab1 < 0 ? -1 : line.indexOf("\t", tab1 + 1);
		if (tab2 < 0) continue;
		let add = Number(line.slice(0, tab1));
		let del = Number(line.slice(tab1 + 1, tab2));
		if (!Number.isFinite(add)) add = 0;
		if (!Number.isFinite(del)) del = 0;
		const path = unquotePath(line.slice(tab2 + 1).trim());
		const prev = stats[path];
		stats[path] = [(prev?.[0] ?? 0) + add, (prev?.[1] ?? 0) + del];
	}
	return stats;
}

/** 本地统计未跟踪文件行数时的单文件体积上限（2MB），避免超大文件拖慢状态刷新。 */
const MAX_LOCAL_UNTRACKED_STAT_BYTES = 2 * 1024 * 1024;
/** 远程 SSH 工作区逐个统计未跟踪文件时的数量上限，避免触发大量 SSH 子进程。 */
const MAX_REMOTE_UNTRACKED_STATS = 50;
/** 二进制探测字节数（与 git buffer_is_binary 的 8000 字节规则一致）。 */
const BINARY_SNIFF_BYTES = 8000;

/** 统计本地单个未跟踪文件的新增行数（与 `git diff --no-index --numstat` 语义对齐，无需拉起 git 子进程）。 */
async function statLocalUntrackedFile(fullPath: string): Promise<[number, number] | null> {
	let st;
	try {
		st = await lstat(fullPath);
	} catch {
		return null;
	}
	if (st.isSymbolicLink()) return [1, 0];
	if (!st.isFile()) return null;
	if (st.size === 0) return [0, 0];
	if (st.size > MAX_LOCAL_UNTRACKED_STAT_BYTES) return [0, 0];
	let buf: Buffer;
	try {
		buf = await readFile(fullPath);
	} catch {
		return null;
	}
	if (buf.length === 0) return [0, 0];
	const sniffLen = Math.min(buf.length, BINARY_SNIFF_BYTES);
	if (buf.subarray(0, sniffLen).includes(0)) return [0, 0];
	let lines = 0;
	for (let i = 0; i < buf.length; i++) {
		if (buf[i] === 0x0a) lines++;
	}
	if (buf[buf.length - 1] !== 0x0a) lines++;
	return [lines, 0];
}

/** 未跟踪文件不在 `git diff --numstat` 里，本地直接读文件统计行数，远程受限走 `--no-index`。 */
async function collectUntrackedStats(
	cwd: string,
	repoRoot: string | undefined,
	files: readonly ScmFileEntry[],
): Promise<Record<string, [number, number]>> {
	const untracked = files.filter((f) => f.x === "?" && f.y === "?" && !f.path.endsWith("/"));
	if (untracked.length === 0) return {};
	const stats: Record<string, [number, number]> = {};

	if (!isRemoteWorkspaceUri(cwd)) {
		const baseDir = repoRoot || cwd;
		let cursor = 0;
		const worker = async () => {
			for (;;) {
				const index = cursor++;
				if (index >= untracked.length) return;
				const relPath = untracked[index].path;
				const pair = await statLocalUntrackedFile(resolve(baseDir, relPath));
				if (pair) stats[relPath] = pair;
			}
		};
		await Promise.all(Array.from({ length: Math.min(16, untracked.length) }, () => worker()));
		return stats;
	}

	// 远程工作区仍走 git diff --no-index，但限制数量避免大量 SSH 往返卡死。
	const limited = untracked.slice(0, MAX_REMOTE_UNTRACKED_STATS);
	let cursor = 0;
	const worker = async () => {
		for (;;) {
			const index = cursor++;
			if (index >= limited.length) return;
			const path = limited[index].path;
			const result = await gitRaw(cwd, [
				"--literal-pathspecs",
				...(repoRoot ? ["-C", repoRoot] : []),
				"diff",
				"--no-index",
				"--no-color",
				"--no-ext-diff",
				"--numstat",
				"--",
				"/dev/null",
				path,
			]);
			// `diff --no-index` 有差异时退出码为 1；0 表示空文件或完全一致。
			if (result.spawnError || result.timedOut || (result.code !== 0 && result.code !== 1)) continue;
			const first = result.stdout.split("\n").find((line) => line.trim());
			if (!first) continue;
			const [add, del] = first.split("\t");
			stats[path] = [Number(add) || 0, Number(del) || 0];
		}
	};
	await Promise.all(Array.from({ length: Math.min(8, limited.length) }, () => worker()));
	return stats;
}

const HISTORY_ARGS = [
	"log",
	"--all",
	"--graph",
	"--decorate=short",
	"--date=short",
	"--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s%x09%D",
	"-n",
	"120",
];

export async function scmHistory(cwd: string, lang?: () => ServerLang): Promise<ScmCommitEntry[]> {
	return parseCommitHistory(await git(cwd, HISTORY_ARGS, lang));
}

export async function scmStatus(cwd: string, lang?: () => ServerLang): Promise<Omit<ScmStatusData, "history">> {
	const [statusText, branchText, statText, cachedStatText, topLevelText] = await Promise.all([
		// -uall：未跟踪目录展开成逐个文件，否则目录行点进去没法给单文件 diff。
		git(cwd, ["status", "--porcelain=v1", "-b", "--find-renames", "--untracked-files=all"], lang),
		git(cwd, ["for-each-ref", "refs/heads", "refs/remotes", "--format=%(refname)%09%(HEAD)"], lang),
		git(cwd, ["diff", "--numstat"], lang),
		git(cwd, ["diff", "--cached", "--numstat"], lang),
		git(cwd, ["rev-parse", "--show-toplevel"], lang).catch(() => ""),
	]);
	const header = parseStatusHeader(
		statusText
			.split("\n")
			.find((l) => l.startsWith("## "))
			?.slice(3) ?? "",
	);
	const files = parseStatusFiles(statusText);
	const repoRoot = topLevelText.trim() || undefined;
	const merged: Record<string, [number, number]> = {};
	for (const [path, pair] of Object.entries(parseNumStat(statText))) {
		merged[path] = pair;
	}
	for (const [path, pair] of Object.entries(parseNumStat(cachedStatText))) {
		const prev = merged[path];
		merged[path] = [(prev?.[0] ?? 0) + pair[0], (prev?.[1] ?? 0) + pair[1]];
	}
	const untrackedStats = await collectUntrackedStats(cwd, repoRoot, files);
	return {
		notRepo: false,
		...(repoRoot ? { repoRoot } : {}),
		branch: header.branch,
		detached: header.detached,
		upstream: header.upstream,
		ahead: header.ahead,
		behind: header.behind,
		upstreamGone: header.upstreamGone,
		files,
		branches: parseBranches(branchText),
		stats: { ...merged, ...untrackedStats },
	};
}

/**
 * 取单个文件的差异。
 *
 * - 已跟踪：暂存区 diff + 工作区 diff（行为不变）。
 * - 未跟踪：`git diff` 两条都为空，改用 `diff --no-index /dev/null <文件>` 取「整文件新增」内容，
 *   放在 `worktree` 里，前端按未暂存区段渲染。
 * - `untracked: true` 只表示「未跟踪且拿不到 diff」（未跟踪目录 / 嵌套仓库），前端据此提示无法预览；
 *   普通未跟踪文件有完整 diff，`untracked` 为 false。
 * - `missing: true` 表示路径在工作区已不存在（已删除文件点了预览、或状态刷新前被移走），两条 diff 均为空。
 */
export async function scmFileDiff(
	cwd: string,
	path: string,
	lang?: () => ServerLang,
): Promise<{ staged: string; worktree: string; untracked: boolean; missing: boolean }> {
	const l = lang?.() ?? "en";
	// status 给的路径是仓库根相对，而会话 cwd 可能在子目录；pathspec 以 git 的当前目录为基准
	// （实测子目录下 `diff -- sub/a.txt` 取不到内容），所以统一 `-C <仓库根>` 执行。
	// `--literal-pathspecs`：文件名以 `:` 开头（如 `:(exclude)x`）时不当成 pathspec 魔法。
	const root = (await git(cwd, ["rev-parse", "--show-toplevel"], lang)).trim();
	const atRoot = (args: string[]) => gitRaw(cwd, ["--literal-pathspecs", "-C", root, ...args]);
	const tracked = await atRoot(["ls-files", "--error-unmatch", "-z", "--", path]);
	// ls-files：0 = 已跟踪，1 = 未跟踪/不存在；其他退出码是真失败
	if (tracked.code !== 0 && tracked.code !== 1) throw gitError(tracked, l);
	if (tracked.code === 0) {
		const [staged, worktree] = await Promise.all([
			git(
				cwd,
				["--literal-pathspecs", "-C", root, "diff", "--cached", "--no-color", "--no-ext-diff", "--", path],
				lang,
			).catch(() => ""),
			git(cwd, ["--literal-pathspecs", "-C", root, "diff", "--no-color", "--no-ext-diff", "--", path], lang).catch(
				() => "",
			),
		]);
		return { staged, worktree, untracked: false, missing: false };
	}
	// 未跟踪目录（嵌套仓库 / 被 git 当作目录折叠的条目）：`diff --no-index /dev/null <目录>` 会把目录里的
	// 文件全列成新增，但提交时嵌套仓库只会记一个 gitlink，预览会误导人，所以明确标记为无法预览。
	// `-z` 输出以 NUL 结尾、路径原样（不转义）；只有目录条目带结尾 `/`，普通文件没有。
	const dir = await atRoot(["ls-files", "--others", "--exclude-standard", "--directory", "-z", "--", path]);
	if (dir.code !== 0) throw gitError(dir, l);
	if (dirEntryIsDirectory(dir.stdout)) return { staged: "", worktree: "", untracked: true, missing: false };
	// 本地 Windows 的空设备是 NUL（未在 Windows 实测）；远程 SSH 固定 POSIX
	const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
	const added = await atRoot(["diff", "--no-index", "--no-color", "--no-ext-diff", "--", nullDevice, path]);
	if (added.spawnError || added.timedOut) throw gitError(added, l);
	if (added.code === 1) {
		// 退出码 1 = 有差异（正常）。stdout 为空说明取不到内容（文件已消失 / 路径被忽略）
		return added.stdout
			? { staged: "", worktree: added.stdout, untracked: false, missing: false }
			: { staged: "", worktree: "", untracked: false, missing: true };
	}
	if (added.code !== 0) throw gitError(added, l);
	return { staged: "", worktree: added.stdout, untracked: false, missing: false };
}

/** `ls-files --others --directory -z` 的输出里只要有以 `/` 结尾的条目就算目录 */
function dirEntryIsDirectory(out: string): boolean {
	return out
		.split("\0")
		.filter(Boolean)
		.some((entry) => entry.endsWith("/"));
}

export async function scmCommitDetail(cwd: string, hash: string, lang?: () => ServerLang): Promise<string> {
	return git(
		cwd,
		["show", "--no-color", "--no-ext-diff", "--find-renames", "--format=fuller", "--stat", "--patch", hash],
		lang,
	);
}

const MAX_COMMITMSG_PATCH_CHARS = 12_000;

export interface ScmCommitContext {
	subjects: string[];
	emptyRepo: boolean;
	files: ScmFileEntry[];
	stagedStat: Record<string, [number, number]>;
	worktreeStat: Record<string, [number, number]>;
	stagedPatch: string;
	worktreePatch: string;
}

function capPatch(text: string): string {
	if (text.length <= MAX_COMMITMSG_PATCH_CHARS) return text;
	return `${text.slice(0, MAX_COMMITMSG_PATCH_CHARS)}\n… (diff truncated)`;
}

export async function scmCommitContext(cwd: string, lang?: () => ServerLang): Promise<ScmCommitContext> {
	const [stagedPatch, worktreePatch, stagedStatText, worktreeStatText, statusText, subjectText] = await Promise.all([
		git(cwd, ["diff", "--cached", "--no-color", "--no-ext-diff", "--find-renames"], lang).catch(() => ""),
		git(cwd, ["diff", "--no-color", "--no-ext-diff", "--find-renames"], lang).catch(() => ""),
		git(cwd, ["diff", "--cached", "--numstat"], lang).catch(() => ""),
		git(cwd, ["diff", "--numstat"], lang).catch(() => ""),
		git(cwd, ["status", "--porcelain=v1", "--find-renames"], lang),
		git(cwd, ["log", "-n", "15", "--pretty=format:%s"], lang).then(
			(s) => s,
			() => "",
		),
	]);
	const subjects = subjectText
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	return {
		subjects,
		emptyRepo: subjects.length === 0,
		files: parseStatusFiles(statusText),
		stagedStat: parseNumStat(stagedStatText),
		worktreeStat: parseNumStat(worktreeStatText),
		stagedPatch: capPatch(stagedPatch),
		worktreePatch: capPatch(worktreePatch),
	};
}
