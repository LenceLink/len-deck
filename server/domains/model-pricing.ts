import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_PRICING_FILE = path.join(os.homedir(), ".pi", "agent", "model-pricing.json");
const TOKEN_DIVISOR = 1_000_000;

/**
 * 计价配置查盘 TTL：`flushSnapshot` 等热路径每帧都会调用 `loadModelPricingConfig()`，
 * 不能每次都同步 `statSync`；环境变量/路径变化仍会立即失效（不走 TTL）。
 */
const PRICING_RELOAD_TTL_MS = 5_000;
/** 强制重读哨兵：watcher 通知或手动清缓存时写入 mtimeMs，跳过 TTL 直接查盘 */
const FORCE_RELOAD_MTIME = -2;

export interface ModelPriceEntry {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ModelPricingRule {
	pattern: string;
	lower: string;
	isDefault: boolean;
	isWildcard: boolean;
	regex: RegExp | null;
	price: ModelPriceEntry;
}

export interface ModelPricingConfig {
	overrideDriverCost: boolean;
	rules: ModelPricingRule[];
}

export interface UsageLike {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	costUSD?: number;
}

export interface PricingConversationLike {
	lastModel?: string;
	messages?: Array<
		| {
				role?: string;
				model?: string;
				usage?: UsageLike;
		  }
		| null
		| undefined
	>;
	stats?: {
		cost?: number;
		tokens?: {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
		};
	};
}

interface CachedPricingState {
	envFile: string | undefined;
	envJson: string | undefined;
	filePath: string;
	mtimeMs: number;
	config: ModelPricingConfig;
	lastErrorKey: string;
	/** 上次查盘时间戳（ms），用于 TTL 命中判定 */
	checkedAt: number;
	/** 配置对象版本号：每次换成新配置自增，供费用记忆化缓存失效 */
	version: number;
}

interface WatcherEntry {
	listeners: Set<() => void>;
	watcher: fs.FSWatcher | null;
	timer: ReturnType<typeof setTimeout> | null;
}

let cachedState: CachedPricingState = {
	envFile: undefined,
	envJson: undefined,
	filePath: DEFAULT_PRICING_FILE,
	mtimeMs: FORCE_RELOAD_MTIME,
	// 默认按 API 价格表计费，不采用驱动/上游上报的费用
	config: { overrideDriverCost: true, rules: [] },
	lastErrorKey: "",
	checkedAt: 0,
	version: 0,
};

const activeWatchers = new Map<string, WatcherEntry>();

/**
 * 解析当前生效的模型计价配置文件路径
 */
export function getModelPricingFilePath(): string {
	const raw = process.env.PI_WEB_MODEL_PRICING_FILE?.trim();
	return raw ? path.resolve(raw) : DEFAULT_PRICING_FILE;
}

function toNonNegNumber(val: unknown): number {
	if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
	if (typeof val === "string" && val.trim() !== "") {
		const n = Number(val);
		if (Number.isFinite(n) && n >= 0) return n;
	}
	return 0;
}

function normalizePriceEntry(raw: unknown): ModelPriceEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	return {
		input: toNonNegNumber(obj.input),
		output: toNonNegNumber(obj.output),
		cacheRead: toNonNegNumber(obj.cacheRead ?? obj.cache_read),
		cacheWrite: toNonNegNumber(obj.cacheWrite ?? obj.cache_write),
	};
}

function parseRawPricingObject(obj: unknown): ModelPricingConfig {
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
		return { overrideDriverCost: true, rules: [] };
	}
	const record = obj as Record<string, unknown>;
	// 未显式配置时默认 true：统一按 API 价格表计费
	const overrideDriverCost =
		record.overrideDriverCost === undefined && record.override_driver_cost === undefined
			? true
			: Boolean(record.overrideDriverCost ?? record.override_driver_cost);
	const modelsMap =
		record.models && typeof record.models === "object" && !Array.isArray(record.models)
			? (record.models as Record<string, unknown>)
			: record;
	const rules: ModelPricingRule[] = [];
	for (const [rawPattern, rawPrice] of Object.entries(modelsMap)) {
		if (rawPattern === "overrideDriverCost" || rawPattern === "override_driver_cost" || rawPattern === "models") {
			continue;
		}
		const price = normalizePriceEntry(rawPrice);
		if (!price) continue;
		const pattern = String(rawPattern).trim();
		if (!pattern) continue;
		const isDefault = pattern.toLowerCase() === "default" || pattern === "*";
		const isWildcard = !isDefault && pattern.includes("*");
		rules.push({
			pattern,
			lower: pattern.toLowerCase(),
			isDefault,
			isWildcard,
			regex: isWildcard
				? new RegExp(
						"^" +
							pattern
								.toLowerCase()
								.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
								.replace(/\*/g, ".*") +
							"$",
					)
				: null,
			price,
		});
	}
	return { overrideDriverCost, rules };
}

