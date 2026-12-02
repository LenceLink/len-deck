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

interface BiliSamplesCacheEntry {
	samples: BiliCacheSample[];
	fetchedAt: number;
	cooldownUntil: number;
	inFlight?: Promise<void>;
}

const BILI_SAMPLES_TTL_MS = 800;
const BILI_SAMPLES_ERR_COOLDOWN_MS = 5000;
const BILI_UNREACHABLE_COOLDOWN_MS = 60_000;
const biliSamplesCache = new Map<string, BiliSamplesCacheEntry>();
let biliUnreachableUntil = 0;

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

/** 异步预取指定会话在 bili 中的全量上游缓存样本（短超时、失败静默降级，不阻塞主流程） */
export function prefetchBiliCacheSamples(convId: string, force = false): Promise<void> {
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
	const url = `${getBiliAdminBaseUrl()}/__bili/cache-samples?session=${encodeURIComponent(convId)}`;
	// 大会话收尾阶段主线程可能短暂同步阻塞，超时放宽到 3000ms 避免误杀本机回环请求
	const task = fetch(url, { signal: AbortSignal.timeout(3000) })
		.then(async (resp) => {
			biliUnreachableUntil = 0;
			if (!resp.ok) {
				entry.cooldownUntil = Date.now() + BILI_SAMPLES_ERR_COOLDOWN_MS;
				return;
			}
			const data = (await resp.json()) as { samples?: unknown };
			if (Array.isArray(data?.samples)) {
				entry.samples = data.samples.filter(
					(s): s is BiliCacheSample =>
						Boolean(s && typeof s === "object" && typeof (s as BiliCacheSample).input === "number"),
				);
			}
			entry.fetchedAt = Date.now();
			entry.cooldownUntil = 0;
		})
		.catch(() => {
			const failedAt = Date.now();
			entry.cooldownUntil = failedAt + BILI_SAMPLES_ERR_COOLDOWN_MS;
			biliUnreachableUntil = failedAt + BILI_UNREACHABLE_COOLDOWN_MS;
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
