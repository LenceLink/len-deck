import { describe, expect, it, vi } from "vitest";
import { desktopTouch } from "../../shared/device-center/desktop-touch.js";

function createHarness(overrides: Partial<Parameters<typeof desktopTouch>[0]> = {}) {
	let clock = 1000;
	let timerSeq = 1;
	const timers = new Map<number, { at: number; fn: () => void }>();
	const frames: Array<{ id: number; fn: (ts: number) => void }> = [];
	const pointers: Array<{ x: number; y: number; action: string; button?: number }> = [];
	const wheels: Array<{ deltaY: number; deltaX: number }> = [];
	const zooms: Array<{ ratio: number; pivotX: number; pivotY: number }> = [];
	const tapMarks: Array<{ x: number; y: number; kind: string }> = [];
	let endPinchCount = 0;
	let scale = 1;
	let readOnly = false;
	let allowFullscreenEdgeScroll = false;

	const touch = desktopTouch({
		clientToNormalized: (x, y) => ({ x: x / 400, y: y / 300 }),
		getViewportScale: () => scale,
		getScreenRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
		onPointer: (e) => pointers.push(e),
		onWheel: (deltaY, deltaX) => wheels.push({ deltaY, deltaX }),
		onZoom: (ratio, pivotX, pivotY) => zooms.push({ ratio, pivotX, pivotY }),
		onEndPinch: () => endPinchCount++,
		onTapMark: (x, y, kind) => tapMarks.push({ x, y, kind }),
		isReadOnly: () => readOnly,
		allowFullscreenEdgeScroll: () => allowFullscreenEdgeScroll,
		now: () => clock,
		setTimer: (fn, ms) => {
			const id = timerSeq++;
			timers.set(id, { at: clock + ms, fn });
			return id;
		},
		clearTimer: (id) => {
			timers.delete(id as number);
		},
		requestFrame: (fn) => {
			const id = timerSeq++;
			frames.push({ id, fn });
			return id;
		},
		cancelFrame: (id) => {
			const idx = frames.findIndex((f) => f.id === id);
			if (idx >= 0) frames.splice(idx, 1);
		},
		...overrides,
	});

	const advance = (ms: number) => {
		clock += ms;
		for (const [id, entry] of [...timers.entries()]) {
			if (entry.at <= clock) {
				timers.delete(id);
				entry.fn();
			}
		}
	};
	const stepFrame = (ms = 16) => {
		clock += ms;
		const next = frames.shift();
		next?.fn(clock);
	};

	return {
		touch,
		pointers,
		wheels,
		zooms,
		tapMarks,
		get endPinchCount() {
			return endPinchCount;
		},
		get now() {
			return clock;
		},
		setScale(s: number) {
			scale = s;
		},
		setReadOnly(v: boolean) {
			readOnly = v;
		},
		setAllowFullscreenEdgeScroll(v: boolean) {
			allowFullscreenEdgeScroll = v;
		},
		advance,
		stepFrame,
		pendingFrames: () => frames.length,
	};
}