function mergePricingConfigs(baseCfg: ModelPricingConfig, extraCfg: ModelPricingConfig): ModelPricingConfig {
	const merged = new Map<string, ModelPricingRule>();
	for (const r of baseCfg.rules) merged.set(r.lower, r);
	for (const r of extraCfg.rules) merged.set(r.lower, r);
	return {
		// 任一来源显式关闭时保留驱动上报值；默认各来源为 true，即统一按 API 价格表计费
		overrideDriverCost: extraCfg.overrideDriverCost && baseCfg.overrideDriverCost,
		rules: [...merged.values()],
	};
}

/**
 * 按环境变量与文件 mtimeMs 热加载模型计价配置（未变更时直接命中内存缓存）
 */
export function loadModelPricingConfig(): ModelPricingConfig {
	const envFile = process.env.PI_WEB_MODEL_PRICING_FILE;
	const envJson = process.env.PI_WEB_MODEL_PRICING_JSON;
	const filePath = getModelPricingFilePath();
	const envUnchanged =
		cachedState.envFile === envFile && cachedState.envJson === envJson && cachedState.filePath === filePath;

	// 短 TTL 命中：env/路径未变且刚查过盘，直接返回内存配置，省掉热路径上的同步 statSync。
	// env 一变（单测里动态改 env、运行时换配置文件）立即失效，不进 TTL 分支。
	if (envUnchanged && cachedState.mtimeMs !== FORCE_RELOAD_MTIME) {
		const age = Date.now() - cachedState.checkedAt;
		if (age >= 0 && age < PRICING_RELOAD_TTL_MS) return cachedState.config;
	}

	let mtimeMs = -1;
	try {
		mtimeMs = fs.statSync(filePath).mtimeMs;
	} catch {
		mtimeMs = -1;
	}
	const checkedAt = Date.now();

	if (envUnchanged && cachedState.mtimeMs === mtimeMs) {
		cachedState.checkedAt = checkedAt;
		return cachedState.config;
	}

	let envConfig: ModelPricingConfig = { overrideDriverCost: true, rules: [] };
	if (envJson && envJson.trim()) {
		try {
			envConfig = parseRawPricingObject(JSON.parse(envJson));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const errKey = `env:${msg}`;
			if (cachedState.lastErrorKey !== errKey) {
				console.warn(`[model-pricing] Invalid PI_WEB_MODEL_PRICING_JSON: ${msg}`);
				cachedState.lastErrorKey = errKey;
			}
		}
	}

	let fileConfig: ModelPricingConfig = { overrideDriverCost: true, rules: [] };
	if (mtimeMs >= 0) {
		try {
			const text = fs.readFileSync(filePath, "utf8");
			fileConfig = parseRawPricingObject(JSON.parse(text));
			cachedState.lastErrorKey = "";
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const errKey = `file:${mtimeMs}:${msg}`;
			if (cachedState.lastErrorKey !== errKey) {
				console.warn(`[model-pricing] Failed to parse ${filePath}: ${msg}`);
				cachedState.lastErrorKey = errKey;
			}
			// 文件正在写入或语法错误时保留上一份有效配置，避免页面金额突然归零
			cachedState = {
				...cachedState,
				envFile,
				envJson,
				filePath,
				mtimeMs,
				checkedAt,
			};
			return cachedState.config;
		}
	}

	const combined = mergePricingConfigs(envConfig, fileConfig);
	cachedState = {
		envFile,
		envJson,
		filePath,
		mtimeMs,
		config: combined,
		lastErrorKey: "",
		checkedAt,
		version: cachedState.version + 1,
	};
	return combined;
}

