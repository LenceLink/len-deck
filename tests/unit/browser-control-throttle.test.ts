// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Translate } from "../../web/src/i18n";

const t = ((key: string) => key) as unknown as Translate;

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
});

afterEach(() => {
	delete (globalThis as unknown as Record<string, unknown>).__piWebUiHost;
	delete (window as unknown as Record<string, unknown>).piDesktop;
	vi.useRealTimers();
});

describe("pokeBrowserControl 节流", () => {
	it("发起请求前先记录时间：未装扩展时节流窗口内不重复请求", async () => {
		const mod = await import("../../web/src/browser-control");
		const pageCall = vi.fn(async () => ({ ok: false, error: "扩展未安装" }));
		(globalThis as unknown as Record<string, unknown>).__piWebUiHost = { pageCall };

		mod.pokeBrowserControl(t);
		await vi.advanceTimersByTimeAsync(0);
		expect(pageCall).toHaveBeenCalledTimes(1);

		mod.pokeBrowserControl(t);
		await vi.advanceTimersByTimeAsync(0);
		expect(pageCall).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(5000);
		mod.pokeBrowserControl(t);
		await vi.advanceTimersByTimeAsync(0);
		expect(pageCall).toHaveBeenCalledTimes(2);
	});
});
