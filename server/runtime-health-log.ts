/**
 * 轻量进程健康与事件循环卡顿预警：
 * - 用 `monitorEventLoopDelay` 以 20ms 分辨率采样事件循环延迟，p99 > 500ms 打一条 warn（60s 冷却）；
 * - 每 5 分钟打一条 `runtime_health`（RSS / 堆 / external / 运行时长及可选业务统计）；
 * - 测试环境（`VITEST` / `NODE_ENV=test`）默认不启用，避免单测残留定时器。
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createLogger } from "./logger.js";

/** 事件循环延迟采样窗口：每次采样后 reset 直方图，只看本窗口内的分布。 */
const LAG_SAMPLE_INTERVAL_MS = 10_000;
/** p99 超过该阈值视为明显卡顿。 */
const LAG_P99_THRESHOLD_MS = 500;
/** 卡顿告警冷却时间，避免持续卡顿刷屏。 */
const LAG_WARN_COOLDOWN_MS = 60_000;
/** 进程健康快照周期。 */
const HEALTH_INTERVAL_MS = 5 * 60_000;

export interface RuntimeHealthMonitorOptions {
	/** 额外业务统计（如连接数、队列长度），字段名不得与 ts/level/scope/event 冲突。 */
	getStats?: () => Record<string, unknown>;
}

function roundMs(value: number): number {
	return Math.round(value * 10) / 10;
}

function mb(bytes: number): number {
	return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function isTestEnv(): boolean {
	return Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
}

/**
 * 启动进程健康监控，返回停止函数。
 * 测试环境默认直接返回空停止函数（不创建任何定时器/直方图）。
 */
export function startRuntimeHealthMonitor(
	getStatsOrOptions?: (() => Record<string, unknown>) | RuntimeHealthMonitorOptions,
): () => void {
	if (isTestEnv()) return () => {};
	const log = createLogger("runtime-health");
	const getStats = typeof getStatsOrOptions === "function" ? getStatsOrOptions : getStatsOrOptions?.getStats;
	const histogram = monitorEventLoopDelay({ resolution: 20 });
	histogram.enable();
	let lastLagWarnAt = 0;

	const sampleLag = (): void => {
		try {
			const p99Ms = histogram.percentile(99) / 1e6;
			const maxMs = histogram.max / 1e6;
			const meanMs = histogram.mean / 1e6;
			histogram.reset();
			if (!Number.isFinite(p99Ms) || p99Ms <= LAG_P99_THRESHOLD_MS) return;
			const now = Date.now();
			if (now - lastLagWarnAt < LAG_WARN_COOLDOWN_MS) return;
			lastLagWarnAt = now;
			log.warn("event_loop_lag", {
				p99Ms: roundMs(p99Ms),
				maxMs: roundMs(Number.isFinite(maxMs) ? maxMs : 0),
				meanMs: roundMs(Number.isFinite(meanMs) ? meanMs : 0),
				sampleIntervalMs: LAG_SAMPLE_INTERVAL_MS,
				thresholdMs: LAG_P99_THRESHOLD_MS,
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
				rssMb: mb(mem.rss),
				heapUsedMb: mb(mem.heapUsed),
				heapTotalMb: mb(mem.heapTotal),
				externalMb: mb(mem.external),
				arrayBuffersMb: mb(mem.arrayBuffers ?? 0),
				uptimeSec: Math.round(process.uptime()),
				...extra,
			});
		} catch {
			// 同上：监控自身异常不外抛
		}
	};

	const lagTimer = setInterval(sampleLag, LAG_SAMPLE_INTERVAL_MS);
	lagTimer.unref?.();
	const healthTimer = setInterval(logHealth, HEALTH_INTERVAL_MS);
	healthTimer.unref?.();

	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		clearInterval(lagTimer);
		clearInterval(healthTimer);
		try {
			histogram.disable();
		} catch {}
	};
}
