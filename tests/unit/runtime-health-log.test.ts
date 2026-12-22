import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HEALTH_INTERVAL_MS,
	LAG_P99_THRESHOLD_MS,
	LAG_SAMPLE_INTERVAL_MS,
	LAG_TICK_INTERVAL_MS,
	LAG_WARN_COOLDOWN_MS,
	makeLagTracker,
	startRuntimeHealthMonitor,
} from "../../server/runtime-health-log.js";

function createMockLogger() {
	const logger = {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: () => logger,
	};
	return logger;
}

/** 可注入时钟与指标上下文的假体，便于零真实等待地驱动采样窗口。 */
function createMonitorContext() {
	return {
		now: 0,
		wallNow: 1_000_000,
		elu: { active: 100, idle: 900 },
		usage: {
			userCPUTime: 1_000,
			systemCPUTime: 2_000,
			majorPageFault: 5,
			involuntaryContextSwitches: 10,
		},
		loadAvg: [1.234, 1.5, 1.6] as readonly number[],
	};
}

/**
 * 驱动一个 10s 采样窗口（默认 tick=200ms，共 50 个 tick）：
 * 前 49 个 tick 正常（lag=0），最后一个 tick 推进 `LAG_TICK_INTERVAL_MS + lagMs`。
 * 第 10s 采样回调先于滞后 tick 触发，借由 `makeLagTracker.flush()` 的在途延迟补记捕获该次卡顿。
 */
function driveLagWindow(ctx: { now: number }, lagMs: number): void {
	const ticks = Math.round(LAG_SAMPLE_INTERVAL_MS / LAG_TICK_INTERVAL_MS);
	for (let i = 0; i < ticks - 1; i++) {
		ctx.now += LAG_TICK_INTERVAL_MS;
		vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
	}
	ctx.now += LAG_TICK_INTERVAL_MS + lagMs;
	vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
}

