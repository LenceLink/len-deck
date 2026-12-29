import type { BaseAgentDriver } from "./driver-base.js";
import { createLogger } from "../logger.js";

const poolLog = createLogger("driver-pool");

/**
 * 服务端全局闲置常驻 Driver 池。
 *
 * 解决单标签页 `UniversalSession.dispose()`（页面刷新、手机切后台重连、切引擎）
 * 误杀仍存活且空闲的 `agy-acp` 常驻子进程问题：
 * - 借出（checkout）：从池中移除并交由当前 `UniversalSession` 独占使用；
 * - 归还（park）：标签页销毁时，将空闲且存活的常驻 driver 归还入池，继续受
 *   `engineIdleTimeoutMin` 与 `engineKeepCount` 统一生命周期管理；
 * - 退出清理（disposeAll）：服务端优雅退出或测试收尾时统一释放所有池内进程。
 */

interface ParkedDriverEntry {
	key: string;
	driver: BaseAgentDriver;
	parkedAt: number;
}

const idleDriverPool = new Map<string, ParkedDriverEntry>();
const MAX_IDLE_POOL_SIZE = 16;
const IDLE_DRIVER_MAX_AGE_MS = 30 * 60_000;

/** 统一释放驱动：同步与异步 reject 均捕获并记 warn 日志，避免 unhandledRejection。 */
function disposeDriverSafely(driver: BaseAgentDriver, poolKey: string, stage: string): void {
	void Promise.resolve()
		.then(() => driver.dispose())
		.catch((error) => {
			poolLog.warn(`pool.${stage}.dispose_failed`, {
				poolKey,
				driverId: driver.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
}

/** 仅允许支持进程存活与活跃回合查询的 `agy-acp` / `qoder-acp` / `cursor-acp` 常驻驱动进入全局闲置池 */
function isPoolableDriver(driver: BaseAgentDriver | null | undefined): boolean {
	if (!driver || (driver.id !== "agy-acp" && driver.id !== "qoder-acp" && driver.id !== "cursor-acp")) return false;
	if (typeof driver.hasLiveProcess !== "function" || !driver.hasLiveProcess()) return false;
	const maybeActive = (driver as BaseAgentDriver & { hasActiveTurn?: () => boolean }).hasActiveTurn;
	if (typeof maybeActive === "function" && maybeActive.call(driver)) return false;
	return true;
}

/** 构造全局闲置池键：按 `(engine, slotKey)` 隔离，避免不同目录或双路（官方/Magpie）混用 */
export function buildIdleDriverPoolKey(engine: string, slotKey: string): string {
	return `${engine}::${slotKey}`;
}

/**
 * 将空闲且存活的常驻 driver 归还至全局池。
 * 返回 `true` 表示已成功入池托管（调用方不得再 `dispose()`）；返回 `false` 表示不可入池。
 */
export function parkIdleDriver(poolKey: string, driver: BaseAgentDriver): boolean {
	if (!poolKey || !isPoolableDriver(driver)) return false;

	const now = Date.now();
	// 清理已死亡或超时闲置的残留条目
	for (const [k, entry] of idleDriverPool) {
		if (!isPoolableDriver(entry.driver)) {
			idleDriverPool.delete(k);
			poolLog.debug("pool.park.drop_dead_entry", { poolKey: k, driverId: entry.driver.id });
		} else if (now - entry.parkedAt > IDLE_DRIVER_MAX_AGE_MS && entry.driver !== driver) {
			idleDriverPool.delete(k);
			poolLog.debug("pool.park.evict_expired", { poolKey: k, driverId: entry.driver.id });
			disposeDriverSafely(entry.driver, k, "park");
		}
	}

	const existing = idleDriverPool.get(poolKey);
	if (existing && existing.driver !== driver) {
		idleDriverPool.delete(poolKey);
		poolLog.debug("pool.park.replace_existing", {
			poolKey,
			oldDriverId: existing.driver.id,
			newDriverId: driver.id,
		});
		disposeDriverSafely(existing.driver, poolKey, "park");
	}

	idleDriverPool.delete(poolKey);
	idleDriverPool.set(poolKey, {
		key: poolKey,
		driver,
		parkedAt: now,
	});
	// 容量封顶：按最久未活跃顺序淘汰多余池内进程，避免频繁切目录导致常驻进程数线性增长
	while (idleDriverPool.size > MAX_IDLE_POOL_SIZE) {
		const oldestKey = idleDriverPool.keys().next().value;
		if (!oldestKey || oldestKey === poolKey) break;
		const victim = idleDriverPool.get(oldestKey);
		idleDriverPool.delete(oldestKey);
		if (victim) {
			poolLog.debug("pool.park.evict_lru", { poolKey: oldestKey, driverId: victim.driver.id });
			disposeDriverSafely(victim.driver, oldestKey, "park");
		}
	}
	poolLog.debug("pool.park.ok", { poolKey, driverId: driver.id, poolSize: idleDriverPool.size });
	return true;
}

/**
 * 按池键借出一个空闲且存活的常驻 driver（借出即移出闲置池，保证单时刻仅归属一个会话）。
 */
export function checkoutIdleDriver(poolKey: string): BaseAgentDriver | null {
	if (!poolKey) return null;
	const entry = idleDriverPool.get(poolKey);
	if (!entry) return null;
	idleDriverPool.delete(poolKey);
	if (!isPoolableDriver(entry.driver) || Date.now() - entry.parkedAt > IDLE_DRIVER_MAX_AGE_MS) {
		poolLog.warn("pool.checkout.stale_entry", { poolKey, driverId: entry.driver.id });
		disposeDriverSafely(entry.driver, poolKey, "checkout");
		return null;
	}
	return entry.driver;
}

/** 释放并清空所有池内闲置 driver（用于服务端退出或测试清理） */
export function disposeAllIdleDrivers(): void {
	const entries = Array.from(idleDriverPool.values());
	idleDriverPool.clear();
	for (const entry of entries) {
		disposeDriverSafely(entry.driver, entry.key, "dispose_all");
	}
	poolLog.debug("pool.dispose_all", { count: entries.length });
}

/** 仅用于监控/测试：返回当前全局闲置池中存活 driver 数量 */
export function getIdleDriverPoolSize(): number {
	for (const [k, entry] of idleDriverPool) {
		if (!isPoolableDriver(entry.driver)) {
			idleDriverPool.delete(k);
		}
	}
	return idleDriverPool.size;
}
