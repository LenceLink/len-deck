import { describe, expect, it, vi } from "vitest";
import { desktopHostBridge, type DesktopHostWindowLike } from "../../shared/device-center/desktop-host-bridge.js";

describe("desktopHostBridge", () => {
	it("evaluates standalone via .toString() without external top-level bindings", () => {
		const factory = new Function(`const __name = fn => fn; return (${desktopHostBridge.toString()});`)();
		const bridge = factory({ win: undefined });
		expect(bridge.getSafeAreaInsets()).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
		bridge.dispose?.();
	});

	it("uses direct Web APIs in top-level window", async () => {
		const vibrate = vi.fn(() => true);
		const requestFullscreen = vi.fn(async () => {});
		const exitFullscreen = vi.fn(async () => {});
		const release = vi.fn(async () => {});
		const wakeLockRequest = vi.fn(async () => ({ release }));
		const readText = vi.fn(async () => "hello clipboard");
		const lock = vi.fn(async () => {});
		const unlock = vi.fn();

		const doc: Record<string, unknown> = {
			fullscreenElement: null,
			documentElement: { requestFullscreen },
			exitFullscreen,
		};
		const fakeWin: Record<string, unknown> = {
			isSecureContext: true,
			document: doc,
			navigator: {
				vibrate,
				wakeLock: { request: wakeLockRequest },
				clipboard: { readText },
			},
			screen: { orientation: { lock, unlock } },
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		};
		fakeWin.parent = fakeWin;

		const bridge = desktopHostBridge({ win: fakeWin as unknown as DesktopHostWindowLike });
		bridge.haptics("context");
		expect(vibrate).toHaveBeenCalledWith(25);
		expect(await bridge.setImmersive(true)).toBe(true);
		expect(requestFullscreen).toHaveBeenCalledOnce();
		await bridge.setKeepAwake(true);
		expect(wakeLockRequest).toHaveBeenCalledWith("screen");
		await bridge.setKeepAwake(false);
		expect(release).toHaveBeenCalledOnce();
		expect(await bridge.readClipboardText()).toBe("hello clipboard");
		expect(await bridge.lockOrientation("landscape")).toBe(true);
		expect(lock).toHaveBeenCalledWith("landscape");
		expect(await bridge.lockOrientation("any")).toBe(true);
		expect(unlock).toHaveBeenCalledOnce();
		expect(await bridge.setShortcutCapture?.(true)).toBe(false);
		bridge.dispose?.();
	});

	it("delegates via source-checked postMessage when nested in opaque sandbox iframe", async () => {
		const listeners = new Set<(e: { source?: unknown; data?: unknown }) => void>();
		const posted: Array<{ msg: Record<string, unknown>; target: string }> = [];
		const parentWin = {
			postMessage: vi.fn((msg: Record<string, unknown>, target: string) => {
				posted.push({ msg, target });
			}),
		};
		const fakeWin: DesktopHostWindowLike = {
			parent: parentWin,
			addEventListener: (_type, fn) => listeners.add(fn),
			removeEventListener: (_type, fn) => listeners.delete(fn),
		};

		const bridge = desktopHostBridge({ win: fakeWin, timeoutMs: 200 });
		const receivedEvents: unknown[] = [];
		const unsub = bridge.onHostEvent((e) => receivedEvents.push(e));

		// 发起剪贴板读取请求，忽略来自非 parent 的伪造响应，仅接受 parentWin 的响应。
		const clipPromise = bridge.readClipboardText();
		expect(posted).toHaveLength(1);
		const reqId = posted[0].msg.id as string;
		expect(posted[0].msg).toMatchObject({ type: "desktop-host-request", method: "readClipboardText" });

		for (const fn of listeners) {
			fn({
				source: {},
				data: { type: "desktop-host-response", id: reqId, ok: true, result: "spoofed" },
			});
			fn({
				source: parentWin,
				data: { type: "desktop-host-response", id: reqId, ok: true, result: "trusted text" },
			});
		}
		expect(await clipPromise).toBe("trusted text");

		// 安全区与返回键事件推送。
		for (const fn of listeners) {
			fn({
				source: parentWin,
				data: { type: "desktop-host-event", event: "safe-area", insets: { top: 44, right: 0, bottom: 34, left: 0 } },
			});
			fn({
				source: parentWin,
				data: { type: "desktop-host-event", event: "back" },
			});
		}
		expect(bridge.getSafeAreaInsets()).toEqual({ top: 44, right: 0, bottom: 34, left: 0 });
		expect(receivedEvents).toEqual([
			{ type: "safe-area", insets: { top: 44, right: 0, bottom: 34, left: 0 } },
			{ type: "back" },
		]);

		unsub();
		bridge.dispose?.();
		expect(listeners.size).toBe(0);
	});

	it("releases wake lock sentinel if disabled or disposed while request is still in flight", async () => {
		let resolveLock!: (sentinel: { release: () => Promise<void> }) => void;
		const release = vi.fn(async () => {});
		const fakeWin: DesktopHostWindowLike = {
			isSecureContext: true,
			navigator: {
				wakeLock: {
					request: vi.fn(
						() =>
							new Promise<{ release: () => Promise<void> }>((resolve) => {
								resolveLock = resolve;
							}),
					),
				},
			},
			addEventListener: () => {},
			removeEventListener: () => {},
		};
		fakeWin.parent = fakeWin;
		const bridge = desktopHostBridge({ win: fakeWin });
		const pendingReq = bridge.setKeepAwake(true);
		await bridge.setKeepAwake(false);
		resolveLock({ release });
		await pendingReq;
		expect(release).toHaveBeenCalledTimes(1);
		bridge.dispose?.();
	});
});
