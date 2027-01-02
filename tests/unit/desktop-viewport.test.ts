import { describe, expect, it, vi } from "vitest";
import { desktopViewport } from "../../shared/device-center/desktop-viewport.js";

describe("desktopViewport", () => {
	it("evaluates standalone via .toString() without external top-level bindings", () => {
		const factory = new Function(`const __name = fn => fn; return (${desktopViewport.toString()});`)();
		const vp = factory();
		expect(vp.getState()).toEqual({ scale: 1, tx: 0, ty: 0, anchor: "center" });
		const zoomed = vp.zoomAt(2, 200, 100, 400, 200);
		expect(zoomed.scale).toBe(2);
		expect(vp.cssTransform()).toContain("scale(2)");
	});

	it("zooms around pivot, clamps bounds, and snaps back below 1.06 on endPinch", () => {
		const onChange = vi.fn();
		const vp = desktopViewport({ onChange });
		const s1 = vp.zoomAt(2, 100, 50, 400, 200);
		expect(s1.scale).toBe(2);
		expect(s1.tx).toBe(-100);
		expect(s1.ty).toBe(-50);

		// 超出边界时被钳制到 [vw - vw*scale, 0]。
		const panned = vp.panBy(500, -900, 400, 200);
		expect(panned.tx).toBe(0);
		expect(panned.ty).toBe(-200);

		// 缩到 1.05 松手自动吸附回 1.0× 居中。
		vp.zoomAt(1.05, 200, 100, 400, 200);
		const snapped = vp.endPinch(400, 200);
		expect(snapped).toEqual({ scale: 1, tx: 0, ty: 0, anchor: "center" });
		expect(onChange).toHaveBeenCalled();
	});

	it("toggles 1x <-> 2x quick zoom and handles native mode exclusivity", () => {
		const vp = desktopViewport();
		vp.setNativeMode(true);
		expect(vp.isNativeMode()).toBe(true);
		expect(vp.panBy(-50, -50, 400, 200)).toEqual({ scale: 1, tx: 0, ty: 0, anchor: "center" });

		// 缩放自动退出 native 模式。
		const zoomed = vp.zoomAt(2, 200, 100, 400, 200);
		expect(vp.isNativeMode()).toBe(false);
		expect(zoomed.scale).toBe(2);

		const restored = vp.toggleQuickZoom(200, 100, 400, 200);
		expect(restored.scale).toBe(1);
		const quickZoomed = vp.toggleQuickZoom(200, 100, 400, 200);
		expect(quickZoomed.scale).toBe(2);

		// 重新切入 native 模式强制复位 1×。
		expect(vp.setNativeMode(true)).toEqual({ scale: 1, tx: 0, ty: 0, anchor: "center" });
	});

	it("follows normalized cursor near viewport edges when zoomed in", () => {
		const vp = desktopViewport();
		vp.zoomAt(2, 0, 0, 400, 300);
		expect(vp.getState()).toMatchObject({ scale: 2, tx: 0, ty: 0 });
		// 归一化 (0.6, 0.6) 在 2× 下对应 (480, 360)，已超出可视区 (400, 300)，触发平滑平移跟随。
		const next = vp.followNormalizedPoint(0.6, 0.6, 400, 300);
		expect(next.tx).toBeLessThan(0);
		expect(next.ty).toBeLessThan(0);

		// baseRect 含容器内偏移（如 letterbox left/top 非 0）时，偏移不乘 scale，光标落在中间不得误触发平移。
		const vp2 = desktopViewport();
		vp2.zoomAt(2, 0, 0, 400, 300);
		const stay = vp2.followNormalizedPoint(0.25, 0.25, 400, 300, { left: 40, top: 30, width: 320, height: 240 });
		expect(stay.tx).toBe(0);
		expect(stay.ty).toBe(0);
	});

	it("aligns top/bottom for soft keyboard and resets on orientation change", () => {
		const vp = desktopViewport();
		const bottom = vp.alignForKeyboard("bottom", 390, 740, 280);
		expect(bottom.anchor).toBe("bottom");
		expect(bottom.ty).toBe(-280);

		const top = vp.alignForKeyboard("top", 390, 740, 280);
		expect(top.anchor).toBe("top");
		expect(top.ty).toBe(0);

		vp.zoomAt(2, 195, 370, 390, 740);
		const rotated = vp.handleResize(740, 390, true);
		expect(rotated).toEqual({ scale: 1, tx: 0, ty: 0, anchor: "center" });
	});
});
