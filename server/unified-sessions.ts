import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./atomic-file.js";
import { normalizePathKey } from "./client-state.js";
import type { ConversationSummary, EngineId, ProjectSummary, SessionSearchResult, SessionSummary } from "./protocol.js";

export interface UnifiedSessionEntry extends SessionSummary {
	engine: EngineId;
	cwdKey: string;
}

interface PersistedUnifiedIndex {
	version: 1;
	entries: UnifiedSessionEntry[];
}

function entryKey(engine: EngineId, pathOrId: string): string {
	return `${engine}:${normalizePathKey(pathOrId) || pathOrId}`;
}

/**
 * 跨引擎统一会话索引（服务端单一事实源）：
 * - 汇总所有引擎的历史会话元数据（归属项目 `cwd`、所属 `engine`、标题、置顶、更新时间等）；
 * - 支持冷启动即查全引擎历史与归属引擎路由，无需等待后台引擎逐个重新推帧；
 * - 统一处理跨引擎删除、批量清理项目会话、改名与置顶后的索引同步，避免多引擎缓存合并产生“删了又闪回”。
 */
export class UnifiedSessionIndex {
	private readonly indexFile: string;
	private readonly entries = new Map<string, UnifiedSessionEntry>();
	private readonly pathToEngine = new Map<string, EngineId>();
	private readonly sessionIdToEngine = new Map<string, EngineId>();
	private readonly runningByEngine = new Map<EngineId, Map<string, ConversationSummary>>();
	private readonly hasMoreByEngineCwd = new Map<string, boolean>();
	/** 各在线客户端当前正在查看的会话 key，防止 A 端正在看某会话时 B 端后台误标为未读 */
	private readonly activeKeysByClient = new Map<string, Set<string>>();
	private unreadBroadcaster: ((unreadKeys: string[]) => void) | null = null;
	private writeChain: Promise<void> = Promise.resolve();
	private dirty = false;
	private flushScheduled = false;

	constructor(dataDir?: string) {
		this.indexFile = dataDir ? join(dataDir, "unified-sessions", "index.json") : "";
		if (this.indexFile) {
			this.loadSync();
		}
	}

	private loadSync(): void {
		if (!this.indexFile || !existsSync(this.indexFile)) return;
		try {
			const raw = JSON.parse(readFileSync(this.indexFile, "utf-8")) as Partial<PersistedUnifiedIndex>;
			if (raw.version !== 1 || !Array.isArray(raw.entries)) return;
			for (const item of raw.entries) {
				if (!item || typeof item !== "object" || !item.engine || !item.path) continue;
				const cwdKey = item.cwdKey || (item.cwd ? normalizePathKey(item.cwd) : "");
				if (!cwdKey) continue;
				const entry: UnifiedSessionEntry = { ...item, cwdKey };
				this.setEntry(entry);
			}
		} catch {
			// 索引文件损坏时忽略，等待各引擎下次推帧重建
		}
	}

	private setEntry(entry: UnifiedSessionEntry): void {
		const k = entryKey(entry.engine, entry.path);
		this.entries.set(k, entry);
		const pathKey = normalizePathKey(entry.path);
		if (pathKey) this.pathToEngine.set(pathKey, entry.engine);
		if (entry.sessionId) this.sessionIdToEngine.set(entry.sessionId, entry.engine);
	}

	private deleteEntryByKey(k: string): boolean {
		const existing = this.entries.get(k);
		if (!existing) return false;
		this.entries.delete(k);
		const pathKey = normalizePathKey(existing.path);
		if (pathKey && this.pathToEngine.get(pathKey) === existing.engine) {
			this.pathToEngine.delete(pathKey);
		}
		if (existing.sessionId && this.sessionIdToEngine.get(existing.sessionId) === existing.engine) {
			this.sessionIdToEngine.delete(existing.sessionId);
		}
		return true;
	}

	private schedulePersist(): void {
		if (!this.indexFile) return;
		this.dirty = true;
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		queueMicrotask(() => {
			this.flushScheduled = false;
			if (!this.dirty) return;
			this.dirty = false;
			const snapshot: PersistedUnifiedIndex = {
				version: 1,
				entries: Array.from(this.entries.values()),
			};
			this.writeChain = this.writeChain
				.catch(() => {})
				.then(async () => {
					mkdirSync(dirname(this.indexFile), { recursive: true });
					await writeJsonAtomic(this.indexFile, snapshot);
				})
				.catch(() => {});
		});
	}

