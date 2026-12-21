import { existsSync, promises as fsPromises } from "node:fs";
import { basename, join, resolve } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { normalizePathKey } from "../client-state.js";
import { SessionListDiskIndex } from "../session-list-index.js";
import * as sessionListScan from "../session-list-scan.js";
import type { SessionListInfo, SessionListScanState } from "../session-list-scan.js";
import { filterForkedParentSessions } from "../session-parser.js";
import { piSessionsRoot } from "../session-search.js";
import { mapSessionsConcurrent } from "../session-scan.js";
import { resolveWorkspaceSessionDir } from "../remote-ssh-service.js";
import type { NativeCliConfig, SessionSummary } from "../protocol.js";

import { createLogger } from "../logger.js";

const sessionLog = createLogger("sessions");

export interface SessionFileCacheEntry {
	mtime: number;
	size: number;
	info: SessionListInfo;
	scan?: SessionListScanState;
}

export interface LoadPiSessionInfosOptions {
	cwd: string;
	dataDir?: string;
	listOnly?: boolean;
	listLimit?: number;
	parseLimit?: number;
	force?: boolean;
	sessionListMin?: number;
	sessionListDefault?: number;
}

export interface LoadPiSessionInfosResult {
	infos: SessionListInfo[];
	truncated: boolean;
}

export interface BuildPiSessionSummariesOptions {
	targetCwd: string;
	infos: SessionListInfo[];
	limit: number;
	showForkedParentSessions: boolean;
	isSessionPinned: (cwd: string, path: string) => boolean;
	findNativeCliConfig?: (sessionPath: string) => NativeCliConfig | undefined;
}

/** 列表摘要截断（保留完整 UTF-16 代理对，避免截断 emoji 产生乱码）。 */
const LIST_TEXT_MAX = 300;
export function clipSessionListText(text: string): string {
	if (text.length <= LIST_TEXT_MAX) return text;
	let end = LIST_TEXT_MAX;
	const code = text.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return `${text.slice(0, end)}…`;
}

/**
 * Pi 引擎历史会话目录单源：
 * - 废除 30s TTL 的 `sessionInfosCache` 盲缓存；
 * - 每次查询直接基于目录 `readdir + stat` 与 `mtime + size` 增量校验（LRU 内存缓存 + `SessionListDiskIndex`）；
 * - `force: true` 时绕过内存文件缓存重新校验磁盘，供手动刷新使用。
 */
export class PiSessionCatalog {
	static FILE_CACHE_MAX = 2048;
	static readonly PARSE_EXTRA = 60;

	private readonly fileCache = new Map<string, SessionFileCacheEntry>();
	private readonly inFlight = new Map<string, Promise<LoadPiSessionInfosResult>>();
	private generation = 0;
	private readonly warnedCwdKeys = new Set<string>();

	get _fileCache(): Map<string, SessionFileCacheEntry> {
		return this.fileCache;
	}

	get _inFlight(): Map<string, Promise<LoadPiSessionInfosResult>> {
		return this.inFlight;
	}

	clear(): void {
		this.generation++;
		this.fileCache.clear();
		this.inFlight.clear();
	}

	async awaitAllInFlight(): Promise<void> {
		const pending = [...this.inFlight.values()];
		if (pending.length) await Promise.allSettled(pending);
	}

	async awaitInFlight(cwd: string): Promise<void> {
		const keyPrefix = `${normalizePathKey(cwd)}\0`;
		const pending = [...this.inFlight.entries()].filter(([key]) => key.startsWith(keyPrefix)).map(([, scan]) => scan);
		if (pending.length) await Promise.allSettled(pending);
	}

	invalidateFile(filePath?: string): void {
		this.generation++;
		this.inFlight.clear();
		if (filePath) {
			const abs = resolve(filePath);
			this.fileCache.delete(abs);
			this.fileCache.delete(normalizePathKey(abs));
		}
	}

	getCachedMtime(filePath: string): number | undefined {
		return this.fileCache.get(filePath)?.mtime;
	}

	lookupFile(key: string): SessionFileCacheEntry | undefined {
		const entry = this.fileCache.get(key);
		if (!entry) return undefined;
		this.fileCache.delete(key);
		this.fileCache.set(key, entry);
		return entry;
	}

	storeFile(key: string, entry: SessionFileCacheEntry): void {
		this.fileCache.delete(key);
		this.fileCache.set(key, entry);
		while (this.fileCache.size > PiSessionCatalog.FILE_CACHE_MAX) {
			const oldest = this.fileCache.keys().next();
			if (oldest.done) break;
			this.fileCache.delete(oldest.value);
		}
	}

