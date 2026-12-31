export type MobilePushPermission = "default" | "granted" | "denied";

export interface MobilePushState {
	supported: boolean;
	permission: MobilePushPermission;
	enabled: boolean;
	kinds?: MobileNotifyKind[];
}

export type MobileNotifyKind = "question" | "done" | "subagentDone" | "start" | "error" | "approval";

export interface MobilePushAdapter {
	getState(): MobilePushState;
	subscribe(listener: () => void): () => void;
	requestPermission(): Promise<MobilePushPermission>;
	setEnabled(enabled: boolean): Promise<void>;
	setKinds?(kinds: MobileNotifyKind[]): Promise<void>;
	openSettings?(): void;
}

export interface MobileDeviceAdapter {
	openDevice(deviceId: string, hubUrl: string): Promise<void>;
	openDeviceCenter(): void;
}

export interface MobileRuntimeConfig {
	serverUrl: string;
	/** Kept in memory; the shell owns secure persistence. */
	token: string;
	pushAdapter?: MobilePushAdapter;
	deviceAdapter?: MobileDeviceAdapter;
	/** 打开手机壳原生设置面板（连接与通知 / 手机文件）。 */
	openNativeSettings?: () => void;
}

export interface MobileNotificationTarget {
	eventId: string;
	instanceId: string;
	sessionId: string;
	clientId?: string;
	conversationId?: string;
}

export function mobileNotificationRequest(target: MobileNotificationTarget, currentClientId: string) {
	if (!target || typeof target.clientId !== "string" || typeof target.conversationId !== "string") return null;
	if (!target.clientId || !target.conversationId) return null;
	// 跨端目标优先走全局会话统一附着入口（旧 open_shared_conversation 仍由服务端兼容）
	return target.clientId === currentClientId
		? { type: "switch_conversation" as const, id: target.conversationId }
		: { type: "attach_conversation" as const, conversationId: target.conversationId };
}

export const MOBILE_NOTIFICATION_OPEN = "pi-mobile:notification-open";
export const MOBILE_RUNTIME_UPDATED = "pi-mobile:runtime-updated";
let pendingNotification: Readonly<MobileNotificationTarget> | null = null;

export function openMobileNotificationTarget(target: MobileNotificationTarget): void {
	if (!runtime) return;
	pendingNotification = Object.freeze({ ...target });
	const browser = (globalThis as unknown as { window?: { dispatchEvent(event: Event): boolean } }).window;
	browser?.dispatchEvent(new CustomEvent(MOBILE_NOTIFICATION_OPEN, { detail: pendingNotification }));
}

export function hasPendingMobileNotificationTarget(): boolean {
	return pendingNotification !== null;
}

export function consumeMobileNotificationTarget(): Readonly<MobileNotificationTarget> | null {
	const target = pendingNotification;
	pendingNotification = null;
	return target;
}

let runtime: Readonly<MobileRuntimeConfig> | null = null;
let installedFetch: typeof globalThis.fetch | null = null;

export function getMobileRuntime(): Readonly<MobileRuntimeConfig> | null {
	return runtime;
}

export function isMobileRuntime(): boolean {
	return runtime !== null;
}

/** Match the configured service origin and path boundary, including WebSockets. */
export function isMobileServerUrl(input: string | URL): boolean {
	if (!runtime) return false;
	try {
		const url = new URL(input);
		if (url.protocol === "wss:") url.protocol = "https:";
		else if (url.protocol === "ws:") url.protocol = "http:";
		const base = new URL(`${runtime.serverUrl}/`);
		return (
			!url.username &&
			!url.password &&
			url.origin === base.origin &&
			(url.pathname === base.pathname.slice(0, -1) || url.pathname.startsWith(base.pathname))
		);
	} catch {
		return false;
	}
}

function normalizeMobileEndpoint(serverUrl: string, token: string): { serverUrl: string; token: string } {
	const base = new URL(serverUrl.trim());
	if (
		!["http:", "https:"].includes(base.protocol) ||
		base.username ||
		base.password ||
		base.search ||
		base.hash ||
		/[\r\n]/.test(token)
	) {
		throw new Error("Invalid mobile service configuration");
	}
	return { serverUrl: base.href.replace(/\/+$/, ""), token: token.trim() };
}

function emitRuntimeUpdated(serverUrl: string, previousServerUrl: string): void {
	const browser = (globalThis as unknown as { window?: { dispatchEvent(event: Event): boolean } }).window;
	browser?.dispatchEvent(
		new CustomEvent(MOBILE_RUNTIME_UPDATED, {
			detail: { serverUrl, previousServerUrl },
		}),
	);
}

/**
 * 动态替换移动端运行时端点（例如 Hub capability 静默续期），保留适配器与未消费通知目标，
 * 并广播事件促使 WebSocket 与前端请求无缝切换到新端点。
 */
export function updateMobileRuntimeEndpoint(patch: { serverUrl: string; token: string }): boolean {
	if (!runtime) return false;
	const { serverUrl, token } = normalizeMobileEndpoint(patch.serverUrl, patch.token);
	const previousServerUrl = runtime.serverUrl;
	const changed = previousServerUrl !== serverUrl || runtime.token !== token;
	runtime = Object.freeze({ ...runtime, serverUrl, token });
	if (changed) emitRuntimeUpdated(serverUrl, previousServerUrl);
	return changed;
}

/** Only service fetches receive the bearer token. Redirects cannot forward it elsewhere. */
export function configureMobileRuntime(config: MobileRuntimeConfig): void {
	const { serverUrl, token } = normalizeMobileEndpoint(config.serverUrl, config.token);
	const previousServerUrl = runtime?.serverUrl ?? null;
	if (previousServerUrl && previousServerUrl !== serverUrl) pendingNotification = null;
	runtime = Object.freeze({ ...config, serverUrl, token });
	if (previousServerUrl && previousServerUrl !== serverUrl) emitRuntimeUpdated(serverUrl, previousServerUrl);
	if (globalThis.fetch === installedFetch) return;
	const fetchService = globalThis.fetch.bind(globalThis);
	installedFetch = (input, init) => {
		const request = typeof Request !== "undefined" && input instanceof Request ? input : null;
		const url = request ? request.url : String(input);
		if (!runtime?.token || !isMobileServerUrl(url)) return fetchService(input, init);
		const headers = new Headers(init?.headers ?? request?.headers);
		headers.set("Authorization", `Bearer ${runtime.token}`);
		return fetchService(input, { ...init, headers, credentials: "omit", redirect: "error" });
	};
	globalThis.fetch = installedFetch;
}
