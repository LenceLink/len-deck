import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { normalizePathKey } from "./client-state.js";
import { piSessionsRoot, readCwdFromSessionHeader } from "./session-search.js";
import type { EngineId, SessionSummary } from "./protocol.js";
import type { UnifiedSessionIndex } from "./unified-sessions.js";

export interface UnifiedBootstrapOptions {
	dataDir: string;
	agentDir?: string;
	projectPaths?: string[];
}

const UNIVERSAL_ENGINES: readonly EngineId[] = [
	"claude",
	"codex",
	"agy",
	"durable",
	"codebuddy-acp",
	"qoder-acp",
	"cursor-acp",
];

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

/** 启动预导入只需要会话文件的摘要字段：直接读盘，不反向依赖 universal 引擎实现。 */
interface UniversalScanSummary {
	dirName: string;
	conv: {
		id: string;
		cwd?: string;
		engine?: string;
		title?: string;
		messageCount?: number;
		firstUserText?: string;
		isEphemeral?: boolean;
		pinned?: boolean;
		updatedAt?: number;
		createdAt?: number;
	};
}

/** 取首条用户消息里的第一段文本（与 universal 摘要口径一致）。 */
function firstUserTextOf(messages: unknown[]): string | undefined {
	for (const m of messages) {
		if (!m || typeof m !== "object") continue;
		const msg = m as { role?: string; content?: unknown };
		if (msg.role !== "user" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (!block || typeof block !== "object") continue;
			const b = block as { type?: string; text?: unknown };
			if (b.type !== "text" || typeof b.text !== "string" || !b.text.trim()) continue;
			return b.text.trim();
		}
	}
	return undefined;
}

async function scanUniversalDir(
	index: UnifiedSessionIndex,
	dataDir: string,
	engine: EngineId,
	hashToCwd: Map<string, string>,
): Promise<void> {
	const base = join(dataDir, "universal-sessions", engine);
	if (!existsSync(base)) return;
	let projectDirs: import("node:fs").Dirent[];
	try {
		projectDirs = await readdir(base, { withFileTypes: true });
	} catch {
		return;
	}
	const summaries: UniversalScanSummary[] = [];
	// 复用 universal-sessions/<engine>/.summary-index.json 衍生缓存，命中 (mtimeMs, size) 时零解析
	let cachedIndex: Record<string, { mtimeMs?: number; size?: number; conv?: UniversalScanSummary["conv"] }> | null =
		null;
	try {
		const rawIdx = JSON.parse(await readFile(join(base, ".summary-index.json"), "utf-8")) as {
			format?: string;
			entries?: Record<string, { mtimeMs?: number; size?: number; conv?: UniversalScanSummary["conv"] }>;
		};
		if (rawIdx && rawIdx.format === "pi-universal-summary-v1" && rawIdx.entries && typeof rawIdx.entries === "object") {
			cachedIndex = rawIdx.entries;
		}
	} catch {
		// 索引不存在或损坏时忽略，按文件回退全量解析
	}
	for (const projectDir of projectDirs) {
		if (!projectDir.isDirectory()) continue;
		const dirPath = join(base, projectDir.name);
		let files: string[];
		try {
			files = await readdir(dirPath);
		} catch {
			continue;
		}
		for (const file of files) {
			if (!file.endsWith(".json") || file.startsWith(".")) continue;
			const fullPath = join(dirPath, file);
			const cached = cachedIndex?.[`${projectDir.name}/${file}`];
			if (
				cached &&
				typeof cached.mtimeMs === "number" &&
				typeof cached.size === "number" &&
				cached.conv &&
				typeof cached.conv.id === "string"
			) {
				try {
					const st = await stat(fullPath);
					if (st.mtimeMs === cached.mtimeMs && st.size === cached.size) {
						summaries.push({ dirName: projectDir.name, conv: cached.conv });
						continue;
					}
				} catch {
					// stat 失败走下方兜底读取
				}
			}
			try {
				const data = JSON.parse(await readFile(fullPath, "utf-8")) as UniversalScanSummary["conv"] & {
					messages?: unknown[];
					turnDiffs?: unknown;
					turnTiming?: unknown;
					externalWorking?: unknown;
				};
				if (!data || typeof data.id !== "string" || !Array.isArray(data.messages)) continue;
				const hasMessages = data.messages.length > 0;
				const messageCount = hasMessages
					? data.messages.length
					: typeof data.messageCount === "number"
						? data.messageCount
						: 0;
				const firstUserText = hasMessages ? (firstUserTextOf(data.messages) ?? data.firstUserText) : data.firstUserText;
				// 与 UniversalSessionStore.toConversationSummary 同口径：只保留摘要字段，剥离大字段避免启动期常驻内存膨胀
				const {
					messages: _messages,
					turnDiffs: _turnDiffs,
					turnTiming: _turnTiming,
					externalWorking: _externalWorking,
					...meta
				} = data;
				summaries.push({
					dirName: projectDir.name,
					conv: { ...meta, messageCount, ...(firstUserText !== undefined ? { firstUserText } : {}) },
				});
			} catch {
				// 损坏文件跳过，不阻塞启动预导入
			}
		}
	}
	const byCwd = new Map<string, SessionSummary[]>();
	for (const { dirName, conv } of summaries) {
		const fallbackCwd = hashToCwd.get(dirName);
		const convCwd = conv.cwd || fallbackCwd;
		const rawEngine = (conv.engine as EngineId | undefined) || engine;
		// 原生 agy-* 会话归属 agy 编码引擎，修正旧版可能误写入的 agy-quick / agy-q 归属
		const convEngine: EngineId =
			conv.id?.startsWith("agy-") && (rawEngine === "agy-quick" || rawEngine === "agy-q")
				? ("agy" as EngineId)
				: rawEngine;
		if (!conv.id || !convCwd) continue;
		if (
			convEngine !== engine &&
			!(engine === "agy" && (convEngine === "agy-acp" || convEngine === "agy-quick" || convEngine === "agy-q"))
		) {
			continue;
		}
		if (conv.isEphemeral) continue;
		const msgCount = typeof conv.messageCount === "number" ? conv.messageCount : 0;
		if (msgCount === 0 && !conv.pinned) continue;
		const firstMsg = conv.firstUserText ?? conv.title ?? "";
		const list = byCwd.get(convCwd) ?? [];
		list.push({
			engine: convEngine,
			path: conv.id,
			sessionId: conv.id,
			cwd: convCwd,
			name: conv.title,
			displayName: conv.title,
			firstMessage: firstMsg,
			messageCount: msgCount,
			modified: conv.updatedAt ?? conv.createdAt ?? 0,
			pinned: Boolean(conv.pinned),
		});
		byCwd.set(convCwd, list);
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
			// agy / agy-acp / agy-quick / agy-q 共用目录，启动时强制以 JSON 内记录的真实 engine 同步，清理历史跨引擎重复索引
			for (const eng of ["agy", "agy-acp", "agy-quick", "agy-q"] as const) {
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