/**
 * 清空计价配置内存缓存（含 TTL 时间戳与版本号）：下一次 `loadModelPricingConfig()` 立即查盘重读。
 */
export function clearModelPricingCache(): void {
	cachedState = {
		...cachedState,
		mtimeMs: FORCE_RELOAD_MTIME,
		checkedAt: 0,
		version: cachedState.version + 1,
	};
}

/**
 * 为指定 model/provider 解析匹配的单价条目（美元 / 1M tokens）
 */
export function resolveModelPrice(
	modelId?: string | null,
	driverId?: string | null,
	config: ModelPricingConfig = loadModelPricingConfig(),
): ModelPriceEntry | null {
	if (!config || config.rules.length === 0) return null;
	const candidates: string[] = [];
	if (typeof modelId === "string" && modelId.trim()) {
		const trimmed = modelId.trim();
		candidates.push(trimmed.toLowerCase());
		const slashIdx = trimmed.indexOf("/");
		if (slashIdx >= 0) {
			candidates.push(trimmed.slice(slashIdx + 1).toLowerCase());
		} else if (driverId) {
			candidates.unshift(`${String(driverId).toLowerCase()}/${trimmed.toLowerCase()}`);
		}
	}

	// 1. 精确匹配（provider/model 优先于裸 model）
	for (const c of candidates) {
		const exact = config.rules.find((r) => !r.isWildcard && !r.isDefault && r.lower === c);
		if (exact) return exact.price;
	}

	// 2. 通配符匹配（按模式长度降序，优先最具体的模式）
	const wildcards = config.rules
		.filter((r): r is ModelPricingRule & { regex: RegExp } => r.isWildcard && r.regex !== null)
		.sort((a, b) => b.lower.length - a.lower.length);
	for (const c of candidates) {
		const hit = wildcards.find((r) => r.regex.test(c));
		if (hit) return hit.price;
	}

	// 3. default / * 兜底
	const def = config.rules.find((r) => r.isDefault);
	return def ? def.price : null;
}

/**
 * 根据单次 usage 对象和单价计算费用（USD）
 */
export function calculateUsageCost(
	usage: UsageLike | null | undefined,
	price: ModelPriceEntry | null | undefined,
): number {
	if (!usage || !price) return 0;
	const input = toNonNegNumber(usage.inputTokens ?? usage.input);
	const output = toNonNegNumber(usage.outputTokens ?? usage.output);
	const cacheRead = toNonNegNumber(usage.cacheReadTokens ?? usage.cacheRead);
	const cacheWrite = toNonNegNumber(usage.cacheWriteTokens ?? usage.cacheWrite);
	return (
		(input * price.input + output * price.output + cacheRead * price.cacheRead + cacheWrite * price.cacheWrite) /
		TOKEN_DIVISOR
	);
}

