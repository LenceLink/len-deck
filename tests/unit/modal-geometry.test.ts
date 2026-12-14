import { describe, expect, it } from "vitest";
import { clampModalGeometry } from "../../web/src/use-modal-geometry.js";

describe("clampModalGeometry 弹窗尺寸与位置视口钳位", () => {
	it("保留合法桌面端尺寸与位置", () => {
		expect(clampModalGeometry({ x: 100, y: 80, width: 900, height: 600 }, 1440, 900)).toEqual({
			x: 100,
			y: 80,
			width: 900,
			height: 600,
		});
	});

	it("约束最小宽高与视口最大宽高，并防止跑出视口外", () => {
		expect(clampModalGeometry({ x: -50, y: -20, width: 200, height: 100 }, 1280, 720)).toEqual({
			x: 8,
			y: 8,
			width: 480,
			height: 320,
		});
		expect(clampModalGeometry({ x: 1100, y: 650, width: 1500, height: 900 }, 1280, 720)).toEqual({
			x: 8,
			y: 8,
			width: 1264,
			height: 704,
		});
		expect(clampModalGeometry({ x: 1000, y: 500, width: 600, height: 400 }, 1280, 720)).toEqual({
			x: 672,
			y: 312,
			width: 600,
			height: 400,
		});
	});
});
