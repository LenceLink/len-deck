import { afterEach, describe, expect, it, vi } from "vitest";
import {
	configureMobileRuntime,
	consumeMobileNotificationTarget,
	getMobileRuntime,
	isMobileServerUrl,
	MOBILE_RUNTIME_UPDATED,
	openMobileNotificationTarget,
	updateMobileRuntimeEndpoint,
} from "../../web/src/mobile-runtime";
import { renewHubDeviceAccess, type DeviceAccess } from "../../mobile/src/hub";
import { CAPABILITY_RENEW_AFTER_MS, createCapabilityRenewer } from "../../mobile/src/capability-renew";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("mobile capability silent renewal (DF-04d)", () => {
	it("updateMobileRuntimeEndpoint swaps serverUrl/token in place, preserves adapters/notifications and emits update event", () => {
		const events: CustomEvent[] = [];
		vi.stubGlobal("window", {
			dispatchEvent: (event: Event) => {
				events.push(event as CustomEvent);
				return true;
			},
		});
		const openNativeSettings = vi.fn();
		const oldUrl = "https://hub.example.com/device/dev-1/__relay/aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const newUrl = "https://hub.example.com/device/dev-1/__relay/bbbbbbbbbbbbbbbbbbbbbbbbbbbb";

		configureMobileRuntime({
			serverUrl: oldUrl,
			token: "",
			openNativeSettings,
		});
		openMobileNotificationTarget({
			eventId: "evt-1",
			instanceId: "inst-1",
			sessionId: "sess-1",
			clientId: "cli-1",
			conversationId: "conv-1",
		});

		const changed = updateMobileRuntimeEndpoint({ serverUrl: newUrl, token: "" });
		expect(changed).toBe(true);
		expect(getMobileRuntime()?.serverUrl).toBe(newUrl);
		expect(getMobileRuntime()?.openNativeSettings).toBe(openNativeSettings);
		expect(isMobileServerUrl(`${newUrl}/ws`)).toBe(true);
		expect(isMobileServerUrl(`${oldUrl}/ws`)).toBe(false);
		// 同设备续期不应丢失未消费的通知跳转目标
		expect(consumeMobileNotificationTarget()?.eventId).toBe("evt-1");
		const updateEvents = events.filter((e) => e.type === MOBILE_RUNTIME_UPDATED);
		expect(updateEvents).toHaveLength(1);
		expect(updateEvents[0].detail).toEqual({ serverUrl: newUrl, previousServerUrl: oldUrl });
	});

	it("renewHubDeviceAccess uses /access/renew and falls back to /access on legacy 404 Hub", async () => {
		const connection = { serverUrl: "https://hub.example.com", token: "native-token" };
		const oldUrl = "https://hub.example.com/device/first/__relay/aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const newUrl = "https://hub.example.com/device/first/__relay/cccccccccccccccccccccccccccc";

		// 1) 新版 Hub 命中 /access/renew
		const modernFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe("https://hub.example.com/api/mobile-hub/devices/first/access/renew");
			expect(JSON.parse(String(init?.body))).toEqual({ previousServerUrl: oldUrl });
			return new Response(
				JSON.stringify({
					device: { id: "first", name: "First" },
					serverUrl: newUrl,
					token: "",
					expiresAt: Date.now() + 8 * 60 * 60_000,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const modern = await renewHubDeviceAccess(connection, "first", oldUrl, modernFetch);
		expect(modern.serverUrl).toBe(newUrl);
		expect(modern.expiresAt).toBeGreaterThan(Date.now());

		// 2) 老版 Hub 返回 404 自动回退 /access
		const calls: string[] = [];
		const legacyFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			calls.push(url);
			if (url.endsWith("/access/renew")) {
				return new Response(JSON.stringify({ error: "Mobile route missing" }), { status: 404 });
			}
			return new Response(
				JSON.stringify({
					device: { id: "first", name: "First" },
					serverUrl: newUrl,
					token: "",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		const legacy = await renewHubDeviceAccess(connection, "first", oldUrl, legacyFetch);
		expect(legacy.serverUrl).toBe(newUrl);
		expect(calls).toEqual([
			"https://hub.example.com/api/mobile-hub/devices/first/access/renew",
			"https://hub.example.com/api/mobile-hub/devices/first/access",
		]);
	});

	it("createCapabilityRenewer deduplicates in-flight renewals and classifies 401/404/503 fallbacks", async () => {
		let clock = 1_000_000;
		const applied: DeviceAccess[] = [];
		const onAuthExpired = vi.fn();
		const onDeviceUnavailable = vi.fn();
		const renewedAccess: DeviceAccess = {
			device: { id: "first", name: "First" },
			serverUrl: "https://hub.example.com/device/first/__relay/dddddddddddddddddddddddddddd",
			token: "",
			expiresAt: clock + CAPABILITY_RENEW_AFTER_MS + 8 * 60 * 60_000,
		};

		let resolveRenew!: (value: DeviceAccess) => void;
		const renew = vi.fn(
			() =>
				new Promise<DeviceAccess>((resolve) => {
					resolveRenew = resolve;
				}),
		);

		const renewer = createCapabilityRenewer({
			renew,
			applyEndpoint: (access) => applied.push(access),
			onAuthExpired,
			onDeviceUnavailable,
			now: () => clock,
		});

		renewer.record("first", {
			serverUrl: "https://hub.example.com/device/first/__relay/aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		});
		expect(renewer.isDue()).toBe(false);
		expect(await renewer.maybeRenew()).toEqual({ status: "skipped" });

		// 超过 7.5h，并发唤醒只发一次请求（单飞）
		clock += CAPABILITY_RENEW_AFTER_MS + 1000;
		expect(renewer.isDue()).toBe(true);
		const p1 = renewer.maybeRenew();
		const p2 = renewer.maybeRenew();
		expect(renew).toHaveBeenCalledTimes(1);
		resolveRenew(renewedAccess);
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1.status).toBe("renewed");
		expect(r2.status).toBe("renewed");
		expect(applied).toEqual([renewedAccess]);
		expect(renewer.isDue()).toBe(false);

		// 503 离线：静默保留现场返回 retryable_error
		const offlineRenewer = createCapabilityRenewer({
			renew: async () => {
				throw Object.assign(new Error("Device offline"), { status: 503 });
			},
			applyEndpoint: () => {},
			onAuthExpired,
			onDeviceUnavailable,
			now: () => clock,
		});
		offlineRenewer.record("first", { serverUrl: renewedAccess.serverUrl });
		expect((await offlineRenewer.maybeRenew(true)).status).toBe("retryable_error");
		expect(onAuthExpired).not.toHaveBeenCalled();
		expect(onDeviceUnavailable).not.toHaveBeenCalled();

		// 404 解绑：触发 onDeviceUnavailable
		const missingRenewer = createCapabilityRenewer({
			renew: async () => {
				throw Object.assign(new Error("Device not found"), { status: 404 });
			},
			applyEndpoint: () => {},
			onAuthExpired,
			onDeviceUnavailable,
			now: () => clock,
		});
		missingRenewer.record("first", { serverUrl: renewedAccess.serverUrl });
		expect((await missingRenewer.maybeRenew(true)).status).toBe("device_unavailable");
		expect(onDeviceUnavailable).toHaveBeenCalledTimes(1);

		// 401 登录过期：触发 onAuthExpired
		const expiredRenewer = createCapabilityRenewer({
			renew: async () => {
				throw Object.assign(new Error("Auth expired"), { status: 401 });
			},
			applyEndpoint: () => {},
			onAuthExpired,
			onDeviceUnavailable,
			now: () => clock,
		});
		expiredRenewer.record("first", { serverUrl: renewedAccess.serverUrl });
		expect((await expiredRenewer.maybeRenew(true)).status).toBe("auth_expired");
		expect(onAuthExpired).toHaveBeenCalledTimes(1);

		// clear/record 代际失效：旧 in-flight 完成后不应覆盖新一轮记录
		let finishStale!: (v: DeviceAccess) => void;
		const staleApplied: DeviceAccess[] = [];
		const genRenewer = createCapabilityRenewer({
			renew: () =>
				new Promise<DeviceAccess>((resolve) => {
					finishStale = resolve;
				}),
			applyEndpoint: (a) => staleApplied.push(a),
			now: () => clock,
		});
		genRenewer.record("first", { serverUrl: renewedAccess.serverUrl });
		const stalePromise = genRenewer.maybeRenew(true);
		genRenewer.clear();
		genRenewer.record("first", {
			serverUrl: "https://hub.example.com/device/first/__relay/eeeeeeeeeeeeeeeeeeeeeeeeeeee",
		});
		finishStale(renewedAccess);
		expect(await stalePromise).toEqual({ status: "skipped" });
		expect(staleApplied).toHaveLength(0);
	});
});
