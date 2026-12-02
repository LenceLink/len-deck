import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { normalizePathKey } from "./client-state.js";
import { piSessionsRoot, readCwdFromSessionHeader } from "./session-search.js";
import type { EngineId, SessionSummary } from "./protocol.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";

/** 统一会话索引引导阶段读取 universal-sessions JSON 时所需的最小字段视图 */
interface UniversalSessionRecord {
	id?: string;
	cwd?: string;
	engine?: string;
	isEphemeral?: boolean;
	pinned?: boolean;
	title?: string;
	createdAt?: number;
	updatedAt?: number;
	messages?: Array<{ role?: string; content?: Array<{ type?: string; text?: string }> }>;
}

export interface UnifiedBootstrapOptions {
	dataDir: string;
	agentDir?: string;
	projectPaths?: string[];
}

const UNIVERSAL_ENGINES: readonly EngineId[] = ["claude", "codex", "agy", "durable", "codebuddy-acp"];

function buildCwdHashLookup(projectPaths?: string[]): Map<string, string> {
	const map = new Map<string, string>();
	if (!projectPaths) return map;
	for (const p of projectPaths) {
		const norm = normalizePathKey(p);
		if (!norm) continue;
		const hash = createHash("sha256").update(norm).digest("hex").slice(0, 16);
		if (!map.has(hash)) map.set(hash, p);
	}
	return map;
}

async function scanUniversalDir(
	index: UnifiedSessionIndex,
	dataDir: string,
	engine: EngineId,
	hashToCwd: Map<string, string>,
): Promise<void> {
	const base = join(dataDir, "universal-sessions", engine);
	let projDirs: string[];
	try {
		projDirs = await readdir(base);
	} catch {
		return;
	}
	const byCwd = new Map<string, SessionSummary[]>();
	for (const dirName of projDirs) {
		const dirPath = join(base, dirName);
		let files: string[];
		try {
			files = await readdir(dirPath);
		} catch {
			continue;
		}
		const fallbackCwd = hashToCwd.get(dirName);
		for (const file of files) {
			if (!file.endsWith(".json")) continue;
			try {
				const raw = await readFile(join(dirPath, file), "utf-8");
				const conv = JSON.parse(raw) as UniversalSessionRecord;
				const convCwd = conv.cwd || fallbackCwd;
				const convEngine = (conv.engine as EngineId | undefined) || engine;
				if (!conv || !conv.id || !Array.isArray(conv.messages) || !convCwd) continue;
				if (convEngine !== engine && !(engine === "agy" && (convEngine === "agy-acp" || convEngine === "agy-quick"))) {
					continue;
				}
				if (conv.isEphemeral) continue;
				if (conv.messages.length === 0 && !conv.pinned) continue;
				const firstUser = conv.messages.find((m) => m.role === "user");
				const textBlock = firstUser?.content?.find((b) => b.type === "text") as { text?: string } | undefined;
				const firstMsg = textBlock?.text ?? conv.title ?? "";
				const list = byCwd.get(convCwd) ?? [];
				list.push({
					engine: convEngine,
					path: conv.id,
					sessionId: conv.id,
					cwd: convCwd,
					name: conv.title,
					displayName: conv.title,
					firstMessage: firstMsg,
					messageCount: conv.messages.length,
					modified: conv.updatedAt ?? conv.createdAt ?? 0,
					pinned: Boolean(conv.pinned),
				});
				byCwd.set(convCwd, list);
			} catch {}
		}
	}
	for (const [cwd, list] of byCwd) {
		// 按条目的真实 engine（例如 agy / agy-acp / agy-quick）分组写入统一索引
		const byRealEngine = new Map<EngineId, SessionSummary[]>();
		for (const item of list) {
			const eng = item.engine ?? engine;
			const arr = byRealEngine.get(eng) ?? [];
			arr.push(item);
			byRealEngine.set(eng, arr);
		}
		if (engine === "agy") {
			// agy / agy-acp / agy-quick 共用目录，启动时强制以 JSON 内记录的真实 engine 同步，清理历史跨引擎重复索引
			for (const eng of ["agy", "agy-acp", "agy-quick"] as const) {
				index.syncEngineSessions(eng, cwd, byRealEngine.get(eng) ?? []);
			}
		} else {
			for (const [eng, items] of byRealEngine) {
				const existing = index.listSessions(cwd).sessions.some((s) => s.engine === eng);
				if (!existing) index.syncEngineSessions(eng, cwd, items);
			}
		}
	}
}

