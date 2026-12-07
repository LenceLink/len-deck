import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./atomic-file.js";
import { normalizePathKey } from "./client-state.js";
import type { ConversationSummary, EngineId, ProjectSummary, SessionSearchResult, SessionSummary } from "./protocol.js";

export interface UnifiedSessionEntry extends SessionSummary {
	engine: EngineId;
	cwdKey: string;
}

interface PendingUnreadEntry {
	engine: EngineId;
	keys: string[];
}

interface PersistedUnifiedIndex {
	version: 1;
	entries: UnifiedSessionEntry[];
	pendingUnread?: PendingUnreadEntry[];
}

function entryKey(engine: EngineId, pathOrId: string): string {
	return `${engine}:${normalizePathKey(pathOrId) || pathOrId}`;
}

function isPathLikeKey(raw: string): boolean {
	return raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("ssh://");
}

/** 构造未读/已读查找键集合：保留原始与小写值，仅对路径形态额外做 normalizePathKey，避免把 sessionId 误拼成绝对路径。 */
function expandLookupKeys(keys: Iterable<string>): Set<string> {
	const out = new Set<string>();
	for (const raw0 of keys) {
		const raw = raw0?.trim();
		if (!raw) continue;
		out.add(raw);
		out.add(raw.toLowerCase());
		if (isPathLikeKey(raw)) {
			const norm = normalizePathKey(raw);
			if (norm) {
				out.add(norm);
				out.add(norm.toLowerCase());
			}
		}
	}
	return out;
}

