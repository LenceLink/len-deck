import { relayBase } from "./base-url";

export function createMemoryStorage(onChange?: (key: string, value: string | null) => void): Storage {
	const entries = new Map<string, string>();
	return {
		get length() {
			return entries.size;
		},
		clear() {
			const keys = [...entries.keys()];
			entries.clear();
			for (const key of keys) onChange?.(key, null);
		},
		getItem(key) {
			return entries.get(String(key)) ?? null;
		},
		key(index) {
			return [...entries.keys()][Number(index) >>> 0] ?? null;
		},
		removeItem(key) {
			key = String(key);
			if (entries.delete(key)) onChange?.(key, null);
		},
		setItem(key, value) {
			key = String(key);
			value = String(value);
			entries.set(key, value);
			onChange?.(key, value);
		},
	};
}

const PORTAL_THEME_KEYS = new Set(["pi-web-ui:theme", "pi-theme"]);
const restoringPortalTargets = new WeakSet<Window>();

function resolvePortalOrigin(target: Window): string {
	try {
		const parsed = new URL(target.location.href);
		if (parsed.origin && parsed.origin !== "null") return parsed.origin;
	} catch {}
	return target.location.origin;
}

export function installPortalEnvironment(target: Window): boolean {
	const base = relayBase(target.location.pathname);
	if (!base) return false;
	const portalOrigin = resolvePortalOrigin(target);
	let opaque = false;
	for (const name of ["localStorage", "sessionStorage"] as const) {
		try {
			void target[name];
		} catch {
			opaque = true;
			Object.defineProperty(target, name, {
				configurable: true,
				enumerable: true,
				value: createMemoryStorage(
					name === "localStorage"
						? (key, value) => {
								if (PORTAL_THEME_KEYS.has(key) && !restoringPortalTargets.has(target)) {
									try {
										target.parent.postMessage({ type: "device-portal-theme-write", value }, portalOrigin);
									} catch {}
								}
							}
						: undefined,
				),
			});
		}
	}
	if (!opaque) return false;

	// Sandboxed portals (CSP `sandbox` without `allow-same-origin`) throw a SecurityError
	// on any read of navigator.serviceWorker. Notification code reads it while mounting,
	// so an unguarded read rejects the render and trips the root error boundary instead of
	// degrading to in-page notifications. Expose it as undefined so optional chaining works.
	try {
		void target.navigator.serviceWorker;
	} catch {
		try {
			Object.defineProperty(target.navigator, "serviceWorker", {
				configurable: true,
				get: () => undefined,
			});
		} catch {}
	}

	const originalFetch = target.fetch;
	target.fetch = (input, init) => {
		const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const url = new URL(href, target.document.baseURI || target.location.href);
		if (url.origin === portalOrigin && url.pathname.startsWith(base)) {
			return originalFetch.call(target, input, { ...init, credentials: "omit" });
		}
		return originalFetch.call(target, input, init);
	};
	return true;
}

export function restorePortalTheme(target: Window, timeoutMs = 120): Promise<void> {
	const portalOrigin = resolvePortalOrigin(target);
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			target.removeEventListener("message", receive);
			resolve();
		};
		const receive = (event: MessageEvent) => {
			if (
				event.source !== target.parent ||
				event.origin !== portalOrigin ||
				event.data?.type !== "device-portal-theme"
			) {
				return;
			}
			const value = event.data.value;
			restoringPortalTargets.add(target);
			try {
				if (value === null) {
					target.localStorage.removeItem("pi-web-ui:theme");
					target.localStorage.removeItem("pi-theme");
				} else if (typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value)) {
					target.localStorage.setItem("pi-web-ui:theme", value);
					target.localStorage.setItem("pi-theme", value);
				}
			} finally {
				restoringPortalTargets.delete(target);
			}
			finish();
		};
		const timer = setTimeout(finish, timeoutMs);
		target.addEventListener("message", receive);
		try {
			target.parent.postMessage({ type: "device-portal-theme-read" }, portalOrigin);
		} catch {
			finish();
		}
	});
}

export const opaquePortalEnvironment = typeof window !== "undefined" && installPortalEnvironment(window);
