export interface BiliTurnStepUsage {
	label: string;
	source?: "bili";
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

export interface BiliCacheSample {
	seq: number;
	at: number;
	input: number;
	cached: number;
	output: number;
	unk?: boolean;
	captureId?: string;
	captureRound?: number;
	acpTools?: string[];
	realTools?: string[];
}

/** 用于反查真实 bili 会话 id 的单步 token 签名（与 mergeBiliInternalSteps 的匹配口径一致） */
export interface BiliSampleProbeStep {
	totalInput: number;
	cacheReadTokens: number;
	tsMs: number | null;
}

/** 反查探针：steps 为待匹配步骤签名，sinceMs 为最近活跃时间下界（通常取本轮 user 时间或最新 assistant 时间） */
export interface BiliSampleProbe {
	steps: BiliSampleProbeStep[];
	sinceMs: number | null;
}

interface BiliSamplesCacheEntry {
	samples: BiliCacheSample[];
	fetchedAt: number;
	cooldownUntil: number;
	inFlight?: Promise<void>;
}

interface BiliStatsSession {
	id?: string;
	lastSeen?: string;
	requests?: number;
}

type BiliSamplesFetchResult =
	| { status: "ok"; samples: BiliCacheSample[] }
	| { status: "not-found" }
	| { status: "error" }
	| { status: "unreachable" };

const BILI_SAMPLES_TTL_MS = 800;
const BILI_SAMPLES_ERR_COOLDOWN_MS = 5000;
const BILI_UNREACHABLE_COOLDOWN_MS = 60_000;
// 反查未命中时只做短冷却，等待 bili 样本落盘后重试
const BILI_PROBE_RETRY_COOLDOWN_MS = 1000;
const BILI_STATS_TTL_MS = 2000;
const BILI_STATS_ERR_COOLDOWN_MS = 5000;
const BILI_PROBE_MAX_CANDIDATES = 12;
const BILI_PROBE_LOOKBACK_MS = 5 * 60_000;
const BILI_PROBE_FUTURE_MS = 60_000;
const BILI_PROBE_TIME_TOLERANCE_MS = 120_000;
const biliSamplesCache = new Map<string, BiliSamplesCacheEntry>();
// driverSessionId / convId → 实际承载请求的 bili 会话 id（如 agy-quick 经 magpie 转发后为内容指纹 magpie-*）
const biliSessionAlias = new Map<string, string>();
let biliUnreachableUntil = 0;
let biliStatsCache: { sessions: BiliStatsSession[]; fetchedAt: number } | null = null;
let biliStatsInFlight: Promise<BiliStatsSession[] | null> | null = null;
let biliStatsCooldownUntil = 0;

/** 解析本机 bili 管理接口基址：优先显式 PI_BILI_URL，其次复用当前活跃 bili 代理端口，最后兜底 18788 */
export function getBiliAdminBaseUrl(): string {
	const envUrl = process.env.PI_BILI_URL?.trim();
	if (envUrl) return envUrl.replace(/\/+$/, "");
	const activePort = (globalThis as { __piBiliActivePort?: number }).__piBiliActivePort ?? 0;
	if (activePort > 0) return `http://127.0.0.1:${activePort}`;
	return "http://127.0.0.1:18788";
}

/** 判断是否已为指定会话建立过 bili 样本缓存条目 */
export function hasCachedBiliSamples(convId: string): boolean {
	return biliSamplesCache.has(convId);
}

/** 读取本地内存缓存中的 bili 样本列表（未命中返回空数组） */
export function getCachedBiliSamples(convId: string): BiliCacheSample[] {
	return biliSamplesCache.get(convId)?.samples ?? [];
}

/** 请求单个 bili 会话的缓存样本，区分 404 会话不存在与网络不可达 */
async function fetchBiliSamplesForSession(sessionId: string): Promise<BiliSamplesFetchResult> {
	const url = `${getBiliAdminBaseUrl()}/__bili/cache-samples?session=${encodeURIComponent(sessionId)}`;
	// 大会话收尾阶段主线程可能短暂同步阻塞，超时放宽到 3000ms 避免误杀本机回环请求
	let resp: Response;
	try {
		resp = await fetch(url, { signal: AbortSignal.timeout(3000) });
	} catch {
		return { status: "unreachable" };
	}
	if (resp.status === 404) return { status: "not-found" };
	if (!resp.ok) return { status: "error" };
	let data: { samples?: unknown };
	try {
		data = (await resp.json()) as { samples?: unknown };
	} catch {
		return { status: "error" };
	}
	const samples = Array.isArray(data?.samples)
		? data.samples.filter((s): s is BiliCacheSample =>
				Boolean(s && typeof s === "object" && typeof (s as BiliCacheSample).input === "number"),
			)
		: [];
	return { status: "ok", samples };
}

/** 拉取 bili 会话概览列表（带 2s 内存缓存与失败冷却，避免反查时反复扫描） */
async function fetchBiliStatsSessions(force = false): Promise<BiliStatsSession[] | null> {
	const now = Date.now();
	if (!force && biliStatsCache && now - biliStatsCache.fetchedAt < BILI_STATS_TTL_MS) {
		return biliStatsCache.sessions;
	}
	if (!force && now < biliStatsCooldownUntil) return biliStatsCache?.sessions ?? null;
	if (biliStatsInFlight) return biliStatsInFlight;
	const task = (async (): Promise<BiliStatsSession[] | null> => {
		try {
			const resp = await fetch(`${getBiliAdminBaseUrl()}/__bili/stats`, {
				signal: AbortSignal.timeout(3000),
			});
			if (!resp.ok) {
				biliStatsCooldownUntil = Date.now() + BILI_STATS_ERR_COOLDOWN_MS;
				return null;
			}
			const data = (await resp.json()) as { sessions?: unknown };
			const sessions = Array.isArray(data?.sessions)
				? data.sessions.filter((s): s is BiliStatsSession =>
						Boolean(s && typeof s === "object" && typeof (s as BiliStatsSession).id === "string"),
					)
				: [];
			biliStatsCache = { sessions, fetchedAt: Date.now() };
			biliStatsCooldownUntil = 0;
			return sessions;
		} catch {
			biliStatsCooldownUntil = Date.now() + BILI_STATS_ERR_COOLDOWN_MS;
			return null;
		}
	})().finally(() => {
		if (biliStatsInFlight === task) biliStatsInFlight = null;
	});
	biliStatsInFlight = task;
	return task;
}

/** 统计样本列表能匹配上探针的步骤数（token 签名精确相等 + 时间窗 120s 内） */
export function countProbeMatches(samples: BiliCacheSample[], probe: BiliSampleProbe): number {
	let hits = 0;
	for (const p of probe.steps) {
		if (p.totalInput <= 0) continue;
		const matched = samples.some((s) => {
			if (typeof s.cached !== "number") return false;
			if (s.input !== p.totalInput || s.cached !== p.cacheReadTokens) return false;
			if (p.tsMs !== null && Math.abs(s.at - p.tsMs) > BILI_PROBE_TIME_TOLERANCE_MS) return false;
			return true;
		});
		if (matched) hits++;
	}
	return hits;
}

/**
 * 在 bili 会话列表中按 token 签名反查真实承载会话：
 * agy-quick 经 magpie 转发时，bili 会话 id 为请求内容指纹而非 driverSessionId，需通过样本特征找回。
 * 命中数最多者胜，并列取 lastSeen 最近；无命中返回 null。
 */
async function resolveBiliSessionByProbe(
	probe: BiliSampleProbe,
): Promise<{ sessionId: string; samples: BiliCacheSample[] } | null> {
	if (!probe || probe.steps.length === 0) return null;
	const sessions = await fetchBiliStatsSessions();
	if (!sessions || sessions.length === 0) return null;
	const now = Date.now();
	const minLastSeen = probe.sinceMs !== null ? probe.sinceMs - BILI_PROBE_LOOKBACK_MS : now - 24 * 3600_000;
	const maxLastSeen = now + BILI_PROBE_FUTURE_MS;
	const candidates = sessions
		.map((s) => {
			const lastSeenMs = typeof s.lastSeen === "string" ? Date.parse(s.lastSeen) : NaN;
			return {
				id: s.id as string,
				lastSeenMs,
				requests: typeof s.requests === "number" ? s.requests : 0,
			};
		})
		.filter(
			(c) =>
				c.id &&
				c.requests > 0 &&
				Number.isFinite(c.lastSeenMs) &&
				c.lastSeenMs >= minLastSeen &&
				c.lastSeenMs <= maxLastSeen,
		)
		.sort((a, b) => b.lastSeenMs - a.lastSeenMs)
		.slice(0, BILI_PROBE_MAX_CANDIDATES);
	if (candidates.length === 0) return null;
	const results = await Promise.all(
		candidates.map(async (c) => {
			const fetched = await fetchBiliSamplesForSession(c.id);
			if (fetched.status !== "ok") return null;
			const hits = countProbeMatches(fetched.samples, probe);
			return hits > 0 ? { sessionId: c.id, samples: fetched.samples, hits, lastSeenMs: c.lastSeenMs } : null;
		}),
	);
	let best: { sessionId: string; samples: BiliCacheSample[]; hits: number; lastSeenMs: number } | null = null;
	for (const r of results) {
		if (!r) continue;
		if (!best || r.hits > best.hits || (r.hits === best.hits && r.lastSeenMs > best.lastSeenMs)) {
			best = r;
		}
	}
	return best ? { sessionId: best.sessionId, samples: best.samples } : null;
}

/**
 * 异步预取指定会话在 bili 中的全量上游缓存样本（短超时、失败静默降级，不阻塞主流程）。
 * 当直接按 convId 查询返回 404 且提供了 probe 时，通过 /__bili/stats + 样本签名反查真实会话 id 并缓存映射。
 */
export function prefetchBiliCacheSamples(convId: string, force = false, probe?: BiliSampleProbe): Promise<void> {
	if (!convId) return Promise.resolve();
	const now = Date.now();
	if (!force && now < biliUnreachableUntil) return Promise.resolve();
	let entry = biliSamplesCache.get(convId);
	if (!entry) {
		entry = { samples: [], fetchedAt: 0, cooldownUntil: 0 };
		biliSamplesCache.set(convId, entry);
	}
	if (entry.inFlight) return entry.inFlight;
	if (!force && now < entry.cooldownUntil) return Promise.resolve();
	if (!force && now - entry.fetchedAt < BILI_SAMPLES_TTL_MS) return Promise.resolve();
	const alias = biliSessionAlias.get(convId);
	const targetId = alias ?? convId;
	const task = fetchBiliSamplesForSession(targetId)
		.then(async (result) => {
			if (result.status === "ok") {
				biliUnreachableUntil = 0;
				entry.samples = result.samples;
				entry.fetchedAt = Date.now();
				entry.cooldownUntil = 0;
				return;
			}
			if (result.status === "not-found") {
				// 直接按 convId 查询不存在（如经 magpie 转发的 agy-quick 会话），清理失效映射后尝试按样本反查
				if (alias) biliSessionAlias.delete(convId);
				if (probe && probe.steps.length > 0) {
					const resolved = await resolveBiliSessionByProbe(probe);
					if (resolved) {
						biliUnreachableUntil = 0;
						biliSessionAlias.set(convId, resolved.sessionId);
						entry.samples = resolved.samples;
						entry.fetchedAt = Date.now();
						entry.cooldownUntil = 0;
						return;
					}
					entry.cooldownUntil = Date.now() + BILI_PROBE_RETRY_COOLDOWN_MS;
					return;
				}
				entry.cooldownUntil = Date.now() + BILI_SAMPLES_ERR_COOLDOWN_MS;
				return;
			}
			if (result.status === "unreachable") {
				biliUnreachableUntil = Date.now() + BILI_UNREACHABLE_COOLDOWN_MS;
			}
			entry.cooldownUntil = Date.now() + BILI_SAMPLES_ERR_COOLDOWN_MS;
		})
		.finally(() => {
			if (entry.inFlight === task) entry.inFlight = undefined;
		});
	entry.inFlight = task;
	return task;
}

/** 将单次模型请求并发调用的工具名完整拼接为缓存步骤标签 */
export function formatStepToolLabel(toolNames: string[], fallback = "回复"): string {
	const names = toolNames.filter(Boolean);
	return names.length > 0 ? names.join(" + ") : fallback;
}

/** 按时间与精确 token 签名，将 bili 代理内部多轮循环中被覆盖的子请求补回本轮 stepUsages */
export function mergeBiliInternalSteps(
	steps: Array<{ step: BiliTurnStepUsage; totalInput: number; tsMs: number | null }>,
	samples: BiliCacheSample[],
	turnStartMs: number | null,
	usedGroups: Set<string> = new Set<string>(),
): { stepUsages: BiliTurnStepUsage[]; extraInput: number; extraCacheRead: number; extraOutput: number } {
	if (steps.length === 0 || samples.length === 0) {
		return {
			stepUsages: steps.map((x) => x.step),
			extraInput: 0,
			extraCacheRead: 0,
			extraOutput: 0,
		};
	}
	const byCapture = new Map<string, BiliCacheSample[]>();
	for (const s of samples) {
		if (!s.captureId) continue;
		let list = byCapture.get(s.captureId);
		if (!list) {
			list = [];
			byCapture.set(s.captureId, list);
		}
		list.push(s);
	}
	const multiGroups: Array<{ id: string; rounds: BiliCacheSample[]; tail: BiliCacheSample }> = [];
	const singleAcpGroups: Array<{ id: string; tail: BiliCacheSample }> = [];
	for (const [id, list] of byCapture) {
		list.sort((a, b) => (a.captureRound ?? 0) - (b.captureRound ?? 0) || a.seq - b.seq);
		const tail = list[list.length - 1];
		if (turnStartMs !== null && tail.at < turnStartMs - 15_000) continue;
		if (list.length >= 2) {
			multiGroups.push({ id, rounds: list, tail });
		} else if (Array.isArray(tail.acpTools) && tail.acpTools.some(Boolean)) {
			singleAcpGroups.push({ id, tail });
		}
	}
	multiGroups.sort((a, b) => a.tail.at - b.tail.at);
	singleAcpGroups.sort((a, b) => a.tail.at - b.tail.at);

	const appendAcpToolsLabel = (step: BiliTurnStepUsage, acpTools?: string[]): BiliTurnStepUsage => {
		const tools = Array.isArray(acpTools) ? Array.from(new Set(acpTools.filter(Boolean))) : [];
		if (tools.length === 0) return step;
		const existing = new Set(step.label.split(" + "));
		const extra = tools.filter((t) => !existing.has(t));
		if (extra.length === 0) return step;
		return { ...step, label: `${step.label} + ${extra.join(" + ")}` };
	};

	const merged: BiliTurnStepUsage[] = [];
	let extraInput = 0;
	let extraCacheRead = 0;
	let extraOutput = 0;

	for (const item of steps) {
		const matched = multiGroups.find((g) => {
			if (usedGroups.has(g.id)) return false;
			if (g.tail.input !== item.totalInput || g.tail.cached !== item.step.cacheReadTokens) return false;
			if (item.tsMs !== null && Math.abs(g.tail.at - item.tsMs) > 120_000) return false;
			return true;
		});
		if (matched) {
			usedGroups.add(matched.id);
			for (let i = 0; i < matched.rounds.length - 1; i++) {
				const r = matched.rounds[i];
				if (r.input <= 0) continue;
				const cached = Math.max(0, Math.min(r.cached, r.input));
				const nonCachedIn = Math.max(0, r.input - cached);
				const outTok = Math.max(0, r.output || 0);
				const tools = Array.isArray(r.acpTools) ? r.acpTools.filter(Boolean) : [];
				const label = formatStepToolLabel(tools, "内部循环");
				merged.push({
					label,
					source: "bili",
					inputTokens: nonCachedIn,
					outputTokens: outTok,
					cacheReadTokens: cached,
					cacheWriteTokens: 0,
				});
				extraInput += nonCachedIn;
				extraCacheRead += cached;
				extraOutput += outTok;
			}
			merged.push(appendAcpToolsLabel(item.step, matched.tail.acpTools));
			continue;
		}
		const singleMatched = singleAcpGroups.find((g) => {
			if (usedGroups.has(g.id)) return false;
			if (g.tail.input !== item.totalInput || g.tail.cached !== item.step.cacheReadTokens) return false;
			if (item.tsMs !== null && Math.abs(g.tail.at - item.tsMs) > 120_000) return false;
			return true;
		});
		if (singleMatched) {
			usedGroups.add(singleMatched.id);
			merged.push(appendAcpToolsLabel(item.step, singleMatched.tail.acpTools));
		} else {
			merged.push(item.step);
		}
	}
	return { stepUsages: merged, extraInput, extraCacheRead, extraOutput };
}
