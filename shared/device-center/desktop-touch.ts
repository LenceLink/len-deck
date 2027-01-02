export type DesktopTouchMode = "trackpad" | "direct";
export type DesktopTouchSurface = "screen" | "dock" | "scroll-strip";

export interface DesktopTouchPointerInput {
	id: number;
	clientX: number;
	clientY: number;
	surface?: DesktopTouchSurface;
	surfaceLeft?: number;
	surfaceTop?: number;
	surfaceWidth?: number;
	surfaceHeight?: number;
	timestamp?: number;
}

export interface DesktopTouchCallbacks {
	/** 归一化屏幕点映射（直点模式将 clientX/clientY 转为 [0,1] 归一化画面坐标）。 */
	clientToNormalized: (clientX: number, clientY: number) => { x: number; y: number } | null;
	/** 获取当前视口缩放倍率与画布尺寸，用于缩放精细化与触控板换算。 */
	getViewportScale?: () => number;
	getScreenRect?: () => { left: number; top: number; width: number; height: number };
	/** 输出桌面鼠标事件。 */
	onPointer: (event: { x: number; y: number; action: "move" | "down" | "up"; button?: 0 | 1 | 2 }) => void;
	/** 输出滚轮事件（已做分数累积与扩展输入门控前输出）。 */
	onWheel: (deltaY: number, deltaX: number) => void;
	/** 虚拟光标坐标更新（trackpad 模式用于渲染软阴影光标与视口跟光标）。 */
	onCursorMove?: (nx: number, ny: number) => void;
	/** 视口跟光标回调（仅 trackpad 移动光标时触发）。 */
	onFollowCursor?: (nx: number, ny: number) => void;
	/** 双指捏合缩放与结束吸附。 */
	onZoom?: (scaleDelta: number, pivotX: number, pivotY: number) => void;
	onEndPinch?: () => void;
	/** 点击涟漪或长按进度提示。 */
	onTapMark?: (clientX: number, clientY: number, kind: "left" | "right" | "middle") => void;
	onLongPressProgress?: (state: { active: boolean; clientX: number; clientY: number }) => void;
	/** 触觉反馈。 */
	onHaptics?: (kind: "tap" | "context" | "toggle" | "lock") => void;
	/** 只读状态检查（只读时仍允许双指缩放，不发送远端键鼠）。 */
	isReadOnly?: () => boolean;
	/** 是否允许全屏态边缘滚轮条带（默认关闭，仅 dock 内置启用防系统侧滑返回冲突）。 */
	allowFullscreenEdgeScroll?: () => boolean;
	/** 时钟与调度注入（单测确定性控制）。 */
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (id: unknown) => void;
	requestFrame?: (fn: (ts: number) => void) => unknown;
	cancelFrame?: (id: unknown) => void;
}

export interface DesktopTouchController {
	getMode(): DesktopTouchMode;
	setMode(mode: DesktopTouchMode): void;
	getCursor(): { x: number; y: number };
	setCursor(nx: number, ny: number): void;
	setAnchorButtonDown(down: boolean): void;
	pointerDown(point: DesktopTouchPointerInput): void;
	pointerMove(point: DesktopTouchPointerInput): void;
	pointerUp(point: DesktopTouchPointerInput): void;
	pointerCancel(point?: { id?: number }): void;
	/** 通用分数滚轮余数累积器（触控与 PC 精密触控板共用，反向或静置 300ms 清零）。 */
	wheelAccumulate(dx: number, dy: number, timestamp?: number): { deltaX: number; deltaY: number };
	reset(): void;
}

/**
 * 手机/触屏统一触控与触控板状态机（自包含单工厂函数，支持 .toString() 内联注入）。
 *
 * - Trackpad：一阶低通速度加速（smoothstep 300..1400 → 1..2.5×）+ 缩放精细化、1/2/3 指轻点、
 *   零延迟双击按住拖拽（Tap-and-Drag）、双手锚点接力拖拽（AnchorDrag + MoverBack）、双指 50ms 夹角判定、
 *   双指/边缘条带惯性滑行 + 触停。
 * - Direct：单指轻点左键、450ms 长按右键、拖动左键拖拽、双指缩放与惯性滚轮。
 */
