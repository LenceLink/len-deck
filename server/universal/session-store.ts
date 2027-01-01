import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { access, readdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { externalizeUiMessageImages, externalizeUiMessageImagesDetailed } from "./media-externalize.js";
import { normalizeCliPromptAttachmentMessages } from "../domains/attachments.js";
import { writeJsonAtomic } from "../atomic-file.js";
import { createLogger } from "../logger.js";
import { isInsideRoots } from "../path-boundary.js";
import { normalizePathKey } from "../client-state.js";
import { syncAgyCliSessions } from "./agy/agy-session-sync.js";
import type { UniversalConversation } from "./universal-types.js";

const FILE_CACHE_MAX_ENTRIES = 32;
const FILE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** 元信息缓存条目上限：每条约几百字节（不含 messages），够覆盖多个工作区全部会话 */
const SUMMARY_CACHE_MAX_ENTRIES = 2000;
/** 磁盘摘要索引文件名（存放于 universal-sessions/<storageEngine>/ 根下，点开头不混入工作区 hash 目录） */
const SUMMARY_INDEX_FILENAME = ".summary-index.json";
const SUMMARY_INDEX_FORMAT = "pi-universal-summary-v1";
const SUMMARY_INDEX_FLUSH_DEBOUNCE_MS = 500;
/** 全局 driverSessionId 扫描结果短缓存 TTL：写入/删除会立即失效，未失效时最多复用 3 秒 */
const GLOBAL_DRIVER_SESSION_IDS_TTL_MS = 3000;

const storeLog = createLogger("universal-store");

interface SummaryCacheEntry {
	mtimeMs: number;
	ino: number;
	size: number;
	conv: UniversalConversation;
}

interface PersistedSummaryIndex {
	format: typeof SUMMARY_INDEX_FORMAT;
	entries: Record<string, SummaryCacheEntry>;
}

interface SharedStoreCache {
	baseDir: string;
	fileCache: Map<string, { mtimeMs: number; ino: number; size: number; conv: UniversalConversation }>;
	fileCacheBytes: number;
	driverSessionIdCache: Map<string, { mtimeMs: number; ino: number; size: number; driverSessionId: string | null }>;
	/** 全局 driverSessionId 扫描结果缓存（按 baseDir 共享，写/删立即失效，附短 TTL 兜底外部变更） */
	globalDriverSessionIdsCache: { ids: Set<string>; expiresAt: number } | null;
	/** 全局 driverSessionId 缓存代际号：写/删/重置时递增，防止并发旧扫描回写污染新缓存 */
	globalDriverSessionIdsEpoch: number;
	/**
	 * 列表专用元信息缓存（messages 与 turnDiffs 已剥离 + messageCount），按 (mtimeMs, size) 校验。
	 * 背景：`refreshSessions` 在会话刷新/流式期间会被高频调用，重启冷启动与启动引导也会扫描整目录大文件。
	 * 同步持久化到 `<baseDir>/.summary-index.json`，重启直接预热，避免全量 JSON.parse 撑开常驻堆内存。
	 */
	summaryCache: Map<string, SummaryCacheEntry>;
	summaryIndexDirty: boolean;
	summaryFlushTimer: ReturnType<typeof setTimeout> | null;
	summaryWriteChain: Promise<void>;
	/** 已删除 agy-* 会话的内存真值，按 .agy-deleted.list 绝对路径索引（多引擎共用同一底层目录） */
	deletedAgyIds: Map<string, Set<string>>;
	/** 同一删除列表文件的异步写链，保证连续删除按序落盘不互相覆盖 */
	deletedAgyWriteChains: Map<string, Promise<void>>;
}

/**
 * 按底层存储目录（baseDir）进程内共享缓存：
 * agy / agy-acp / agy-quick 共用同一个 universal-sessions/agy 目录，共享缓存可避免多引擎实例重复持有
 * 同一批大体积会话 JSON（含内联 base64 图片），防止 V8 堆内存翻倍。
 */
const sharedCachesByBaseDir = new Map<string, SharedStoreCache>();

/** 越界判定统一走 server/path-boundary.ts（本地路径用真实路径版 isInsideRoots）。 */
function toRelPosixKey(baseDir: string, fullPath: string): string | null {
	if (!isInsideRoots(fullPath, [baseDir])) return null;
	const rel = relative(baseDir, fullPath);
	if (!rel) return null;
	return rel.split(sep).join("/");
}

function fromRelPosixKey(baseDir: string, relKey: string): string | null {
	if (!relKey || relKey.startsWith("/") || relKey.includes("..")) return null;
	const parts = relKey.split("/").filter(Boolean);
	if (parts.length < 2) return null;
	const full = join(baseDir, ...parts);
	return isInsideRoots(full, [baseDir]) ? full : null;
}

/**
 * externalWorking 是仅内存态展示字段（外部原生 agy 会话正在运行），不得落盘或从旧文件回读，
 * 否则进程重启/重新加载会话后会残留“外部工作中”假象。
 */
function withoutExternalWorking(conv: UniversalConversation): UniversalConversation {
	if (
		!("externalWorking" in conv) &&
		!("compaction" in conv) &&
		!("delivery" in conv) &&
		!("deliveryClosed" in conv) &&
		!("promptInFlight" in conv)
	)
		return conv;
	const {
		externalWorking: _externalWorking,
		compaction: _compaction,
		delivery: _delivery,
		deliveryClosed: _deliveryClosed,
		promptInFlight: _promptInFlight,
		...rest
	} = conv;
	return rest;
}

/**
 * 将完整会话对象裁剪为轻量摘要（剥离 messages、turnDiffs 与 turnTiming，保留全部元信息与跨端同步字段）。
 */
function toConversationSummary(data: UniversalConversation): UniversalConversation {
	const {
		turnDiffs: _turnDiffs,
		turnTiming: _turnTiming,
		externalWorking: _externalWorking,
		compaction: _compaction,
		delivery: _delivery,
		deliveryClosed: _deliveryClosed,
		promptInFlight: _promptInFlight,
		...meta
	} = data;
	const hasMessages = Array.isArray(data.messages) && data.messages.length > 0;
	const messageCount = hasMessages
		? data.messages.length
		: typeof data.messageCount === "number"
			? data.messageCount
			: 0;
	const firstUserText = hasMessages ? (firstUserTextOf(data.messages) ?? data.firstUserText) : data.firstUserText;
	return {
		...meta,
		messages: [],
		messageCount,
		...(firstUserText !== undefined ? { firstUserText } : {}),
	};
}

/**
 * 从磁盘预热 `<baseDir>/.summary-index.json` 到共享内存缓存。
 * 该文件属于纯衍生缓存：不存在、格式不匹配或损坏时静默忽略，后续按单文件指纹校验按需重建。
 */
function hydrateSummaryCacheFromDisk(cache: SharedStoreCache): void {
	const indexFile = join(cache.baseDir, SUMMARY_INDEX_FILENAME);
	if (!existsSync(indexFile)) return;
	try {
		const raw = JSON.parse(readFileSync(indexFile, "utf-8")) as Partial<PersistedSummaryIndex>;
		if (!raw || raw.format !== SUMMARY_INDEX_FORMAT || !raw.entries || typeof raw.entries !== "object") return;
		let loaded = 0;
		for (const [relKey, item] of Object.entries(raw.entries)) {
			if (loaded >= SUMMARY_CACHE_MAX_ENTRIES) break;
			if (
				!item ||
				typeof item !== "object" ||
				typeof item.mtimeMs !== "number" ||
				typeof item.ino !== "number" ||
				typeof item.size !== "number" ||
				!item.conv ||
				typeof item.conv !== "object" ||
				typeof item.conv.id !== "string"
			) {
				continue;
			}
			const full = fromRelPosixKey(cache.baseDir, relKey);
			if (!full) continue;
			const summary = toConversationSummary(item.conv);
			cache.summaryCache.set(full, { mtimeMs: item.mtimeMs, ino: item.ino, size: item.size, conv: summary });
			const baseName = relKey.slice(relKey.lastIndexOf("/") + 1);
			if (!baseName.startsWith("agy-")) {
				const dsid =
					typeof summary.driverSessionId === "string" && summary.driverSessionId ? summary.driverSessionId : null;
				cache.driverSessionIdCache.set(full, {
					mtimeMs: item.mtimeMs,
					ino: item.ino,
					size: item.size,
					driverSessionId: dsid,
				});
			}
			loaded += 1;
		}
	} catch (error) {
		// 衍生缓存损坏时忽略，不阻塞启动，按需重新解析并覆写
		storeLog.warn("store.summary_index.hydrate_failed", {
			file: indexFile,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

function buildPersistedSummaryPayload(cache: SharedStoreCache): PersistedSummaryIndex {
	const entries: Record<string, SummaryCacheEntry> = {};
	for (const [full, item] of cache.summaryCache) {
		const relKey = toRelPosixKey(cache.baseDir, full);
		if (!relKey) continue;
		entries[relKey] = item;
	}
	return { format: SUMMARY_INDEX_FORMAT, entries };
}

function writeSummaryIndexNow(cache: SharedStoreCache): Promise<void> {
	if (cache.summaryFlushTimer) {
		clearTimeout(cache.summaryFlushTimer);
		cache.summaryFlushTimer = null;
	}
	if (!cache.summaryIndexDirty) return cache.summaryWriteChain;
	cache.summaryIndexDirty = false;
	const payload = buildPersistedSummaryPayload(cache);
	const indexFile = join(cache.baseDir, SUMMARY_INDEX_FILENAME);
	const next = cache.summaryWriteChain
		.catch(() => {})
		.then(async () => {
			if (!existsSync(cache.baseDir)) return;
			await writeJsonAtomic(indexFile, payload);
		})
		.catch((error) => {
			// 衍生缓存落盘失败不影响主链路，下次变更会重新落盘
			storeLog.warn("store.summary_index.write_failed", {
				file: indexFile,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	cache.summaryWriteChain = next;
	return next;
}

function scheduleSummaryIndexFlush(cache: SharedStoreCache): void {
	cache.summaryIndexDirty = true;
	if (cache.summaryFlushTimer) return;
	cache.summaryFlushTimer = setTimeout(() => {
		cache.summaryFlushTimer = null;
		void writeSummaryIndexNow(cache);
	}, SUMMARY_INDEX_FLUSH_DEBOUNCE_MS);
	cache.summaryFlushTimer.unref?.();
}

function putSummaryCache(cache: SharedStoreCache, full: string, entry: SummaryCacheEntry): void {
	const existing = cache.summaryCache.get(full);
	if (
		existing &&
		existing.mtimeMs === entry.mtimeMs &&
		existing.ino === entry.ino &&
		existing.size === entry.size &&
		existing.conv.updatedAt === entry.conv.updatedAt
	) {
		return;
	}
	if (!existing && cache.summaryCache.size >= SUMMARY_CACHE_MAX_ENTRIES) {
		const oldest = cache.summaryCache.keys().next().value;
		if (oldest !== undefined) cache.summaryCache.delete(oldest);
	}
	cache.summaryCache.set(full, entry);
	const baseName = basename(full);
	if (!baseName.startsWith("agy-")) {
		const dsid =
			typeof entry.conv.driverSessionId === "string" && entry.conv.driverSessionId ? entry.conv.driverSessionId : null;
		cache.driverSessionIdCache.set(full, {
			mtimeMs: entry.mtimeMs,
			ino: entry.ino,
			size: entry.size,
			driverSessionId: dsid,
		});
	}
	scheduleSummaryIndexFlush(cache);
}

function deleteSummaryCache(cache: SharedStoreCache, full: string): void {
	if (cache.summaryCache.delete(full)) {
		scheduleSummaryIndexFlush(cache);
	}
}

function getSharedCache(baseDir: string): SharedStoreCache {
	let cache = sharedCachesByBaseDir.get(baseDir);
	if (!cache) {
		cache = {
			baseDir,
			fileCache: new Map(),
			fileCacheBytes: 0,
			driverSessionIdCache: new Map(),
			globalDriverSessionIdsCache: null,
			globalDriverSessionIdsEpoch: 0,
			summaryCache: new Map(),
			summaryIndexDirty: false,
			summaryFlushTimer: null,
			summaryWriteChain: Promise.resolve(),
			deletedAgyIds: new Map(),
			deletedAgyWriteChains: new Map(),
		};
		hydrateSummaryCacheFromDisk(cache);
		sharedCachesByBaseDir.set(baseDir, cache);
	}
	return cache;
}

/** 仅供测试模拟冷重启：清除指定 baseDir（或全部）的进程内共享缓存。 */
export function resetUniversalStoreCacheForTests(baseDir?: string): void {
	if (baseDir) {
		const c = sharedCachesByBaseDir.get(baseDir);
		if (c?.summaryFlushTimer) clearTimeout(c.summaryFlushTimer);
		if (c) {
			c.globalDriverSessionIdsEpoch += 1;
			c.globalDriverSessionIdsCache = null;
		}
		sharedCachesByBaseDir.delete(baseDir);
		return;
	}
	for (const c of sharedCachesByBaseDir.values()) {
		if (c.summaryFlushTimer) clearTimeout(c.summaryFlushTimer);
		c.globalDriverSessionIdsEpoch += 1;
		c.globalDriverSessionIdsCache = null;
	}
	sharedCachesByBaseDir.clear();
}

/** 同进程内已异步触发写入的 legacy 导入标记，避免同 tick 新建 store 实例重复导入。 */
const legacyImportedMarkers = new Set<string>();

/**
 * 从会话消息里取首条用户消息的文本（左栏显示名/预览用）。
 * 列表快路径的摘要对象不保留 messages，所以解析时就把这段文本存下来。
 */
function firstUserTextOf(messages: UniversalConversation["messages"]): string | undefined {
	for (const m of messages) {
		if (m.role !== "user") continue;
		for (const b of m.content) {
			if (b.type !== "text") continue;
			const text = (b as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) return text.trim();
		}
	}
	return undefined;
}

export class UniversalSessionStore {
	private readonly storageEngine: string;
	private readonly baseDir: string;
	/**
	 * 同一文件的写入串成一条链：排队顺序就是落盘顺序。
	 * 异步落盘不会自发保序，而「后写的旧快照盖掉先写的新快照」等于丢消息；
	 * 排队顺序只能由一处持有，不能交给各调用点各自 `void writeJsonAtomic()`。
	 */
	private readonly writeChains = new Map<string, Promise<void>>();
	/**
	 * 按底层 baseDir 共享的文件缓存引用（校验 mtimeMs + size），避免多引擎重复缓存与主线程反复 JSON.parse；
	 * 读取返回浅拷贝防止外部原地修改污染缓存，采用条数 + 原始文件字节数双阈值 LRU 淘汰。
	 */
	private readonly sharedCache: SharedStoreCache;
	/** 已检查过遗留目录的工作区 hash，避免每次 loadConversation / listConversations 重复扫盘 */
	private readonly legacyCheckedHashes = new Set<string>();
	private readonly legacyImportInflight = new Map<string, Promise<void>>();
	/** 已同步扫描到内存、但异步迁移尚未落盘的 legacy 会话（按 cwd hash 分组），保证首次读取立即可见 */
	private readonly pendingLegacyImports = new Map<string, Map<string, UniversalConversation>>();
	/** 在飞的 legacy 迁移任务（写盘成功后的 unlink / marker 落盘），flush 时一并等待 */
	private readonly legacyMigrationTasks = new Set<Promise<void>>();

	constructor(
		dataDir: string,
		private readonly engine = "claude",
	) {
		if (!/^[a-zA-Z0-9_-]+$/.test(engine)) throw new Error("Invalid engine namespace");
		// agy / agy-acp / agy-quick / agy-q 共用同一个底层 Antigravity 会话存储目录，切换模式时历史与 uconv 会话完全互通
		this.storageEngine = engine === "agy-acp" || engine === "agy-quick" || engine === "agy-q" ? "agy" : engine;
		this.baseDir = join(dataDir, "universal-sessions", this.storageEngine);
		this.sharedCache = getSharedCache(this.baseDir);
		try {
			mkdirSync(this.baseDir, { recursive: true });
		} catch (error) {
			storeLog.warn("store.basedir.mkdir_failed", {
				baseDir: this.baseDir,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** 判断当前引擎列目录时是否应同步原生 Antigravity CLI 历史（含 agy-q 极简模式，排除 agy-quick） */
	private shouldSyncAgyCli(): boolean {
		return this.engine === "agy" || this.engine === "agy-acp" || this.engine === "agy-q";
	}

	private matchesEngine(storedEngine: string | undefined, convId?: string): boolean {
		// 原生 Antigravity CLI 历史（agy-*）：
		// - 若明确标记为 agy-q（外部 --agent quick-ask 启动），仅归属 agy-q，避免与编码模式 agy/agy-acp 混用；
		// - 其余原生 agy-* 仅在编码模式 agy / agy-acp 之间共享可见，agy-quick / agy-q 不参与共享。
		if (convId?.startsWith("agy-")) {
			if (storedEngine === "agy-q") {
				return this.engine === "agy-q";
			}
			if (this.engine === "agy" || this.engine === "agy-acp") {
				return !storedEngine || storedEngine === "agy" || storedEngine === "agy-acp" || storedEngine === "agy-quick";
			}
			if (this.engine === "agy-quick" || this.engine === "agy-q") {
				return false;
			}
		}
		if (storedEngine === this.engine) return true;
		// 兼容早期未写入 engine 字段的旧会话文件，默认归属基础存储引擎（如 agy）
		if (!storedEngine && this.engine === this.storageEngine) return true;
		return false;
	}

	private cwdHash(cwd: string): string {
		return createHash("sha256").update(normalizePathKey(cwd)).digest("hex").slice(0, 16);
	}

	/** 只计算工作区目录路径，不触发建目录副作用（异步只读路径用） */
	private cwdDirPath(cwd: string): string {
		return join(this.baseDir, this.cwdHash(cwd));
	}

	private cwdDir(cwd: string): string {
		const dir = this.cwdDirPath(cwd);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		return dir;
	}

	private convPath(cwd: string, convId: string): string {
		const safeId = convId.replace(/[^a-zA-Z0-9_-]/g, "_");
		return join(this.cwdDir(cwd), `${safeId}.json`);
	}

	/** 只计算会话文件路径，不触发建目录副作用（异步只读路径用） */
	private convPathNoCreate(cwd: string, convId: string): string {
		const safeId = convId.replace(/[^a-zA-Z0-9_-]/g, "_");
		return join(this.cwdDirPath(cwd), `${safeId}.json`);
	}

	/** 写/删后立即失效全局 driverSessionId 缓存并递增代际号，保证写后读立即可见且旧扫描无法回写覆盖 */
	private invalidateGlobalDriverSessionIdsCache(): void {
		this.sharedCache.globalDriverSessionIdsEpoch += 1;
		this.sharedCache.globalDriverSessionIdsCache = null;
	}

	/** 命中未过期的全局 driverSessionId 缓存时返回副本，避免调用方修改污染缓存 */
	private readCachedGlobalDriverSessionIds(): Set<string> | null {
		const cached = this.sharedCache.globalDriverSessionIdsCache;
		if (!cached || cached.expiresAt <= Date.now()) return null;
		return new Set(cached.ids);
	}

	/** 仅当代际号未变化时写入全局 driverSessionId 缓存，并返回独立副本 */
	private writeCachedGlobalDriverSessionIds(ids: Set<string>, expectedEpoch: number): Set<string> {
		if (this.sharedCache.globalDriverSessionIdsEpoch === expectedEpoch) {
			this.sharedCache.globalDriverSessionIdsCache = {
				ids: new Set(ids),
				expiresAt: Date.now() + GLOBAL_DRIVER_SESSION_IDS_TTL_MS,
			};
		}
		return new Set(ids);
	}

	private cacheDelete(file: string): void {
		this.sharedCache.driverSessionIdCache.delete(file);
		deleteSummaryCache(this.sharedCache, file);
		const existing = this.sharedCache.fileCache.get(file);
		if (!existing) return;
		this.sharedCache.fileCache.delete(file);
		this.sharedCache.fileCacheBytes = Math.max(0, this.sharedCache.fileCacheBytes - existing.size);
	}

	private cachePut(
		file: string,
		entry: { mtimeMs: number; ino: number; size: number; conv: UniversalConversation },
	): void {
		this.sharedCache.driverSessionIdCache.delete(file);
		const existing = this.sharedCache.fileCache.get(file);
		if (existing) {
			this.sharedCache.fileCache.delete(file);
			this.sharedCache.fileCacheBytes = Math.max(0, this.sharedCache.fileCacheBytes - existing.size);
		}
		this.sharedCache.fileCache.set(file, entry);
		this.sharedCache.fileCacheBytes += entry.size;
		// 写入完整文件缓存时同步刷新轻量摘要与持久化索引，避免紧随其后的列目录或重启冷启动重新解析
		putSummaryCache(this.sharedCache, file, {
			mtimeMs: entry.mtimeMs,
			ino: entry.ino,
			size: entry.size,
			conv: toConversationSummary(entry.conv),
		});
		while (
			this.sharedCache.fileCache.size > 1 &&
			(this.sharedCache.fileCache.size > FILE_CACHE_MAX_ENTRIES ||
				this.sharedCache.fileCacheBytes > FILE_CACHE_MAX_BYTES)
		) {
			const oldestKey = this.sharedCache.fileCache.keys().next().value;
			if (!oldestKey) break;
			const evicted = this.sharedCache.fileCache.get(oldestKey);
			this.sharedCache.fileCache.delete(oldestKey);
			if (evicted) {
				this.sharedCache.fileCacheBytes = Math.max(0, this.sharedCache.fileCacheBytes - evicted.size);
			}
		}
	}

	/**
	 * 带 mtimeMs + size 校验的单文件读取缓存；返回浅拷贝隔离外部对 messages 数组的原地增改。
	 */
	private readConversationFile(
		full: string,
		opts?: { ignoreEngineFilter?: boolean; skipCacheWrite?: boolean },
	): UniversalConversation | null {
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(full);
		} catch {
			this.cacheDelete(full);
			return null;
		}
		const cached = this.sharedCache.fileCache.get(full);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.ino === st.ino && cached.size === st.size) {
			// 命中时刷新 LRU 顺序
			this.sharedCache.fileCache.delete(full);
			this.sharedCache.fileCache.set(full, cached);
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(cached.conv.engine, cached.conv.id)) {
				return null;
			}
			return { ...withoutExternalWorking(cached.conv), messages: cached.conv.messages.slice() };
		}
		try {
			const raw = JSON.parse(readFileSync(full, "utf-8")) as UniversalConversation;
			if (!raw || !raw.id || !Array.isArray(raw.messages)) {
				this.cacheDelete(full);
				return null;
			}
			const rawData = withoutExternalWorking(raw);
			// 加载历史大文件时若仍含内联 base64 图片，立即外置为附件 URL；非冷扫场景异步回写磁盘一次性瘦身
			const { messages: extMessages, changed: externalized } = externalizeUiMessageImagesDetailed(rawData.messages);
			// 旧版 CLI transcript 同步把 [Attachments] 区块写进了用户正文，读取时归一为「纯正文 + 附件卡片」并回写
			const { messages: normalizedMessages, changed: normalized } = normalizeCliPromptAttachmentMessages(extMessages);
			const messagesChanged = externalized || normalized;
			const data = messagesChanged ? { ...rawData, messages: normalizedMessages } : rawData;
			if (!opts?.skipCacheWrite) {
				this.cachePut(full, { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size, conv: data });
				if (messagesChanged) {
					void this.enqueueWrite(full, data).catch(() => {});
				}
			}
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(data.engine, data.id)) {
				return null;
			}
			return { ...data, messages: data.messages.slice() };
		} catch (error) {
			this.cacheDelete(full);
			storeLog.warn("store.conversation.read_failed", {
				file: full,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	/** 异步单文件读取：与 readConversationFile 共享缓存与 mtimeMs+size 校验语义，热路径不阻塞事件循环 */
	private async readConversationFileAsync(
		full: string,
		opts?: { ignoreEngineFilter?: boolean; skipCacheWrite?: boolean },
	): Promise<UniversalConversation | null> {
		let st: Awaited<ReturnType<typeof stat>>;
		try {
			st = await stat(full);
		} catch {
			this.cacheDelete(full);
			return null;
		}
		const cached = this.sharedCache.fileCache.get(full);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.ino === st.ino && cached.size === st.size) {
			// 命中时刷新 LRU 顺序
			this.sharedCache.fileCache.delete(full);
			this.sharedCache.fileCache.set(full, cached);
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(cached.conv.engine, cached.conv.id)) {
				return null;
			}
			return { ...withoutExternalWorking(cached.conv), messages: cached.conv.messages.slice() };
		}
		try {
			const raw = JSON.parse(await readFile(full, "utf-8")) as UniversalConversation;
			if (!raw || !raw.id || !Array.isArray(raw.messages)) {
				this.cacheDelete(full);
				return null;
			}
			const rawData = withoutExternalWorking(raw);
			// 加载历史大文件时若仍含内联 base64 图片，立即外置为附件 URL；非冷扫场景异步回写磁盘一次性瘦身
			const { messages: extMessages, changed: externalized } = externalizeUiMessageImagesDetailed(rawData.messages);
			// 旧版 CLI transcript 同步把 [Attachments] 区块写进了用户正文，读取时归一为「纯正文 + 附件卡片」并回写
			const { messages: normalizedMessages, changed: normalized } = normalizeCliPromptAttachmentMessages(extMessages);
			const messagesChanged = externalized || normalized;
			const data = messagesChanged ? { ...rawData, messages: normalizedMessages } : rawData;
			if (!opts?.skipCacheWrite) {
				this.cachePut(full, { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size, conv: data });
				if (messagesChanged) {
					void this.enqueueWrite(full, data).catch(() => {});
				}
			}
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(data.engine, data.id)) {
				return null;
			}
			return { ...data, messages: data.messages.slice() };
		} catch (error) {
			this.cacheDelete(full);
			storeLog.warn("store.conversation.read_failed", {
				file: full,
				async: true,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	listConversations(cwd: string): UniversalConversation[] {
		const legacy = this.importLegacy(cwd);
		const dir = this.cwdDir(cwd);
		if (!existsSync(dir)) return [];
		const readAll = (): UniversalConversation[] => {
			const items: UniversalConversation[] = [];
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".json")) continue;
				// 列目录时不把冷门历史会话（可能含大量内联 base64 图片）写进常驻 fileCache；已命中缓存的活跃会话仍直接复用
				const conv = this.readConversationFile(join(dir, file), { skipCacheWrite: true });
				if (conv) items.push(conv);
			}
			return items;
		};
		let list = readAll();
		// agy / agy-acp / agy-q 共用原生 Antigravity CLI 历史（agy-*），底层以 storageEngine="agy" 节流同步与落盘，避免重复扫盘与跨引擎重复索引；agy-quick 不同步原生 CLI 历史
		if (this.shouldSyncAgyCli()) {
			const changed = syncAgyCliSessions(cwd, this, list, this.storageEngine);
			if (changed) list = readAll();
		}
		list = this.mergeLegacyConversations(list, legacy);
		return list.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/** 异步版 listConversations：与同步版结果一致（含 agy 原生同步与 legacy 合并），读盘走 fs/promises */
	async listConversationsAsync(cwd: string): Promise<UniversalConversation[]> {
		const legacy = await this.importLegacyAsync(cwd);
		const dir = this.cwdDirPath(cwd);
		const readAll = async (): Promise<UniversalConversation[]> => {
			let files: string[];
			try {
				files = await readdir(dir);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			const items: UniversalConversation[] = [];
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				// 与同步版一致：列目录时不把冷门历史会话写进常驻 fileCache
				const conv = await this.readConversationFileAsync(join(dir, file), { skipCacheWrite: true });
				if (conv) items.push(conv);
			}
			return items;
		};
		let list = await readAll();
		if (this.shouldSyncAgyCli()) {
			const changed = syncAgyCliSessions(cwd, this, list, this.storageEngine);
			if (changed) {
				await this.flush();
				list = await readAll();
			}
		}
		list = this.mergeLegacyConversations(list, legacy);
		return list.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/** 将同步扫描到内存、尚在异步落盘的 legacy 会话合并进读取结果（按 id 去重，不遮蔽已落盘的新版本）。 */
	private mergeLegacyConversations(
		list: UniversalConversation[],
		legacy: UniversalConversation[],
	): UniversalConversation[] {
		if (legacy.length === 0) return list;
		const seen = new Set(list.map((c) => c.id));
		for (const conv of legacy) {
			if (seen.has(conv.id) || !this.matchesEngine(conv.engine, conv.id)) continue;
			seen.add(conv.id);
			list.push({ ...withoutExternalWorking(conv), messages: conv.messages.slice() });
		}
		return list;
	}

	/**
	 * 列表专用快路径：只返回会话元信息（`messages` 置空、`messageCount` 为真实条数）。
	 * 仅供「左栏会话列表 / 父会话 id 解析 / 同步预热」使用；需要真实 messages 的调用方
	 * （启动水合、会话搜索、按 id 加载）必须继续用 `listConversations` / `loadConversation`。
	 */
	listConversationSummaries(cwd: string): UniversalConversation[] {
		const legacy = this.importLegacy(cwd);
		const dir = this.cwdDir(cwd);
		if (!existsSync(dir)) return [];
		const readAll = (): UniversalConversation[] => {
			const items: UniversalConversation[] = [];
			for (const file of readdirSync(dir)) {
				if (!file.endsWith(".json")) continue;
				const conv = this.readConversationSummary(join(dir, file));
				if (conv) items.push(conv);
			}
			return items;
		};
		let list = readAll();
		// 与 listConversations 一致：agy / agy-acp / agy-q 先从原生 CLI 历史同步一次（自带 5s 节流）
		if (this.shouldSyncAgyCli()) {
			const changed = syncAgyCliSessions(cwd, this, list, this.storageEngine);
			if (changed) list = readAll();
		}
		if (legacy.length > 0) {
			const seen = new Set(list.map((c) => c.id));
			for (const conv of legacy) {
				if (seen.has(conv.id) || !this.matchesEngine(conv.engine, conv.id)) continue;
				seen.add(conv.id);
				list.push({ ...toConversationSummary(conv), messages: [] });
			}
		}
		return list.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/** 异步版 listConversationSummaries：复用 summaryCache 与 (mtimeMs, size) 校验，结果与同步版一致 */
	async listConversationSummariesAsync(cwd: string): Promise<UniversalConversation[]> {
		const legacy = await this.importLegacyAsync(cwd);
		const dir = this.cwdDirPath(cwd);
		const readAll = async (): Promise<UniversalConversation[]> => {
			let files: string[];
			try {
				files = await readdir(dir);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			const items: UniversalConversation[] = [];
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const conv = await this.readConversationSummaryAsync(join(dir, file));
				if (conv) items.push(conv);
			}
			return items;
		};
		let list = await readAll();
		if (this.shouldSyncAgyCli()) {
			const changed = syncAgyCliSessions(cwd, this, list, this.storageEngine);
			if (changed) {
				await this.flush();
				list = await readAll();
			}
		}
		if (legacy.length > 0) {
			const seen = new Set(list.map((c) => c.id));
			for (const conv of legacy) {
				if (seen.has(conv.id) || !this.matchesEngine(conv.engine, conv.id)) continue;
				seen.add(conv.id);
				list.push({ ...toConversationSummary(conv), messages: [] });
			}
		}
		return list.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/**
	 * 带 (mtimeMs, size) 指纹的元信息读取：命中时只做 stat + 浅拷贝，未命中才全量解析一次。
	 * 解析结果缓存时就把 messages 与 turnDiffs 丢掉，避免大体积会话（含内联 base64 图片、每轮完整 patch）常驻堆内存。
	 * 摘要只供列表/父会话解析等元信息场景使用，需要 turnDiffs 的快照路径一律走 `loadConversation` 读完整会话。
	 */
	private readConversationSummary(full: string, opts?: { ignoreEngineFilter?: boolean }): UniversalConversation | null {
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(full);
		} catch {
			deleteSummaryCache(this.sharedCache, full);
			return null;
		}
		const cached = this.sharedCache.summaryCache.get(full);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.ino === st.ino && cached.size === st.size) {
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(cached.conv.engine, cached.conv.id)) return null;
			return { ...withoutExternalWorking(cached.conv), messages: [] };
		}
		try {
			const data = JSON.parse(readFileSync(full, "utf-8")) as UniversalConversation;
			if (!data || !data.id || !Array.isArray(data.messages)) {
				deleteSummaryCache(this.sharedCache, full);
				return null;
			}
			const summary = toConversationSummary(data);
			putSummaryCache(this.sharedCache, full, { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size, conv: summary });
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(summary.engine, summary.id)) return null;
			return { ...summary, messages: [] };
		} catch (error) {
			deleteSummaryCache(this.sharedCache, full);
			storeLog.warn("store.summary.read_failed", {
				file: full,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	/** 异步版摘要读取：与 readConversationSummary 共用 summaryCache 与 (mtimeMs, size) 校验 */
	private async readConversationSummaryAsync(
		full: string,
		opts?: { ignoreEngineFilter?: boolean },
	): Promise<UniversalConversation | null> {
		let st: Awaited<ReturnType<typeof stat>>;
		try {
			st = await stat(full);
		} catch {
			deleteSummaryCache(this.sharedCache, full);
			return null;
		}
		const cached = this.sharedCache.summaryCache.get(full);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.ino === st.ino && cached.size === st.size) {
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(cached.conv.engine, cached.conv.id)) return null;
			return { ...withoutExternalWorking(cached.conv), messages: [] };
		}
		try {
			const data = JSON.parse(await readFile(full, "utf-8")) as UniversalConversation;
			if (!data || !data.id || !Array.isArray(data.messages)) {
				deleteSummaryCache(this.sharedCache, full);
				return null;
			}
			const summary = toConversationSummary(data);
			putSummaryCache(this.sharedCache, full, { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size, conv: summary });
			if (!opts?.ignoreEngineFilter && !this.matchesEngine(summary.engine, summary.id)) return null;
			return { ...summary, messages: [] };
		} catch (error) {
			deleteSummaryCache(this.sharedCache, full);
			storeLog.warn("store.summary.read_failed", {
				file: full,
				async: true,
				error: error instanceof Error ? error.message : String(error),
			});
			return null;
		}
	}

	/**
	 * 启动引导专用异步扫描：复用共享 `summaryCache` 与磁盘 `.summary-index.json`，
	 * 对 `(mtimeMs, size)` 命中的会话零读取零解析，并自动清理已从磁盘删除的过期缓存条目。
	 */
	async scanAllSummariesForBootstrap(): Promise<Array<{ dirName: string; conv: UniversalConversation }>> {
		const results: Array<{ dirName: string; conv: UniversalConversation }> = [];
		// 仅对扫描开始前已存在的缓存键做死键清理，避免误删扫描期间并发新建的会话缓存
		const preExistingKeys = new Set(this.sharedCache.summaryCache.keys());
		let projEntries: import("node:fs").Dirent[];
		try {
			projEntries = await readdir(this.baseDir, { withFileTypes: true });
		} catch {
			return results;
		}
		const liveFiles = new Set<string>();
		for (const projEntry of projEntries) {
			if (!projEntry.isDirectory()) continue;
			const dirName = projEntry.name;
			const dirPath = join(this.baseDir, dirName);
			let files: string[];
			try {
				files = await readdir(dirPath);
			} catch {
				continue;
			}
			for (const file of files) {
				if (!file.endsWith(".json")) continue;
				const full = join(dirPath, file);
				liveFiles.add(full);
				try {
					const st = await stat(full);
					const cached = this.sharedCache.summaryCache.get(full);
					if (cached && cached.mtimeMs === st.mtimeMs && cached.ino === st.ino && cached.size === st.size) {
						results.push({ dirName, conv: { ...cached.conv, messages: [] } });
						continue;
					}
					const raw = await readFile(full, "utf-8");
					const data = JSON.parse(raw) as UniversalConversation;
					if (!data || !data.id || !Array.isArray(data.messages)) {
						deleteSummaryCache(this.sharedCache, full);
						continue;
					}
					const summary = toConversationSummary(data);
					putSummaryCache(this.sharedCache, full, { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size, conv: summary });
					results.push({ dirName, conv: { ...summary, messages: [] } });
				} catch (error) {
					deleteSummaryCache(this.sharedCache, full);
					storeLog.warn("store.bootstrap.scan_file_failed", {
						file: full,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		// 清理磁盘上已删除的残留摘要条目，避免 .summary-index.json 无限膨胀
		for (const cachedFull of preExistingKeys) {
			if (liveFiles.has(cachedFull)) continue;
			let stillExists = true;
			try {
				await access(cachedFull);
			} catch {
				stillExists = false;
			}
			if (!stillExists) deleteSummaryCache(this.sharedCache, cachedFull);
		}
		await writeSummaryIndexNow(this.sharedCache);
		return results;
	}

	/**
	 * 收集全局所有工作区下非 agy-*（如 uconv-*）会话已绑定的 driverSessionId，供 agy 同步跨目录去重。
	 * 走轻量 driverSessionIdCache（仅缓存几十字节元数据），既不污染 fileCache 也不重复同步解析数百 MB 会话。
	 */
	getGlobalDriverSessionIds(): Set<string> {
		const cached = this.readCachedGlobalDriverSessionIds();
		if (cached) return cached;
		const startEpoch = this.sharedCache.globalDriverSessionIdsEpoch;
		const ids = new Set<string>();
		if (!existsSync(this.baseDir)) return ids;
		try {
			for (const entry of readdirSync(this.baseDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const subDir = join(this.baseDir, entry.name);
				for (const file of readdirSync(subDir)) {
					if (!file.endsWith(".json") || file.startsWith("agy-")) continue;
					const full = join(subDir, file);
					let st: ReturnType<typeof statSync>;
					try {
						st = statSync(full);
					} catch {
						this.sharedCache.driverSessionIdCache.delete(full);
						continue;
					}
					const meta = this.sharedCache.driverSessionIdCache.get(full);
					if (meta && meta.mtimeMs === st.mtimeMs && meta.ino === st.ino && meta.size === st.size) {
						if (meta.driverSessionId) ids.add(meta.driverSessionId);
						continue;
					}
					const summaryCached = this.sharedCache.summaryCache.get(full);
					if (
						summaryCached &&
						summaryCached.mtimeMs === st.mtimeMs &&
						summaryCached.ino === st.ino &&
						summaryCached.size === st.size
					) {
						const dsid = summaryCached.conv.driverSessionId ?? null;
						this.sharedCache.driverSessionIdCache.set(full, {
							mtimeMs: st.mtimeMs,
							ino: st.ino,
							size: st.size,
							driverSessionId: dsid,
						});
						if (dsid) ids.add(dsid);
						continue;
					}
					const fileCached = this.sharedCache.fileCache.get(full);
					if (
						fileCached &&
						fileCached.mtimeMs === st.mtimeMs &&
						fileCached.ino === st.ino &&
						fileCached.size === st.size
					) {
						const dsid = fileCached.conv.driverSessionId ?? null;
						this.sharedCache.driverSessionIdCache.set(full, {
							mtimeMs: st.mtimeMs,
							ino: st.ino,
							size: st.size,
							driverSessionId: dsid,
						});
						if (dsid) ids.add(dsid);
						continue;
					}
					try {
						const data = JSON.parse(readFileSync(full, "utf-8")) as { driverSessionId?: string };
						const dsid =
							typeof data?.driverSessionId === "string" && data.driverSessionId ? data.driverSessionId : null;
						this.sharedCache.driverSessionIdCache.set(full, {
							mtimeMs: st.mtimeMs,
							ino: st.ino,
							size: st.size,
							driverSessionId: dsid,
						});
						if (dsid) ids.add(dsid);
					} catch (error) {
						this.sharedCache.driverSessionIdCache.delete(full);
						storeLog.warn("store.global_ids.read_failed", {
							file: full,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
		} catch {
			return ids;
		}
		return this.writeCachedGlobalDriverSessionIds(ids, startEpoch);
	}

	/** 异步版全局 driverSessionId 扫描：结果与同步版一致，复用各层缓存并共享写失效短缓存（带代际保护防旧扫描回写） */
	async getGlobalDriverSessionIdsAsync(): Promise<Set<string>> {
		const cached = this.readCachedGlobalDriverSessionIds();
		if (cached) return cached;
		const startEpoch = this.sharedCache.globalDriverSessionIdsEpoch;
		const ids = new Set<string>();
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(this.baseDir, { withFileTypes: true });
		} catch {
			return ids;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const subDir = join(this.baseDir, entry.name);
			let files: string[];
			try {
				files = await readdir(subDir);
			} catch {
				continue;
			}
			for (const file of files) {
				if (!file.endsWith(".json") || file.startsWith("agy-")) continue;
				const full = join(subDir, file);
				let st: Awaited<ReturnType<typeof stat>>;
				try {
					st = await stat(full);
				} catch {
					this.sharedCache.driverSessionIdCache.delete(full);
					continue;
				}
				const meta = this.sharedCache.driverSessionIdCache.get(full);
				if (meta && meta.mtimeMs === st.mtimeMs && meta.ino === st.ino && meta.size === st.size) {
					if (meta.driverSessionId) ids.add(meta.driverSessionId);
					continue;
				}
				const summaryCached = this.sharedCache.summaryCache.get(full);
				if (
					summaryCached &&
					summaryCached.mtimeMs === st.mtimeMs &&
					summaryCached.ino === st.ino &&
					summaryCached.size === st.size
				) {
					const dsid = summaryCached.conv.driverSessionId ?? null;
					this.sharedCache.driverSessionIdCache.set(full, {
						mtimeMs: st.mtimeMs,
						ino: st.ino,
						size: st.size,
						driverSessionId: dsid,
					});
					if (dsid) ids.add(dsid);
					continue;
				}
				const fileCached = this.sharedCache.fileCache.get(full);
				if (
					fileCached &&
					fileCached.mtimeMs === st.mtimeMs &&
					fileCached.ino === st.ino &&
					fileCached.size === st.size
				) {
					const dsid = fileCached.conv.driverSessionId ?? null;
					this.sharedCache.driverSessionIdCache.set(full, {
						mtimeMs: st.mtimeMs,
						ino: st.ino,
						size: st.size,
						driverSessionId: dsid,
					});
					if (dsid) ids.add(dsid);
					continue;
				}
				try {
					const data = JSON.parse(await readFile(full, "utf-8")) as { driverSessionId?: string };
					const dsid = typeof data?.driverSessionId === "string" && data.driverSessionId ? data.driverSessionId : null;
					this.sharedCache.driverSessionIdCache.set(full, {
						mtimeMs: st.mtimeMs,
						ino: st.ino,
						size: st.size,
						driverSessionId: dsid,
					});
					if (dsid) ids.add(dsid);
				} catch (error) {
					this.sharedCache.driverSessionIdCache.delete(full);
					storeLog.warn("store.global_ids.read_failed", {
						file: full,
						async: true,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		return this.writeCachedGlobalDriverSessionIds(ids, startEpoch);
	}

	loadConversation(
		cwd: string,
		convId: string,
		opts?: { allowSiblingEngines?: boolean },
	): UniversalConversation | null {
		const legacy = this.importLegacy(cwd);
		const p = this.convPath(cwd, convId);
		if (!existsSync(p)) {
			const migrated = legacy.find((c) => c.id === convId);
			if (migrated) {
				if (!opts?.allowSiblingEngines && !this.matchesEngine(migrated.engine, migrated.id)) return null;
				return { ...withoutExternalWorking(migrated), messages: migrated.messages.slice() };
			}
			this.cacheDelete(p);
			return null;
		}
		const data = this.readConversationFile(p, { ignoreEngineFilter: opts?.allowSiblingEngines });
		return data && data.id === convId ? data : null;
	}

	/** 异步版 loadConversation：与同步版语义一致（legacy 回退、引擎过滤、缓存浅拷贝） */
	async loadConversationAsync(
		cwd: string,
		convId: string,
		opts?: { allowSiblingEngines?: boolean },
	): Promise<UniversalConversation | null> {
		const legacy = await this.importLegacyAsync(cwd);
		const p = this.convPathNoCreate(cwd, convId);
		let exists = true;
		try {
			await access(p);
		} catch {
			exists = false;
		}
		if (!exists) {
			const migrated = legacy.find((c) => c.id === convId);
			if (migrated) {
				if (!opts?.allowSiblingEngines && !this.matchesEngine(migrated.engine, migrated.id)) return null;
				return { ...withoutExternalWorking(migrated), messages: migrated.messages.slice() };
			}
			this.cacheDelete(p);
			return null;
		}
		const data = await this.readConversationFileAsync(p, { ignoreEngineFilter: opts?.allowSiblingEngines });
		return data && data.id === convId ? data : null;
	}

	/**
	 * 保存一条会话（真值）：返回的 promise 在文件真正落盘后 resolve，失败会 reject。
	 * 调用方必须 `await`，或在无法 await 的同步回调里用 `queueWrite`。
	 */
	saveConversation(cwd: string, conv: UniversalConversation): Promise<void> {
		return this.enqueueWrite(this.convPath(cwd, conv.id), {
			...conv,
			cwd: conv.cwd || cwd,
			engine: conv.engine || this.engine,
		});
	}

	/**
	 * 无法 await 的落盘点（同步 sink 回调 / 构造器）：排队写入，失败只记录不抛。
	 * 顺序仍由同一文件的写链保证。
	 */
	queueWrite(cwd: string, conv: UniversalConversation): void {
		void this.saveConversation(cwd, conv).catch((error) => {
			console.error("[universal] 会话落盘失败：", error);
		});
	}

	/** 将快照原子写入磁盘并刷新文件缓存，供 enqueueWrite 与 updateConversation 复用 */
	protected async persistSnapshot(file: string, snapshot: UniversalConversation): Promise<void> {
		await writeJsonAtomic(file, snapshot);
		try {
			const st = await stat(file);
			this.cachePut(file, { mtimeMs: st.mtimeMs, ino: st.ino, size: st.size, conv: snapshot });
			this.invalidateGlobalDriverSessionIdsCache();
		} catch {
			this.cacheDelete(file);
			this.invalidateGlobalDriverSessionIdsCache();
		}
	}

	private enqueueWrite(file: string, data: UniversalConversation): Promise<void> {
		// 入队瞬间冻结 messages 浅拷贝并外置大图，避免 base64 重复落盘撑爆会话 JSON；同时剥离仅内存态字段
		const clean = withoutExternalWorking(data);
		const snapshot: UniversalConversation = { ...clean, messages: externalizeUiMessageImages(clean.messages) };
		this.cacheDelete(file);
		this.invalidateGlobalDriverSessionIdsCache();
		const previous = this.writeChains.get(file) ?? Promise.resolve();
		// 前一笔失败不阻断后一笔：一次 EPERM 不能让这份会话从此再也写不进去。
		const next = previous
			.catch(() => {})
			.then(async () => {
				await this.persistSnapshot(file, snapshot);
			})
			.catch((err) => {
				this.cacheDelete(file);
				this.invalidateGlobalDriverSessionIdsCache();
				storeLog.error("store.conversation.write_failed", {
					file,
					convId: snapshot.id,
					messageCount: snapshot.messages.length,
					error: err instanceof Error ? err.message : String(err),
				});
				throw err;
			});
		const tail = next.catch(() => {});
		this.writeChains.set(file, tail);
		void tail.then(() => {
			if (this.writeChains.get(file) === tail) this.writeChains.delete(file);
		});
		return next;
	}

	/** 等这个文件上还没落盘的写入（删除前必用：旧快照不许把删掉的会话写回来）。 */
	private async flushWrites(file: string): Promise<void> {
		for (let tail = this.writeChains.get(file); tail; tail = this.writeChains.get(file)) await tail;
	}

	/** 等所有排队写入与 legacy 迁移落盘（关停 / 需要「已持久化」这个事实的测试用）。 */
	async flush(): Promise<void> {
		while (
			this.writeChains.size > 0 ||
			this.legacyImportInflight.size > 0 ||
			this.legacyMigrationTasks.size > 0 ||
			this.sharedCache.deletedAgyWriteChains.size > 0
		) {
			await Promise.all([
				...this.writeChains.values(),
				...this.legacyImportInflight.values(),
				...this.legacyMigrationTasks,
				...this.sharedCache.deletedAgyWriteChains.values(),
			]);
		}
		await writeSummaryIndexNow(this.sharedCache);
	}

	private pendingLegacyForHash(hash: string): Map<string, UniversalConversation> {
		let pending = this.pendingLegacyImports.get(hash);
		if (!pending) this.pendingLegacyImports.set(hash, (pending = new Map()));
		return pending;
	}

	private clearPendingLegacyImport(hash: string, convId: string, conv?: UniversalConversation): void {
		const pending = this.pendingLegacyImports.get(hash);
		if (!pending) return;
		// 传入 conv 时只在仍是同一份待迁移对象时移除，避免误删后来写入的新版本
		if (conv && pending.get(convId) !== conv) return;
		pending.delete(convId);
		if (pending.size === 0) this.pendingLegacyImports.delete(hash);
	}

	private trackLegacyMigration(task: Promise<void>): void {
		this.legacyMigrationTasks.add(task);
		void task.then(() => this.legacyMigrationTasks.delete(task));
	}

	private async flushLegacyMigrations(): Promise<void> {
		while (this.legacyImportInflight.size > 0 || this.legacyMigrationTasks.size > 0) {
			await Promise.all([...this.legacyImportInflight.values(), ...this.legacyMigrationTasks]);
		}
	}

	private scheduleLegacyConversation(
		cwd: string,
		hash: string,
		sourcePath: string,
		conv: UniversalConversation,
		destExists: boolean,
		marker: string,
		markerExists: boolean,
	): void {
		if (!conv.engine) {
			if (legacyImportedMarkers.has(marker) || markerExists) return;
			const imported: UniversalConversation = {
				...withoutExternalWorking(conv),
				cwd: conv.cwd || cwd,
				engine: conv.engine || this.engine,
				driverSessionId: undefined,
			};
			if (!destExists) {
				this.pendingLegacyForHash(hash).set(imported.id, imported);
				// 先占位防止同 tick 新建 store 重复导入，写失败时回滚以便后续重试
				legacyImportedMarkers.add(marker);
				const task = this.saveConversation(cwd, imported)
					.then(async () => {
						this.clearPendingLegacyImport(hash, imported.id, imported);
						// marker 仅作存在性标记，写入失败不影响主数据，下次仍可幂等补写
						await writeJsonAtomic(marker, { imported: true }).catch((error) => {
							legacyImportedMarkers.delete(marker);
							console.error("[universal] legacy 导入标记落盘失败：", marker, error);
						});
					})
					.catch((error) => {
						// 写盘失败时保留旧源与内存待迁移项，下次启动可幂等重试
						legacyImportedMarkers.delete(marker);
						console.error("[universal] legacy 会话迁移失败，保留旧源文件：", sourcePath, error);
					});
				this.trackLegacyMigration(task);
			} else {
				legacyImportedMarkers.add(marker);
				void writeJsonAtomic(marker, { imported: true }).catch((error) => {
					console.error("[universal] legacy 导入标记落盘失败：", marker, error);
				});
			}
			return;
		}
		const normalized: UniversalConversation = {
			...withoutExternalWorking(conv),
			cwd: conv.cwd || cwd,
			engine: conv.engine || this.engine,
		};
		if (!destExists) {
			this.pendingLegacyForHash(hash).set(normalized.id, normalized);
			const task = this.saveConversation(cwd, normalized)
				.then(async () => {
					this.clearPendingLegacyImport(hash, normalized.id, normalized);
					// 异步写入成功后才删旧源：旧源是真值，删早了崩溃即丢会话
					await unlink(sourcePath).catch((error) => {
						const code = (error as NodeJS.ErrnoException).code;
						if (code !== "ENOENT") {
							console.error("[universal] legacy 旧源文件清理失败：", sourcePath, error);
						}
					});
				})
				.catch((error) => {
					console.error("[universal] legacy 会话迁移失败，保留旧源文件：", sourcePath, error);
				});
			this.trackLegacyMigration(task);
		} else {
			// 目标已存在，旧源是重复数据，异步清理不阻塞事件循环
			const cleanup = unlink(sourcePath).catch((error) => {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ENOENT") {
					storeLog.warn("store.legacy.duplicate_cleanup_failed", {
						file: sourcePath,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			});
			this.trackLegacyMigration(cleanup);
		}
	}

	/** 异步版遗留会话迁移：供 *Async 热路径调用，全程使用 fs/promises 不阻塞事件循环 */
	private async importLegacyAsync(cwd: string): Promise<UniversalConversation[]> {
		const hash = this.cwdHash(cwd);
		if (!this.legacyCheckedHashes.has(hash)) {
			let inflight = this.legacyImportInflight.get(hash);
			if (!inflight) {
				inflight = (async () => {
					const legacyDir = join(this.baseDir, "..", hash);
					let files: string[];
					try {
						files = await readdir(legacyDir);
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						if (code === "ENOENT") {
							this.legacyCheckedHashes.add(hash);
						} else {
							storeLog.warn("store.legacy.readdir_failed", {
								dir: legacyDir,
								error: error instanceof Error ? error.message : String(error),
							});
						}
						return;
					}
					for (const file of files) {
						if (!file.endsWith(".json")) continue;
						const sourcePath = join(legacyDir, file);
						try {
							const conv = JSON.parse(await readFile(sourcePath, "utf-8")) as UniversalConversation;
							if ((conv.engine && conv.engine !== this.engine) || !conv.id || !Array.isArray(conv.messages)) continue;
							const dest = this.convPathNoCreate(cwd, conv.id);
							const marker = `${dest}.legacy-imported`;
							const destExists = await access(dest)
								.then(() => true)
								.catch(() => false);
							const markerExists = !conv.engine
								? await access(marker)
										.then(() => true)
										.catch(() => false)
								: false;
							this.scheduleLegacyConversation(cwd, hash, sourcePath, conv, destExists, marker, markerExists);
						} catch (error) {
							storeLog.warn("store.legacy.parse_failed", {
								file: sourcePath,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
					this.legacyCheckedHashes.add(hash);
				})().finally(() => {
					this.legacyImportInflight.delete(hash);
				});
				this.legacyImportInflight.set(hash, inflight);
			}
			await inflight;
		}
		const pending = this.pendingLegacyImports.get(hash);
		return pending ? [...pending.values()] : [];
	}

	/**
	 * 遗留会话迁移：同步扫描旧目录并返回待迁移会话（本次读取立即可见），
	 * 落盘交给既有异步写链（saveConversation），成功后才删除旧源文件，避免丢真值。
	 */
	private importLegacy(cwd: string): UniversalConversation[] {
		const hash = this.cwdHash(cwd);
		if (!this.legacyCheckedHashes.has(hash)) {
			this.legacyCheckedHashes.add(hash);
			const legacyDir = join(this.baseDir, "..", hash);
			if (existsSync(legacyDir)) {
				for (const file of readdirSync(legacyDir)) {
					if (!file.endsWith(".json")) continue;
					const sourcePath = join(legacyDir, file);
					try {
						const conv = JSON.parse(readFileSync(sourcePath, "utf-8")) as UniversalConversation;
						if ((conv.engine && conv.engine !== this.engine) || !conv.id || !Array.isArray(conv.messages)) continue;
						const dest = this.convPath(cwd, conv.id);
						const marker = `${dest}.legacy-imported`;
						this.scheduleLegacyConversation(
							cwd,
							hash,
							sourcePath,
							conv,
							existsSync(dest),
							marker,
							!conv.engine && existsSync(marker),
						);
					} catch (error) {
						storeLog.warn("store.legacy.parse_failed", {
							file: sourcePath,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
		}
		const pending = this.pendingLegacyImports.get(hash);
		return pending ? [...pending.values()] : [];
	}

	private deletedAgyPath(cwd: string): string {
		return join(this.cwdDir(cwd), ".agy-deleted.list");
	}

	/** 内存 Set 为真值，同时合并磁盘既有记录（可能来自其他进程/引擎实例）。 */
	private deletedAgySet(cwd: string): Set<string> {
		const p = this.deletedAgyPath(cwd);
		let ids = this.sharedCache.deletedAgyIds.get(p);
		if (!ids) {
			ids = new Set();
			this.sharedCache.deletedAgyIds.set(p, ids);
		}
		if (existsSync(p)) {
			try {
				const arr = JSON.parse(readFileSync(p, "utf-8")) as unknown;
				if (Array.isArray(arr)) {
					for (const x of arr) if (typeof x === "string") ids.add(x);
				}
			} catch (error) {
				// 磁盘记录损坏时以内存集合为准，后续写入会覆盖修复
				storeLog.warn("store.deleted_agy_list.read_failed", {
					file: p,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return ids;
	}

	getDeletedAgyIds(cwd: string): Set<string> {
		return new Set(this.deletedAgySet(cwd));
	}

	async markAgyDeleted(cwd: string, convId: string): Promise<void> {
		const ids = this.deletedAgySet(cwd);
		if (ids.has(convId)) return;
		ids.add(convId);
		this.invalidateGlobalDriverSessionIdsCache();
		const p = this.deletedAgyPath(cwd);
		// 同一文件串行落盘：内存立即生效，紧随其后的同步读盘可见，连续删除不会互相覆盖；
		// 写盘失败时回滚本次新增 id 并向上抛错，避免重启后已删 agy 会话复活。
		const previous = this.sharedCache.deletedAgyWriteChains.get(p) ?? Promise.resolve();
		const run = previous
			.catch(() => {})
			.then(async () => {
				try {
					await writeJsonAtomic(p, [...ids]);
				} catch (error) {
					ids.delete(convId);
					console.error("[universal] 已删除 agy 会话列表落盘失败，已回滚内存记录：", error);
					throw error;
				}
			});
		const tail = run.catch(() => {});
		this.sharedCache.deletedAgyWriteChains.set(p, tail);
		void tail.then(() => {
			if (this.sharedCache.deletedAgyWriteChains.get(p) === tail) this.sharedCache.deletedAgyWriteChains.delete(p);
		});
		try {
			await run;
		} finally {
			this.invalidateGlobalDriverSessionIdsCache();
		}
	}

	async deleteConversation(cwd: string, convId: string): Promise<void> {
		await this.importLegacyAsync(cwd);
		this.clearPendingLegacyImport(this.cwdHash(cwd), convId);
		const p = this.convPath(cwd, convId);
		await this.flushLegacyMigrations();
		// 将删除挂入同文件的串行写链，与并发 saveConversation/queueWrite 全序化，消除 flushWrites 与 unlink 之间的竞态
		const previous = this.writeChains.get(p) ?? Promise.resolve();
		const run = previous
			.catch(() => {})
			.then(async () => {
				this.cacheDelete(p);
				this.invalidateGlobalDriverSessionIdsCache();
				try {
					await unlink(p);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "ENOENT") {
						console.error("[universal] 删除会话文件失败：", p, error);
						throw error;
					}
				} finally {
					this.cacheDelete(p);
					this.invalidateGlobalDriverSessionIdsCache();
				}
			});
		const tail = run.catch(() => {});
		this.writeChains.set(p, tail);
		void tail.then(() => {
			if (this.writeChains.get(p) === tail) this.writeChains.delete(p);
		});
		await run;
		if (String(convId).startsWith("agy-")) {
			// 记录已删除的 agy-* 会话，防止 syncAgyCliSessions 下次拉列表时从全局 db 重新导入
			await this.markAgyDeleted(cwd, String(convId));
		}
	}

	/**
	 * 在同文件串行写链上原子执行「异步读取最新快照 → 原地修改 → 原子写回并更新缓存」，
	 * 消除 flushWrites 后单独 await 读取再写入之间的丢更新窗口。
	 */
	private updateConversation(
		cwd: string,
		convId: string,
		mutator: (conv: UniversalConversation) => void,
	): Promise<void> {
		const file = this.convPath(cwd, convId);
		const previous = this.writeChains.get(file) ?? Promise.resolve();
		const next = previous
			.catch(() => {})
			.then(async () => {
				const conv = await this.loadConversationAsync(cwd, convId);
				if (!conv) return;
				const updated: UniversalConversation = {
					...withoutExternalWorking(conv),
					cwd: conv.cwd || cwd,
					engine: conv.engine || this.engine,
					messages: conv.messages.slice(),
				};
				mutator(updated);
				this.cacheDelete(file);
				this.invalidateGlobalDriverSessionIdsCache();
				await this.persistSnapshot(file, updated);
			})
			.catch((err) => {
				this.cacheDelete(file);
				this.invalidateGlobalDriverSessionIdsCache();
				storeLog.error("store.conversation.update_failed", {
					file,
					convId,
					error: err instanceof Error ? err.message : String(err),
				});
				throw err;
			});
		const tail = next.catch(() => {});
		this.writeChains.set(file, tail);
		void tail.then(() => {
			if (this.writeChains.get(file) === tail) this.writeChains.delete(file);
		});
		return next;
	}

	async renameConversation(cwd: string, convId: string, title: string): Promise<void> {
		await this.updateConversation(cwd, convId, (conv) => {
			conv.title = title;
			conv.titleManual = true;
			conv.updatedAt = Date.now();
		});
	}

	async pinConversation(cwd: string, convId: string, pinned: boolean): Promise<void> {
		await this.updateConversation(cwd, convId, (conv) => {
			conv.pinned = pinned;
			conv.updatedAt = Date.now();
		});
	}
}
