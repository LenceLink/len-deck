import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "./atomic-file.js";
import { normalizePathKey } from "./client-state.js";
import {
	collectSessionEntityKeys,
	expandSessionKeys,
	normalizeSessionKey,
	sessionEntityMatchesLookup,
	type SessionIdentityEntity,
} from "./domains/session-identity.js";
import type { GlobalRunningRegistry, RunningSessionEvent } from "./domains/running-registry.js";
import type { ConversationSummary, EngineId, ProjectSummary, SessionSearchResult, SessionSummary } from "./protocol.js";
import { createLogger } from "./logger.js";

const indexLog = createLogger("unified-sessions");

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

/**
 * 索引条目的内部主键。
 * 历史条目的 path 有两种形态：pi 引擎是转录文件绝对路径，universal/claude 系引擎直接拿会话 id 当 path。
 * 只有路径形态才能交给 resolve()，否则 id 会被拼上当前工作目录（还会随进程 cwd 漂移）。
 */
function entryKey(engine: EngineId, pathOrId: string): string {
	return `${engine}:${normalizeSessionKey(pathOrId) || pathOrId}`;
}

/**
 * 按会话身份折叠跨引擎重复条目。
 *
 * agy / agy-acp / agy-quick 共用同一份会话目录（storageEngine 都是 `agy`），每个引擎的 store
 * 都会把同一批 `agy-*` 原生会话列一遍，索引里因此存在多条同 id、不同 engine 的条目。
 * 折叠时优先保留 `preferEngine`（调用方当前活动引擎）那条，其余保持先入顺序。
 */
function collapseBySessionIdentity<T extends { engine?: EngineId; path: string; sessionId?: string }>(
	entries: T[],
	preferEngine: EngineId,
): T[] {
	const out: T[] = [];
	const indexByKey = new Map<string, number>();
	for (const entry of entries) {
		const key = normalizeSessionKey(entry.sessionId || entry.path) || entry.path;
		const hit = indexByKey.get(key);
		if (hit === undefined) {
			indexByKey.set(key, out.length);
			out.push(entry);
			continue;
		}
		if (entry.engine === preferEngine && out[hit].engine !== preferEngine) out[hit] = entry;
	}
	return out;
}