export function desktopTouch(callbacks: DesktopTouchCallbacks): DesktopTouchController {
	const SLOW_SPEED = 300;
	const FAST_SPEED = 1400;
	const MAX_GAIN = 2.5;
	const TAP_MAX_MS = 300;
	const DOUBLE_TAP_MS = 250;
	const ANCHOR_HOLD_MS = 180;
	const DIRECT_LONG_PRESS_MS = 450;
	const GESTURE_WINDOW_MS = 50;
	const MOVE_THRESHOLD = 8;
	const EDGE_STRIP_WIDTH = 28;
	const WHEEL_RESET_MS = 300;
	const WHEEL_STEP = 1;
	const INERTIA_DECAY = 0.92;
	const INERTIA_MIN_VELOCITY = 25;

	const nowFn =
		typeof callbacks.now === "function"
			? callbacks.now
			: () => (typeof performance !== "undefined" ? performance.now() : Date.now());
	const setTimerFn =
		typeof callbacks.setTimer === "function" ? callbacks.setTimer : (fn: () => void, ms: number) => setTimeout(fn, ms);
	const clearTimerFn =
		typeof callbacks.clearTimer === "function"
			? callbacks.clearTimer
			: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>);
	const raf = Reflect.get(globalThis, "requestAnimationFrame") as ((fn: (ts: number) => void) => unknown) | undefined;
	const caf = Reflect.get(globalThis, "cancelAnimationFrame") as ((id: unknown) => void) | undefined;
	const requestFrameFn =
		typeof callbacks.requestFrame === "function"
			? callbacks.requestFrame
			: (fn: (ts: number) => void) => (typeof raf === "function" ? raf(fn) : setTimeout(() => fn(nowFn()), 16));
	const cancelFrameFn =
		typeof callbacks.cancelFrame === "function"
			? callbacks.cancelFrame
			: (id: unknown) => (typeof caf === "function" ? caf(id) : clearTimeout(id as ReturnType<typeof setTimeout>));

	type TrackedTouch = {
		id: number;
		startX: number;
		startY: number;
		x: number;
		y: number;
		lastTime: number;
		moved: number;
		surface: DesktopTouchSurface;
		surfaceLeft: number;
		surfaceTop: number;
		surfaceWidth: number;
		surfaceHeight: number;
	};

	let mode: DesktopTouchMode = "trackpad";
	let vx = 0.5;
	let vy = 0.5;
	let filteredSpeed = 0;

	const active = new Map<number, TrackedTouch>();
	let maxFingerCount = 0;
	let gestureStartedAt = 0;
	let gestureMoved = false;

	// 双击按住拖拽（Tap-and-Drag）
	let lastTapAt = -Infinity;
	let lastTapX = 0;
	let lastTapY = 0;
	let tapDragActive = false;
	let tapDragMoved = false;

	// 双手锚点接力拖拽（AnchorDrag + MoverBack）
	let anchorFingerId: number | null = null;
	let anchorReady = false;
	let anchorHeldSince: number | null = null;
	let anchorDragActive = false;
	let anchorButtonDown = false;
	let anchorTimer: unknown = null;

	// 直点模式拖拽与长按
	let directDragging = false;
	let directLongPressFired = false;
	let directLongPressTimer: unknown = null;

	// 边缘滚轮条带
	let edgeScrollActive = false;
	let edgeScrollPending = false;
	let edgeScrollFingerId: number | null = null;

	// 双指手势分类：pending | pinch | scroll
	let twoFingerKind: "none" | "pending" | "pinch" | "scroll" = "none";
	let twoFingerStartAt = 0;
	let twoFingerStartDist = 0;
	let twoFingerPrevDist = 0;
	let twoFingerStartMidX = 0;
	let twoFingerStartMidY = 0;
	let twoFingerPrevMidX = 0;
	let twoFingerPrevMidY = 0;

	// 惯性滚轮状态
	let inertiaFrame: unknown = null;
	let inertiaVx = 0;
	let inertiaVy = 0;
	let inertiaLastTs = 0;
	let scrollSampleVx = 0;
	let scrollSampleVy = 0;
	let pendingScrollInertia = false;
	let pendingInertiaRefX = 0;
	let pendingInertiaRefY = 0;
	let twoFingerLastTs = 0;

	// 分数滚轮余数累积
	let wheelAccX = 0;
	let wheelAccY = 0;
	let wheelLastAt = -Infinity;

	const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
	const isReadOnly = () => Boolean(callbacks.isReadOnly?.());
	const viewportScale = () => {
		const s = callbacks.getViewportScale?.();
		return typeof s === "number" && Number.isFinite(s) && s >= 1 ? s : 1;
	};

	const clearAnchorTimer = () => {
		if (anchorTimer !== null) {
			clearTimerFn(anchorTimer);
			anchorTimer = null;
		}
	};

	const clearDirectLongPress = () => {
		if (directLongPressTimer !== null) {
			clearTimerFn(directLongPressTimer);
			directLongPressTimer = null;
			callbacks.onLongPressProgress?.({ active: false, clientX: 0, clientY: 0 });
		}
	};

	const stopInertia = () => {
		if (inertiaFrame !== null) {
			cancelFrameFn(inertiaFrame);
			inertiaFrame = null;
		}
		inertiaVx = 0;
		inertiaVy = 0;
	};

	const emitPointer = (
		x: number,
		y: number,
		action: "move" | "down" | "up",
		button?: 0 | 1 | 2,
		forceRelease = false,
	): boolean => {
		if (isReadOnly() && !(forceRelease && action === "up")) return false;
		callbacks.onPointer({ x: clamp01(x), y: clamp01(y), action, ...(button !== undefined ? { button } : {}) });
		return true;
	};

	const wheelAccumulate = (dx: number, dy: number, timestamp = nowFn()): { deltaX: number; deltaY: number } => {
		if (!Number.isFinite(dx)) dx = 0;
		if (!Number.isFinite(dy)) dy = 0;
		if (timestamp - wheelLastAt > WHEEL_RESET_MS) {
			wheelAccX = 0;
			wheelAccY = 0;
		}
		if (dx !== 0 && wheelAccX !== 0 && Math.sign(dx) !== Math.sign(wheelAccX)) wheelAccX = 0;
		if (dy !== 0 && wheelAccY !== 0 && Math.sign(dy) !== Math.sign(wheelAccY)) wheelAccY = 0;
		wheelLastAt = timestamp;
		wheelAccX += dx;
		wheelAccY += dy;
		let outX = 0;
		let outY = 0;
		if (Math.abs(wheelAccX) >= WHEEL_STEP) {
			outX = Math.trunc(wheelAccX);
			wheelAccX -= outX;
		}
		if (Math.abs(wheelAccY) >= WHEEL_STEP) {
			outY = Math.trunc(wheelAccY);
			wheelAccY -= outY;
		}
		return { deltaX: outX, deltaY: outY };
	};

	const emitWheel = (dx: number, dy: number, timestamp: number) => {
		if (isReadOnly()) return;
		const { deltaX, deltaY } = wheelAccumulate(dx, dy, timestamp);
		if (deltaX !== 0 || deltaY !== 0) callbacks.onWheel(deltaY, deltaX);
	};

	const startInertia = (velX: number, velY: number, startTs: number) => {
		stopInertia();
		if (isReadOnly()) return;
		if (Math.hypot(velX, velY) < INERTIA_MIN_VELOCITY) return;
		inertiaVx = velX;
		inertiaVy = velY;
		inertiaLastTs = startTs;
		const step = (ts: number) => {
			inertiaFrame = null;
			const dt = Math.max(4, Math.min(48, ts - inertiaLastTs)) / 1000;
			inertiaLastTs = ts;
			emitWheel(inertiaVx * dt, inertiaVy * dt, ts);
			const factor = Math.pow(INERTIA_DECAY, dt * 60);
			inertiaVx *= factor;
			inertiaVy *= factor;
			if (Math.hypot(inertiaVx, inertiaVy) >= INERTIA_MIN_VELOCITY) {
				inertiaFrame = requestFrameFn(step);
			} else {
				inertiaVx = 0;
				inertiaVy = 0;
			}
		};
		inertiaFrame = requestFrameFn(step);
	};

	const moveTrackpadCursor = (
		rawDx: number,
		rawDy: number,
		dtMs: number,
		surfaceWidth: number,
		surfaceHeight: number,
	) => {
		const dt = Math.max(4, Math.min(100, dtMs)) / 1000;
		const dist = Math.hypot(rawDx, rawDy);
		const instSpeed = dist / dt;
		filteredSpeed = filteredSpeed * 0.5 + instSpeed * 0.5;
		const k = Math.max(0, Math.min(1, (filteredSpeed - SLOW_SPEED) / (FAST_SPEED - SLOW_SPEED)));
		const gain = 1 + (MAX_GAIN - 1) * k * k * (3 - 2 * k);
		const scale = viewportScale();
		const baseW = Math.max(160, surfaceWidth || callbacks.getScreenRect?.()?.width || 360);
		const baseH = Math.max(160, surfaceHeight || callbacks.getScreenRect?.()?.height || 360);
		vx = clamp01(vx + (rawDx * gain) / scale / baseW);
		vy = clamp01(vy + (rawDy * gain) / scale / baseH);
		callbacks.onCursorMove?.(vx, vy);
		emitPointer(vx, vy, "move");
		callbacks.onFollowCursor?.(vx, vy);
	};

	const twoFingerMetrics = () => {
		const list = [...active.values()];
		if (list.length < 2) return null;
		const a = list[0];
		const b = list[1];
		return {
			dist: Math.hypot(b.x - a.x, b.y - a.y),
			midX: (a.x + b.x) / 2,
			midY: (a.y + b.y) / 2,
		};
	};

	const beginTwoFinger = (ts: number) => {
		clearDirectLongPress();
		clearAnchorTimer();
		anchorFingerId = null;
		anchorReady = false;
		anchorHeldSince = null;
		const m = twoFingerMetrics();
		if (!m) return;
		twoFingerKind = "pending";
		twoFingerStartAt = ts;
		twoFingerLastTs = ts;
		twoFingerStartDist = m.dist;
		twoFingerPrevDist = m.dist;
		twoFingerStartMidX = m.midX;
		twoFingerStartMidY = m.midY;
		twoFingerPrevMidX = m.midX;
		twoFingerPrevMidY = m.midY;
		scrollSampleVx = 0;
		scrollSampleVy = 0;
	};

	const releaseHeldDrag = () => {
		const hadDrag = tapDragActive || anchorDragActive || directDragging || anchorButtonDown;
		tapDragActive = false;
		tapDragMoved = false;
		anchorDragActive = false;
		anchorReady = false;
		anchorHeldSince = null;
		anchorFingerId = null;
		anchorButtonDown = false;
		directDragging = false;
		// 强制补发 up 防止只读切换或手势取消后远端左键卡死。
		if (hadDrag) emitPointer(vx, vy, "up", 0, true);
	};

	const reset = () => {
		stopInertia();
		clearAnchorTimer();
		clearDirectLongPress();
		releaseHeldDrag();
		active.clear();
		maxFingerCount = 0;
		gestureMoved = false;
		lastTapAt = -Infinity;
		edgeScrollActive = false;
		edgeScrollPending = false;
		edgeScrollFingerId = null;
		twoFingerKind = "none";
		filteredSpeed = 0;
		wheelAccX = 0;
		wheelAccY = 0;
		scrollSampleVx = 0;
		scrollSampleVy = 0;
		pendingScrollInertia = false;
	};

	return {
		getMode: () => mode,
		setMode(next: DesktopTouchMode) {
			if (next !== "trackpad" && next !== "direct") return;
			if (next === mode) return;
			reset();
			mode = next;
		},
		getCursor: () => ({ x: vx, y: vy }),
		setCursor(nx: number, ny: number) {
			if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
			vx = clamp01(nx);
			vy = clamp01(ny);
			callbacks.onCursorMove?.(vx, vy);
		},
		setAnchorButtonDown(down: boolean) {
			const next = Boolean(down);
			if (next === anchorButtonDown) return;
			if (next) {
				if (isReadOnly()) return;
				anchorButtonDown = true;
				clearAnchorTimer();
				anchorReady = false;
				anchorHeldSince = null;
				stopInertia();
				emitPointer(vx, vy, "down", 0);
				callbacks.onHaptics?.("tap");
			} else {
				anchorButtonDown = false;
				emitPointer(vx, vy, "up", 0, true);
			}
		},
		pointerDown(point: DesktopTouchPointerInput) {
			const ts = point.timestamp ?? nowFn();
			// 任意手指落下立即刹停惯性滑行（对标 Alma ScreenMouse.kt）。
			stopInertia();
			pendingScrollInertia = false;
			const screenRect = callbacks.getScreenRect?.();
			const surface: DesktopTouchSurface = point.surface ?? "screen";
			const surfaceLeft = point.surfaceLeft ?? screenRect?.left ?? 0;
			const surfaceTop = point.surfaceTop ?? screenRect?.top ?? 0;
			const surfaceWidth = point.surfaceWidth ?? screenRect?.width ?? 360;
			const surfaceHeight = point.surfaceHeight ?? screenRect?.height ?? 360;
			const entry: TrackedTouch = {
				id: point.id,
				startX: point.clientX,
				startY: point.clientY,
				x: point.clientX,
				y: point.clientY,
				lastTime: ts,
				moved: 0,
				surface,
				surfaceLeft,
				surfaceTop,
				surfaceWidth,
				surfaceHeight,
			};
			active.set(point.id, entry);
			const count = active.size;
			if (count === 1) {
				maxFingerCount = 1;
				gestureStartedAt = ts;
				gestureMoved = false;
				filteredSpeed = 0;
				directLongPressFired = false;
				edgeScrollActive = false;
				edgeScrollPending = false;
				edgeScrollFingerId = null;
				twoFingerKind = "none";

				// 检查边缘滚轮条带（dock 右侧内边缘直接启用；全屏态仅在允许时按斜率门控启用，避免冲突系统侧滑返回）。
				const rightDist = surfaceLeft + surfaceWidth - point.clientX;
				if (surface === "scroll-strip" || (surface === "dock" && rightDist >= 0 && rightDist <= EDGE_STRIP_WIDTH)) {
					edgeScrollActive = true;
					edgeScrollFingerId = point.id;
					scrollSampleVx = 0;
					scrollSampleVy = 0;
					return;
				}
				if (
					surface === "screen" &&
					callbacks.allowFullscreenEdgeScroll?.() &&
					rightDist >= 0 &&
					rightDist <= EDGE_STRIP_WIDTH
				) {
					edgeScrollPending = true;
					edgeScrollFingerId = point.id;
					scrollSampleVx = 0;
					scrollSampleVy = 0;
				}

				if (mode === "trackpad") {
					// 零延迟 Tap-and-Drag：若 250ms 内第 2 次按下且未持实体左键，立即发 down。
					if (
						!anchorButtonDown &&
						ts - lastTapAt <= DOUBLE_TAP_MS &&
						Math.hypot(point.clientX - lastTapX, point.clientY - lastTapY) <= 40
					) {
						tapDragActive = true;
						tapDragMoved = false;
						lastTapAt = -Infinity;
						emitPointer(vx, vy, "down", 0);
						return;
					}
					// 启动双手锚点接力拖拽计时器（仅未持实体左键时有效，静止 >180ms 后第二指落下即锚定左键）。
					if (!anchorButtonDown) {
						anchorFingerId = point.id;
						anchorReady = false;
						anchorHeldSince = ts;
						clearAnchorTimer();
						anchorTimer = setTimerFn(() => {
							anchorTimer = null;
							const first = anchorFingerId !== null ? active.get(anchorFingerId) : undefined;
							if (
								first &&
								first.moved < MOVE_THRESHOLD &&
								active.size === 1 &&
								!anchorDragActive &&
								!tapDragActive &&
								!anchorButtonDown
							) {
								anchorReady = true;
							}
						}, ANCHOR_HOLD_MS);
					} else {
						anchorFingerId = null;
						anchorReady = false;
						anchorHeldSince = null;
					}
				} else {
					// 直点模式：启动 450ms 长按右键。
					const mapped = callbacks.clientToNormalized(point.clientX, point.clientY);
					if (mapped) {
						vx = clamp01(mapped.x);
						vy = clamp01(mapped.y);
					}
					clearDirectLongPress();
					callbacks.onLongPressProgress?.({ active: true, clientX: point.clientX, clientY: point.clientY });
					directLongPressTimer = setTimerFn(() => {
						directLongPressTimer = null;
						const first = active.get(point.id);
						if (!first || active.size !== 1 || first.moved >= MOVE_THRESHOLD) {
							callbacks.onLongPressProgress?.({ active: false, clientX: 0, clientY: 0 });
							return;
						}
						directLongPressFired = true;
						callbacks.onLongPressProgress?.({ active: false, clientX: 0, clientY: 0 });
						const pt = callbacks.clientToNormalized(first.x, first.y);
						if (pt) {
							vx = clamp01(pt.x);
							vy = clamp01(pt.y);
							if (emitPointer(vx, vy, "down", 2)) {
								emitPointer(vx, vy, "up", 2);
								callbacks.onTapMark?.(first.x, first.y, "right");
								callbacks.onHaptics?.("context");
							}
						}
					}, DIRECT_LONG_PRESS_MS);
				}
				return;
			}

			// 多指进入：更新最大指计数，处理锚点接力拖拽或进入双指判定。
			maxFingerCount = Math.max(maxFingerCount, count);
			edgeScrollActive = false;
			edgeScrollPending = false;
			edgeScrollFingerId = null;
			clearDirectLongPress();
			if (tapDragActive) {
				tapDragActive = false;
				tapDragMoved = false;
				emitPointer(vx, vy, "up", 0, true);
			}
			if (directDragging) {
				directDragging = false;
				emitPointer(vx, vy, "up", 0, true);
			}
			// 双手锚点接力拖拽：如果第一指已锚定（或正在接力拖拽中 MoverBack），不进入双指缩放/滚轮。
			if (mode === "trackpad" && !anchorButtonDown && anchorFingerId !== null && active.has(anchorFingerId)) {
				const first = active.get(anchorFingerId)!;
				if (
					!anchorDragActive &&
					(anchorReady || (anchorHeldSince !== null && ts - anchorHeldSince >= ANCHOR_HOLD_MS)) &&
					first.moved < MOVE_THRESHOLD
				) {
					clearAnchorTimer();
					anchorHeldSince = null;
					anchorDragActive = true;
					gestureMoved = true;
					if (emitPointer(vx, vy, "down", 0)) {
						callbacks.onHaptics?.("tap");
					}
					return;
				}
				if (anchorDragActive) {
					// MoverBack：二指重新放回继续接力拖拽。
					return;
				}
			}
			clearAnchorTimer();
			if (count === 2) {
				beginTwoFinger(ts);
			} else {
				if (twoFingerKind === "pinch") callbacks.onEndPinch?.();
				twoFingerKind = "none";
				pendingScrollInertia = false;
			}
		},
		pointerMove(point: DesktopTouchPointerInput) {
			const entry = active.get(point.id);
			if (!entry) return;
			const ts = point.timestamp ?? nowFn();
			const dx = point.clientX - entry.x;
			const dy = point.clientY - entry.y;
			const dtMs = Math.max(1, ts - entry.lastTime);
			entry.x = point.clientX;
			entry.y = point.clientY;
			entry.lastTime = ts;
			entry.moved = Math.max(entry.moved, Math.hypot(entry.x - entry.startX, entry.y - entry.startY));
			if (entry.moved >= MOVE_THRESHOLD) gestureMoved = true;

			// 边缘滚轮条带（或全屏纵向斜率门控）。
			if (active.size === 1 && edgeScrollFingerId === point.id && (edgeScrollActive || edgeScrollPending)) {
				if (edgeScrollPending && entry.moved >= MOVE_THRESHOLD) {
					const totalDx = Math.abs(entry.x - entry.startX);
					const totalDy = Math.abs(entry.y - entry.startY);
					if (totalDy > 1.5 * totalDx) {
						edgeScrollActive = true;
						edgeScrollPending = false;
						clearAnchorTimer();
						clearDirectLongPress();
					} else {
						edgeScrollPending = false;
						edgeScrollFingerId = null;
					}
				}
				if (edgeScrollActive) {
					const scrollDy = -dy * 2.4;
					emitWheel(0, scrollDy, ts);
					const instVy = (scrollDy / dtMs) * 1000;
					scrollSampleVx = 0;
					scrollSampleVy = scrollSampleVy * 0.5 + instVy * 0.5;
					return;
				}
			}

			// 双手锚点接力拖拽：非锚定指驱动移动。
			if (anchorDragActive) {
				if (point.id !== anchorFingerId) {
					moveTrackpadCursor(dx, dy, dtMs, entry.surfaceWidth, entry.surfaceHeight);
				}
				return;
			}

			// 双指捏合 / 滚轮。
			if (active.size === 2) {
				const m = twoFingerMetrics();
				if (!m) return;
				if (twoFingerKind === "pending") {
					const spread = Math.abs(m.dist - twoFingerStartDist);
					const travel = Math.hypot(m.midX - twoFingerStartMidX, m.midY - twoFingerStartMidY);
					const elapsed = ts - twoFingerStartAt;
					if (elapsed >= GESTURE_WINDOW_MS || spread >= 14 || travel >= 14) {
						if (spread > travel * 0.85 && spread > 8) {
							twoFingerKind = "pinch";
							gestureMoved = true;
						} else if (travel >= MOVE_THRESHOLD) {
							twoFingerKind = "scroll";
							gestureMoved = true;
						}
					}
				}
				const twoFingerDtMs = Math.max(4, ts - twoFingerLastTs);
				if (twoFingerKind === "pinch") {
					if (twoFingerPrevDist > 1) {
						const ratio = m.dist / twoFingerPrevDist;
						const screenRect = callbacks.getScreenRect?.();
						const pivotX = m.midX - (screenRect?.left ?? 0);
						const pivotY = m.midY - (screenRect?.top ?? 0);
						callbacks.onZoom?.(ratio, pivotX, pivotY);
					}
				} else if (twoFingerKind === "scroll") {
					const scrollDx = -(m.midX - twoFingerPrevMidX) * 2.2;
					const scrollDy = -(m.midY - twoFingerPrevMidY) * 2.2;
					emitWheel(scrollDx, scrollDy, ts);
					const instVx = (scrollDx / twoFingerDtMs) * 1000;
					const instVy = (scrollDy / twoFingerDtMs) * 1000;
					scrollSampleVx = scrollSampleVx * 0.5 + instVx * 0.5;
					scrollSampleVy = scrollSampleVy * 0.5 + instVy * 0.5;
				}
				twoFingerLastTs = ts;
				twoFingerPrevDist = m.dist;
				twoFingerPrevMidX = m.midX;
				twoFingerPrevMidY = m.midY;
				return;
			}

			if (active.size !== 1) return;
			if (
				pendingScrollInertia &&
				Math.hypot(entry.x - pendingInertiaRefX, entry.y - pendingInertiaRefY) >= MOVE_THRESHOLD
			) {
				pendingScrollInertia = false;
			}

			if (mode === "trackpad") {
				if (entry.moved >= MOVE_THRESHOLD) {
					clearAnchorTimer();
					anchorHeldSince = null;
					if (tapDragActive) tapDragMoved = true;
				}
				if (dx !== 0 || dy !== 0) {
					moveTrackpadCursor(dx, dy, dtMs, entry.surfaceWidth, entry.surfaceHeight);
				}
				return;
			}

			// 直点模式单指移动：超过阈值进入左键拖拽（仅当起手落在画面内成功发 down 才置拖拽态）。
			if (directLongPressFired) return;
			if (!directDragging && entry.moved >= MOVE_THRESHOLD) {
				clearDirectLongPress();
				const startPt = callbacks.clientToNormalized(entry.startX, entry.startY);
				if (startPt) {
					vx = clamp01(startPt.x);
					vy = clamp01(startPt.y);
					if (emitPointer(vx, vy, "down", 0)) {
						directDragging = true;
					}
				}
			}
			if (directDragging) {
				const pt = callbacks.clientToNormalized(entry.x, entry.y);
				if (pt) {
					vx = clamp01(pt.x);
					vy = clamp01(pt.y);
					emitPointer(vx, vy, "move");
				}
			}
		},
		pointerUp(point: DesktopTouchPointerInput) {
			const entry = active.get(point.id);
			if (!entry) return;
			const ts = point.timestamp ?? nowFn();
			entry.x = point.clientX;
			entry.y = point.clientY;
			entry.moved = Math.max(entry.moved, Math.hypot(entry.x - entry.startX, entry.y - entry.startY));
			if (entry.moved >= MOVE_THRESHOLD) gestureMoved = true;
			active.delete(point.id);

			// 边缘滚轮抬手触发惯性。
			if (edgeScrollActive && edgeScrollFingerId === point.id) {
				edgeScrollActive = false;
				edgeScrollPending = false;
				edgeScrollFingerId = null;
				if (active.size === 0) startInertia(0, scrollSampleVy, ts);
				return;
			}
			edgeScrollPending = false;
			if (edgeScrollFingerId === point.id) edgeScrollFingerId = null;

			// 双手锚点接力拖拽：只有锚定指抬起才发 up；二指抬起保持按住等待 MoverBack 接力。
			if (anchorDragActive) {
				if (point.id === anchorFingerId) {
					anchorDragActive = false;
					anchorReady = false;
					anchorHeldSince = null;
					anchorFingerId = null;
					emitPointer(vx, vy, "up", 0, true);
				}
				if (active.size === 0) {
					maxFingerCount = 0;
					gestureMoved = false;
				}
				return;
			}

			if (point.id === anchorFingerId) {
				clearAnchorTimer();
				anchorFingerId = null;
				anchorReady = false;
				anchorHeldSince = null;
			}

			// 离开双指捏合 / 滚轮。
			if (twoFingerKind === "pinch" && active.size < 2) {
				twoFingerKind = "none";
				callbacks.onEndPinch?.();
			} else if (twoFingerKind === "scroll" && active.size < 2) {
				twoFingerKind = "none";
				if (active.size === 0) {
					startInertia(scrollSampleVx, scrollSampleVy, ts);
				} else {
					pendingScrollInertia = true;
					const remaining = [...active.values()][0];
					pendingInertiaRefX = remaining ? remaining.x : 0;
					pendingInertiaRefY = remaining ? remaining.y : 0;
				}
			}

			// 所有手指抬起后的轻点 / 拖拽收口。
			if (active.size === 0) {
				clearDirectLongPress();
				if (pendingScrollInertia) {
					pendingScrollInertia = false;
					startInertia(scrollSampleVx, scrollSampleVy, ts);
				} else if (tapDragActive) {
					tapDragActive = false;
					tapDragMoved = false;
					emitPointer(vx, vy, "up", 0, true);
					callbacks.onHaptics?.("tap");
				} else if (directDragging) {
					directDragging = false;
					emitPointer(vx, vy, "up", 0, true);
				} else if (!gestureMoved && !directLongPressFired && ts - gestureStartedAt <= TAP_MAX_MS) {
					if (mode === "trackpad") {
						if (maxFingerCount === 1) {
							if (!anchorButtonDown && emitPointer(vx, vy, "down", 0)) {
								emitPointer(vx, vy, "up", 0);
								lastTapAt = ts;
								lastTapX = entry.x;
								lastTapY = entry.y;
								callbacks.onHaptics?.("tap");
							}
						} else if (maxFingerCount === 2) {
							if (emitPointer(vx, vy, "down", 2)) {
								emitPointer(vx, vy, "up", 2);
								callbacks.onHaptics?.("context");
							}
						} else if (maxFingerCount >= 3) {
							if (emitPointer(vx, vy, "down", 1)) {
								emitPointer(vx, vy, "up", 1);
								callbacks.onHaptics?.("tap");
							}
						}
					} else {
						// Direct 模式轻点。
						if (maxFingerCount === 1) {
							const pt = callbacks.clientToNormalized(entry.x, entry.y);
							if (pt) {
								vx = clamp01(pt.x);
								vy = clamp01(pt.y);
								if (emitPointer(vx, vy, "down", 0)) {
									emitPointer(vx, vy, "up", 0);
									callbacks.onTapMark?.(entry.x, entry.y, "left");
									callbacks.onHaptics?.("tap");
								}
							}
						} else if (maxFingerCount === 2) {
							const pt = callbacks.clientToNormalized(entry.x, entry.y);
							if (pt) {
								vx = clamp01(pt.x);
								vy = clamp01(pt.y);
								if (emitPointer(vx, vy, "down", 2)) {
									emitPointer(vx, vy, "up", 2);
									callbacks.onTapMark?.(entry.x, entry.y, "right");
									callbacks.onHaptics?.("context");
								}
							}
						}
					}
				}
				maxFingerCount = 0;
				gestureMoved = false;
				twoFingerKind = "none";
			}
		},
		pointerCancel() {
			reset();
		},
		wheelAccumulate,
		reset,
	};
}
