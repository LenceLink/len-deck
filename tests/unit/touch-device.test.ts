import { afterEach, describe, expect, it, vi } from "vitest";
import { isTouchFirstDevice, shouldAutoFocus, type TouchEnv } from "../../web/src/touch-device.js";

const env = (pointer: "coarse" | "fine", hover: "none" | "hover", userAgent: string, maxTouchPoints = 0): TouchEnv => ({
	query: (media) =>
		media === "(pointer: coarse)" ? pointer === "coarse" : media === "(hover: none)" ? hover === "none" : false,
	userAgent,
	maxTouchPoints,
});

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const IPAD =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const ANDROID =
	"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
const WIN =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const CROS =
	"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

describe("touch-first device detection", () => {
	it("手机/平板（粗指针 + 无 hover）走换行语义", () => {
		expect(isTouchFirstDevice(env("coarse", "none", IPHONE, 5))).toBe(true);
		expect(isTouchFirstDevice(env("coarse", "none", ANDROID, 5))).toBe(true);
		expect(isTouchFirstDevice(env("coarse", "none", IPAD, 5))).toBe(true);
	});

	it("Windows 触屏设备（粗指针）仍然按桌面处理：回车发送", () => {
		expect(isTouchFirstDevice(env("coarse", "none", WIN, 10))).toBe(false);
		expect(isTouchFirstDevice(env("coarse", "hover", WIN, 10))).toBe(false);
	});

	it("桌面系统（鼠标/触控板）不换行", () => {
		expect(isTouchFirstDevice(env("fine", "hover", MAC, 0))).toBe(false);
		expect(isTouchFirstDevice(env("fine", "hover", WIN, 0))).toBe(false);
		expect(isTouchFirstDevice(env("coarse", "hover", LINUX, 0))).toBe(false);
		expect(isTouchFirstDevice(env("coarse", "none", LINUX, 0))).toBe(false);
		expect(isTouchFirstDevice(env("coarse", "none", CROS, 0))).toBe(false);
	});

	it("iPad 伪装成 Macintosh 时靠 maxTouchPoints 区分", () => {
		expect(isTouchFirstDevice(env("coarse", "none", MAC, 0))).toBe(false);
		expect(isTouchFirstDevice(env("coarse", "none", MAC, 5))).toBe(true);
	});

	it("拿不到 matchMedia 的环境一律按桌面（可发送）", () => {
		expect(isTouchFirstDevice({ userAgent: IPHONE })).toBe(false);
	});
});

describe("shouldAutoFocus 弹窗自动聚焦判定", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const mockBrowser = (
		pointer: "coarse" | "fine",
		hover: "none" | "hover",
		ua: string,
		touchUiClass: boolean,
		maxTouchPoints = pointer === "coarse" ? 5 : 0,
	) => {
		vi.stubGlobal("window", {
			matchMedia: (media: string) => ({
				matches:
					media === "(pointer: coarse)" ? pointer === "coarse" : media === "(hover: none)" ? hover === "none" : false,
			}),
		});
		vi.stubGlobal("navigator", { userAgent: ua, maxTouchPoints });
		vi.stubGlobal("document", {
			documentElement: {
				classList: { contains: (cls: string) => cls === "touch-ui" && touchUiClass },
			},
		});
	};

	it("桌面浏览器允许自动聚焦", () => {
		mockBrowser("fine", "hover", MAC, false, 0);
		expect(shouldAutoFocus()).toBe(true);
	});

	it("桌面浏览器被真实触控打上 html.touch-ui 时禁止自动聚焦", () => {
		mockBrowser("fine", "hover", MAC, true, 0);
		expect(shouldAutoFocus()).toBe(false);
	});

	it("手机与 iPad 触屏浏览器禁止自动聚焦", () => {
		mockBrowser("coarse", "none", ANDROID, false, 5);
		expect(shouldAutoFocus()).toBe(false);
		mockBrowser("coarse", "none", IPAD, false, 5);
		expect(shouldAutoFocus()).toBe(false);
	});

	it("Windows 触屏本未触发触控态时保持桌面聚焦，触发 html.touch-ui 后禁止自动聚焦", () => {
		mockBrowser("coarse", "none", WIN, false, 10);
		expect(shouldAutoFocus()).toBe(true);
		mockBrowser("coarse", "none", WIN, true, 10);
		expect(shouldAutoFocus()).toBe(false);
	});

	it("媒体查询误报 hover: hover 但已标记 html.touch-ui 时仍禁止自动聚焦", () => {
		mockBrowser("coarse", "hover", ANDROID, true, 5);
		expect(shouldAutoFocus()).toBe(false);
	});

	it("SSR 或缺失 matchMedia 环境按桌面处理允许自动聚焦", () => {
		vi.stubGlobal("window", undefined);
		vi.stubGlobal("document", undefined);
		expect(shouldAutoFocus()).toBe(true);

		vi.stubGlobal("window", {});
		vi.stubGlobal("navigator", { userAgent: IPHONE, maxTouchPoints: 5 });
		vi.stubGlobal("document", {});
		expect(shouldAutoFocus()).toBe(true);
	});
});
