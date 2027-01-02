import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDesktopInput } from "../../server/device-center/desktop.js";
import { validatedDesktopInput } from "../../server/device-center/desktop-native.js";
import { windowsDesktopServiceProfiles } from "../../server/device-center/windows-desktop-service.js";
import { desktopPage } from "../../server/device-center/desktop-page.js";
import { wrapperHtml } from "../../server/device-center/path-portal.js";

describe("desktop extended input protocol and legacy downgrade", () => {
	it("parses mouse side buttons (3/4) and horizontal wheel deltaX while rejecting out-of-range values", () => {
		expect(parseDesktopInput({ type: "pointer", x: 0.5, y: 0.5, button: 3, action: "down" })).toEqual({
			type: "pointer",
			x: 0.5,
			y: 0.5,
			button: 3,
			action: "down",
		});
		expect(parseDesktopInput({ type: "pointer", x: 0.5, y: 0.5, button: 4, action: "up" })).toEqual({
			type: "pointer",
			x: 0.5,
			y: 0.5,
			button: 4,
			action: "up",
		});
		expect(parseDesktopInput({ type: "pointer", x: 0.5, y: 0.5, button: 5, action: "down" })).toBeUndefined();

		expect(parseDesktopInput({ type: "wheel", deltaY: 0, deltaX: -120 })).toEqual({
			type: "wheel",
			deltaY: 0,
			deltaX: -120,
		});
		expect(parseDesktopInput({ type: "wheel", deltaY: 120, deltaX: 10001 })).toBeUndefined();
		expect(parseDesktopInput({ type: "wheel", deltaY: 120, deltaX: NaN })).toBeUndefined();
	});

	it("clamps extended inputs and safely downgrades for legacy Windows services without extended-input-v1", () => {
		// 支持扩展输入：保留 3/4 侧键与裁剪后的非 0 deltaX；deltaX === 0 时省略 deltaX 字段。
		expect(validatedDesktopInput({ type: "pointer", x: 0.2, y: 0.3, button: 3, action: "down" }, true)).toEqual({
			type: "pointer",
			x: 0.2,
			y: 0.3,
			button: 3,
			action: "down",
		});
		expect(validatedDesktopInput({ type: "wheel", deltaY: 2000, deltaX: -2000 }, true)).toEqual({
			type: "wheel",
			deltaY: 1200,
			deltaX: -1200,
		});
		expect(validatedDesktopInput({ type: "wheel", deltaY: 120, deltaX: 0 }, true)).toEqual({
			type: "wheel",
			deltaY: 120,
		});

		// 旧版服务（allowExtended = false）：down/up 丢弃侧键 3/4，move 归 0 放行；纯水平滚动丢弃，斜向滚动仅保留 deltaY。
		expect(
			validatedDesktopInput({ type: "pointer", x: 0.2, y: 0.3, button: 3, action: "down" }, false),
		).toBeUndefined();
		expect(validatedDesktopInput({ type: "pointer", x: 0.2, y: 0.3, button: 4, action: "up" }, false)).toBeUndefined();
		expect(validatedDesktopInput({ type: "pointer", x: 0.2, y: 0.3, button: 3, action: "move" }, false)).toEqual({
			type: "pointer",
			x: 0.2,
			y: 0.3,
			button: 0,
			action: "move",
		});
		expect(validatedDesktopInput({ type: "pointer", x: 0.2, y: 0.3, button: 2, action: "down" }, false)).toEqual({
			type: "pointer",
			x: 0.2,
			y: 0.3,
			button: 2,
			action: "down",
		});
		expect(validatedDesktopInput({ type: "wheel", deltaY: 0, deltaX: 120 }, false)).toBeUndefined();
		expect(validatedDesktopInput({ type: "wheel", deltaY: -100, deltaX: 120 }, false)).toEqual({
			type: "wheel",
			deltaY: -100,
		});
	});

	it("binds extended-input-v1 capability file to service binary SHA-256", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-win-svc-cap-"));
		try {
			const exe = join(dir, "PiDesktopService.exe");
			const payload = Buffer.from("fake-service-binary-v2");
			writeFileSync(exe, payload);
			const sha = createHash("sha256").update(payload).digest("hex");
			expect(windowsDesktopServiceProfiles(exe, "extended-input-v1")).toBe(false);
			writeFileSync(join(dir, "extended-input-v1"), sha + "\n");
			expect(windowsDesktopServiceProfiles(exe, "extended-input-v1")).toBe(true);
			// 二进制回滚后 SHA-256 失配，能力自动失效。
			writeFileSync(exe, Buffer.from("rolled-back-binary-v1"));
			expect(windowsDesktopServiceProfiles(exe, "extended-input-v1")).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("emits viewport-fit=cover in desktopPage and path-portal wrapperHtml with allow-pointer-lock", () => {
		expect(desktopPage()).toContain('content="width=device-width,initial-scale=1,viewport-fit=cover"');
		const { html } = wrapperHtml("/device/dev1/__relay/0123456789abcdef/");
		expect(html).toContain('content="width=device-width,initial-scale=1,viewport-fit=cover"');
		expect(html).toContain("allow-pointer-lock");
	});
});
