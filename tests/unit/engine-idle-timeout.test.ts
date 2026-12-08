import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_ENGINE_IDLE_TIMEOUT_MIN,
	DEFAULT_ENGINE_KEEP_COUNT,
	evictExcessPersistentEngines,
	getEngineIdleTimeoutMin,
	getEngineIdleTimeoutMs,
	getEngineKeepCount,
	normalizeEngineIdleTimeoutMin,
	normalizeEngineKeepCount,
	setEngineIdleTimeoutMin,
	setEngineKeepCount,
	touchPersistentEngine,
	unregisterPersistentEngine,
} from "../../server/domains/engine-idle-timeout.js";

const owners: object[] = [];

afterEach(() => {
	for (const owner of owners.splice(0)) unregisterPersistentEngine(owner);
	setEngineKeepCount(0);
	setEngineIdleTimeoutMin(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
});

describe("engine idle timeout 归一化", () => {
	it("默认值、0/负数、非法值和上限", () => {
		expect(normalizeEngineIdleTimeoutMin(undefined)).toBe(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
		expect(normalizeEngineIdleTimeoutMin("")).toBe(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
		expect(normalizeEngineIdleTimeoutMin("bad")).toBe(DEFAULT_ENGINE_IDLE_TIMEOUT_MIN);
		expect(normalizeEngineIdleTimeoutMin(0)).toBe(0);
		expect(normalizeEngineIdleTimeoutMin(-1)).toBe(0);
		expect(normalizeEngineIdleTimeoutMin(1.6)).toBe(2);
		expect(normalizeEngineIdleTimeoutMin(999999)).toBe(7 * 24 * 60);
	});

	it("keepCount 默认 0、正数取整并限制到 64", () => {
		expect(normalizeEngineKeepCount(undefined)).toBe(DEFAULT_ENGINE_KEEP_COUNT);
		expect(normalizeEngineKeepCount(-5)).toBe(0);
		expect(normalizeEngineKeepCount(2.4)).toBe(2);
		expect(normalizeEngineKeepCount(999)).toBe(64);
	});

	it("getEngineIdleTimeoutMs 把分钟换算为毫秒，0 表示不超时", () => {
		setEngineIdleTimeoutMin(2);
		expect(getEngineIdleTimeoutMin()).toBe(2);
		expect(getEngineIdleTimeoutMs()).toBe(120_000);
		setEngineIdleTimeoutMin(0);
		expect(getEngineIdleTimeoutMs()).toBe(0);
	});
});

describe("persistent engine LRU", () => {
	it("超过 keepCount 时回收最老的闲置引擎，忙的跳过", () => {
		setEngineKeepCount(2);
		const stopped: string[] = [];
		const a = {};
		const b = {};
		const c = {};
		owners.push(a, b, c);
		touchPersistentEngine(a, {
			isBusy: () => false,
			stop: () => {
				stopped.push("a");
			},
		});
		touchPersistentEngine(b, {
			isBusy: () => true,
			stop: () => {
				stopped.push("b");
			},
		});
		touchPersistentEngine(c, {
			isBusy: () => false,
			stop: () => {
				stopped.push("c");
			},
		});
		expect(stopped).toEqual(["a"]);
		expect(getEngineKeepCount()).toBe(2);
	});

	it("touch 会把已存在 owner 提到队尾，避免误回收", () => {
		setEngineKeepCount(2);
		const stopped: string[] = [];
		const a = {};
		const b = {};
		const c = {};
		owners.push(a, b, c);
		touchPersistentEngine(a, {
			isBusy: () => false,
			stop: () => {
				stopped.push("a");
			},
		});
		touchPersistentEngine(b, {
			isBusy: () => false,
			stop: () => {
				stopped.push("b");
			},
		});
		touchPersistentEngine(a, {
			isBusy: () => false,
			stop: () => {
				stopped.push("a");
			},
		});
		touchPersistentEngine(c, {
			isBusy: () => false,
			stop: () => {
				stopped.push("c");
			},
		});
		expect(stopped).toEqual(["b"]);
	});

	it("keepCount=0 时不驱逐", () => {
		setEngineKeepCount(0);
		const a = {};
		owners.push(a);
		const stop = vi.fn();
		touchPersistentEngine(a, { isBusy: () => false, stop });
		evictExcessPersistentEngines();
		expect(stop).not.toHaveBeenCalled();
	});
});