/** 条目 → 会话身份实体（`path` 可能本身就是会话 id，匹配时与 sessionId 同等对待）。 */
function entryIdentity(entry: UnifiedSessionEntry): SessionIdentityEntity {
	return { sessionId: entry.sessionId, path: entry.path };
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
	/** 各引擎+项目上报的历史会话总数；缺键即“该引擎没报/没扫全”，不能拿来求和。 */
	private readonly totalByEngineCwd = new Map<string, number>();
	/** 各在线客户端当前正在查看的会话 key，防止 A 端正在看某会话时 B 端后台误标为未读 */
	private readonly activeKeysByClient = new Map<string, Set<string>>();
	private unreadBroadcaster: ((unreadKeys: string[]) => void) | null = null;
	/** 历史会话索引变更订阅者（用于跨客户端按 cwd 防抖同步最新历史列表） */
	private readonly sessionChangeListeners = new Set<(cwdKey: string, cwd: string, sourceClientId?: string) => void>();
	/** 已挂接的运行态注册表退订函数：非空即表示未读已由显式 started/finished 事件单源裁决 */
	private readonly runningUnsubscribers = new Set<() => void>();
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
		} catch (err) {
			// 索引文件损坏时忽略，等待各引擎下次推帧重建
			indexLog.warn("session_index_load_failed", {
				filePath: this.indexFile,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
		}
	}

	private setEntry(entry: UnifiedSessionEntry): void {
		const k = entryKey(entry.engine, entry.path);
		this.entries.set(k, entry);
		const pathKey = normalizeSessionKey(entry.path);
		if (pathKey) this.pathToEngine.set(pathKey, entry.engine);
		if (entry.sessionId) this.sessionIdToEngine.set(entry.sessionId, entry.engine);
	}

	private deleteEntryByKey(k: string): boolean {
		const existing = this.entries.get(k);
		if (!existing) return false;
		this.entries.delete(k);
		const pathKey = normalizeSessionKey(existing.path);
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

	/** 是否已挂接运行态注册表（挂接后 conversations 帧不再靠前后对比反推运行态） */
	private get runningRegistryAttached(): boolean {
		return this.runningUnsubscribers.size > 0;
	}

	/**
	 * 挂接进程级运行态注册表：改用显式的 started / finished 事件维护未读状态，
	 * 彻底摆脱对 conversations 帧到达顺序的依赖。返回退订函数（可重复调用，幂等）。
	 */
	attachRunningRegistry(registry: GlobalRunningRegistry): () => void {
		const off = registry.onRunEvent((event) => this.handleRunningEvent(event));
		this.runningUnsubscribers.add(off);
		return () => {
			if (!this.runningUnsubscribers.delete(off)) return;
			off();
		};
	}

	/** 订阅指定项目历史索引变更（由 syncEngineSessions 或回合结束补录触发）；返回幂等退订函数 */
	onSessionsChanged(listener: (cwdKey: string, cwd: string, sourceClientId?: string) => void): () => void {
		this.sessionChangeListeners.add(listener);
		return () => {
			this.sessionChangeListeners.delete(listener);
		};
	}

	private emitSessionsChanged(cwdKey: string, cwd: string, sourceClientId?: string): void {
		for (const listener of this.sessionChangeListeners) {
			try {
				listener(cwdKey, cwd, sourceClientId);
			} catch (err) {
				indexLog.warn("session_listener_failed", {
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
			}
		}
	}

	/** 显式运行态事件：started 清残留未读，finished 在无人查看时标未读并补录已落盘历史条目 */
	private handleRunningEvent(event: RunningSessionEvent): void {
		const keys = collectSessionEntityKeys({
			id: event.conversation.id,
			sessionId: event.conversation.sessionId,
			sessionFile: event.conversation.sessionFile,
		});
		if (keys.length === 0) return;
		if (event.kind === "started") {
			// 会话重新开始运行：清掉上一轮残留的未读（含尚未落盘的 pendingUnread）
			this.emitUnreadIfChanged(this.setUnreadForKeys(event.engine, keys, false));
			return;
		}
		// 结束：任一客户端正在查看就不算未读（查看态由 syncEngineConversations 先行写入）
		if (!this.isViewedByAnyClient(keys)) {
			this.emitUnreadIfChanged(this.setUnreadForKeys(event.engine, keys, true));
		}
		// 短命外部客户端（如 pi-delegate-*）回合结束即断开，可能来不及再发 refreshSessions；
		// 直接按已落盘摘要补录/更新索引并通知同项目在线客户端防抖刷新列表。
		this.upsertFinishedConversation(event);
	}

	/** 将回合结束且已落盘的普通会话补录/更新到统一索引，并通知订阅方 */
	private upsertFinishedConversation(event: RunningSessionEvent): void {
		const conv = event.conversation;
		if (conv.isEphemeral || conv.isSubagent) return;
		if (typeof conv.messageCount === "number" && conv.messageCount <= 0) return;
		const cwd = conv.cwd?.trim();
		if (!cwd) return;
		const cwdKey = normalizePathKey(cwd);
		if (!cwdKey) return;
		// pi 引擎历史主键必须是转录文件绝对路径；其他引擎允许回退到 sessionId
		const path = event.engine === "pi" ? conv.sessionFile?.trim() : conv.sessionFile?.trim() || conv.sessionId?.trim();
		if (!path) return;
		const k = entryKey(event.engine, path);
		const prev = this.entries.get(k);
		const nowModified = conv.modified ?? Date.now();
		const title = conv.title?.trim() || undefined;
		if (prev) {
			const nextModified = Math.max(prev.modified ?? 0, nowModified);
			const nextMsgCount = Math.max(prev.messageCount ?? 0, conv.messageCount ?? 0);
			const nextFirst = prev.firstMessage || title || "";
			const nextName = prev.name || (title && title !== prev.firstMessage ? title : prev.name);
			const changed =
				nextModified !== (prev.modified ?? 0) ||
				nextMsgCount !== (prev.messageCount ?? 0) ||
				nextFirst !== prev.firstMessage ||
				nextName !== prev.name;
			if (!changed) return;
			this.setEntry({
				...prev,
				modified: nextModified,
				messageCount: nextMsgCount,
				firstMessage: nextFirst,
				...(nextName ? { name: nextName } : {}),
				...(conv.sessionId && !prev.sessionId ? { sessionId: conv.sessionId } : {}),
			});
			this.schedulePersist();
			this.emitSessionsChanged(cwdKey, cwd, event.clientId);
			return;
		}
		const next: UnifiedSessionEntry = {
			path,
			...(conv.sessionId ? { sessionId: conv.sessionId } : {}),
			...(title ? { name: title } : {}),
			firstMessage: title ?? "",
			modified: nowModified,
			messageCount: conv.messageCount ?? 1,
			...(conv.pinned ? { pinned: true } : {}),
			engine: event.engine,
			cwd,
			cwdKey,
		};
		let unreadChanged = false;
		if (this.consumePendingUnreadForEntry(event.engine, next)) {
			next.unread = true;
			unreadChanged = true;
		}
		this.setEntry(next);
		const hmKey = `${event.engine}:${cwdKey}`;
		const prevTotal = this.totalByEngineCwd.get(hmKey);
		if (typeof prevTotal === "number") {
			this.totalByEngineCwd.set(hmKey, prevTotal + 1);
		}
		if (unreadChanged) this.emitUnreadIfChanged(true);
		else this.schedulePersist();
		this.emitSessionsChanged(cwdKey, cwd, event.clientId);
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
				.catch((err) => {
					indexLog.error("session_index_persist_failed", {
						filePath: this.indexFile,
						error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
					});
				});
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
				.catch((err) => {
					indexLog.error("session_index_persist_failed", {
						filePath: this.indexFile,
						error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
					});
				});
		}
		await this.writeChain;
	}

	/** 同步某个引擎在指定项目下的历史列表（替换该引擎+项目原有的索引条目）。 */
	syncEngineSessions(
		engine: EngineId,
		cwd: string | undefined,
		sessions: SessionSummary[],
		hasMore?: boolean,
		total?: number,
		sourceClientId?: string,
	): void {
		if (!cwd) return;
		const cwdKey = normalizePathKey(cwd);
		if (!cwdKey) return;
		const hmKey = `${engine}:${cwdKey}`;
		if (hasMore) this.hasMoreByEngineCwd.set(hmKey, true);
		else this.hasMoreByEngineCwd.delete(hmKey);
		if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
			this.totalByEngineCwd.set(hmKey, Math.floor(total));
		} else {
			this.totalByEngineCwd.delete(hmKey);
		}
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
				prev.source !== next.source ||
				JSON.stringify(prev.subagents ?? null) !== JSON.stringify(next.subagents ?? null)
			) {
				this.setEntry(next);
				changed = true;
			}
		}

		// 仅在全量拉取（!hasMore）时清理不在本次列表中的旧条目，避免分页刷新误删存量会话索引与未读/置顶状态。
		if (!hasMore) {
			for (const [k, existing] of this.entries) {
				if (existing.engine === engine && existing.cwdKey === cwdKey && !nextKeys.has(k)) {
					if (existing.unread) unreadChanged = true;
					this.deleteEntryByKey(k);
					changed = true;
				}
			}
		}

		if (unreadChanged) this.emitUnreadIfChanged(true);
		else if (changed) this.schedulePersist();
		if (changed) this.emitSessionsChanged(cwdKey, cwd, sourceClientId);
	}

	/**
	 * 列出某项目的会话。
	 *
	 * `preferEngine` 用于折叠「同一物理会话被多个共用会话目录的引擎重复索引」的条目：
	 * 不折叠时客户端按会话身份去重会保留先入条目，行上的 `engine` 可能落在兄弟引擎上，
	 * 导致「当前」徽标判定（`s.engine === 当前引擎`）永远不成立，点击还会多触发一次跨引擎切换。
	 */
	listSessions(
		cwd: string,
		limit?: number,
		preferEngine?: EngineId,
	): { sessions: SessionSummary[]; hasMore: boolean; total?: number } {
		const cwdKey = normalizePathKey(cwd);
		if (!cwdKey) return { sessions: [], hasMore: false };
		const all: UnifiedSessionEntry[] = [];
		for (const entry of this.entries.values()) {
			if (entry.cwdKey === cwdKey) all.push(entry);
		}
		const matched = preferEngine ? collapseBySessionIdentity(all, preferEngine) : all;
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
		// 总数只从“拥有会话目录”的引擎取：pi 读的就是磁盘会话目录，agy/agy-acp/agy-quick 共用同一批
		// 文件（各自的 total 只是自己的子集），claude/codex/dsh 是各自格式的额外会话。
		// 多引擎项目里没有任何引擎能给出跨引擎总数，所以：有 pi 就用 pi，单引擎就用它自己，否则不给。
		// 总数只看折叠前的全量条目：折叠会按活动引擎收敛 engine 标签，用它算会把兄弟引擎的 total 丢掉。
		const enginesHere = new Set(all.map((entry) => entry.engine));
		const piTotal = this.totalByEngineCwd.get(`pi:${cwdKey}`);
		const onlyEngine = enginesHere.size === 1 ? [...enginesHere][0] : undefined;
		const total =
			typeof piTotal === "number"
				? piTotal
				: onlyEngine === undefined
					? undefined
					: this.totalByEngineCwd.get(`${onlyEngine}:${cwdKey}`);
		const totalField = total === undefined ? {} : { total };
		if (typeof limit === "number" && Number.isFinite(limit) && limit > 0 && matched.length > limit) {
			return { sessions: matched.slice(0, limit), hasMore: true, ...totalField };
		}
		return { sessions: matched, hasMore: engineHasMore, ...totalField };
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
			const hit = this.pathToEngine.get(normalizeSessionKey(path));
			if (hit) return hit;
		}
		if (sessionId) {
			const hit = this.sessionIdToEngine.get(sessionId);
			if (hit) return hit;
		}
		return undefined;
	}

	removeSession(pathOrId: string, engine?: EngineId): boolean {
		const lookup = expandSessionKeys([pathOrId]);
		let changed = false;
		let unreadChanged = false;
		for (const [k, entry] of this.entries) {
			if (engine && entry.engine !== engine) continue;
			if (sessionEntityMatchesLookup(entryIdentity(entry), lookup)) {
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
		const protectedLookup = protectedKeys ? expandSessionKeys(protectedKeys) : undefined;
		for (const [k, entry] of this.entries) {
			if (entry.cwdKey !== cwdKey) continue;
			if (protectedLookup && sessionEntityMatchesLookup(entryIdentity(entry), protectedLookup)) {
				continue;
			}
			engines.add(entry.engine);
			if (entry.unread) unreadChanged = true;
			if (entry.path) removedKeys.push(entry.path);
			if (entry.sessionId) removedKeys.push(entry.sessionId);
			if (this.deleteEntryByKey(k)) removed++;
		}
		if (removedKeys.length > 0 && this.removePendingUnreadByLookup(expandSessionKeys(removedKeys))) {
			unreadChanged = true;
		}
		if (unreadChanged) this.emitUnreadIfChanged(true);
		else if (removed > 0) this.schedulePersist();
		return { removed, engines };
	}

	renameSession(pathOrId: string, name: string, engine?: EngineId): boolean {
		const trimmed = name.trim();
		if (!trimmed) return false;
		const lookup = expandSessionKeys([pathOrId]);
		if (lookup.size === 0) return false;
		let changed = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			if (sessionEntityMatchesLookup(entryIdentity(entry), lookup)) {
				entry.name = trimmed;
				entry.displayName = trimmed;
				changed = true;
			}
		}
		if (changed) this.schedulePersist();
		return changed;
	}

	pinSession(pathOrId: string, pinned: boolean, engine?: EngineId): boolean {
		const lookup = expandSessionKeys([pathOrId]);
		if (lookup.size === 0) return false;
		let changed = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			if (sessionEntityMatchesLookup(entryIdentity(entry), lookup)) {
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

	/**
	 * 全局搜索会话。
	 *
	 * `preferEngine` 与 `listSessions` 同义：同一物理会话被多个共用会话目录的引擎重复索引时，
	 * 折叠成一条并优先活动引擎那条；否则搜索结果会把同一原生 agy 会话显示 2~3 次，
	 * 且归属引擎可能落在兄弟引擎上，点击时多触发一次跨引擎切换。
	 */
	searchSessions(query: string, limit = 50, preferEngine?: EngineId): SessionSearchResult[] {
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
		// 先折叠再截断，保证 limit 数的是唯一会话而不是重复副本
		const collapsed = preferEngine ? collapseBySessionIdentity(matches, preferEngine) : matches;
		collapsed.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
		return collapsed.slice(0, limit);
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
		const lookup = expandSessionKeys(keys);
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
			if (sessionEntityMatchesLookup(entryIdentity(entry), expandSessionKeys(item.keys))) {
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
			const itemLookup = expandSessionKeys(item.keys);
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
		const lookup = expandSessionKeys(cleaned);
		for (const item of this.pendingUnread) {
			if (item.engine !== engine) continue;
			const itemLookup = expandSessionKeys(item.keys);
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
	 * - 已 `attachRunningRegistry` 时，运行态未读只由显式 started/finished 事件裁决，
	 *   本方法仅承担查看态与运行中快照维护（未注入注册表的场景仍走原来的前后帧对比兜底）。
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
		// 已挂接注册表时，started/finished 只认显式事件，不再按帧前后差异反推（否则同一事件双重触发）
		const useExplicitEvents = this.runningRegistryAttached;
		let changed = false;

		if (clientId && isForegroundEngine) {
			const activeConv = activeId ? conversations.find((c) => c.id === activeId) : undefined;
			const rawActiveKeys: string[] = [];
			if (activeConv) {
				for (const raw of [activeConv.sessionFile, activeConv.sessionId, activeConv.id]) {
					if (raw) rawActiveKeys.push(raw);
				}
			}
			this.activeKeysByClient.set(clientId, expandSessionKeys(rawActiveKeys));
		}

		for (const c of conversations) {
			nextMap.set(c.id, c);
			const prev = prevMap.get(c.id);
			const isActive = isForegroundEngine && Boolean(activeId && c.id === activeId);
			const keyHints = [c.sessionFile, c.sessionId, c.id].filter((x): x is string => Boolean(x));

			if (isActive) {
				// 查看态驱动的清未读与运行态无关，挂接注册表后仍保留
				if (this.setUnreadForKeys(engine, keyHints, false)) changed = true;
			} else if (!useExplicitEvents) {
				if (c.isStreaming && !prev?.isStreaming) {
					if (this.setUnreadForKeys(engine, keyHints, false)) changed = true;
				} else if (prev?.isStreaming && !c.isStreaming && !this.isViewedByAnyClient(keyHints)) {
					if (this.setUnreadForKeys(engine, keyHints, true)) changed = true;
				}
			}
		}

		// 跨目录后台运行任务（如 universal externalRunning）跑完后会直接从 conversations 列表中消失；
		// 只要上一帧在流式运行、本帧消失且无人正在查看，同样记为未读。
		// 挂接注册表后「消失」等价于显式 finished，此处交回 handleRunningEvent 处理。
		if (!useExplicitEvents) {
			for (const [prevId, prev] of prevMap) {
				if (nextMap.has(prevId)) continue;
				if (!prev.isStreaming) continue;
				const keyHints = [prev.sessionFile, prev.sessionId, prev.id].filter((x): x is string => Boolean(x));
				if (this.isViewedByAnyClient(keyHints)) continue;
				if (this.setUnreadForKeys(engine, keyHints, true)) changed = true;
			}
		}

		this.runningByClientEngine.set(runKey, nextMap);
		this.emitUnreadIfChanged(changed);
	}

	private setUnreadForKeys(engine: EngineId, keys: string[], unread: boolean): boolean {
		if (keys.length === 0) return false;
		const lookup = expandSessionKeys(keys);
		if (lookup.size === 0) return false;
		let changed = false;
		let matchedEntry = false;
		for (const entry of this.entries.values()) {
			if (entry.engine !== engine) continue;
			if (sessionEntityMatchesLookup(entryIdentity(entry), lookup)) {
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
		const lookup = expandSessionKeys(keys);
		if (lookup.size === 0) return false;
		let changed = false;
		let matchedEntry = false;
		for (const entry of this.entries.values()) {
			if (engine && entry.engine !== engine) continue;
			if (sessionEntityMatchesLookup(entryIdentity(entry), lookup)) {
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
		const lookup = expandSessionKeys([pathOrId]);
		if (lookup.size === 0) return undefined;
		for (const [runKey, convMap] of this.runningByClientEngine) {
			const eng = runKey.slice(runKey.indexOf(":") + 1) as EngineId;
			if (engine && eng !== engine) continue;
			for (const conv of convMap.values()) {
				// 对话 id、会话 id、转录文件三种面孔任一对上即视为同一条会话
				const identity: SessionIdentityEntity = {
					id: conv.id,
					sessionId: conv.sessionId,
					sessionFile: conv.sessionFile,
				};
				if (sessionEntityMatchesLookup(identity, lookup)) {
					return { engine: eng, conv };
				}
			}
		}
		return undefined;
	}
}