describe("desktopTouch", () => {
	it("evaluates standalone via .toString() without external top-level bindings", () => {
		const factory = new Function(`const __name = fn => fn; return (${desktopTouch.toString()});`)();
		const events: unknown[] = [];
		const ctrl = factory({
			clientToNormalized: (x: number, y: number) => ({ x: x / 100, y: y / 100 }),
			onPointer: (e: unknown) => events.push(e),
			onWheel: vi.fn(),
		});
		ctrl.pointerDown({ id: 1, clientX: 50, clientY: 50, timestamp: 100 });
		ctrl.pointerUp({ id: 1, clientX: 50, clientY: 50, timestamp: 150 });
		expect(events).toHaveLength(2);
	});

	it("supports 1/2/3 finger taps in trackpad mode and zero-delay tap-and-drag", () => {
		const h = createHarness();
		// 单指轻点立即发送 down + up（零 250ms 延迟）。
		h.touch.pointerDown({ id: 1, clientX: 100, clientY: 100 });
		h.advance(40);
		h.touch.pointerUp({ id: 1, clientX: 100, clientY: 100 });
		expect(h.pointers.slice(0, 2).map((p) => [p.action, p.button])).toEqual([
			["down", 0],
			["up", 0],
		]);

		// 250ms 内第 2 次按下立即发 down 并支持拖动直至抬手发 up。
		h.advance(100);
		h.touch.pointerDown({ id: 2, clientX: 102, clientY: 102 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "down", button: 0 });
		h.advance(20);
		h.touch.pointerMove({ id: 2, clientX: 140, clientY: 120 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "move" });
		h.touch.pointerUp({ id: 2, clientX: 140, clientY: 120 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "up", button: 0 });

		// 双指轻点 → 右键。
		h.pointers.length = 0;
		h.advance(400);
		h.touch.pointerDown({ id: 3, clientX: 100, clientY: 100 });
		h.touch.pointerDown({ id: 4, clientX: 140, clientY: 100 });
		h.advance(50);
		h.touch.pointerUp({ id: 3, clientX: 100, clientY: 100 });
		h.touch.pointerUp({ id: 4, clientX: 140, clientY: 100 });
		expect(h.pointers.map((p) => [p.action, p.button])).toEqual([
			["down", 2],
			["up", 2],
		]);

		// 三指轻点 → 中键。
		h.pointers.length = 0;
		h.advance(400);
		h.touch.pointerDown({ id: 5, clientX: 100, clientY: 100 });
		h.touch.pointerDown({ id: 6, clientX: 130, clientY: 100 });
		h.touch.pointerDown({ id: 7, clientX: 160, clientY: 100 });
		h.advance(50);
		h.touch.pointerUp({ id: 5, clientX: 100, clientY: 100 });
		h.touch.pointerUp({ id: 6, clientX: 130, clientY: 100 });
		h.touch.pointerUp({ id: 7, clientX: 160, clientY: 100 });
		expect(h.pointers.map((p) => [p.action, p.button])).toEqual([
			["down", 1],
			["up", 1],
		]);
	});

	it("applies smoothstep speed gain and divides motion by viewport scale", () => {
		const h = createHarness();
		// 慢速 1× 移动 10px（100ms → 100px/s < 300 → gain = 1）。
		h.touch.setCursor(0.5, 0.5);
		h.touch.pointerDown({ id: 1, clientX: 100, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		h.advance(100);
		h.touch.pointerMove({ id: 1, clientX: 110, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		const slowDelta = h.touch.getCursor().x - 0.5;
		h.touch.pointerUp({ id: 1, clientX: 110, clientY: 100 });

		// 快速 1× 移动（多步使低通速度超过 1400px/s → gain 显著 > 1）。
		h.touch.setCursor(0.5, 0.5);
		h.advance(400);
		h.touch.pointerDown({ id: 2, clientX: 100, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		h.advance(10);
		h.touch.pointerMove({ id: 2, clientX: 130, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		const beforeFast = h.touch.getCursor().x;
		h.advance(10);
		h.touch.pointerMove({ id: 2, clientX: 140, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		const fastDelta = h.touch.getCursor().x - beforeFast;
		h.touch.pointerUp({ id: 2, clientX: 140, clientY: 100 });
		expect(fastDelta).toBeGreaterThan(slowDelta * 1.4);

		// 放大 2× 后同等慢速移动距离减半（精细化）。
		h.setScale(2);
		h.touch.setCursor(0.5, 0.5);
		h.advance(400);
		h.touch.pointerDown({ id: 3, clientX: 100, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		h.advance(100);
		h.touch.pointerMove({ id: 3, clientX: 110, clientY: 100, surfaceWidth: 400, surfaceHeight: 300 });
		const zoomedDelta = h.touch.getCursor().x - 0.5;
		expect(zoomedDelta).toBeCloseTo(slowDelta / 2, 5);
	});

	it("supports AnchorDrag with MoverBack relay and releases on anchor lift", () => {
		const h = createHarness();
		h.touch.pointerDown({ id: 1, clientX: 50, clientY: 50 });
		h.advance(200); // > 180ms 锚定就绪
		h.touch.pointerDown({ id: 2, clientX: 200, clientY: 150 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "down", button: 0 });
		h.advance(20);
		h.touch.pointerMove({ id: 2, clientX: 240, clientY: 160 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "move" });
		// 二指抬起时不发 up，保持拖拽态等待 MoverBack。
		h.touch.pointerUp({ id: 2, clientX: 240, clientY: 160 });
		expect(h.pointers.some((p) => p.action === "up")).toBe(false);
		// 二指再次放回继续接力拖拽。
		h.touch.pointerDown({ id: 3, clientX: 200, clientY: 150 });
		h.advance(20);
		h.touch.pointerMove({ id: 3, clientX: 250, clientY: 170 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "move" });
		h.touch.pointerUp({ id: 3, clientX: 250, clientY: 170 });
		expect(h.pointers.some((p) => p.action === "up")).toBe(false);
		// 一指抬起才发 up。
		h.touch.pointerUp({ id: 1, clientX: 50, clientY: 50 });
		expect(h.pointers.at(-1)).toMatchObject({ action: "up", button: 0 });
	});

	it("distinguishes two-finger pinch vs scroll with inertia and touch-to-stop", () => {
		const h = createHarness();
		// 捏合：间距显著增大，中点不动。
		h.touch.pointerDown({ id: 1, clientX: 150, clientY: 150 });
		h.touch.pointerDown({ id: 2, clientX: 250, clientY: 150 });
		h.advance(60);
		h.touch.pointerMove({ id: 1, clientX: 120, clientY: 150 });
		h.touch.pointerMove({ id: 2, clientX: 280, clientY: 150 });
		expect(h.zooms.length).toBeGreaterThan(0);
		expect(h.wheels).toHaveLength(0);
		h.touch.pointerUp({ id: 1, clientX: 120, clientY: 150 });
		h.touch.pointerUp({ id: 2, clientX: 280, clientY: 150 });
		expect(h.endPinchCount).toBe(1);

		// 同向滑动：双指滚轮 + 抬手惯性滑行 + 轻触即停。
		h.zooms.length = 0;
		h.wheels.length = 0;
		h.advance(400);
		h.touch.pointerDown({ id: 3, clientX: 150, clientY: 200 });
		h.touch.pointerDown({ id: 4, clientX: 250, clientY: 200 });
		h.advance(60);
		h.touch.pointerMove({ id: 3, clientX: 150, clientY: 140 });
		h.touch.pointerMove({ id: 4, clientX: 250, clientY: 140 });
		expect(h.wheels.length).toBeGreaterThan(0);
		expect(h.zooms).toHaveLength(0);
		h.touch.pointerUp({ id: 3, clientX: 150, clientY: 140 });
		h.touch.pointerUp({ id: 4, clientX: 250, clientY: 140 });
		expect(h.pendingFrames()).toBe(1);
		const beforeInertia = h.wheels.length;
		h.stepFrame(16);
		expect(h.wheels.length).toBeGreaterThan(beforeInertia);
		// 新手指落下立即刹停惯性。
		h.touch.pointerDown({ id: 5, clientX: 200, clientY: 150 });
		expect(h.pendingFrames()).toBe(0);
		h.touch.pointerUp({ id: 5, clientX: 200, clientY: 150 });
	});

	it("supports direct mode tap, 450ms long-press right click, and drag", () => {
		const h = createHarness();
		h.touch.setMode("direct");
		// 轻点左键。
		h.touch.pointerDown({ id: 1, clientX: 200, clientY: 150 });
		h.advance(60);
		h.touch.pointerUp({ id: 1, clientX: 200, clientY: 150 });
		expect(h.pointers.map((p) => [p.action, p.button])).toEqual([
			["down", 0],
			["up", 0],
		]);
		expect(h.tapMarks.at(-1)).toMatchObject({ kind: "left" });

		// 450ms 长按右键。
		h.pointers.length = 0;
		h.touch.pointerDown({ id: 2, clientX: 100, clientY: 120 });
		h.advance(460);
		expect(h.pointers.map((p) => [p.action, p.button])).toEqual([
			["down", 2],
			["up", 2],
		]);
		h.touch.pointerUp({ id: 2, clientX: 100, clientY: 120 });
		expect(h.pointers).toHaveLength(2);
	});

	it("accumulates fractional wheel remainders, resets on direction change/idle, and releases held drag on reset()", () => {
		const h = createHarness();
		expect(h.touch.wheelAccumulate(0.4, 0.4, 1000)).toEqual({ deltaX: 0, deltaY: 0 });
		expect(h.touch.wheelAccumulate(0.4, 0.7, 1050)).toEqual({ deltaX: 0, deltaY: 1 });
		// 反向清零余数。
		expect(h.touch.wheelAccumulate(-0.4, 0, 1100)).toEqual({ deltaX: 0, deltaY: 0 });
		// 静置 >300ms 清零余数。
		expect(h.touch.wheelAccumulate(0.7, 0, 1150)).toEqual({ deltaX: 0, deltaY: 0 });
		expect(h.touch.wheelAccumulate(0.5, 0, 1600)).toEqual({ deltaX: 0, deltaY: 0 });

		// reset() 必须补发拖拽 up 防左键卡死。
		h.touch.setAnchorButtonDown(true);
		expect(h.pointers.at(-1)).toMatchObject({ action: "down", button: 0 });
		h.touch.reset();
		expect(h.pointers.at(-1)).toMatchObject({ action: "up", button: 0 });
	});

	it("releases held drag even when switched to read-only, avoids false right-click on small pinch, and guards AnchorDrag", () => {
		let readOnly = false;
		const h = createHarness({ isReadOnly: () => readOnly });
		// 拖拽过程中切换只读，reset() 必须穿透只读拦截补发 up。
		h.touch.setAnchorButtonDown(true);
		readOnly = true;
		h.touch.reset();
		expect(h.pointers.at(-1)).toMatchObject({ action: "up", button: 0 });
		readOnly = false;

		// 小幅度捏合（每指移动 5px < 8px，但间距拉开 10px > 8px）：抬手不得误发双指右键。
		const beforePinch = h.pointers.length;
		h.touch.pointerDown({ id: 10, clientX: 200, clientY: 200 });
		h.touch.pointerDown({ id: 11, clientX: 220, clientY: 200 });
		h.advance(60);
		h.touch.pointerMove({ id: 10, clientX: 195, clientY: 200 });
		h.touch.pointerMove({ id: 11, clientX: 225, clientY: 200 });
		h.touch.pointerUp({ id: 10, clientX: 195, clientY: 200 });
		h.touch.pointerUp({ id: 11, clientX: 225, clientY: 200 });
		expect(h.zooms.length).toBeGreaterThan(0);
		expect(h.pointers.slice(beforePinch)).toEqual([]);

		// 双指滚轮超 180ms 后抬二指再落二指，不得误触发 AnchorDrag 左键 down。
		const beforeScroll = h.pointers.length;
		h.touch.pointerDown({ id: 20, clientX: 100, clientY: 100 });
		h.touch.pointerDown({ id: 21, clientX: 140, clientY: 100 });
		h.advance(220);
		h.touch.pointerMove({ id: 21, clientX: 140, clientY: 140 });
		h.touch.pointerUp({ id: 21, clientX: 140, clientY: 140 });
		h.touch.pointerDown({ id: 22, clientX: 140, clientY: 100 });
		expect(h.pointers.slice(beforeScroll)).toEqual([]);
	});
});
