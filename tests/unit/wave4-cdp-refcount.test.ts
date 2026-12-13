import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { BrowserManager } from "../../browser/runtime/manager.js";

function makeFakeWebContents() {
	let attached = false;
	const dbgEmitter = new EventEmitter();
	const dbg = Object.assign(dbgEmitter, {
		isAttached: () => attached,
		attach: vi.fn(() => {
			attached = true;
		}),
		detach: vi.fn(() => {
			attached = false;
			dbgEmitter.emit("detach");
		}),
		sendCommand: vi.fn(async (method: string) => {
			if (method === "WebAuthn.addVirtualAuthenticator") return { authenticatorId: "auth-1" };
			return {};
		}),
	});
	const wc = {
		debugger: dbg,
		isDestroyed: () => false,
		executeJavaScript: vi.fn(async () => undefined),
	};
	return { wc, dbg };
}

describe("wave4 · 主题 4B CDP 调试器 refcount 与 detach 复位（B-01）", () => {
	it("scripts 先 attach、passkey 后加入时，scripts 释放不会误拆 passkey 的 CDP 会话", async () => {
		const mgr = Object.create(BrowserManager.prototype) as any;
		mgr.cdpOwners = new WeakMap();
		mgr.cdpDetachWatched = new WeakSet();
		mgr.tabs = new Map();
		mgr.passkeySessions = new Map();
		mgr.scriptRuns = new Map();

		const { wc, dbg } = makeFakeWebContents();
		mgr.tabs.set("tab-1", { view: { webContents: wc } });
		mgr.passkeySessions.set("tab-1", { enabled: false, gateInjected: false, authenticatorId: null });
		mgr.scriptRuns.set("tab-1", { debuggerAttached: false, cdp: new Map() });

		// scripts 先占用 CDP
		mgr.acquireDebugger(wc, "scripts");
		expect(dbg.attach).toHaveBeenCalledTimes(1);

		// passkey 后加入（此时 dbg.isAttached() 已为 true）
		const authId = await mgr.ensurePasskeyAuthenticator("tab-1", wc);
		expect(authId).toBe("auth-1");

		// scripts 退出：因为 passkey 仍在持有，绝对不能调用 dbg.detach()
		mgr.releaseDebugger(wc, "scripts");
		expect(dbg.detach).not.toHaveBeenCalled();
		expect(dbg.isAttached()).toBe(true);

		// passkey 也退出：最后一个 owner 离开，正常 detach 并触发状态复位
		mgr.releaseDebugger(wc, "passkey");
		expect(dbg.detach).toHaveBeenCalledTimes(1);
		expect(mgr.passkeySessions.get("tab-1")).toEqual({
			enabled: false,
			gateInjected: false,
			authenticatorId: null,
		});
	});

	it("外部触发 dbg detach 事件时复位 passkey 与 scripts 状态，下次调用可自动重建认证器", async () => {
		const mgr = Object.create(BrowserManager.prototype) as any;
		mgr.cdpOwners = new WeakMap();
		mgr.cdpDetachWatched = new WeakSet();
		mgr.tabs = new Map();
		mgr.passkeySessions = new Map();
		mgr.scriptRuns = new Map();

		const { wc, dbg } = makeFakeWebContents();
		mgr.tabs.set("tab-2", { view: { webContents: wc } });
		mgr.passkeySessions.set("tab-2", { enabled: false, gateInjected: false, authenticatorId: null });
		mgr.scriptRuns.set("tab-2", { debuggerAttached: true, cdp: new Map([["s1", "id1"]]) });

		expect(await mgr.ensurePasskeyAuthenticator("tab-2", wc)).toBe("auth-1");
		// 模拟外部打开 DevTools 导致 CDP detach
		dbg.detach();
		expect(mgr.passkeySessions.get("tab-2")).toEqual({
			enabled: false,
			gateInjected: false,
			authenticatorId: null,
		});
		expect(mgr.scriptRuns.get("tab-2").debuggerAttached).toBe(false);
		expect(mgr.scriptRuns.get("tab-2").cdp.size).toBe(0);

		// 再次 ensurePasskeyAuthenticator 能够重新 attach 并重建认证器
		expect(await mgr.ensurePasskeyAuthenticator("tab-2", wc)).toBe("auth-1");
		expect(dbg.attach).toHaveBeenCalledTimes(2);
	});

	it("ensurePasskeyAuthenticator 初始化失败时撤销新申请的 passkey 持有，避免 refcount 泄漏", async () => {
		const mgr = Object.create(BrowserManager.prototype) as any;
		mgr.cdpOwners = new WeakMap();
		mgr.cdpDetachWatched = new WeakSet();
		mgr.tabs = new Map();
		mgr.passkeySessions = new Map();
		mgr.scriptRuns = new Map();

		const { wc, dbg } = makeFakeWebContents();
		dbg.sendCommand.mockRejectedValueOnce(new Error("WebAuthn.enable failed"));
		mgr.tabs.set("tab-3", { view: { webContents: wc } });
		mgr.passkeySessions.set("tab-3", { enabled: false, gateInjected: false, authenticatorId: null });
		mgr.scriptRuns.set("tab-3", { debuggerAttached: false, cdp: new Map() });

		expect(await mgr.ensurePasskeyAuthenticator("tab-3", wc)).toBeNull();
		expect(dbg.attach).toHaveBeenCalledTimes(1);
		expect(dbg.detach).toHaveBeenCalledTimes(1);
		expect(mgr.cdpOwners.has(wc)).toBe(false);
	});
});
