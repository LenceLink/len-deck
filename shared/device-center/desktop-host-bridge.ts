export interface DesktopSafeAreaInsets {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

export type DesktopHapticKind = "tap" | "context" | "toggle" | "lock";
export type DesktopOrientationMode = "any" | "landscape" | "portrait";

export type DesktopHostEvent = { type: "safe-area"; insets: DesktopSafeAreaInsets } | { type: "back" };

export interface DesktopHostCapabilities {
	haptics(kind: DesktopHapticKind): void;
	setImmersive(enabled: boolean): Promise<boolean>;
	setKeepAwake(enabled: boolean): Promise<void>;
	/** 经可信宿主读取本机剪贴板纯文本（突破 opaque iframe 限制；Capacitor/Electron 可直读系统剪贴板）。 */
	readClipboardText(): Promise<string | null>;
	/** 锁定/释放屏幕方向（Web 全屏走 screen.orientation.lock，Capacitor 走原生插件；不支持返回 false）。 */
	lockOrientation(mode: DesktopOrientationMode): Promise<boolean>;
	/** 订阅宿主安全区与返回键事件（解决 Android WebView env(safe-area-inset-top)==0 与物理返回键逐层关闭）。 */
	getSafeAreaInsets(): DesktopSafeAreaInsets;
	onHostEvent(listener: (event: DesktopHostEvent) => void): () => void;
	/** 可选：Electron 壳捕获系统快捷键/鼠标侧键（抑制 Ctrl+W/Ctrl+R/app-command 后退）；纯 Web 为空操作。 */
	setShortcutCapture?(enabled: boolean): Promise<boolean>;
	/** 释放消息监听与保活哨兵，避免页面卸载或重建泄漏。 */
	dispose?(): void;
}

export interface DesktopHostWindowLike {
	parent?: { postMessage(message: unknown, targetOrigin: string): void } | DesktopHostWindowLike | null;
	postMessage?: (message: unknown, targetOrigin: string) => void;
	isSecureContext?: boolean;
	document?: {
		fullscreenElement?: unknown;
		documentElement?: { requestFullscreen?: () => Promise<void> };
		exitFullscreen?: () => Promise<void>;
	};
	navigator?: {
		vibrate?: (pattern: number | number[]) => boolean;
		wakeLock?: { request(type: "screen"): Promise<{ release?: () => Promise<void> }> };
		clipboard?: { readText?: () => Promise<string> };
	};
	screen?: {
		orientation?: { lock?: (mode: string) => Promise<void>; unlock?: () => void };
	};
	addEventListener(type: string, listener: (event: { source?: unknown; data?: unknown }) => void): void;
	removeEventListener(type: string, listener: (event: { source?: unknown; data?: unknown }) => void): void;
}

export interface DesktopHostBridgeOptions {
	timeoutMs?: number;
	/** 测试或自定义宿主可显式覆盖 window/document/navigator 引用。 */
	win?: DesktopHostWindowLike;
}

/**
 * 远程桌面统一宿主能力桥（自包含单工厂函数，可供内联脚本 .toString() 注入）。
 *
 * - 顶级页面（parent === window）：直走标准 Web API（vibrate / Fullscreen / WakeLock / Clipboard / Orientation）。
 * - 嵌套于 opaque sandbox iframe（parent !== window）：通过严格校验 event.source === window.parent 的
 *   postMessage（desktop-host-request / desktop-host-response / desktop-host-event）委托可信外层执行。
 */
export function desktopHostBridge(options: DesktopHostBridgeOptions = {}): DesktopHostCapabilities {
	const w: DesktopHostWindowLike | undefined =
		"win" in options ? options.win : (Reflect.get(globalThis, "window") as DesktopHostWindowLike | undefined);
	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? options.timeoutMs
			: 5000;
	const isNested = Boolean(w && w.parent && w.parent !== w);
	const listeners = new Set<(event: DesktopHostEvent) => void>();
	const pending = new Map<string, { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
	let insets: DesktopSafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };
	let wakeLockSentinel: { release?: () => Promise<void> } | null = null;
	let wakeLockDesired = false;
	let wakeLockSeq = 0;
	let disposed = false;
	let seq = 0;

	const cleanInsets = (raw: unknown): DesktopSafeAreaInsets | null => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const r = raw as Record<string, unknown>;
		const pick = (key: string) => {
			const n = r[key];
			return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 512 ? n : 0;
		};
		return { top: pick("top"), right: pick("right"), bottom: pick("bottom"), left: pick("left") };
	};

	const emitEvent = (event: DesktopHostEvent) => {
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {}
		}
	};

	const callHost = <T>(method: string, args: unknown, fallback: T): Promise<T> => {
		const parentWin = w?.parent;
		if (disposed || !isNested || !parentWin || typeof parentWin.postMessage !== "function")
			return Promise.resolve(fallback);
		const postMessage = parentWin.postMessage.bind(parentWin);
		const id = `dh_${++seq}_${Math.random().toString(36).slice(2, 8)}`;
		return new Promise<T>((resolve) => {
			const timer = setTimeout(() => {
				if (pending.delete(id)) resolve(fallback);
			}, timeoutMs);
			pending.set(id, {
				resolve: (value) => resolve((value === undefined ? fallback : value) as T),
				timer,
			});
			try {
				postMessage({ type: "desktop-host-request", id, method, args }, "*");
			} catch {
				clearTimeout(timer);
				pending.delete(id);
				resolve(fallback);
			}
		});
	};

	const onMessage = (event: { source?: unknown; data?: unknown }) => {
		if (!isNested || !w || event.source !== w.parent) return;
		const data = event.data as Record<string, unknown> | null;
		if (!data || typeof data !== "object") return;
		if (data.type === "desktop-host-response" && typeof data.id === "string") {
			const entry = pending.get(data.id);
			if (!entry) return;
			pending.delete(data.id);
			clearTimeout(entry.timer);
			entry.resolve(data.ok === false ? undefined : data.result);
			return;
		}
		if (data.type === "desktop-host-event") {
			if (data.event === "back") {
				emitEvent({ type: "back" });
			} else if (data.event === "safe-area") {
				const parsed = cleanInsets(data.insets);
				if (parsed) {
					insets = parsed;
					emitEvent({ type: "safe-area", insets: { ...insets } });
				}
			}
		}
	};

	if (isNested && w) {
		w.addEventListener("message", onMessage);
	}

	const webVibrate = (kind: DesktopHapticKind) => {
		try {
			const nav = w?.navigator;
			if (!nav || typeof nav.vibrate !== "function") return;
			const pattern = kind === "context" ? 25 : kind === "toggle" ? 15 : kind === "lock" ? [15, 30, 15] : 10;
			nav.vibrate(pattern);
		} catch {}
	};

	return {
		haptics(kind: DesktopHapticKind) {
			if (disposed) return;
			if (isNested && w?.parent?.postMessage) {
				try {
					w.parent.postMessage({ type: "desktop-host-request", id: "", method: "haptics", args: { kind } }, "*");
				} catch {}
				return;
			}
			webVibrate(kind);
		},
		async setImmersive(enabled: boolean): Promise<boolean> {
			if (isNested) return callHost<boolean>("setImmersive", { enabled: Boolean(enabled) }, false);
			try {
				const doc = w?.document;
				if (!doc) return false;
				if (enabled) {
					if (doc.fullscreenElement) return true;
					if (typeof doc.documentElement?.requestFullscreen === "function") {
						await doc.documentElement.requestFullscreen();
						return true;
					}
					return false;
				}
				if (doc.fullscreenElement && typeof doc.exitFullscreen === "function") {
					await doc.exitFullscreen();
				}
				return true;
			} catch {
				return false;
			}
		},
		async setKeepAwake(enabled: boolean): Promise<void> {
			if (disposed) return;
			if (isNested) {
				await callHost<void>("setKeepAwake", { enabled: Boolean(enabled) }, undefined);
				return;
			}
			const nextDesired = Boolean(enabled);
			wakeLockDesired = nextDesired;
			const reqSeq = ++wakeLockSeq;
			try {
				if (!nextDesired) {
					const s = wakeLockSentinel;
					wakeLockSentinel = null;
					await Promise.resolve(s?.release?.()).catch(() => {});
					return;
				}
				if (!w?.isSecureContext || wakeLockSentinel) return;
				const nav = w.navigator;
				if (nav?.wakeLock?.request) {
					const sentinel = await nav.wakeLock.request("screen");
					if (!sentinel) return;
					if (disposed || !wakeLockDesired || reqSeq !== wakeLockSeq || wakeLockSentinel) {
						await Promise.resolve(sentinel.release?.()).catch(() => {});
						return;
					}
					wakeLockSentinel = sentinel;
				}
			} catch {}
		},
		async readClipboardText(): Promise<string | null> {
			if (isNested) {
				const text = await callHost<string | null>("readClipboardText", null, null);
				return typeof text === "string" ? text : null;
			}
			try {
				if (!w?.isSecureContext || !w.navigator?.clipboard?.readText) return null;
				const text = await w.navigator.clipboard.readText();
				return typeof text === "string" ? text : null;
			} catch {
				return null;
			}
		},
		async lockOrientation(mode: DesktopOrientationMode): Promise<boolean> {
			if (isNested) return callHost<boolean>("lockOrientation", { mode }, false);
			try {
				const orientation = w?.screen?.orientation;
				if (!orientation) return false;
				if (mode === "any") {
					orientation.unlock?.();
					return true;
				}
				if (typeof orientation.lock === "function") {
					await orientation.lock(mode);
					return true;
				}
				return false;
			} catch {
				return false;
			}
		},
		getSafeAreaInsets(): DesktopSafeAreaInsets {
			return { ...insets };
		},
		onHostEvent(listener: (event: DesktopHostEvent) => void): () => void {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		async setShortcutCapture(enabled: boolean): Promise<boolean> {
			if (isNested) return callHost<boolean>("setShortcutCapture", { enabled: Boolean(enabled) }, false);
			return false;
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			wakeLockDesired = false;
			wakeLockSeq++;
			if (isNested && w) w.removeEventListener("message", onMessage);
			for (const entry of pending.values()) {
				clearTimeout(entry.timer);
				entry.resolve(undefined);
			}
			pending.clear();
			listeners.clear();
			const s = wakeLockSentinel;
			wakeLockSentinel = null;
			void Promise.resolve(s?.release?.()).catch(() => {});
		},
	};
}
