import { afterEach, describe, expect, it, vi } from "vitest";
import {
	setEngineKeepCount,
	touchPersistentEngine,
	unregisterPersistentEngine,
} from "../../server/domains/engine-idle-timeout.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import {
	buildIdleDriverPoolKey,
	checkoutIdleDriver,
	disposeAllIdleDrivers,
	getIdleDriverPoolSize,
	parkIdleDriver,
} from "../../server/universal/driver-pool.js";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import { attachFakePersistentConnection } from "../helpers/agy-acp-test-harness.js";

function makeFakeDriver(
	opts: {
		id?: string;
		live?: boolean;
		busy?: boolean;
	} = {},
): BaseAgentDriver & { dispose: ReturnType<typeof vi.fn> } {
	const dispose = vi.fn();
	return {
		id: opts.id ?? "agy-acp",
		hasLiveProcess: () => opts.live ?? true,
		hasActiveTurn: () => opts.busy ?? false,
		dispose,
	} as unknown as BaseAgentDriver & { dispose: ReturnType<typeof vi.fn> };
}

describe("agy-acp 全局闲置常驻 driver 池", () => {
	afterEach(() => {
		disposeAllIdleDrivers();
	});

	it("空闲存活的 agy-acp driver 可归还入池，借出后独占并从池中移除", () => {
		const key = buildIdleDriverPoolKey("agy-acp", "/projects/app::default");
		const drv = makeFakeDriver({ live: true, busy: false });

		expect(parkIdleDriver(key, drv)).toBe(true);
		expect(getIdleDriverPoolSize()).toBe(1);
		expect(drv.dispose).not.toHaveBeenCalled();

		const borrowed = checkoutIdleDriver(key);
		expect(borrowed).toBe(drv);
		expect(getIdleDriverPoolSize()).toBe(0);
		expect(checkoutIdleDriver(key)).toBeNull();
	});

	it("有活跃回合、进程已退出或非 agy-acp 的 driver 不入池", () => {
		const key = buildIdleDriverPoolKey("agy-acp", "/projects/app::magpie");
		expect(parkIdleDriver(key, makeFakeDriver({ busy: true }))).toBe(false);
		expect(parkIdleDriver(key, makeFakeDriver({ live: false }))).toBe(false);
		expect(parkIdleDriver(key, makeFakeDriver({ id: "claude-code" }))).toBe(false);
		expect(getIdleDriverPoolSize()).toBe(0);
	});

	it("同池键归还新 driver 时自动释放旧 driver，disposeAllIdleDrivers 统一清理", () => {
		const key = buildIdleDriverPoolKey("agy-acp", "/projects/app::default");
		const oldDrv = makeFakeDriver();
		const newDrv = makeFakeDriver();

		expect(parkIdleDriver(key, oldDrv)).toBe(true);
		expect(parkIdleDriver(key, newDrv)).toBe(true);
		expect(oldDrv.dispose).toHaveBeenCalledTimes(1);
		expect(newDrv.dispose).not.toHaveBeenCalled();

		disposeAllIdleDrivers();
		expect(newDrv.dispose).toHaveBeenCalledTimes(1);
		expect(getIdleDriverPoolSize()).toBe(0);
	});

	it("engineKeepCount 满额且其它常驻进程均忙时，pendingPromptPrepares > 0 的 driver 不会被淘汰误杀", () => {
		const busyOwner = {};
		const busyStop = vi.fn();
		const driver = new AgyAcpDriver("/tmp") as any;
		const { connection } = attachFakePersistentConnection(driver);
		const connectionStopSpy = vi.spyOn(connection, "stop");

		try {
			setEngineKeepCount(1);
			touchPersistentEngine(busyOwner, { isBusy: () => true, stop: busyStop });

			// 模拟 sendPrompt 准备阶段（activeTurns 尚未登记，但 hasActiveTurn 因 compactingPromise 仍为忙碌）
			driver.compactingPromise = Promise.resolve({ ok: true });
			driver.slot.scheduleIdleTimer(60_000, driver, () => driver.hasActiveTurn());

			expect(connectionStopSpy).not.toHaveBeenCalled();
			expect(busyStop).not.toHaveBeenCalled();

			// 准备阶段结束且无活跃轮次后，新注册一个忙进程才会淘汰已闲置的 driver
			driver.compactingPromise = null;
			const anotherBusy = {};
			touchPersistentEngine(anotherBusy, { isBusy: () => true, stop: vi.fn() });
			unregisterPersistentEngine(anotherBusy);

			expect(connectionStopSpy).toHaveBeenCalledTimes(1);
		} finally {
			driver.slot.clearIdleTimer();
			unregisterPersistentEngine(busyOwner);
			unregisterPersistentEngine(driver);
			setEngineKeepCount(0);
		}
	});
});