describe("runtime-health-log", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("makeLagTracker 默认 200ms tick 正常无卡顿，统计全为 0", () => {
		let now = 0;
		const tracker = makeLagTracker({ nowMs: () => now });
		for (let i = 1; i <= 5; i++) {
			now = i * LAG_TICK_INTERVAL_MS;
			vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
		}
		expect(tracker.flush()).toEqual({ sampleCount: 5, p99Ms: 0, maxMs: 0, meanMs: 0 });
		tracker.stop();
	});

	it("makeLagTracker 单窗口内卡顿的 p99Ms/maxMs/meanMs/sampleCount 计算（含中段阻塞捕获）", () => {
		let now = 0;
		const tracker = makeLagTracker({ nowMs: () => now });
		// 5 个正常 200ms tick
		for (let i = 1; i <= 5; i++) {
			now = i * LAG_TICK_INTERVAL_MS;
			vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
		}
		// 模拟第 6 个 tick 中段出现 750ms 阻塞（旧 1s tick 会落入相位盲区漏报）
		now += LAG_TICK_INTERVAL_MS + 750;
		vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
		// 第 7 个 tick 延迟 150ms
		now += LAG_TICK_INTERVAL_MS + 150;
		vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
		// 第 8 个 tick 正常
		now += LAG_TICK_INTERVAL_MS;
		vi.advanceTimersByTime(LAG_TICK_INTERVAL_MS);
		// 样本: [0,0,0,0,0,750,150,0]
		const stats = tracker.flush();
		expect(stats.sampleCount).toBe(8);
		expect(stats.maxMs).toBe(750);
		expect(stats.p99Ms).toBe(750);
		expect(stats.meanMs).toBeCloseTo(900 / 8, 5);
		tracker.stop();
	});

	it("跨采样窗口卡顿捕获：flush 先于 tick 触发时计入在途延迟，紧随其后的滞后 tick 不重复计量也不注入多余 0 样本", () => {
		let now = 0;
		const tracker = makeLagTracker({ tickIntervalMs: 1_000, nowMs: () => now });
		// 前 9s 正常 tick
		for (let i = 1; i <= 9; i++) {
			now = i * 1000;
			vi.advanceTimersByTime(1000);
		}
		// 模拟 9.5s→12s 阻塞（2500ms），采样回调在 10s 边界先于滞后的 tick 触发
		now = 12000;
		const stats = tracker.flush();
		// pendingLag = 12000 - 9000 - 1000 = 2000
		expect(stats.sampleCount).toBe(10);
		expect(stats.p99Ms).toBe(2000);
		expect(stats.maxMs).toBe(2000);
		expect(stats.meanMs).toBeCloseTo(200, 5);

		// 紧接着同一时刻触发的滞后 tick（elapsed=0）被消费掉，不向下窗口注入多余 0 样本
		vi.advanceTimersByTime(1000);
		const next = tracker.flush();
		expect(next.sampleCount).toBe(0);
		expect(next.p99Ms).toBe(0);
		expect(next.maxMs).toBe(0);
		expect(next.meanMs).toBe(0);
		tracker.stop();
	});

	it("event_loop_lag 告警字段完整且 resourceUsage 仅反映当前窗口增量", () => {
		const ctx = createMonitorContext();
		const logger = createMockLogger();
		const stop = startRuntimeHealthMonitor({
			forceEnable: true,
			logger,
			nowMs: () => ctx.now,
			wallNowMs: () => ctx.wallNow,
			getElu: () => ctx.elu,
			getResourceUsage: () => ctx.usage,
			getLoadAvg: () => ctx.loadAvg,
		});

		// 窗口 1：ELU 增量 active=600 / idle=1400，resourceUsage 增量 5000/1500/2/15
		ctx.elu = { active: 700, idle: 2300 };
		ctx.usage = {
			userCPUTime: 6_000,
			systemCPUTime: 3_500,
			majorPageFault: 7,
			involuntaryContextSwitches: 25,
		};
		ctx.loadAvg = [2.345, 0.5, 0.5];
		driveLagWindow(ctx, 1500);

		expect(logger.warn).toHaveBeenCalledTimes(1);
		expect(logger.warn).toHaveBeenCalledWith("event_loop_lag", {
			p99Ms: 1500,
			maxMs: 1500,
			meanMs: 30,
			sampleCount: 50,
			tickIntervalMs: LAG_TICK_INTERVAL_MS,
			sampleIntervalMs: LAG_SAMPLE_INTERVAL_MS,
			thresholdMs: LAG_P99_THRESHOLD_MS,
			elu: { utilization: 0.3, activeMs: 600, idleMs: 1400 },
			resourceUsage: {
				userCPUTime: 5000,
				systemCPUTime: 1500,
				majorPageFault: 2,
				involuntaryContextSwitches: 15,
			},
			loadAvg1m: 2.35,
		});

		// 窗口 2：继续递增累计值，告警只应输出本窗口增量，且不因上窗滞后 tick 多出假 0 样本
		ctx.wallNow += LAG_WARN_COOLDOWN_MS;
		ctx.elu = { active: 800, idle: 2400 };
		ctx.usage = {
			userCPUTime: 6_200,
			systemCPUTime: 3_550,
			majorPageFault: 8,
			involuntaryContextSwitches: 28,
		};
		ctx.loadAvg = [0.5, 0.5, 0.5];
		driveLagWindow(ctx, 1000);

		expect(logger.warn).toHaveBeenCalledTimes(2);
		expect(logger.warn).toHaveBeenNthCalledWith(2, "event_loop_lag", {
			p99Ms: 1000,
			maxMs: 1000,
			meanMs: 20,
			sampleCount: 50,
			tickIntervalMs: LAG_TICK_INTERVAL_MS,
			sampleIntervalMs: LAG_SAMPLE_INTERVAL_MS,
			thresholdMs: LAG_P99_THRESHOLD_MS,
			elu: { utilization: 0.5, activeMs: 100, idleMs: 100 },
			resourceUsage: {
				userCPUTime: 200,
				systemCPUTime: 50,
				majorPageFault: 1,
				involuntaryContextSwitches: 3,
			},
			loadAvg1m: 0.5,
		});
		stop();
	});

	it("阈值过滤、冷却期内抑制刷屏与冷却期后恢复告警", () => {
		const ctx = createMonitorContext();
		const logger = createMockLogger();
		const stop = startRuntimeHealthMonitor({
			forceEnable: true,
			logger,
			nowMs: () => ctx.now,
			wallNowMs: () => ctx.wallNow,
			getElu: () => ctx.elu,
			getResourceUsage: () => ctx.usage,
			getLoadAvg: () => ctx.loadAvg,
		});

		// 阈值边界：lag=500 不大于阈值 500，不告警
		driveLagWindow(ctx, 500);
		expect(logger.warn).not.toHaveBeenCalled();

		// 超过阈值：告警一次
		driveLagWindow(ctx, 600);
		expect(logger.warn).toHaveBeenCalledTimes(1);

		// 冷却期内（+10s）再次卡顿：抑制
		ctx.wallNow += 10_000;
		driveLagWindow(ctx, 700);
		expect(logger.warn).toHaveBeenCalledTimes(1);

		// 冷却期后（+61s）恢复告警
		ctx.wallNow += 61_000;
		driveLagWindow(ctx, 700);
		expect(logger.warn).toHaveBeenCalledTimes(2);

		// 墙上时钟回拨不锁死冷却期
		ctx.wallNow -= 120_000;
		driveLagWindow(ctx, 700);
		expect(logger.warn).toHaveBeenCalledTimes(3);
		stop();
	});

	it("归因指标瞬时抛错不污染基准且浮点输出做可控舍入", () => {
		const ctx = createMonitorContext();
		const logger = createMockLogger();
		let failMetrics = false;
		const stop = startRuntimeHealthMonitor({
			forceEnable: true,
			logger,
			nowMs: () => ctx.now,
			wallNowMs: () => ctx.wallNow,
			getElu: () => {
				if (failMetrics) throw new Error("elu fail");
				return ctx.elu;
			},
			getResourceUsage: () => {
				if (failMetrics) throw new Error("usage fail");
				return ctx.usage;
			},
			getLoadAvg: () => ctx.loadAvg,
			lagWarnCooldownMs: 0,
		});

		// 窗口 1：指标瞬时抛错，不得把 prev 基准清零
		failMetrics = true;
		driveLagWindow(ctx, 800);
		expect(logger.warn).toHaveBeenCalledTimes(1);
		expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({
			elu: { utilization: 0, activeMs: 0, idleMs: 0 },
			resourceUsage: { userCPUTime: 0, systemCPUTime: 0, majorPageFault: 0, involuntaryContextSwitches: 0 },
		});

		// 窗口 2：指标恢复正常，差值仍相对启动基线计算（而非相对 0）并做好小数舍入
		failMetrics = false;
		ctx.elu = { active: 133.3333, idle: 966.6667 };
		ctx.usage = {
			userCPUTime: 1_250,
			systemCPUTime: 2_100,
			majorPageFault: 6,
			involuntaryContextSwitches: 12,
		};
		ctx.loadAvg = [1.976, 1.5, 1.4];
		driveLagWindow(ctx, 900);
		expect(logger.warn).toHaveBeenCalledTimes(2);
		expect(logger.warn.mock.calls[1]?.[1]).toMatchObject({
			elu: { utilization: 0.3333, activeMs: 33.3, idleMs: 66.7 },
			resourceUsage: { userCPUTime: 250, systemCPUTime: 100, majorPageFault: 1, involuntaryContextSwitches: 2 },
			loadAvg1m: 1.98,
		});
		stop();
	});

	it("默认测试环境返回 no-op 不建定时器，stop() 幂等清理全部定时器", () => {
		const logger = createMockLogger();
		const noop = startRuntimeHealthMonitor({ logger, getStats: () => ({ sockets: 1 }) });
		expect(vi.getTimerCount()).toBe(0);
		noop();
		noop();
		expect(logger.info).not.toHaveBeenCalled();
		expect(logger.warn).not.toHaveBeenCalled();

		const stop = startRuntimeHealthMonitor({
			forceEnable: true,
			logger,
			nowMs: () => 0,
			wallNowMs: () => 0,
			getElu: () => ({ active: 0, idle: 0 }),
			getResourceUsage: () => ({
				userCPUTime: 0,
				systemCPUTime: 0,
				majorPageFault: 0,
				involuntaryContextSwitches: 0,
			}),
			getLoadAvg: () => [0],
		});
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		stop();
		expect(vi.getTimerCount()).toBe(0);
		stop();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("runtime_health 周期日志保持原有字段、合并自定义 getStats 且不被同名键覆盖", () => {
		const ctx = createMonitorContext();
		const logger = createMockLogger();
		const stop = startRuntimeHealthMonitor({
			forceEnable: true,
			logger,
			nowMs: () => ctx.now,
			wallNowMs: () => ctx.wallNow,
			getElu: () => ctx.elu,
			getResourceUsage: () => ctx.usage,
			getLoadAvg: () => ctx.loadAvg,
			getStats: () => ({ sockets: 3, queue: 2, rssMb: "bad" }),
		});

		vi.advanceTimersByTime(HEALTH_INTERVAL_MS);
		expect(logger.info).toHaveBeenCalledTimes(1);
		const [event, fields] = logger.info.mock.calls[0] as [string, Record<string, unknown>];
		expect(event).toBe("runtime_health");
		expect(Object.keys(fields).sort()).toEqual(
			["rssMb", "heapUsedMb", "heapTotalMb", "externalMb", "arrayBuffersMb", "uptimeSec", "sockets", "queue"].sort(),
		);
		for (const key of ["rssMb", "heapUsedMb", "heapTotalMb", "externalMb", "arrayBuffersMb", "uptimeSec"]) {
			expect(typeof fields[key]).toBe("number");
		}
		expect(fields.sockets).toBe(3);
		expect(fields.queue).toBe(2);
		stop();
	});
});
