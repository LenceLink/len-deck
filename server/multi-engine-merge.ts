/**
 * 多引擎聚合归并纯函数模块：
 * 只做确定性计算，零副作用、不修改入参，也不依赖任何具体引擎名称；
 * 引擎差异策略全部由调用方通过参数或回调注入。
 */
import { createHash, type Hash } from "node:crypto";
import { buildRemovedProjectKeys, mergeProjectLists, normalizePathKey } from "./domains/project-registry.js";
import { normalizeSessionKey } from "./domains/session-identity.js";
import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	ProjectSummary,
	SessionSearchResult,
	SessionSummary,
} from "./protocol.js";

/** 单个引擎上报的会话快照（对话列表 + 活跃对话 + 他端运行态）。 */
export interface StoredConversations {
	conversations: ConversationSummary[];
	activeId: string;
	elsewhere?: ElsewhereRunning[];
}

/** 多引擎对话归并的输入参数。 */
export interface MergeConversationsInput {
	/** 当前活动引擎，其条目在同 ID 去重时优先保留 */
	activeEngine: EngineId;
	/** 全部需要聚合的引擎列表（允许重复或缺少 activeEngine，内部会去重补齐） */
	allEngines: readonly EngineId[];
	/** 各引擎已存储的会话快照 */
	conversationsByEngine: ReadonlyMap<EngineId, StoredConversations>;
	/** 其他客户端正在运行的会话快照（可选） */
	peerRunning?: readonly ConversationSummary[];
	/** 是否跳过来自某个引擎的对端运行条目（由调用方注入策略） */
	shouldSkipPeerEngine?: (engine: EngineId) => boolean;
}

/** 多引擎对话归并结果。 */
export interface MergeConversationsResult {
	/** 合并、去重、排序后的对话列表 */
	conversations: ConversationSummary[];
	/** 合并后的他端运行条目 */
	elsewhere: ElsewhereRunning[];
	/** 归并过程中发现的会话归属，供调用方同步路由表（纯函数本身不产生副作用） */
	discoveredConvOwners: Array<{ id: string; engine: EngineId }>;
}

/** 判断对话是否处于活跃态（流式运行 / 待确认 / 等待提问）。 */
function isLiveConv(c: ConversationSummary): boolean {
	return Boolean(c.isStreaming || c.completionPending || c.hasQuestion);
}

/**
 * 合并多引擎对话列表：
 * - 活动引擎优先，同 ID 去重，但后台引擎的活跃态条目可替换既有空闲条目；
 * - 汇总 elsewhere 并记录其会话归属；
 * - 合入他端运行快照：命中本地空闲条目时生成新对象翻为运行态，未覆盖的追加并记录归属；
 * - 最终按置顶优先、修改时间降序排序。
 */