function entryMatchesLookup(entry: UnifiedSessionEntry, lookup: Set<string>): boolean {
	if (entry.path) {
		const rawPath = entry.path.trim();
		if (lookup.has(rawPath) || lookup.has(rawPath.toLowerCase())) return true;
		if (isPathLikeKey(rawPath)) {
			const normPath = normalizePathKey(rawPath);
			if (normPath && (lookup.has(normPath) || lookup.has(normPath.toLowerCase()))) return true;
		}
	}
	if (entry.sessionId) {
		const rawSid = entry.sessionId.trim();
		if (lookup.has(rawSid) || lookup.has(rawSid.toLowerCase())) return true;
	}
	return false;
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
	/** 按 `${clientId}:${engine}` 隔离各连接上次见到的运行中对话快照，避免多端查看不同项目时互相干扰 */
	private readonly runningByClientEngine = new Map<string, Map<string, ConversationSummary>>();
	/** 尚未在 `entries` 中建档的未读会话待挂起集合（持久化，同步到历史条目后自动迁移并清除） */
	private readonly pendingUnread: PendingUnreadEntry[] = [];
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
			if (Array.isArray(raw.pendingUnread)) {
				for (const item of raw.pendingUnread) {
					if (!item || typeof item !== "object" || !item.engine || !Array.isArray(item.keys)) continue;
					const cleaned = Array.from(
						new Set(
							item.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => k.trim()),
						),
					);
					if (cleaned.length > 0) {
						this.pendingUnread.push({ engine: item.engine, keys: cleaned });
					}
				}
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

	private buildSnapshot(): PersistedUnifiedIndex {
		return {
			version: 1,
			entries: Array.from(this.entries.values()),
			...(this.pendingUnread.length > 0
				? { pendingUnread: this.pendingUnread.map((p) => ({ engine: p.engine, keys: [...p.keys] })) }
				: {}),
		};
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
			const snapshot = this.buildSnapshot();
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
			const snapshot = this.buildSnapshot();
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
		let unreadChanged = false;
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
			if (this.consumePendingUnreadForEntry(engine, next)) {
				next.unread = true;
				unreadChanged = true;
			}
			if (
				!prev ||
				Boolean(prev.unread) !== Boolean(next.unread) ||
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
				if (existing.unread) unreadChanged = true;
				this.deleteEntryByKey(k);
				changed = true;
			}
		}

		if (unreadChanged) this.emitUnreadIfChanged(true);
		else if (changed) this.schedulePersist();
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
		const lookup = expandLookupKeys([pathOrId]);
		let changed = false;
		let unreadChanged = false;
		for (const [k, entry] of this.entries) {
			if (engine && entry.engine !== engine) continue;
			if (entryMatchesLookup(entry, lookup)) {
				if (entry.unread) unreadChanged = true;
				if (this.deleteEntryByKey(k)) changed = true;
			}
		}
		if (this.removePendingUnreadByLookup(lookup, engine)) {
			unreadChanged = true;
			changed = true;
		}
		if (unreadChanged) this.emitUnreadIfChanged(true);
		else if (changed) this.schedulePersist();
		return changed;
	}

	removeProjectSessions(projectCwd: string, protectedKeys?: Set<string>): { removed: number; engines: Set<EngineId> } {
		const cwdKey = normalizePathKey(projectCwd);
		if (!cwdKey) return { removed: 0, engines: new Set() };
		let removed = 0;
		let unreadChanged = false;
		const engines = new Set<EngineId>();
		const removedKeys: string[] = [];
		for (const [k, entry] of this.entries) {
			if (entry.cwdKey !== cwdKey) continue;
			const pathKey = normalizePathKey(entry.path);
			if (protectedKeys && (protectedKeys.has(pathKey) || (entry.sessionId && protectedKeys.has(entry.sessionId)))) {
				continue;
			}
			engines.add(entry.engine);
			if (entry.unread) unreadChanged = true;
			if (entry.path) removedKeys.push(entry.path);
			if (entry.sessionId) removedKeys.push(entry.sessionId);
			if (this.deleteEntryByKey(k)) removed++;
		}
		if (removedKeys.length > 0 && this.removePendingUnreadByLookup(expandLookupKeys(removedKeys))) {
			unreadChanged = true;
		}
		if (unreadChanged) this.emitUnreadIfChanged(true);
		else if (removed > 0) this.schedulePersist();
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
		for (const pending of this.pendingUnread) {
			for (const k of pending.keys) {
				if (k) keys.add(k);
			}
		}
		return Array.from(keys);
	}

	clearClientActiveKeys(clientId: string): void {
		if (!clientId) return;
		this.activeKeysByClient.delete(clientId);
		const prefix = `${clientId}:`;
		for (const key of this.runningByClientEngine.keys()) {
			if (key.startsWith(prefix)) {
				this.runningByClientEngine.delete(key);
			}
		}
	}

	private isViewedByAnyClient(keys: string[]): boolean {
		if (keys.length === 0) return false;
		const lookup = expandLookupKeys(keys);
		if (lookup.size === 0) return false;
		for (const set of this.activeKeysByClient.values()) {
			for (const k of lookup) {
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

	private consumePendingUnreadForEntry(engine: EngineId, entry: UnifiedSessionEntry): boolean {
		if (this.pendingUnread.length === 0) return false;
		let matched = false;
		for (let i = this.pendingUnread.length - 1; i >= 0; i--) {
			const item = this.pendingUnread[i]!;
			if (item.engine !== engine) continue;
			if (entryMatchesLookup(entry, expandLookupKeys(item.keys))) {
				this.pendingUnread.splice(i, 1);
				matched = true;
			}
		}
		return matched;
	}

	private removePendingUnreadByLookup(lookup: Set<string>, engine?: EngineId): boolean {
		if (this.pendingUnread.length === 0 || lookup.size === 0) return false;
		let removed = false;
		for (let i = this.pendingUnread.length - 1; i >= 0; i--) {
			const item = this.pendingUnread[i]!;
			if (engine && item.engine !== engine) continue;
			const itemLookup = expandLookupKeys(item.keys);
			let hit = false;
			for (const k of itemLookup) {
				if (lookup.has(k)) {
					hit = true;
					break;
				}
			}
			if (hit) {
				this.pendingUnread.splice(i, 1);
				removed = true;
			}
		}
		return removed;
	}

	private addPendingUnread(engine: EngineId, keys: string[]): boolean {
		const cleaned = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
		if (cleaned.length === 0) return false;
		const lookup = expandLookupKeys(cleaned);
		for (const item of this.pendingUnread) {
			if (item.engine !== engine) continue;
			const itemLookup = expandLookupKeys(item.keys);
			let overlaps = false;
			for (const k of lookup) {
				if (itemLookup.has(k)) {
					overlaps = true;
					break;
				}
			}
			if (overlaps) {
				let added = false;
				for (const k of cleaned) {
					if (!item.keys.includes(k)) {
						item.keys.push(k);
						added = true;
					}
				}
				return added;
			}
		}
		this.pendingUnread.push({ engine, keys: cleaned });
		return true;
	}

	/**
	 * 同步各引擎运行中对话状态：
	 * - 按连接维护全引擎运行态视图（供跨引擎停止/删除判定）；
	 * - 当非活动对话从流式运行结束（`isStreaming: true -> false`，或跨目录任务跑完后从运行列表消失）且无其他端正在查看时写入持久化 `unread`，
	 *   当对话被激活（`id === activeId`）或重新开始流式生成时自动清除 `unread`，并广播最新未读状态。
	 */
	syncEngineConversations(
		engine: EngineId,
		conversations: ConversationSummary[],
		activeId?: string,
		isForegroundEngine = true,
		clientId?: string,
	): void {
		const runKey = `${clientId ?? "*"}:${engine}`;
		const prevMap = this.runningByClientEngine.get(runKey) ?? new Map<string, ConversationSummary>();
		const nextMap = new Map<string, ConversationSummary>();
		let changed = false;

		if (clientId && isForegroundEngine) {
			const activeConv = activeId ? conversations.find((c) => c.id === activeId) : undefined;
			const rawActiveKeys: string[] = [];
			if (activeConv) {
				for (const raw of [activeConv.sessionFile, activeConv.sessionId, activeConv.id]) {
					if (raw) rawActiveKeys.push(raw);
				}
			}
			this.activeKeysByClient.set(clientId, expandLookupKeys(rawActiveKeys));
		}

		for (const c of conversations) {
			nextMap.set(c.id, c);
			const prev = prevMap.get(c.id);
			const isActive = isForegroundEngine && Boolean(activeId && c.id === activeId);
			const keyHints = [c.sessionFile, c.sessionId, c.id].filter((x): x is string => Boolean(x));

			if (isActive) {
				if (this.setUnreadForKeys(engine, keyHints, false)) changed = true;
			} else if (c.isStreaming && !prev?.isStreaming) {
				if (this.setUnreadForKeys(engine, keyHints, false)) changed = true;
			} else if (prev?.isStreaming && !c.isStreaming && !this.isViewedByAnyClient(keyHints)) {
				if (this.setUnreadForKeys(engine, keyHints, true)) changed = true;
			}
		}

		// 跨目录后台运行任务（如 universal externalRunning）跑完后会直接从 conversations 列表中消失；
		// 只要上一帧在流式运行、本帧消失且无人正在查看，同样记为未读。
		for (const [prevId, prev] of prevMap) {
			if (nextMap.has(prevId)) continue;
			if (!prev.isStreaming) continue;
			const keyHints = [prev.sessionFile, prev.sessionId, prev.id].filter((x): x is string => Boolean(x));
			if (this.isViewedByAnyClient(keyHints)) continue;
			if (this.setUnreadForKeys(engine, keyHints, true)) changed = true;
		}

		this.runningByClientEngine.set(runKey, nextMap);
		this.emitUnreadIfChanged(changed);
	}

	private setUnreadForKeys(engine: EngineId, keys: string[], unread: boolean): boolean {
		if (keys.length === 0) return false;
		const lookup = expandLookupKeys(keys);
		if (lookup.size === 0) return false;
		let changed = false;
		let matchedEntry = false;
		for (const entry of this.entries.values()) {
			if (entry.engine !== engine) continue;
			if (entryMatchesLookup(entry, lookup)) {
				matchedEntry = true;
				const nextVal = unread ? true : undefined;
				if (Boolean(entry.unread) !== Boolean(nextVal)) {
					if (nextVal) entry.unread = true;
					else delete entry.unread;
					changed = true;
				}
			}
		}
		if (unread) {
			if (matchedEntry) {
				// 已有正式历史条目承接，清理可能残留的待挂起项
				if (this.removePendingUnreadByLookup(lookup, engine)) changed = true;
			} else {
				// 历史条目尚未同步入库（例如新会话先发 conversations 后发 sessions，或跨目录任务），先落盘待挂起
				if (this.addPendingUnread(engine, keys)) changed = true;
			}
		} else {
			if (this.removePendingUnreadByLookup(lookup, engine)) changed = true;
		}
		return changed;
	}

	markUnreadKeys(keys: string[], unread: boolean, engine?: EngineId): boolean {
		if (!Array.isArray(keys) || keys.length === 0) return false;
		const lookup = expandLookupKeys(keys);
		if (lookup.size === 0) return false;
		let changed = false;
		let matchedEntry = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			if (entryMatchesLookup(entry, lookup)) {
				matchedEntry = true;
				if (Boolean(entry.unread) !== unread) {
					if (unread) entry.unread = true;
					else delete entry.unread;
					changed = true;
				}
			}
		}
		if (unread) {
			if (matchedEntry) {
				if (this.removePendingUnreadByLookup(lookup, engine)) changed = true;
			} else if (engine) {
				if (this.addPendingUnread(engine, keys)) changed = true;
			}
		} else {
			if (this.removePendingUnreadByLookup(lookup, engine)) changed = true;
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
		for (const [runKey, convMap] of this.runningByClientEngine) {
			const eng = runKey.slice(runKey.indexOf(":") + 1) as EngineId;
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
