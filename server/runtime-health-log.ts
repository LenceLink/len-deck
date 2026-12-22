/**
 * 轻量进程健康与事件循环卡顿预警：
 * - 用固定 200ms tick 自建延迟追踪器（`makeLagTracker`），统计每个 10s 采样窗口内的事件循环卡顿分布，
 *   p99 > 500ms 打一条 warn（60s 冷却），并附带 ELU / resourceUsage 窗口差值 / loadavg 归因指标；
 * - 每 5 分钟打一条 `runtime_health`（RSS / 堆 / external / 运行时长及可选业务统计）；
 * - 测试环境（`VITEST` / `NODE_ENV=test`）默认不启用，避免单测残留定时器（可通过 `forceEnable` 显式启用）。
 */
import { loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { createLogger, type ScopedLogger } from "./logger.js";

/** 事件循环延迟追踪器的默认 tick 间隔（200ms：兼顾低开销与 <500ms 阈值相位覆盖，10s 窗口约 50 样本）。 */
export const LAG_TICK_INTERVAL_MS = 200;
/** 事件循环延迟采样窗口：每次 flush 结算本窗口样本并清空。 */
export const LAG_SAMPLE_INTERVAL_MS = 10_000;
/** p99 超过该阈值视为明显卡顿。 */
export const LAG_P99_THRESHOLD_MS = 500;
/** 卡顿告警冷却时间，避免持续卡顿刷屏。 */
export const LAG_WARN_COOLDOWN_MS = 60_000;
/** 进程健康快照周期。 */
export const HEALTH_INTERVAL_MS = 5 * 60_000;

/** 单个采样窗口的事件循环延迟统计结果（单位毫秒）。 */
export interface LagSampleStats {
	/** 本窗口内的样本数量。 */
	sampleCount: number;
	/** 本窗口样本的 p99 延迟（毫秒）。 */
	p99Ms: number;
	/** 本窗口样本的最大延迟（毫秒）。 */
	maxMs: number;
	/** 本窗口样本的平均延迟（毫秒）。 */
	meanMs: number;
}

/** 事件循环延迟追踪器：定时采样并在 flush 时结算当前采样窗口。 */
export interface LagTracker {
	/** 结算当前采样窗口并清空样本，返回统计结果。 */
	flush(): LagSampleStats;
	/** 停止内部定时器（幂等）。 */
	stop(): void;
}

/** `makeLagTracker` 的可选配置。 */
export interface LagTrackerOptions {
	/** tick 间隔（毫秒），默认 `LAG_TICK_INTERVAL_MS`。 */
	tickIntervalMs?: number;
	/** 单调时钟实现（毫秒），默认 `performance.now`，便于单测确定性推进时间。 */
	nowMs?: () => number;
}

/** 事件循环利用率快照（与 `performance.eventLoopUtilization()` 结构兼容）。 */
export interface EluSnapshot {
	active: number;
	idle: number;
}

/** resourceUsage 中用于归因的字段快照（与 `process.resourceUsage()` 结构兼容）。 */
export interface ResourceUsageSnapshot {
	/** 用户态 CPU 时间（微秒）。 */
	userCPUTime: number;
	/** 内核态 CPU 时间（微秒）。 */
	systemCPUTime: number;
	/** 主缺页次数（计数）。 */
	majorPageFault: number;
	/** 非自愿上下文切换次数（计数）。 */
	involuntaryContextSwitches: number;
}

export interface RuntimeHealthMonitorOptions {
	/** 额外业务统计（如连接数、队列长度），字段名不得与 ts/level/scope/event 冲突。 */
	getStats?: () => Record<string, unknown>;
	/** 测试环境下显式启用监控（默认测试环境直接返回空停止函数）。 */
	forceEnable?: boolean;
	/** 日志器，默认 `createLogger("runtime-health")`。 */
	logger?: ScopedLogger;
	/** 单调时钟（毫秒），用于延迟追踪，默认 `performance.now`。 */
	nowMs?: () => number;
	/** 墙上时钟（毫秒），用于告警冷却，默认 `Date.now`。 */
	wallNowMs?: () => number;
	/** 获取事件循环利用率快照，默认 `performance.eventLoopUtilization()`。 */
	getElu?: () => EluSnapshot;
	/** 获取进程资源使用快照，默认 `process.resourceUsage()`。 */
	getResourceUsage?: () => ResourceUsageSnapshot;
	/** 获取系统负载（取第 1 项 1 分钟均值），默认 `os.loadavg()`。 */
	getLoadAvg?: () => readonly number[];
	/** tick 间隔（毫秒），默认 `LAG_TICK_INTERVAL_MS`。 */
	lagTickIntervalMs?: number;
	/** 采样窗口周期（毫秒），默认 `LAG_SAMPLE_INTERVAL_MS`。 */
	lagSampleIntervalMs?: number;
	/** p99 告警阈值（毫秒），默认 `LAG_P99_THRESHOLD_MS`。 */
	lagThresholdMs?: number;
	/** 告警冷却时间（毫秒），默认 `LAG_WARN_COOLDOWN_MS`。 */
	lagWarnCooldownMs?: number;
	/** 健康快照周期（毫秒），默认 `HEALTH_INTERVAL_MS`。 */
	healthIntervalMs?: number;
}

function roundMs(value: number): number {
	return Math.round(value * 10) / 10;
}

function roundRatio(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function roundLoad(value: number): number {
	return Math.round(value * 100) / 100;
}

function positiveInterval(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function mb(bytes: number): number {
	return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function isTestEnv(): boolean {
	return Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
}

/** 对样本数组计算窗口统计（不修改入参）。 */
function summarizeSamples(samples: readonly number[]): LagSampleStats {
	const len = samples.length;
	if (len === 0) return { sampleCount: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
	const sorted = [...samples].sort((a, b) => a - b);
	// p99 下标：至少 0，至多 len - 1
	const p99Index = Math.min(len - 1, Math.ceil(len * 0.99) - 1);
	let sum = 0;
	for (const s of samples) sum += s;
	return {
		sampleCount: len,
		p99Ms: sorted[p99Index],
		maxMs: sorted[len - 1],
		meanMs: sum / len,
	};
}

/**
 * 创建事件循环延迟追踪器：固定 tick 间隔计算“实际经过时间 - 间隔”的卡顿值，
 * 并在 flush 时把跨采样边界的在途卡顿一并纳入当前窗口，避免漏计或重复计量。
 */
export function makeLagTracker(options: LagTrackerOptions = {}): LagTracker {
	const tickIntervalMs = positiveInterval(options.tickIntervalMs, LAG_TICK_INTERVAL_MS);
	const nowMs = options.nowMs ?? (() => performance.now());
	let lastTickMs = nowMs();
	let skipNextStaleTick = false;
	const samples: number[] = [];
	let stopped = false;

	const tick = (): void => {
		if (stopped) return;
		try {
			const now = nowMs();
			const elapsedMs = now - lastTickMs;
			if (skipNextStaleTick) {
				skipNextStaleTick = false;
				// 紧跟跨窗 flush 补记后的滞后 tick 回调，不向下窗口注入假 0 样本
				if (elapsedMs < tickIntervalMs * 0.5) {
					lastTickMs = now;
					return;
				}
			}
			const lagMs = Math.max(0, elapsedMs - tickIntervalMs);
			lastTickMs = now;
			samples.push(lagMs);
		} catch {
			// 监控自身不得影响主流程
		}
	};

	const timer = setInterval(tick, tickIntervalMs);
	timer.unref?.();

	return {
		flush(): LagSampleStats {
			try {
				const now = nowMs();
				const pendingLagMs = Math.max(0, now - lastTickMs - tickIntervalMs);
				if (pendingLagMs > 0) {
					// 卡顿跨越采样边界：采样回调先于 tick 触发，补记在途延迟并推进基准点，
					// 防止紧随其后的滞后 tick 把同一次卡顿重复计量或向下窗口注入多余 0 样本
					samples.push(pendingLagMs);
					lastTickMs = now;
					skipNextStaleTick = true;
				}
			} catch {
				// 时钟异常时仍结算已有样本
			}
			const stats = summarizeSamples(samples);
			samples.length = 0;
			return stats;
		},
		stop(): void {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
		},
	};
}

/** 计算两个 ELU 快照之间的窗口差值（与 Node `eventLoopUtilization(cur, prev)` 语义一致）。 */
function diffElu(prev: EluSnapshot, cur: EluSnapshot): { utilization: number; activeMs: number; idleMs: number } {
	const activeMs = Math.max(0, cur.active - prev.active);
	const idleMs = Math.max(0, cur.idle - prev.idle);
	const total = activeMs + idleMs;
	return {
		utilization: total > 0 ? activeMs / total : 0,
		activeMs,
		idleMs,
	};
}

/**
 * 计算两个 resourceUsage 快照之间的窗口差值（均钳制 >= 0）。
 * 单位保持 Node 原生：CPU 时间为微秒，缺页与上下文切换为计数。
 */
function diffResourceUsage(prev: ResourceUsageSnapshot, cur: ResourceUsageSnapshot): ResourceUsageSnapshot {
	return {
		userCPUTime: Math.max(0, cur.userCPUTime - prev.userCPUTime),
		systemCPUTime: Math.max(0, cur.systemCPUTime - prev.systemCPUTime),
		majorPageFault: Math.max(0, cur.majorPageFault - prev.majorPageFault),
		involuntaryContextSwitches: Math.max(0, cur.involuntaryContextSwitches - prev.involuntaryContextSwitches),
	};
}

const ZERO_RESOURCE_USAGE: ResourceUsageSnapshot = {
	userCPUTime: 0,
	systemCPUTime: 0,
	majorPageFault: 0,
	involuntaryContextSwitches: 0,
};

/**
 * 启动进程健康监控，返回停止函数。
 * 测试环境默认直接返回空停止函数（不创建任何定时器）；传 `forceEnable: true` 可显式启用。
 */
export function startRuntimeHealthMonitor(
	getStatsOrOptions?: (() => Record<string, unknown>) | RuntimeHealthMonitorOptions,
): () => void {
	const options: RuntimeHealthMonitorOptions =
		typeof getStatsOrOptions === "function" ? { getStats: getStatsOrOptions } : (getStatsOrOptions ?? {});
	if (isTestEnv() && !options.forceEnable) return () => {};

	const log = options.logger ?? createLogger("runtime-health");
	const getStats = options.getStats;
	const nowMs = options.nowMs ?? (() => performance.now());
	const wallNowMs = options.wallNowMs ?? (() => Date.now());
	const getElu = options.getElu ?? (() => performance.eventLoopUtilization());
	const getResourceUsage = options.getResourceUsage ?? (() => process.resourceUsage());
	const getLoadAvg = options.getLoadAvg ?? (() => loadavg());
	const lagTickIntervalMs = positiveInterval(options.lagTickIntervalMs, LAG_TICK_INTERVAL_MS);
	const lagSampleIntervalMs = positiveInterval(options.lagSampleIntervalMs, LAG_SAMPLE_INTERVAL_MS);
	const lagThresholdMs = options.lagThresholdMs ?? LAG_P99_THRESHOLD_MS;
	const lagWarnCooldownMs = options.lagWarnCooldownMs ?? LAG_WARN_COOLDOWN_MS;
	const healthIntervalMs = positiveInterval(options.healthIntervalMs, HEALTH_INTERVAL_MS);

	const safeGetElu = (): EluSnapshot | null => {
		try {
			const elu = getElu();
			if (elu && typeof elu.active === "number" && typeof elu.idle === "number") {
				return { active: elu.active, idle: elu.idle };
			}
		} catch {
			// 归因指标采集失败时返回 null，避免用零快照污染上一次基准
		}
		return null;
	};

	const safeGetResourceUsage = (): ResourceUsageSnapshot | null => {
		try {
			const usage = getResourceUsage();
			if (usage) {
				return {
					userCPUTime: usage.userCPUTime,
					systemCPUTime: usage.systemCPUTime,
					majorPageFault: usage.majorPageFault,
					involuntaryContextSwitches: usage.involuntaryContextSwitches,
				};
			}
		} catch {
			// 同上：采集失败时返回 null，保留旧基准防止下窗口变成进程累计值
		}
		return null;
	};

	const tracker = makeLagTracker({ tickIntervalMs: lagTickIntervalMs, nowMs });
	// 启动时记录基线快照，后续每个采样窗口只输出窗口增量
	let prevElu: EluSnapshot | null = safeGetElu();
	let prevUsage: ResourceUsageSnapshot | null = safeGetResourceUsage();
	let lastLagWarnAt: number | null = null;

	const sampleLag = (): void => {
		try {
			const stats = tracker.flush();
			// 无论是否触发告警都要采集本窗口归因指标并滚动更新基线（单次采集失败不覆盖旧基线）
			const curElu = safeGetElu();
			const elu = curElu && prevElu ? diffElu(prevElu, curElu) : { utilization: 0, activeMs: 0, idleMs: 0 };
			if (curElu) prevElu = curElu;
			const curUsage = safeGetResourceUsage();
			const resourceUsage = curUsage && prevUsage ? diffResourceUsage(prevUsage, curUsage) : ZERO_RESOURCE_USAGE;
			if (curUsage) prevUsage = curUsage;

			let loadAvg1m = 0;
			try {
				const value = getLoadAvg()?.[0];
				if (typeof value === "number" && Number.isFinite(value)) loadAvg1m = roundLoad(value);
			} catch {
				// 读取负载失败时保持 0
			}

			if (!Number.isFinite(stats.p99Ms) || stats.p99Ms <= lagThresholdMs) return;
			const now = wallNowMs();
			// 时钟回拨（now < lastLagWarnAt）时不锁死冷却期
			if (lastLagWarnAt !== null && now >= lastLagWarnAt && now - lastLagWarnAt < lagWarnCooldownMs) return;
			lastLagWarnAt = now;
			log.warn("event_loop_lag", {
				p99Ms: roundMs(stats.p99Ms),
				maxMs: roundMs(Number.isFinite(stats.maxMs) ? stats.maxMs : 0),
				meanMs: roundMs(Number.isFinite(stats.meanMs) ? stats.meanMs : 0),
				sampleCount: stats.sampleCount,
				tickIntervalMs: lagTickIntervalMs,
				sampleIntervalMs: lagSampleIntervalMs,
				thresholdMs: lagThresholdMs,
				elu: {
					utilization: roundRatio(elu.utilization),
					activeMs: roundMs(elu.activeMs),
					idleMs: roundMs(elu.idleMs),
				},
				resourceUsage: {
					userCPUTime: resourceUsage.userCPUTime,
					systemCPUTime: resourceUsage.systemCPUTime,
					majorPageFault: resourceUsage.majorPageFault,
					involuntaryContextSwitches: resourceUsage.involuntaryContextSwitches,
				},
				loadAvg1m,
			});
		} catch {
			// 监控自身不得影响主流程
		}
	};

	const logHealth = (): void => {
		try {
			const mem = process.memoryUsage();
			let extra: Record<string, unknown> = {};
			if (getStats) {
				try {
					extra = getStats() ?? {};
				} catch {
					extra = {};
				}
			}
			log.info("runtime_health", {
				...extra,
				rssMb: mb(mem.rss),
				heapUsedMb: mb(mem.heapUsed),
				heapTotalMb: mb(mem.heapTotal),
				externalMb: mb(mem.external),
				arrayBuffersMb: mb(mem.arrayBuffers ?? 0),
				uptimeSec: Math.round(process.uptime()),
			});
		} catch {
			// 同上：监控自身异常不外抛
		}
	};

	const lagTimer = setInterval(sampleLag, lagSampleIntervalMs);
	lagTimer.unref?.();
	const healthTimer = setInterval(logHealth, healthIntervalMs);
	healthTimer.unref?.();

	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		tracker.stop();
		clearInterval(lagTimer);
		clearInterval(healthTimer);
	};
}