	async flush(): Promise<void> {
		if (this.dirty) {
			this.dirty = false;
			const snapshot: PersistedUnifiedIndex = {
				version: 1,
				entries: Array.from(this.entries.values()),
			};
			this.writeChain = this.writeChain
				.catch(() => {})
				.then(async () => {
					if (!this.indexFile) return;
					mkdirSync(dirname(this.indexFile), { recursive: true });
					await writeJsonAtomic(this.indexFile, snapshot);
				})
				.catch(() => {});
		}
		await this.writeChain;
	}

	/** 同步某个引擎在指定项目下的历史列表（替换该引擎+项目原有的索引条目）。 */
	syncEngineSessions(engine: EngineId, cwd: string | undefined, sessions: SessionSummary[], hasMore?: boolean): void {
		if (!cwd) return;
		const cwdKey = normalizePathKey(cwd);
		if (!cwdKey) return;
		const hmKey = `${engine}:${cwdKey}`;
		if (hasMore) this.hasMoreByEngineCwd.set(hmKey, true);
		else this.hasMoreByEngineCwd.delete(hmKey);
		let changed = false;
		const nextKeys = new Set<string>();

		for (const s of sessions) {
			const k = entryKey(engine, s.path);
			nextKeys.add(k);
			const prev = this.entries.get(k);
			const next: UnifiedSessionEntry = {
				...s,
				...(prev?.unread ? { unread: true } : {}),
				engine,
				cwd: s.cwd ?? cwd,
				cwdKey,
			};
			if (
				!prev ||
				prev.modified !== next.modified ||
				prev.pinned !== next.pinned ||
				prev.displayName !== next.displayName ||
				prev.name !== next.name ||
				prev.messageCount !== next.messageCount ||
				prev.parentSessionPath !== next.parentSessionPath ||
				prev.source !== next.source
			) {
				this.setEntry(next);
				changed = true;
			}
		}

		for (const [k, existing] of this.entries) {
			if (existing.engine === engine && existing.cwdKey === cwdKey && !nextKeys.has(k)) {
				this.deleteEntryByKey(k);
				changed = true;
			}
		}

		if (changed) this.schedulePersist();
	}

	listSessions(cwd: string, limit?: number): { sessions: SessionSummary[]; hasMore: boolean } {
		const cwdKey = normalizePathKey(cwd);
		if (!cwdKey) return { sessions: [], hasMore: false };
		const matched: UnifiedSessionEntry[] = [];
		for (const entry of this.entries.values()) {
			if (entry.cwdKey === cwdKey) matched.push(entry);
		}
		matched.sort((a, b) => {
			if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
			return (b.modified ?? 0) - (a.modified ?? 0);
		});
		let engineHasMore = false;
		for (const [hmKey, flag] of this.hasMoreByEngineCwd) {
			if (flag && hmKey.endsWith(`:${cwdKey}`)) {
				engineHasMore = true;
				break;
			}
		}
		if (typeof limit === "number" && Number.isFinite(limit) && limit > 0 && matched.length > limit) {
			return { sessions: matched.slice(0, limit), hasMore: true };
		}
		return { sessions: matched, hasMore: engineHasMore };
	}

	/** 返回指定引擎最近一次有内容的历史会话（排除明确为空的新建会话，按 modified 降序）。 */
	getLatestSessionForEngine(engine: EngineId): UnifiedSessionEntry | undefined {
		let best: UnifiedSessionEntry | undefined;
		for (const entry of this.entries.values()) {
			if (entry.engine !== engine) continue;
			if (entry.messageCount === 0) continue;
			if (!best || (entry.modified ?? 0) > (best.modified ?? 0)) {
				best = entry;
			}
		}
		return best;
	}

	resolveEngine(path?: string, sessionId?: string): EngineId | undefined {
		if (path) {
			const hit = this.pathToEngine.get(normalizePathKey(path));
			if (hit) return hit;
		}
		if (sessionId) {
			const hit = this.sessionIdToEngine.get(sessionId);
			if (hit) return hit;
		}
		return undefined;
	}

	removeSession(pathOrId: string, engine?: EngineId): boolean {
		const norm = normalizePathKey(pathOrId);
		let changed = false;
		for (const [k, entry] of this.entries) {
			if (engine && entry.engine !== engine) continue;
			if (normalizePathKey(entry.path) === norm || entry.sessionId === pathOrId) {
				if (this.deleteEntryByKey(k)) changed = true;
			}
		}
		if (changed) this.schedulePersist();
		return changed;
	}