export interface CostBreakdown {
	total: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function addBreakdownUsageCost(acc: CostBreakdown, usage: UsageLike, price: ModelPriceEntry): void {
	const inputCost = (toNonNegNumber(usage.inputTokens ?? usage.input) * price.input) / TOKEN_DIVISOR;
	const outputCost = (toNonNegNumber(usage.outputTokens ?? usage.output) * price.output) / TOKEN_DIVISOR;
	const cacheReadCost = (toNonNegNumber(usage.cacheReadTokens ?? usage.cacheRead) * price.cacheRead) / TOKEN_DIVISOR;
	const cacheWriteCost =
		(toNonNegNumber(usage.cacheWriteTokens ?? usage.cacheWrite) * price.cacheWrite) / TOKEN_DIVISOR;
	acc.input += inputCost;
	acc.output += outputCost;
	acc.cacheRead += cacheReadCost;
	acc.cacheWrite += cacheWriteCost;
	acc.total += inputCost + outputCost + cacheReadCost + cacheWriteCost;
}

interface CostMemoEntry {
	key: string;
	value: { total: number; breakdown: CostBreakdown | null };
}

/**
 * 费用记忆化缓存（按会话对象弱引用）：
 * 同一份 conv 引用 + 同一份统计快照（messages.length / stats.tokens / stats.cost）
 * + 同一模型/驱动/计价配置版本时直接复用上次结果；任一变化都会重新汇总。
 */
const costMemo = new WeakMap<PricingConversationLike, CostMemoEntry>();

function costMemoKey(
	conv: PricingConversationLike,
	fallbackModel: string | null | undefined,
	driverId: string | null | undefined,
	pricingVersion: number,
): string {
	const tokens = conv.stats?.tokens;
	const input = toNonNegNumber(tokens?.input);
	const output = toNonNegNumber(tokens?.output);
	const cacheRead = toNonNegNumber(tokens?.cacheRead);
	const cacheWrite = toNonNegNumber(tokens?.cacheWrite);
	const messageCount = Array.isArray(conv.messages) ? conv.messages.length : 0;
	return [
		messageCount,
		input,
		output,
		cacheRead,
		cacheWrite,
		// tokens.total：四类 token 之和（也写入单个字段，防止相互抵消时键不变）
		input + output + cacheRead + cacheWrite,
		toNonNegNumber(conv.stats?.cost),
		conv.lastModel ?? "",
		fallbackModel ?? "",
		driverId ?? "",
		pricingVersion,
	].join("|");
}

function computeConversationCostUncached(
	conv: PricingConversationLike,
	fallbackModel: string | null | undefined,
	driverId: string | null | undefined,
	config: ModelPricingConfig,
): { total: number; breakdown: CostBreakdown | null } {
	const hasCustomRules = config.rules.length > 0;
	const rawStoredCost = toNonNegNumber(conv.stats?.cost);

	// 未配置自定义计价时，沿用历史累计值
	if (!hasCustomRules) {
		return { total: rawStoredCost, breakdown: null };
	}

	let msgCostSum = 0;
	let coveredInput = 0;
	let coveredOutput = 0;
	let coveredCacheRead = 0;
	let coveredCacheWrite = 0;
	let hasPerMsgUsage = false;
	let hasBreakdown = false;
	const breakdown: CostBreakdown = { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	const messages = Array.isArray(conv.messages) ? conv.messages : [];
	for (const msg of messages) {
		if (!msg || msg.role !== "assistant" || !msg.usage) continue;
		hasPerMsgUsage = true;
		const u = msg.usage;
		coveredInput += toNonNegNumber(u.inputTokens ?? u.input);
		coveredOutput += toNonNegNumber(u.outputTokens ?? u.output);
		coveredCacheRead += toNonNegNumber(u.cacheReadTokens ?? u.cacheRead);
		coveredCacheWrite += toNonNegNumber(u.cacheWriteTokens ?? u.cacheWrite);

		if (typeof u.costUSD === "number" && Number.isFinite(u.costUSD) && !config.overrideDriverCost) {
			msgCostSum += u.costUSD;
			continue;
		}
		const price = resolveModelPrice(msg.model ?? conv.lastModel ?? fallbackModel, driverId, config);
		if (price) {
			hasBreakdown = true;
			addBreakdownUsageCost(breakdown, u, price);
			msgCostSum += calculateUsageCost(u, price);
		} else if (typeof u.costUSD === "number" && Number.isFinite(u.costUSD)) {
			msgCostSum += u.costUSD;
		}
	}

	// 补算早期未记录逐条 msg.usage 的剩余汇总 tokens（如升级前的历史会话）
	const totalTokens = conv.stats?.tokens;
	if (totalTokens) {
		const remInput = Math.max(0, toNonNegNumber(totalTokens.input) - coveredInput);
		const remOutput = Math.max(0, toNonNegNumber(totalTokens.output) - coveredOutput);
		const remCacheRead = Math.max(0, toNonNegNumber(totalTokens.cacheRead) - coveredCacheRead);
		const remCacheWrite = Math.max(0, toNonNegNumber(totalTokens.cacheWrite) - coveredCacheWrite);
		if (remInput + remOutput + remCacheRead + remCacheWrite > 0) {
			if (!hasPerMsgUsage && rawStoredCost > 0 && !config.overrideDriverCost) {
				return { total: rawStoredCost, breakdown: null };
			}
			const fallbackPrice = resolveModelPrice(conv.lastModel ?? fallbackModel, driverId, config);
			if (fallbackPrice) {
				const remUsage = {
					input: remInput,
					output: remOutput,
					cacheRead: remCacheRead,
					cacheWrite: remCacheWrite,
				};
				hasBreakdown = true;
				addBreakdownUsageCost(breakdown, remUsage, fallbackPrice);
				msgCostSum += calculateUsageCost(remUsage, fallbackPrice);
			} else if (!hasPerMsgUsage && rawStoredCost > 0) {
				return { total: rawStoredCost, breakdown: null };
			}
		}
	}

	return { total: msgCostSum, breakdown: hasBreakdown ? breakdown : null };
}

/**
 * 累计费用（带记忆化）：同一条热路径（每个 flushSnapshot）对同一会话重复调用只算一次。
 */
function accumulateConversationCost(
	conv: PricingConversationLike | null | undefined,
	fallbackModel?: string | null,
	driverId?: string | null,
): { total: number; breakdown: CostBreakdown | null } {
	if (!conv || typeof conv !== "object") return { total: 0, breakdown: null };
	// 先走一次（命中 TTL 的）配置加载，拿到本次实际使用的计价版本
	const config = loadModelPricingConfig();
	const key = costMemoKey(conv, fallbackModel, driverId, cachedState.version);
	const hit = costMemo.get(conv);
	if (hit && hit.key === key) return cloneCostResult(hit.value);
	const value = computeConversationCostUncached(conv, fallbackModel, driverId, config);
	costMemo.set(conv, { key, value });
	// 缓存与出参分离：调用方改写 breakdown 分项不会污染已记忆化的结果
	return cloneCostResult(value);
}

function cloneCostResult(value: { total: number; breakdown: CostBreakdown | null }): {
	total: number;
	breakdown: CostBreakdown | null;
} {
	return { total: value.total, breakdown: value.breakdown ? { ...value.breakdown } : null };
}

/**
 * 实时计算会话累计费用（优先按每条 assistant 消息的 usage/model 汇总；老消息缺 usage 时按剩余 tokens 兜底）
 */
export function computeConversationCost(
	conv: PricingConversationLike | null | undefined,
	fallbackModel?: string | null,
	driverId?: string | null,
): number {
	return accumulateConversationCost(conv, fallbackModel, driverId).total;
}

/**
 * 实时计算会话累计费用及各分项明细（输入/输出/缓存读取/缓存写入）
 */
export function computeConversationCostBreakdown(
	conv: PricingConversationLike | null | undefined,
	fallbackModel?: string | null,
	driverId?: string | null,
): { total: number; breakdown: CostBreakdown | null } {
	return accumulateConversationCost(conv, fallbackModel, driverId);
}

/**
 * 监听模型计价配置文件变更，变更时自动触发回调（用于在线会话实时推送最新费用）
 */
export function subscribeModelPricingChanges(onChange: () => void): () => void {
	const filePath = getModelPricingFilePath();
	let entry = activeWatchers.get(filePath);
	if (!entry) {
		const created: WatcherEntry = {
			listeners: new Set(),
			watcher: null,
			timer: null,
		};
		const dir = path.dirname(filePath);
		const base = path.basename(filePath);
		const notify = () => {
			if (created.timer) clearTimeout(created.timer);
			created.timer = setTimeout(() => {
				created.timer = null;
				clearModelPricingCache();
				for (const fn of created.listeners) {
					try {
						fn();
					} catch {}
				}
			}, 200);
			created.timer.unref?.();
		};
		try {
			if (fs.existsSync(dir)) {
				created.watcher = fs.watch(dir, (_eventType, filename) => {
					if (!filename || String(filename) === base) {
						notify();
					}
				});
				created.watcher.unref?.();
			}
		} catch {
			created.watcher = null;
		}
		activeWatchers.set(filePath, created);
		entry = created;
	}
	const watcherEntry = entry;
	watcherEntry.listeners.add(onChange);
	return () => {
		watcherEntry.listeners.delete(onChange);
		if (watcherEntry.listeners.size === 0) {
			if (watcherEntry.timer) clearTimeout(watcherEntry.timer);
			try {
				watcherEntry.watcher?.close();
			} catch {}
			activeWatchers.delete(filePath);
		}
	};
}
