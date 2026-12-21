/**
 * 全局引擎闲置超时与常驻进程保留个数配置。
 * - engineIdleTimeoutMin：默认 120 分钟（2 小时）；设为 0 表示不自动超时关闭。
 * - engineKeepCount：默认 0 表示不限制保留个数；设为正整数 N 时，按最近活跃 LRU 最多保留 N 个常驻后台引擎进程。
 */
import { createLogger } from "../logger.js";

const idleLog = createLogger("engine-idle");

export const DEFAULT_ENGINE_IDLE_TIMEOUT_MIN = 120;
const MAX_ENGINE_IDLE_TIMEOUT_MIN = 7 * 24 * 60; // 7 天

export const DEFAULT_ENGINE_KEEP_COUNT = 0;
const MAX_ENGINE_KEEP_COUNT = 64;

let currentEngineIdleTimeoutMin = DEFAULT_ENGINE_IDLE_TIMEOUT_MIN;
let currentEngineKeepCount = DEFAULT_ENGINE_KEEP_COUNT;

interface PersistentEngineEntry {
	isBusy: () => boolean;
	stop: () => void | Promise<void>;
}

/** 按最近活跃时间排序的常驻引擎进程池（Map 插入顺序即 LRU 顺序，队头最老，队尾最新）。 */
const persistentEnginePool = new Map<object, PersistentEngineEntry>();

/** 规范化引擎闲置超时（分钟）。非正数归一为 0（不自动关闭），正数限制在 [1, 10080]。 */
export function normalizeEngineIdleTimeoutMin(raw: unknown): number {
	if (raw === undefined || raw === null || raw === "") return DEFAULT_ENGINE_IDLE_TIMEOUT_MIN;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return DEFAULT_ENGINE_IDLE_TIMEOUT_MIN;
	if (n <= 0) return 0;
	return Math.max(1, Math.min(MAX_ENGINE_IDLE_TIMEOUT_MIN, Math.round(n)));
}

/** 规范化最近保留的常驻引擎个数。非正数归一为 0（不限制），正数限制在 [1, 64]。 */
export function normalizeEngineKeepCount(raw: unknown): number {
	if (raw === undefined || raw === null || raw === "") return DEFAULT_ENGINE_KEEP_COUNT;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return DEFAULT_ENGINE_KEEP_COUNT;
	if (n <= 0) return 0;
	return Math.max(1, Math.min(MAX_ENGINE_KEEP_COUNT, Math.round(n)));
}

/** 更新全局引擎闲置超时（分钟）。 */
export function setEngineIdleTimeoutMin(raw: unknown): number {
	currentEngineIdleTimeoutMin = normalizeEngineIdleTimeoutMin(raw);
	return currentEngineIdleTimeoutMin;
}

/** 获取当前引擎闲置超时（分钟）。 */
export function getEngineIdleTimeoutMin(): number {
	return currentEngineIdleTimeoutMin;
}

/** 获取当前引擎闲置超时（毫秒）；返回 0 表示不自动关闭。 */
export function getEngineIdleTimeoutMs(): number {
	return currentEngineIdleTimeoutMin <= 0 ? 0 : currentEngineIdleTimeoutMin * 60 * 1000;
}

/** 更新全局最近保留引擎个数，并立即按 LRU 清理超出的闲置后台引擎。 */
export function setEngineKeepCount(raw: unknown): number {
	currentEngineKeepCount = normalizeEngineKeepCount(raw);
	evictExcessPersistentEngines();
	return currentEngineKeepCount;
}

/** 获取当前最近保留引擎个数（0 表示不限制）。 */
export function getEngineKeepCount(): number {
	return currentEngineKeepCount;
}

/** 记录或刷新某常驻引擎驱动的活跃顺序，并在超出保留个数上限时回收最老的闲置进程。 */
export function touchPersistentEngine(owner: object, entry: PersistentEngineEntry): void {
	persistentEnginePool.delete(owner);
	persistentEnginePool.set(owner, entry);
	evictExcessPersistentEngines();
}

/** 注销已停止的常驻引擎驱动。 */
export function unregisterPersistentEngine(owner: object): void {
	persistentEnginePool.delete(owner);
}

/** 按 LRU 顺序清理超出 `currentEngineKeepCount` 的非活跃常驻引擎进程。 */
export function evictExcessPersistentEngines(): void {
	if (currentEngineKeepCount <= 0 || persistentEnginePool.size <= currentEngineKeepCount) return;
	for (const [owner, entry] of Array.from(persistentEnginePool.entries())) {
		if (persistentEnginePool.size <= currentEngineKeepCount) break;
		if (entry.isBusy()) continue;
		persistentEnginePool.delete(owner);
		try {
			void Promise.resolve(entry.stop()).catch((err) => {
				idleLog.warn("engine_idle_stop_failed", {
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
			});
		} catch (err) {
			// 忽略停止过程中的异常，但留下日志便于排查
			idleLog.warn("engine_idle_stop_failed", {
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
		}
	}
}