	private warnFailureOnce(cwdKey: string): void {
		if (this.warnedCwdKeys.has(cwdKey)) return;
		if (this.warnedCwdKeys.size > 500) this.warnedCwdKeys.clear();
		this.warnedCwdKeys.add(cwdKey);
		console.warn(`[sessions] 会话列表读取失败（cwd=${cwdKey}）`);
		sessionLog.warn("session_list_load_failed", { cwdKey });
	}

	async loadInfos(opts: LoadPiSessionInfosOptions): Promise<LoadPiSessionInfosResult> {
		const listOnly = opts.listOnly === true;
		const listMin = opts.sessionListMin ?? 20;
		const listDefault = opts.sessionListDefault ?? 200;
		const listLimit = Math.max(listMin, opts.listLimit ?? listDefault);
		const defaultParseLimit = opts.parseLimit ?? listDefault + PiSessionCatalog.PARSE_EXTRA;
		const parseNeed = listOnly ? defaultParseLimit + (listLimit - listDefault) : Number.POSITIVE_INFINITY;
		const cwdKey = normalizePathKey(opts.cwd);

		const fullFlightKey = `${cwdKey}\0full${opts.force ? "\0force" : ""}`;
		const flightKey = listOnly ? `${cwdKey}\0list:${parseNeed}${opts.force ? "\0force" : ""}` : fullFlightKey;
		const existing = this.inFlight.get(flightKey) ?? (listOnly ? this.inFlight.get(fullFlightKey) : undefined);
		if (existing) return existing;

		const sessionBaseDir = resolveWorkspaceSessionDir(opts.dataDir, opts.cwd);
		const gen = this.generation;

		const run = (async (): Promise<LoadPiSessionInfosResult> => {
			try {
				const projectDir = SessionManager.create(sessionBaseDir).getSessionDir();
				const extraRoot = piSessionsRoot() ? resolve(piSessionsRoot()!) : undefined;
				const diskIndex = SessionListDiskIndex.open(opts.dataDir, projectDir);
				await diskIndex?.ensureLoaded();
				let enumerationComplete = true;

				const candidateFiles = new Map<string, string>();
				if (existsSync(projectDir)) {
					const dirEntries = await fsPromises.readdir(projectDir);
					for (const f of dirEntries) {
						if (f.endsWith(".jsonl")) {
							const fp = join(projectDir, f);
							candidateFiles.set(normalizePathKey(fp), fp);
						}
					}
				}
				if (extraRoot && existsSync(extraRoot)) {
					const dirEntries = await fsPromises.readdir(extraRoot);
					for (const f of dirEntries) {
						if (f.endsWith(".jsonl")) {
							const fp = join(extraRoot, f);
							candidateFiles.set(normalizePathKey(fp), fp);
						}
					}
					const extraSubdir = join(extraRoot, basename(projectDir));
					if (normalizePathKey(extraSubdir) !== normalizePathKey(projectDir) && existsSync(extraSubdir)) {
						try {
							const subEntries = await fsPromises.readdir(extraSubdir);
							for (const f of subEntries) {
								if (f.endsWith(".jsonl")) {
									const fp = join(extraSubdir, f);
									candidateFiles.set(normalizePathKey(fp), fp);
								}
							}
						} catch {
							enumerationComplete = false;
						}
					}
				}

				if (candidateFiles.size === 0) return { infos: [], truncated: false };

				const stats = await Promise.all(
					Array.from(candidateFiles.values()).map(async (fp) => {
						try {
							const st = await fsPromises.stat(fp);
							return { path: fp, mtime: st.mtimeMs, size: st.size };
						} catch {
							return null;
						}
					}),
				);
				const validStats = stats.filter((s): s is { path: string; mtime: number; size: number } => s !== null);
				validStats.sort((a, b) => b.mtime - a.mtime);

				const baseDirKey = normalizePathKey(sessionBaseDir);
				const isOwn = (info: SessionListInfo): boolean =>
					info.cwd !== "" && (normalizePathKey(info.cwd) === cwdKey || normalizePathKey(info.cwd) === baseDirKey);
				let ownCount = 0;
				let truncated = false;

				const concurrency = listOnly ? Math.min(4, Math.max(1, parseNeed)) : 4;
				const results = await mapSessionsConcurrent(
					validStats,
					async (file) => {
						const cached = opts.force ? undefined : this.lookupFile(file.path);
						if (cached && cached.mtime === file.mtime && cached.size === file.size) {
							if (isOwn(cached.info)) ownCount++;
							return cached.info;
						}
						// 强制刷新时跳过磁盘索引缓存，确保新写入或变更的会话文件立即重扫
						const indexed = opts.force ? undefined : diskIndex?.lookup(file);
						if (indexed) {
							if (gen === this.generation) {
								this.storeFile(file.path, {
									mtime: file.mtime,
									size: file.size,
									info: indexed.info,
									scan: indexed.scan,
								});
							}
							if (isOwn(indexed.info)) ownCount++;
							return indexed.info;
						}
						if (ownCount >= parseNeed) {
							truncated = true;
							return null;
						}
						const scanned = await sessionListScan.scanSessionListInfo(
							file.path,
							file.mtime,
							opts.force ? undefined : (cached?.scan ?? diskIndex?.previousScan(file.path)),
						);
						const info = scanned?.info ?? null;
						if (info && scanned) {
							if (gen === this.generation) {
								this.storeFile(file.path, {
									mtime: file.mtime,
									size: file.size,
									info,
									scan: scanned.state,
								});
							}
							diskIndex?.remember(file, scanned.state);
							if (isOwn(info)) ownCount++;
						}
						return info;
					},
					concurrency,
				);
				diskIndex?.reconcile(new Set(validStats.map((f) => normalizePathKey(f.path))), { prune: enumerationComplete });

				const ownInfos = results.filter((info): info is SessionListInfo => info !== null).filter(isOwn);
				const seenIds = new Set<string>();
				const deduped: SessionListInfo[] = [];
				for (const info of ownInfos) {
					if (info.id) {
						if (seenIds.has(info.id)) continue;
						seenIds.add(info.id);
					}
					deduped.push(info);
				}
				deduped.sort((a, b) => b.modified.getTime() - a.modified.getTime());
				return { infos: deduped, truncated };
			} catch {
				try {
					const projectInfos = await SessionManager.list(sessionBaseDir).catch(() => [] as SessionInfo[]);
					const extraInfos = piSessionsRoot()
						? await SessionManager.list(sessionBaseDir, piSessionsRoot()).catch(() => [] as SessionInfo[])
						: [];
					const seenPath = new Set<string>();
					const seenId = new Set<string>();
					const combined: SessionListInfo[] = [];
					for (const s of [...projectInfos, ...extraInfos]) {
						const key = normalizePathKey(s.path);
						if (seenPath.has(key)) continue;
						seenPath.add(key);
						if (s.id) {
							if (seenId.has(s.id)) continue;
							seenId.add(s.id);
						}
						combined.push({ ...s, allMessagesText: "" });
					}
					combined.sort((a, b) => b.modified.getTime() - a.modified.getTime());
					return { infos: combined, truncated: false };
				} catch {
					this.warnFailureOnce(cwdKey);
					return { infos: [], truncated: false };
				}
			}
		})()
			.then((res) => (gen === this.generation ? res : this.loadInfos(opts)))
			.finally(() => {
				if (this.inFlight.get(flightKey) === run) {
					this.inFlight.delete(flightKey);
				}
			});

		this.inFlight.set(flightKey, run);
		return run;
	}

