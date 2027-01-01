import { deviceLabel } from "../../shared/device-center/device-label";
import { apiFetch } from "./api-client";
import { appBase, appUrl } from "./base-url";
import { withToken } from "./auth-token";
import type { Translate } from "./i18n";
import { getMobileRuntime } from "./mobile-runtime";
import { randomUuid } from "./uuid";

export type DesktopTransport = "lan" | "p2p" | "turn" | "peer" | "hub" | "current";

export function desktopReportedTransport(message: {
	transport?: unknown;
	route?: unknown;
	relayed?: unknown;
}): DesktopTransport | undefined {
	if (message.transport === "p2p") {
		if (message.relayed === true) return "turn";
		if (message.route === "peer") return "peer";
		return "p2p";
	}
	if (message.transport === "lan" || message.transport === "hub") return message.transport;
}

export function desktopTransportLabel(transport: DesktopTransport | undefined, t: Translate) {
	switch (transport) {
		case "lan":
			return t("desktop.lan");
		case "p2p":
			return t("desktop.p2p");
		case "turn":
			return "TURN";
		case "peer":
			return t("connected");
		case "hub":
			return t("desktop.hub");
		case "current":
			return t("desktop.currentConnection");
		default:
			return t("desktop.connecting");
	}
}

export function pageDeviceId(): string | undefined {
	return appBase().match(/\/(?:device|device-lan)\/([a-z0-9][a-z0-9-]{0,62})\/__relay\/[a-f0-9]{64}\/$/)?.[1];
}

export const TUNNEL_DESKTOP_UNAVAILABLE_CODE = "tunnel_desktop_unavailable";

function createTaggedError(message: string, code: string): Error & { code: string } {
	const error = new Error(message) as Error & { code: string };
	error.code = code;
	return error;
}

export async function openPageDesktop(
	t: Translate,
	name: string,
	signal?: AbortSignal,
	options?: { allowTunnelFallback?: boolean; onlyIfAvailable?: boolean },
) {
	const id = pageDeviceId();
	if (!id) return;
	const initialRevision = revision;
	if (desktopAccess) return;
	const timeoutSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000);
	if (options?.onlyIfAvailable) {
		// 自动展开前先探测目标设备是否支持并已启用远程桌面，避免无桌面主机弹出报错卡片
		const desktopStatusResponse = await apiFetch("/api/device-desktop/status", { signal: timeoutSignal }).catch(
			() => null,
		);
		if (signal?.aborted || revision !== initialRevision || desktopAccess) return;
		if (!desktopStatusResponse?.ok) return;
		const desktopStatus = await desktopStatusResponse.json().catch(() => null);
		if (signal?.aborted || revision !== initialRevision || desktopAccess) return;
		if (desktopStatus?.available !== true) return;
	}
	const response = await apiFetch("/api/device-center/chat-status", { signal: timeoutSignal });
	if (!response.ok) {
		if (response.status === 403) {
			const body = await response
				.clone()
				.json()
				.catch(() => null);
			if (body?.code === "tunnel_path_forbidden") {
				if (!options?.allowTunnelFallback) {
					throw createTaggedError("Remote desktop preview unavailable", TUNNEL_DESKTOP_UNAVAILABLE_CODE);
				}
				// 隧道访客禁访问 /api/device-center/*，但 full 档位允许当前设备桌面；先 HEAD 探测 /desktop-preview 区分 full 与 readonly
				const probe = await apiFetch("/desktop-preview", {
					method: "HEAD",
					credentials: "omit",
					signal: timeoutSignal,
				}).catch(() => null);
				if (signal?.aborted || revision !== initialRevision || desktopAccess) return;
				if (!probe?.ok) {
					throw createTaggedError("Remote desktop preview unavailable", TUNNEL_DESKTOP_UNAVAILABLE_CODE);
				}
				await openDeviceAccess(id, "", true, t, false, name);
				return;
			}
		}
		throw new Error("Device status unavailable");
	}
	const status = await response.json();
	if (signal?.aborted || revision !== initialRevision || desktopAccess) return;
	await openDeviceAccess(
		id,
		typeof status.hubUrl === "string" ? status.hubUrl : "",
		true,
		t,
		false,
		deviceLabel(status.name, status.remark, name),
	);
}

