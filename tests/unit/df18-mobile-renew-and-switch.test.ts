import { afterEach, describe, expect, it, vi } from "vitest";
import { createCapabilityRenewer } from "../../mobile/src/capability-renew.js";
import { clearPendingAccess, consumePendingAccess, savePendingAccess } from "../../mobile/src/pending-access.js";
import { configureMobileRuntime, updateMobileRuntimeEndpoint } from "../../web/src/mobile-runtime.js";

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		getItem: (key: string) => map.get(key) ?? null,
		setItem: (key: string, value: string) => {
			map.set(key, value);
		},
		removeItem: (key: string) => {
			map.delete(key);
		},
	};
}

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("DF-18 移动端切设备去重复 /access 与自动续期", () => {
	it("pending-access 同 Hub+设备在 TTL 内单次消费成功，二次消费与过期/跨设备返回 null", () => {
		const storage = memoryStorage();
		const access = {
			mode: "direct" as const,
			serverUrl: "https://dev1.example.com",
			token: "cap-1",
			expiresAt: 1_000_000,
			device: { id: "dev-1", name: "Mac", online: true, lastSeenAt: 100_000 } as any,
		};
		savePendingAccess("https://hub.example.com", "dev-1", access, 100_000, storage);
		// 跨设备不命中且立即清理
		expect(consumePendingAccess("https://hub.example.com", "dev-2", 105_000, storage)).toBeNull();
		expect(consumePendingAccess("https://hub.example.com", "dev-1", 105_000, storage)).toBeNull();

		// 同 Hub+设备在 60s 内单次消费成功，第二次返回 null
		savePendingAccess("https://hub.example.com", "dev-1", access, 100_000, storage);
		expect(consumePendingAccess("https://hub.example.com", "dev-1", 120_000, storage)).toEqual(access);
		expect(consumePendingAccess("https://hub.example.com", "dev-1", 120_000, storage)).toBeNull();

		// 超过 60s 过期不复用
		savePendingAccess("https://hub.example.com", "dev-1", access, 100_000, storage);
		expect(consumePendingAccess("https://hub.example.com", "dev-1", 161_000, storage)).toBeNull();

		// clearPendingAccess 清空残留
		savePendingAccess("https://hub.example.com", "dev-1", access, 100_000, storage);
		clearPendingAccess(storage);
		expect(consumePendingAccess("https://hub.example.com", "dev-1", 101_000, storage)).toBeNull();
	});

	it("CapabilityRenewer.nextDueInMs 返回距离下次续期的准确毫秒数", () => {
		let now = 1_000_000;
		const renewer = createCapabilityRenewer({
			renew: vi.fn(),
			applyEndpoint: vi.fn(),
			now: () => now,
		});
		expect(renewer.nextDueInMs()).toBeNull();
		renewer.record("dev-1", { serverUrl: "https://dev1.example.com", expiresAt: now + 60 * 60 * 1000 });
		// 到期前 30 分钟触发 => 剩余 30 分钟
		expect(renewer.nextDueInMs()).toBe(30 * 60 * 1000);
		now += 30 * 60 * 1000;
		expect(renewer.nextDueInMs()).toBe(0);
		expect(renewer.isDue()).toBe(true);
		renewer.clear();
		expect(renewer.nextDueInMs()).toBeNull();
	});

	it("mobile-runtime 收到 401 时触发单次 onUnauthorized 续期并用新端点+新 token 重放", async () => {
		const calls: Array<{ url: string; auth: string | null }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const auth = new Headers(init?.headers).get("Authorization");
			calls.push({ url, auth });
			if (calls.length === 1) return new Response(JSON.stringify({ error: "expired" }), { status: 401 });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as unknown as typeof fetch;

		const onUnauthorized = vi.fn(async () => {
			updateMobileRuntimeEndpoint({ serverUrl: "https://new-node.example.com", token: "fresh-token" });
			return true;
		});

		configureMobileRuntime({
			serverUrl: "https://old-node.example.com",
			token: "stale-token",
			onUnauthorized,
		});

		const res = await fetch("https://old-node.example.com/api/health", { method: "GET" });
		expect(res.status).toBe(200);
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
		expect(calls).toEqual([
			{ url: "https://old-node.example.com/api/health", auth: "Bearer stale-token" },
			{ url: "https://new-node.example.com/api/health", auth: "Bearer fresh-token" },
		]);
	});

	it("Hub 空 token 模式下收到 403 仍能续期重写 capability 路径并保留 Request 的 method/signal", async () => {
		const calls: Array<{ url: string; method: string; auth: string | null; aborted: boolean }> = [];
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const req = input instanceof Request ? input : null;
			const url = req ? req.url : typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
			const method = init?.method ?? req?.method ?? "GET";
			const auth = new Headers(init?.headers ?? req?.headers).get("Authorization");
			const aborted = Boolean((init?.signal ?? req?.signal)?.aborted);
			calls.push({ url, method, auth, aborted });
			if (calls.length === 1) return new Response("forbidden", { status: 403 });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as unknown as typeof fetch;

		const onUnauthorized = vi.fn(async () => {
			updateMobileRuntimeEndpoint({
				serverUrl: "https://hub.example.com/r/cap-new",
				token: "",
			});
			return true;
		});

		configureMobileRuntime({
			serverUrl: "https://hub.example.com/r/cap-old",
			token: "",
			onUnauthorized,
		});

		const controller = new AbortController();
		const req = new Request("https://hub.example.com/r/cap-old/api/sessions", {
			method: "POST",
			signal: controller.signal,
		});
		const res = await fetch(req);
		expect(res.status).toBe(200);
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
		expect(calls).toEqual([
			{ url: "https://hub.example.com/r/cap-old/api/sessions", method: "POST", auth: null, aborted: false },
			{ url: "https://hub.example.com/r/cap-new/api/sessions", method: "POST", auth: null, aborted: false },
		]);
	});
});