	buildSessionSummaries(opts: BuildPiSessionSummariesOptions): SessionSummary[] {
		const visibleInfos = filterForkedParentSessions(opts.infos, opts.showForkedParentSessions);
		const sessions = new Map<string, SessionSummary>();
		for (const s of visibleInfos) {
			const isPinned = opts.isSessionPinned(opts.targetCwd, s.path);
			const nativeCli = s.nativeCli ?? opts.findNativeCliConfig?.(s.path);
			const firstMessage =
				nativeCli && s.messageCount === 0 ? "" : s.firstMessage ? clipSessionListText(s.firstMessage) : s.firstMessage;
			const displayName =
				s.name?.trim() || (firstMessage ? clipSessionListText(firstMessage.trim().replace(/\s+/g, " ")) : undefined);
			sessions.set(s.path, {
				path: s.path,
				...(nativeCli ? { nativeCli } : {}),
				...(s.id ? { sessionId: s.id } : {}),
				cwd: opts.targetCwd,
				name: s.name,
				displayName,
				firstMessage,
				messageCount: s.messageCount,
				modified: s.modified.getTime(),
				source: "web",
				...(isPinned ? { pinned: true } : {}),
				...(s.parentSessionPath ? { parentSessionPath: s.parentSessionPath } : {}),
			});
		}
		const sorted = [...sessions.values()].sort((a, b) => b.modified - a.modified);
		return Number.isFinite(opts.limit) ? sorted.slice(0, opts.limit) : sorted;
	}
}

export const piSessionCatalog = new PiSessionCatalog();