	removeProjectSessions(projectCwd: string, protectedKeys?: Set<string>): { removed: number; engines: Set<EngineId> } {
		const cwdKey = normalizePathKey(projectCwd);
		if (!cwdKey) return { removed: 0, engines: new Set() };
		let removed = 0;
		const engines = new Set<EngineId>();
		for (const [k, entry] of this.entries) {
			if (entry.cwdKey !== cwdKey) continue;
			const pathKey = normalizePathKey(entry.path);
			if (protectedKeys && (protectedKeys.has(pathKey) || (entry.sessionId && protectedKeys.has(entry.sessionId)))) {
				continue;
			}
			engines.add(entry.engine);
			if (this.deleteEntryByKey(k)) removed++;
		}
		if (removed > 0) this.schedulePersist();
		return { removed, engines };
	}

	renameSession(pathOrId: string, name: string, engine?: EngineId): boolean {
		const norm = normalizePathKey(pathOrId);
		const trimmed = name.trim();
		if (!trimmed) return false;
		let changed = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			if (normalizePathKey(entry.path) === norm || entry.sessionId === pathOrId) {
				entry.name = trimmed;
				entry.displayName = trimmed;
				changed = true;
			}
		}
		if (changed) this.schedulePersist();
		return changed;
	}

	pinSession(pathOrId: string, pinned: boolean, engine?: EngineId): boolean {
		const norm = normalizePathKey(pathOrId);
		let changed = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			if (normalizePathKey(entry.path) === norm || entry.sessionId === pathOrId) {
				entry.pinned = pinned;
				changed = true;
			}
		}
		if (changed) this.schedulePersist();
		return changed;
	}

	getKnownEnginesForProject(projectCwd: string): EngineId[] {
		const cwdKey = normalizePathKey(projectCwd);
		if (!cwdKey) return [];
		const engines = new Set<EngineId>();
		for (const entry of this.entries.values()) {
			if (entry.cwdKey === cwdKey) engines.add(entry.engine);
		}
		return Array.from(engines);
	}

	getKnownProjects(): ProjectSummary[] {
		const byKey = new Map<string, ProjectSummary>();
		for (const entry of this.entries.values()) {
			if (!entry.cwd) continue;
			const prev = byKey.get(entry.cwdKey);
			const lastUsed = entry.modified ?? 0;
			if (!prev) {
				byKey.set(entry.cwdKey, { path: entry.cwd, lastUsed });
			} else if (lastUsed > (prev.lastUsed ?? 0)) {
				prev.lastUsed = lastUsed;
			}
		}
		return Array.from(byKey.values());
	}

	searchSessions(query: string, limit = 50): SessionSearchResult[] {
		const q = query.trim().toLowerCase();
		if (!q) return [];
		const matches: SessionSearchResult[] = [];
		for (const entry of this.entries.values()) {
			const hay = `${entry.displayName ?? ""}\n${entry.name ?? ""}\n${entry.firstMessage ?? ""}`.toLowerCase();
			if (!hay.includes(q)) continue;
			matches.push({
				...entry,
				anchors: [],
			});
		}
		matches.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
		return matches.slice(0, limit);
	}

	setUnreadBroadcaster(cb: ((unreadKeys: string[]) => void) | null): void {
		this.unreadBroadcaster = cb;
	}

	listUnreadKeys(): string[] {
		const keys = new Set<string>();
		for (const entry of this.entries.values()) {
			if (!entry.unread) continue;
			if (entry.path) keys.add(entry.path);
			if (entry.sessionId) keys.add(entry.sessionId);
		}
		return Array.from(keys);
	}

	clearClientActiveKeys(clientId: string): void {
		if (!clientId) return;
		this.activeKeysByClient.delete(clientId);
	}

	private isViewedByAnyClient(keys: string[]): boolean {
		if (keys.length === 0) return false;
		const normKeys = keys.map((k) => normalizePathKey(k) || k).filter(Boolean);
		for (const set of this.activeKeysByClient.values()) {
			for (const k of normKeys) {
				if (set.has(k)) return true;
			}
		}
		return false;
	}

	private emitUnreadIfChanged(changed: boolean): void {
		if (!changed) return;
		this.schedulePersist();
		this.unreadBroadcaster?.(this.listUnreadKeys());
	}

	/**
	 * 同步各引擎运行中对话状态：
	 * - 维护全引擎统一运行态视图（供跨引擎停止/删除判定）；
	 * - 当非活动对话从流式运行结束（`isStreaming: true -> false`）且无其他端正在查看时写入持久化 `unread`，
	 *   当对话被激活（`id === activeId`）时自动清除 `unread`，并广播最新未读状态。
	 */
	syncEngineConversations(
		engine: EngineId,
		conversations: ConversationSummary[],
		activeId?: string,
		isForegroundEngine = true,
		clientId?: string,
	): void {
		const prevMap = this.runningByEngine.get(engine) ?? new Map<string, ConversationSummary>();
		const nextMap = new Map<string, ConversationSummary>();
		let changed = false;

		if (clientId && isForegroundEngine) {
			const activeConv = activeId ? conversations.find((c) => c.id === activeId) : undefined;
			const activeKeys = new Set<string>();
			if (activeConv) {
				for (const raw of [activeConv.sessionFile, activeConv.sessionId, activeConv.id]) {
					if (!raw) continue;
					activeKeys.add(normalizePathKey(raw) || raw);
				}
			}
			this.activeKeysByClient.set(clientId, activeKeys);
		}

		for (const c of conversations) {
			nextMap.set(c.id, c);
			const prev = prevMap.get(c.id);
			const isActive = isForegroundEngine && Boolean(activeId && c.id === activeId);
			const keyHints = [c.sessionFile, c.sessionId, c.id].filter((x): x is string => Boolean(x));

			if (isActive) {
				if (this.setUnreadForKeys(engine, keyHints, false)) changed = true;
			} else if (prev?.isStreaming && !c.isStreaming && !this.isViewedByAnyClient(keyHints)) {
				if (this.setUnreadForKeys(engine, keyHints, true)) changed = true;
			}
		}

		this.runningByEngine.set(engine, nextMap);
		this.emitUnreadIfChanged(changed);
	}

	private setUnreadForKeys(engine: EngineId, keys: string[], unread: boolean): boolean {
		if (keys.length === 0) return false;
		const normKeys = new Set(keys.map((k) => normalizePathKey(k) || k));
		let changed = false;
		for (const entry of this.entries.values()) {
			if (entry.engine !== engine) continue;
			const pathKey = normalizePathKey(entry.path);
			if (normKeys.has(pathKey) || (entry.sessionId && normKeys.has(entry.sessionId))) {
				const nextVal = unread ? true : undefined;
				if (Boolean(entry.unread) !== Boolean(nextVal)) {
					if (nextVal) entry.unread = true;
					else delete entry.unread;
					changed = true;
				}
			}
		}
		return changed;
	}

	markUnreadKeys(keys: string[], unread: boolean, engine?: EngineId): boolean {
		if (!Array.isArray(keys) || keys.length === 0) return false;
		const normSet = new Set(keys.map((k) => normalizePathKey(k) || k).filter(Boolean));
		if (normSet.size === 0) return false;
		let changed = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			const pathKey = normalizePathKey(entry.path);
			const sidNorm = entry.sessionId ? normalizePathKey(entry.sessionId) || entry.sessionId : "";
			if (normSet.has(pathKey) || (entry.sessionId && (normSet.has(entry.sessionId) || normSet.has(sidNorm)))) {
				if (Boolean(entry.unread) !== unread) {
					if (unread) entry.unread = true;
					else delete entry.unread;
					changed = true;
				}
			}
		}
		this.emitUnreadIfChanged(changed);
		return changed;
	}

	markUnread(pathOrId: string, unread: boolean, engine?: EngineId): boolean {
		return this.markUnreadKeys([pathOrId], unread, engine);
	}

	findRunningConversation(
		pathOrId: string,
		engine?: EngineId,
	): { engine: EngineId; conv: ConversationSummary } | undefined {
		const norm = normalizePathKey(pathOrId);
		for (const [eng, convMap] of this.runningByEngine) {
			if (engine && eng !== engine) continue;
			for (const conv of convMap.values()) {
				const matchPath = conv.sessionFile && normalizePathKey(conv.sessionFile) === norm;
				const matchId = conv.id === pathOrId || conv.sessionId === pathOrId;
				if (matchPath || matchId) {
					return { engine: eng, conv };
				}
			}
		}
		return undefined;
	}
}
