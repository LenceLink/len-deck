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
});