export function mergeConversationsList(input: MergeConversationsInput): MergeConversationsResult {
	const { activeEngine, allEngines, conversationsByEngine, peerRunning, shouldSkipPeerEngine } = input;
	const merged: ConversationSummary[] = [];
	const seenIndexById = new Map<string, number>();
	const elsewhere: ElsewhereRunning[] = [];
	const discoveredConvOwners: Array<{ id: string; engine: EngineId }> = [];

	// 活动引擎排最前，其余引擎去重后保持原顺序（兼容 allEngines 缺失或重复 activeEngine）
	const orderedEngines: EngineId[] = [];
	const seenEngines = new Set<EngineId>();
	for (const engine of [activeEngine, ...allEngines]) {
		if (seenEngines.has(engine)) continue;
		seenEngines.add(engine);
		orderedEngines.push(engine);
	}

	for (const engine of orderedEngines) {
		const stored = conversationsByEngine.get(engine);
		if (!stored) continue;
		for (const c of stored.conversations) {
			if (c.id && seenIndexById.has(c.id)) {
				const prevIdx = seenIndexById.get(c.id)!;
				// 同 ID 条目：优先保留先遇到的（活动引擎优先），但活跃态条目可替换既有空闲条目（保持原槽位）
				if (isLiveConv(c) && !isLiveConv(merged[prevIdx]!)) {
					merged[prevIdx] = c;
				}
				continue;
			}
			if (c.id) seenIndexById.set(c.id, merged.length);
			merged.push(c);
		}
		if (stored.elsewhere) {
			for (const item of stored.elsewhere) {
				const itemEngine = item.engine ?? engine;
				if (item.convId) discoveredConvOwners.push({ id: item.convId, engine: itemEngine });
				elsewhere.push({ ...item, engine: itemEngine });
			}
		}
	}

	// 其他客户端正在流式运行的会话：跨端补齐运行态标记（不与本地条目或 elsewhere 重复）
	if (peerRunning) {
		const covered = new Set<string>();
		// 本端已有会话的位置索引（id / sessionId / 会话文件三种面孔），用于把对端运行态翻到空闲条目上
		const localIndexById = new Map<string, number>();
		const localIndexByFile = new Map<string, number>();
		merged.forEach((c, idx) => {
			if (c.id) {
				covered.add(`id:${c.id}`);
				localIndexById.set(`id:${c.id}`, idx);
			}
			if (c.sessionId) {
				covered.add(`id:${c.sessionId}`);
				localIndexById.set(`id:${c.sessionId}`, idx);
			}
			const fileKey = normalizePathKey(c.sessionFile ?? "");
			if (fileKey) {
				covered.add(`file:${fileKey}`);
				localIndexByFile.set(`file:${fileKey}`, idx);
			}
		});
		for (const item of elsewhere) {
			const fileKey = normalizePathKey(item.sessionFile ?? "");
			if (fileKey) covered.add(`file:${fileKey}`);
			if (item.convId) covered.add(`id:${item.convId}`);
		}
		for (const peer of peerRunning) {
			if (!peer.engine) continue;
			if (shouldSkipPeerEngine?.(peer.engine)) continue;
			const fileKey = normalizePathKey(peer.sessionFile ?? "");
			const localIdx =
				localIndexById.get(`id:${peer.id}`) ??
				(peer.sessionId ? localIndexById.get(`id:${peer.sessionId}`) : undefined) ??
				(fileKey ? localIndexByFile.get(`file:${fileKey}`) : undefined);
			if (localIdx !== undefined) {
				// 本端已打开但空闲的同一条会话：生成新对象就地翻为运行态并同步 rowKind="open"，
				// 避免 rowKind 残留 "history" 导致左栏项目头运行计数为 0 而历史行仍显示转圈。
				const local = merged[localIdx]!;
				if (local.isStreaming !== true || local.rowKind !== "open") {
					merged[localIdx] = { ...local, isStreaming: true, rowKind: "open" };
				}
				continue;
			}
			if (covered.has(`id:${peer.id}`)) continue;
			if (peer.sessionId && covered.has(`id:${peer.sessionId}`)) continue;
			if (fileKey && covered.has(`file:${fileKey}`)) continue;
			covered.add(`id:${peer.id}`);
			if (peer.sessionId) covered.add(`id:${peer.sessionId}`);
			if (fileKey) covered.add(`file:${fileKey}`);
			merged.push(peer);
			discoveredConvOwners.push({ id: peer.id, engine: peer.engine });
		}
	}

	merged.sort((a, b) => {
		if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
		return (b.modified ?? 0) - (a.modified ?? 0);
	});

	return { conversations: merged, elsewhere, discoveredConvOwners };
}

/**
 * 合并多引擎项目列表：
 * 复用项目注册域的单源实现，按归一化路径去重、取最大 lastUsed、保留 sandbox、过滤墓碑。
 */
export function mergeProjectsList(
	projectsByEngine: ReadonlyMap<EngineId, readonly ProjectSummary[]>,
	removedProjects?: readonly string[],
): ProjectSummary[] {
	const removedKeys = removedProjects ? buildRemovedProjectKeys(removedProjects) : undefined;
	return mergeProjectLists(projectsByEngine.values(), { removedKeys });
}

/**
 * 归一化可见历史会话列表：
 * - 未注入映射回调或没有任何条目发生引擎重标时，保持原顺序透传浅拷贝；
 * - 存在引擎重标时，记录受影响的目标引擎集合，优先保留原生目标引擎条目，其次被重标条目，其余在后；
 * - 对最终引擎属于目标集合的条目按会话身份去重，重标条目产出新对象；
 * - 最终按置顶优先、修改时间降序排序。
 */
