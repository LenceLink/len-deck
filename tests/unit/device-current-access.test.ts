// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

import { interpolate, type Translate } from "../../web/src/i18n.js";
import { en, zh } from "../../web/src/i18n/catalog.js";
const tEn: Translate = (key, vars) => interpolate(en[key as keyof typeof en] ?? String(key), vars);
const tZh: Translate = (key, vars) => interpolate(zh[key as keyof typeof zh] ?? String(key), vars);
const state = vi.hoisted(() => ({ base: "/" }));
vi.mock("../../web/src/base-url.js", () => ({
	appBase: () => state.base,
	appUrl: (path: string) => state.base + path.replace(/^\//, ""),
}));
import {
	pageDeviceId,
	requestDeviceAccessUrl,
	openPageDesktop,
	getDesktopAccess,
	closeDesktopAccess,
} from "../../web/src/device-access.js";
afterEach(() => {
	const access = getDesktopAccess();
	if (access) closeDesktopAccess(access);
	state.base = "/";
	vi.unstubAllGlobals();
});
it.each(["/device", "/device-lan", "/apps/pi/device-lan"])(
	"uses the current capability for preview and control under %s",
	async (prefix) => {
		state.base = `${prefix}/mac/__relay/${"b".repeat(64)}/`;
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		expect(pageDeviceId()).toBe("mac");
		for (const preview of [true, false]) {
			const target = await requestDeviceAccessUrl("mac", "", true, tEn, preview);
			expect(new URL(target.url).pathname).toBe(state.base + (preview ? "desktop-preview" : "desktop"));
			expect(target.transport).toBe("current");
		}
		expect(fetcher).not.toHaveBeenCalled();
	},
);
it("does not mistake the controller or a malformed capability for the remote host", () => {
	for (const base of ["/", "/pi/", "/device/mac/", "/device/mac/__relay/fake/"]) {
		state.base = base;
		expect(pageDeviceId()).toBeUndefined();
	}
});
it("loads the host binding before showing its desktop and respects cancellation", async () => {
	state.base = `/device/mac/__relay/${"b".repeat(64)}/`;
	const controller = new AbortController();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({
			ok: true,
			json: async () => {
				controller.abort();
				return { hubUrl: "https://hub.example" };
			},
		})),
	);
	await openPageDesktop(tEn, "Mac", controller.signal);
	expect(getDesktopAccess()).toBeNull();
});
it("labels the host desktop with its remark and computer name", async () => {
	state.base = `/device/mac/__relay/${"b".repeat(64)}/`;
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({
			ok: true,
			json: async () => ({ hubUrl: "https://hub.example", name: "Studio-Mac", remark: "剪辑机" }),
		})),
	);
	await openPageDesktop(tZh, "当前设备");
	expect(getDesktopAccess()?.name).toBe("剪辑机 · Studio-Mac");
});
it("falls back to HEAD /desktop-preview when tunnel forbids chat-status", async () => {
	state.base = `/device/mac/__relay/${"b".repeat(64)}/`;
	const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
		if (input.includes("/api/device-center/chat-status")) {
			return new Response(JSON.stringify({ code: "tunnel_path_forbidden" }), { status: 403 });
		}
		if (input.includes("/desktop-preview") && init?.method === "HEAD") {
			return new Response(null, { status: 200 });
		}
		return new Response(null, { status: 404 });
	});
	vi.stubGlobal("fetch", fetcher);
	await openPageDesktop(tZh, "当前设备", undefined, { allowTunnelFallback: true });
	expect(getDesktopAccess()?.id).toBe("mac");
	expect(fetcher).toHaveBeenCalledTimes(2);
});
it("throws tunnel_desktop_unavailable when readonly tunnel blocks desktop-preview", async () => {
	state.base = `/device/mac/__relay/${"b".repeat(64)}/`;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string) => {
			if (input.includes("/api/device-center/chat-status")) {
				return new Response(JSON.stringify({ code: "tunnel_path_forbidden" }), { status: 403 });
			}
			return new Response(null, { status: 403 });
		}),
	);
	await expect(openPageDesktop(tZh, "当前设备", undefined, { allowTunnelFallback: true })).rejects.toMatchObject({
		code: "tunnel_desktop_unavailable",
	});
	expect(getDesktopAccess()).toBeNull();
});
it("skips auto-opening desktop preview when remote host reports desktop unavailable", async () => {
	state.base = `/device/linux/__relay/${"b".repeat(64)}/`;
	const fetcher = vi.fn(async (input: string) => {
		if (input.includes("/api/device-desktop/status")) {
			return new Response(JSON.stringify({ enabled: false, supported: false, available: false }), { status: 200 });
		}
		return new Response(JSON.stringify({ hubUrl: "https://hub.example", name: "instance-arm" }), { status: 200 });
	});
	vi.stubGlobal("fetch", fetcher);
	await openPageDesktop(tZh, "当前设备", undefined, { onlyIfAvailable: true });
	expect(getDesktopAccess()).toBeNull();
	expect(fetcher).toHaveBeenCalledTimes(1);
});
it("skips auto-opening desktop preview when desktop status endpoint is blocked or fails", async () => {
	state.base = `/device/linux/__relay/${"b".repeat(64)}/`;
	const fetcher = vi.fn(async () => new Response(null, { status: 403 }));
	vi.stubGlobal("fetch", fetcher);
	await openPageDesktop(tZh, "当前设备", undefined, { onlyIfAvailable: true });
	expect(getDesktopAccess()).toBeNull();
	expect(fetcher).toHaveBeenCalledTimes(1);
});
it("auto-opens desktop preview when remote host reports desktop available", async () => {
	state.base = `/device/mac/__relay/${"b".repeat(64)}/`;
	const fetcher = vi.fn(async (input: string) => {
		if (input.includes("/api/device-desktop/status")) {
			return new Response(JSON.stringify({ enabled: true, supported: true, available: true }), { status: 200 });
		}
		return new Response(JSON.stringify({ hubUrl: "https://hub.example", name: "Studio-Mac" }), { status: 200 });
	});
	vi.stubGlobal("fetch", fetcher);
	await openPageDesktop(tZh, "当前设备", undefined, { onlyIfAvailable: true });
	expect(getDesktopAccess()?.name).toBe("Studio-Mac");
	expect(fetcher).toHaveBeenCalledTimes(2);
});