export type DesktopAccess = {
	id: string;
	hubUrl: string;
	name?: string;
	revision: number;
	mode: "preview" | "live";
	local?: boolean;
	groupId?: string;
};
/** Only the app's own fixed desktop page may keep the host origin; relayed pages remain opaque. */
export function isLocalDesktopAccess(access: DesktopAccess): boolean {
	return access.local === true && !pageDeviceId();
}
let desktopAccess: DesktopAccess | null = null;
let revision = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
export const subscribeDesktopAccess = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
export const getDesktopAccess = () => desktopAccess;
export function closeDesktopAccess(expected: DesktopAccess) {
	if (desktopAccess?.revision !== expected.revision) return;
	desktopAccess = null;
	notify();
}
export function setDesktopMode(expected: DesktopAccess, mode: DesktopAccess["mode"]) {
	if (desktopAccess?.revision !== expected.revision) return;
	desktopAccess = { ...desktopAccess, mode };
	notify();
	if (mode === "preview") window.dispatchEvent(new Event("pi:desktop-open"));
}
export async function requestDeviceAccessUrl(
	id: string,
	hubUrl: string,
	desktop: boolean,
	t: Translate,
	preview = false,
	signal?: AbortSignal,
	local = false,
) {
	if (desktop && (local || id === pageDeviceId())) {
		return {
			url: new URL(withToken(appUrl(preview ? "/desktop-preview" : "/desktop")), window.location.href).href,
			transport: "current" as const,
			fallbackOrigin: undefined,
		};
	}
	if (desktop && pageDeviceId()) {
		const url = new URL(appUrl("/__desktop_target"), window.location.href);
		url.searchParams.set("device", id);
		url.searchParams.set("preview", preview ? "1" : "0");
		return { url: url.href, transport: "hub" as const, fallbackOrigin: undefined };
	}
	const response = await apiFetch(`/api/device-center/devices/${encodeURIComponent(id)}/open`, {
		method: "POST",
		body: { preferLan: true, desktop, basePath: new URL(appUrl("/"), window.location.href).pathname },
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
	});
	if (!response.ok) throw new Error(t("deviceAccessOpenFailed"));
	const data = await response.json();
	const direct = data.transport === "lan" || data.transport === "p2p";
	const url = direct ? new URL(appUrl(data.url), window.location.href) : new URL(data.url);
	const directEndpoint = new URL(appUrl(`/device-lan/${id}/__open`), window.location.href);
	let allowedLocation = false;
	if (direct) {
		allowedLocation =
			typeof data.url === "string" &&
			/^\/device-lan\/[a-z0-9][a-z0-9-]{0,62}\/__open\?ticket=[a-f0-9]{64}$/.test(data.url) &&
			url.origin === directEndpoint.origin &&
			url.pathname === directEndpoint.pathname;
	} else {
		let hub: URL;
		try {
			hub = new URL(hubUrl);
		} catch {
			throw new Error(t("deviceAccessOpenFailed"));
		}
		allowedLocation =
			url.hostname === hub.hostname &&
			(url.pathname === "/__device/open" ||
				(url.origin === hub.origin && url.pathname === `/device/${encodeURIComponent(id)}/__open`));
	}
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !allowedLocation)
		throw new Error("Invalid device access URL");
	url.searchParams.delete("next");
	if (desktop) url.searchParams.set("next", preview ? "/desktop-preview" : "/desktop");
	return {
		url: url.href,
		transport: desktopReportedTransport(data) ?? ("hub" as const),
		fallbackOrigin: data.fallbackOrigin,
	};
}

export async function openDeviceAccess(
	id: string,
	hubUrl: string,
	desktop: boolean,
	t: Translate,
	detached = false,
	name?: string,
	presentation?: { mode?: DesktopAccess["mode"]; local?: boolean; groupId?: string },
) {
	const mobile = getMobileRuntime();
	if (mobile) {
		if (!mobile.deviceAdapter) throw new Error("Native device access is unavailable");
		await mobile.deviceAdapter.openDevice(id, hubUrl);
		return;
	}
	if (desktop && !detached) {
		desktopAccess = {
			id,
			hubUrl,
			name,
			revision: ++revision,
			...presentation,
			mode: presentation?.mode ?? "preview",
		};
		notify();
		window.dispatchEvent(new Event("pi:desktop-open"));
		return;
	}
	if (desktop && detached && pageDeviceId() && window.parent !== window) {
		await openPortalDesktop(t, id);
		return;
	}
	const shell = (window as unknown as { piDesktop?: { openHub?: (url: string) => Promise<boolean> } }).piDesktop;
	const tab = shell?.openHub ? null : window.open("about:blank", "_blank");
	if (!shell?.openHub && !tab) throw new Error(t("deviceAccessPopupBlocked"));
	if (tab) {
		// 取票要一次网络往返：先写一张「正在打开」的静态页，用户不会对着空白标签页发呆；
		// 取票失败时这个标签页会被关掉，不会留下一张白板。
		const openingText = t("deviceAccessOpening")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;");
		try {
			tab.document.open();
			tab.document.write(
				`<!doctype html><meta charset="utf-8"><title>${openingText}</title>` +
					'<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#0d0e12;color:#9aa1b4;font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}</style>' +
					`<body>${openingText}</body>`,
			);
			tab.document.close();
		} catch {}
		tab.opener = null;
	}
	try {
		const target = await requestDeviceAccessUrl(id, hubUrl, desktop, t, false, undefined, presentation?.local);
		const url = new URL(target.url);
		if (shell?.openHub) {
			if (target.transport !== "hub") {
				if (hubUrl) {
					try {
						url.searchParams.set("hub", new URL(hubUrl).origin);
					} catch {}
				}
				if (typeof target.fallbackOrigin === "string") url.searchParams.set("portal", target.fallbackOrigin);
			}
			if (!(await shell.openHub(url.href))) throw new Error(t("deviceAccessWindowFailed"));
		} else if (tab) tab.location.replace(url.href);
	} catch (error) {
		tab?.close();
		throw error;
	}
}

function openPortalDesktop(t: Translate, deviceId: string): Promise<void> {
	const requestId = randomUuid();
	const origin = new URL(appUrl("/"), window.location.href).origin;
	return new Promise((resolve, reject) => {
		const finish = (error?: string) => {
			clearTimeout(timer);
			window.removeEventListener("message", receive);
			if (error) reject(new Error(error));
			else resolve();
		};
		const unavailable = t("deviceAccessTabFailed");
		const receive = (event: MessageEvent) => {
			if (
				event.source !== window.parent ||
				event.origin !== origin ||
				event.data?.type !== "device-desktop-open-result" ||
				event.data.requestId !== requestId
			)
				return;
			finish(
				event.data.ok === true ? undefined : event.data.error === "popup" ? t("deviceAccessPopupBlocked") : unavailable,
			);
		};
		const timer = setTimeout(() => finish(unavailable), 30000);
		window.addEventListener("message", receive);
		window.parent.postMessage({ type: "device-desktop-open", requestId, deviceId }, origin);
	});
}