export function mergeVisibleSessions(
	sessions: readonly SessionSummary[],
	mapEngine?: (engine: EngineId) => EngineId,
): SessionSummary[] {
	if (!mapEngine) return sessions.slice();

	const items = sessions.map((session, index) => {
		const mappedEngine = session.engine ? mapEngine(session.engine) : session.engine;
		return {
			session,
			index,
			originalEngine: session.engine,
			mappedEngine,
			retargeted: mappedEngine !== session.engine,
		};
	});
	// 没有任何条目发生重标：不打乱原顺序，直接浅拷贝透传
	if (!items.some((item) => item.retargeted)) return sessions.slice();

	// 受本次委托影响的目标引擎集合（所有被重标条目的最终引擎）
	const delegatedTargets = new Set<EngineId>();
	for (const item of items) {
		if (item.retargeted && item.mappedEngine) delegatedTargets.add(item.mappedEngine);
	}

	// 排序优先级：原生目标引擎条目(0) < 被重标条目(1) < 其余条目(2)，同级保持原顺序
	const scoreOf = (item: (typeof items)[number]): number => {
		if (item.originalEngine && delegatedTargets.has(item.originalEngine) && !item.retargeted) return 0;
		if (item.retargeted) return 1;
		return 2;
	};
	const ordered = [...items].sort((a, b) => {
		const diff = scoreOf(a) - scoreOf(b);
		return diff !== 0 ? diff : a.index - b.index;
	});

	const out: SessionSummary[] = [];
	const seenKeys = new Set<string>();
	for (const item of ordered) {
		const effEngine = item.mappedEngine;
		if (effEngine && delegatedTargets.has(effEngine)) {
			const key = `${effEngine}:${normalizeSessionKey(item.session.sessionId || item.session.path) || item.session.path}`;
			if (seenKeys.has(key)) continue;
			seenKeys.add(key);
		}
		out.push(item.retargeted ? { ...item.session, engine: item.mappedEngine } : item.session);
	}

	out.sort((a, b) => {
		if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
		return (b.modified ?? 0) - (a.modified ?? 0);
	});
	return out;
}

/**
 * 合并会话搜索结果：
 * - 去重键只认会话身份（不带引擎前缀），跨存储组避免同一会话重复出现；
 * - 活动引擎副本优先，若其无锚点则沿用已收集到的锚点；
 * - 非活动引擎副本仅在已有副本无锚点时补齐锚点，不改归属；
 * - 最终按修改时间降序返回。
 */
export function mergeSearchResults(
	liveResults: readonly SessionSearchResult[],
	indexedResults: readonly SessionSearchResult[],
	activeEngine: EngineId,
): SessionSearchResult[] {
	const deduped = new Map<string, SessionSearchResult>();
	const pushResult = (item: SessionSearchResult): void => {
		const eng = item.engine ?? activeEngine;
		const key = normalizeSessionKey(item.sessionId || item.path) || item.path;
		const prev = deduped.get(key);
		if (!prev) {
			deduped.set(key, { ...item, engine: eng });
			return;
		}
		const prevEng = prev.engine ?? activeEngine;
		const prevRich = (prev.anchors?.length ?? 0) > 0;
		const itemRich = (item.anchors?.length ?? 0) > 0;
		if (eng === activeEngine && prevEng !== activeEngine) {
			// 活动引擎副本优先，但命中锚点不能丢：活动引擎那份没有时沿用已收集到的锚点
			deduped.set(key, { ...item, engine: eng, anchors: itemRich ? item.anchors : prev.anchors });
			return;
		}
		// 非活动引擎副本只在已有副本无锚点时补上锚点，不改归属
		if (!prevRich && itemRich) deduped.set(key, { ...prev, anchors: item.anchors });
	};
	for (const r of liveResults) pushResult(r);
	for (const r of indexedResults) pushResult(r);
	return Array.from(deduped.values()).sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
}

function updateDigestHash(hash: Hash, value: unknown): void {
	if (value === null) {
		hash.update("n;");
		return;
	}
	const t = typeof value;
	if (t === "undefined") {
		hash.update("u;");
		return;
	}
	if (t === "string") {
		hash.update(`s:${(value as string).length}:`);
		hash.update(value as string);
		hash.update(";");
		return;
	}
	if (t === "number" || t === "boolean" || t === "bigint") {
		hash.update(`${t[0]}:${String(value)};`);
		return;
	}
	if (Array.isArray(value)) {
		hash.update(`a:${value.length}[`);
		for (let i = 0; i < value.length; i++) updateDigestHash(hash, value[i]);
		hash.update("]");
		return;
	}
	if (t === "object") {
		hash.update("o{");
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (v === undefined) continue;
			hash.update(`k:${k.length}:${k}=`);
			updateDigestHash(hash, v);
		}
		hash.update("}");
	}
}

/**
 * 计算归并列表的结构化内容摘要（流式 sha1，避免全量 JSON.stringify 大字符串分配）。
 * 跳过对象上值为 undefined 的属性，与 JSON.stringify 的等价判重语义保持一致。
 */
export function computeStructuredDigest(value: unknown): string {
	const hash = createHash("sha1");
	updateDigestHash(hash, value);
	return hash.digest("hex");
}
