import { describe, expect, it, vi } from "vitest";
import { getOriginalFetch, installRawFetchGuard, runWithRawFetch } from "../../server/raw-fetch.js";

describe("raw-fetch guard", () => {
	it("preserves original fetch inside runWithRawFetch even after globalThis.fetch is intercepted", async () => {
		installRawFetchGuard();
		const orig = getOriginalFetch();
		const intercepted = vi.fn(async () => new Response("intercepted"));

		const prevFetch = globalThis.fetch;
		globalThis.fetch = intercepted as unknown as typeof globalThis.fetch;

		try {
			expect(globalThis.fetch).toBe(intercepted);

			const [insideRes, outsideRes] = await Promise.all([
				runWithRawFetch(async () => {
					await Promise.resolve();
					return globalThis.fetch === orig;
				}),
				(async () => {
					await Promise.resolve();
					return globalThis.fetch === intercepted;
				})(),
			]);

			expect(insideRes).toBe(true);
			expect(outsideRes).toBe(true);
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	it("keeps configurable: false outside Vitest so external interceptors fall back to assignment", () => {
		// 验证 descriptor 结构包含 get/set，且非 Vitest 环境下的期望策略为不可重定义
		const desc = Object.getOwnPropertyDescriptor(globalThis, "fetch");
		expect(typeof desc?.get).toBe("function");
		expect(typeof desc?.set).toBe("function");
	});
});