async function scanDshDir(index: UnifiedSessionIndex, dataDir: string): Promise<void> {
	const root = join(dataDir, "dsh-sessions");
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return;
	}
	const byCwd = new Map<string, SessionSummary[]>();
	const tryCollect = async (sessionId: string, file: string): Promise<boolean> => {
		if (sessionId.startsWith("review-")) return false;
		try {
			const [raw, st] = await Promise.all([readFile(file, "utf-8"), stat(file)]);
			const firstLine = raw.split(/\r?\n/, 1)[0];
			if (!firstLine) return false;
			const header = JSON.parse(firstLine) as { cwd?: string; title?: string };
			if (!header.cwd) return false;
			const list = byCwd.get(header.cwd) ?? [];
			list.push({
				path: file,
				sessionId,
				cwd: header.cwd,
				...(header.title ? { name: header.title, displayName: header.title } : {}),
				firstMessage: "",
				messageCount: 1,
				modified: st.mtimeMs,
				source: "web",
			});
			byCwd.set(header.cwd, list);
			return true;
		} catch {
			return false;
		}
	};

	for (const entry of entries) {
		if (entry.startsWith("review-")) continue;
		const directFile = join(root, entry, "session.jsonl");
		if (await tryCollect(entry, directFile)) continue;
		// 兼容 dsh-sessions/<projectKey>/<sessionId>/session.jsonl 两级目录格式
		try {
			const subEntries = await readdir(join(root, entry));
			for (const sub of subEntries) {
				await tryCollect(sub, join(root, entry, sub, "session.jsonl"));
			}
		} catch {}
	}
	for (const [cwd, list] of byCwd) {
		const existing = index.listSessions(cwd).sessions.some((s) => s.engine === "dsh");
		if (!existing) index.syncEngineSessions("dsh", cwd, list);
	}
}

async function scanPiDir(index: UnifiedSessionIndex, agentDir?: string): Promise<void> {
	const root = piSessionsRoot() ?? (agentDir ? join(agentDir, "sessions") : undefined);
	if (!root) return;
	let subdirs: string[];
	try {
		subdirs = await readdir(root);
	} catch {
		return;
	}
	const byCwd = new Map<string, SessionSummary[]>();
	for (const sub of subdirs) {
		const subPath = join(root, sub);
		let files: string[];
		try {
			files = await readdir(subPath);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const full = join(subPath, file);
			try {
				const [cwd, st] = await Promise.all([readCwdFromSessionHeader(full), stat(full)]);
				if (!cwd) continue;
				const sessionId = basename(file, ".jsonl");
				const list = byCwd.get(cwd) ?? [];
				list.push({
					path: full,
					sessionId,
					cwd,
					firstMessage: "",
					messageCount: 1,
					modified: st.mtimeMs,
				});
				byCwd.set(cwd, list);
			} catch {}
		}
	}
	for (const [cwd, list] of byCwd) {
		const existing = index.listSessions(cwd).sessions.some((s) => s.engine === "pi");
		if (!existing) index.syncEngineSessions("pi", cwd, list);
	}
}

/**
 * 服务启动后的后台异步历史预导入：
 * 将磁盘上已有的 `pi` / `dsh` / `universal-sessions` 历史目录一次性补全到 `UnifiedSessionIndex`，
 * 仅填充尚未进入索引的项目-引擎组合，不阻塞服务启动且不覆盖运行期实时同步的数据。
 */
export async function bootstrapUnifiedSessionIndex(
	index: UnifiedSessionIndex,
	opts: UnifiedBootstrapOptions,
): Promise<void> {
	const hashToCwd = buildCwdHashLookup(opts.projectPaths);
	await Promise.allSettled([
		...UNIVERSAL_ENGINES.map((engine) => scanUniversalDir(index, opts.dataDir, engine, hashToCwd)),
		scanDshDir(index, opts.dataDir),
		scanPiDir(index, opts.agentDir),
	]);
	await index.flush();
}
