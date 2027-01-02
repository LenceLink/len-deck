export type DesktopViewportAnchor = "center" | "top" | "bottom";

export interface DesktopViewportState {
	scale: number;
	tx: number;
	ty: number;
	anchor: DesktopViewportAnchor;
}

export interface DesktopViewportRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface DesktopViewportOptions {
	minScale?: number;
	maxScale?: number;
	snapThreshold?: number;
	onChange?: (state: DesktopViewportState) => void;
}

export interface DesktopViewportController {
	getState(): DesktopViewportState;
	isNativeMode(): boolean;
	cssTransform(): string;
	clamp(vw: number, vh: number, keyboardInset?: number): DesktopViewportState;
	reset(): DesktopViewportState;
	setNativeMode(enabled: boolean): DesktopViewportState;
	zoomAt(nextScale: number, pivotX: number, pivotY: number, vw: number, vh: number): DesktopViewportState;
	panBy(dx: number, dy: number, vw: number, vh: number, keyboardInset?: number): DesktopViewportState;
	endPinch(vw: number, vh: number): DesktopViewportState;
	toggleQuickZoom(pivotX: number, pivotY: number, vw: number, vh: number, targetScale?: number): DesktopViewportState;
	followNormalizedPoint(
		nx: number,
		ny: number,
		vw: number,
		vh: number,
		baseRect?: DesktopViewportRect,
		keyboardInset?: number,
	): DesktopViewportState;
	alignForKeyboard(mode: "top" | "bottom", vw: number, vh: number, keyboardInset: number): DesktopViewportState;
	handleResize(vw: number, vh: number, orientationChanged?: boolean, keyboardInset?: number): DesktopViewportState;
}

/**
 * 远程桌面统一视口变换层（自包含单工厂函数，可供内联脚本 .toString() 注入）。
 * 负责缩放、平移、边界钳制、1× 吸附、触控板跟光标与软键盘顶/底翻转对齐。
 */
export function desktopViewport(options: DesktopViewportOptions = {}): DesktopViewportController {
	const minScale =
		typeof options.minScale === "number" && Number.isFinite(options.minScale) && options.minScale >= 1
			? options.minScale
			: 1;
	const maxScale =
		typeof options.maxScale === "number" && Number.isFinite(options.maxScale) && options.maxScale >= minScale
			? options.maxScale
			: Math.max(minScale, 4);
	const snapThreshold =
		typeof options.snapThreshold === "number" &&
		Number.isFinite(options.snapThreshold) &&
		options.snapThreshold >= minScale
			? options.snapThreshold
			: Math.max(minScale, 1.06);
	const onChange = typeof options.onChange === "function" ? options.onChange : undefined;

	let scale = minScale;
	let tx = 0;
	let ty = 0;
	let anchor: DesktopViewportAnchor = "center";
	let nativeMode = false;
	let activeKeyboardInset = 0;

	const clampNum = (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, value));
	const snapshot = (): DesktopViewportState => ({ scale, tx, ty, anchor });
	const emit = () => {
		const state = snapshot();
		onChange?.(state);
		return state;
	};

	const clampInternal = (vw: number, vh: number, keyboardInset = activeKeyboardInset) => {
		const safeW = Number.isFinite(vw) && vw > 0 ? vw : 0;
		const safeH = Number.isFinite(vh) && vh > 0 ? vh : 0;
		const inset = Number.isFinite(keyboardInset) && keyboardInset > 0 ? Math.min(keyboardInset, safeH * 0.75) : 0;
		activeKeyboardInset = inset;
		scale = clampNum(Number.isFinite(scale) ? scale : minScale, minScale, maxScale);
		if (scale <= minScale + 1e-6) {
			scale = minScale;
			tx = 0;
			if (inset > 0 && anchor === "bottom") {
				ty = clampNum(ty, -Math.min(inset, safeH * 0.6), 0);
			} else {
				ty = 0;
			}
			return;
		}
		const minTx = Math.min(0, safeW - safeW * scale);
		const visibleH = Math.max(0, safeH - inset);
		const minTy = Math.min(0, visibleH - safeH * scale);
		tx = clampNum(Number.isFinite(tx) ? tx : 0, minTx, 0);
		ty = clampNum(Number.isFinite(ty) ? ty : 0, minTy, 0);
	};

	const reset = (): DesktopViewportState => {
		scale = minScale;
		tx = 0;
		ty = 0;
		anchor = "center";
		activeKeyboardInset = 0;
		return emit();
	};

	return {
		getState: snapshot,
		isNativeMode: () => nativeMode,
		cssTransform: () => `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`,
		clamp(vw: number, vh: number, keyboardInset = activeKeyboardInset) {
			clampInternal(vw, vh, keyboardInset);
			return emit();
		},
		reset,
		setNativeMode(enabled: boolean) {
			nativeMode = Boolean(enabled);
			if (nativeMode) return reset();
			return snapshot();
		},
		zoomAt(nextScale: number, pivotX: number, pivotY: number, vw: number, vh: number) {
			if (!Number.isFinite(nextScale) || !Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
				return snapshot();
			}
			// 双指缩放自动退出 1:1 native 滚动模式，避免滚动条偏移与 CSS transform 冲突。
			nativeMode = false;
			const prevScale = scale;
			const clampedScale = clampNum(nextScale, minScale, maxScale);
			const px = clampNum(Number.isFinite(pivotX) ? pivotX : vw / 2, 0, vw);
			const py = clampNum(Number.isFinite(pivotY) ? pivotY : vh / 2, 0, vh);
			const ratio = clampedScale / prevScale;
			tx = px - (px - tx) * ratio;
			ty = py - (py - ty) * ratio;
			scale = clampedScale;
			clampInternal(vw, vh);
			return emit();
		},
		panBy(dx: number, dy: number, vw: number, vh: number, keyboardInset = activeKeyboardInset) {
			if (nativeMode || (scale <= minScale && keyboardInset <= 0)) return snapshot();
			if (Number.isFinite(dx)) tx += dx;
			if (Number.isFinite(dy)) ty += dy;
			clampInternal(vw, vh, keyboardInset);
			return emit();
		},
		endPinch(vw: number, vh: number) {
			if (scale < snapThreshold) {
				scale = minScale;
				tx = 0;
				if (activeKeyboardInset <= 0 || anchor !== "bottom") ty = 0;
				clampInternal(vw, vh);
				return emit();
			}
			clampInternal(vw, vh);
			return emit();
		},
		toggleQuickZoom(pivotX: number, pivotY: number, vw: number, vh: number, targetScale = 2) {
			if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0 || !Number.isFinite(targetScale)) {
				return snapshot();
			}
			if (scale > minScale + 0.05) {
				scale = minScale;
				tx = 0;
				ty = activeKeyboardInset > 0 && anchor === "bottom" ? -Math.min(activeKeyboardInset, vh * 0.6) : 0;
				clampInternal(vw, vh);
				return emit();
			}
			nativeMode = false;
			const next = clampNum(targetScale, minScale, maxScale);
			const px = clampNum(Number.isFinite(pivotX) ? pivotX : vw / 2, 0, vw);
			const py = clampNum(Number.isFinite(pivotY) ? pivotY : vh / 2, 0, vh);
			const ratio = next / scale;
			tx = px - (px - tx) * ratio;
			ty = py - (py - ty) * ratio;
			scale = next;
			clampInternal(vw, vh);
			return emit();
		},
		followNormalizedPoint(
			nx: number,
			ny: number,
			vw: number,
			vh: number,
			baseRect?: DesktopViewportRect,
			keyboardInset = activeKeyboardInset,
		) {
			if (nativeMode || scale <= minScale || vw <= 0 || vh <= 0 || !Number.isFinite(nx) || !Number.isFinite(ny)) {
				return snapshot();
			}
			const inset = Number.isFinite(keyboardInset) && keyboardInset > 0 ? Math.min(keyboardInset, vh * 0.75) : 0;
			const visibleH = Math.max(1, vh - inset);
			const marginX = Math.min(56, vw / 4);
			const marginY = Math.min(56, visibleH / 4);
			const clampedNx = clampNum(nx, 0, 1);
			const clampedNy = clampNum(ny, 0, 1);
			// baseRect 表示未缩放画布相对视口容器的矩形：偏移量不乘 scale，避免顶栏/居中偏移随缩放漂移。
			const originX = baseRect ? baseRect.left : 0;
			const originY = baseRect ? baseRect.top : 0;
			const baseW = baseRect ? baseRect.width : vw;
			const baseH = baseRect ? baseRect.height : vh;
			const screenX = originX + tx + clampedNx * baseW * scale;
			const screenY = originY + ty + clampedNy * baseH * scale;
			let changed = false;
			if (screenX < marginX) {
				tx += marginX - screenX;
				changed = true;
			} else if (screenX > vw - marginX) {
				tx -= screenX - (vw - marginX);
				changed = true;
			}
			if (screenY < marginY) {
				ty += marginY - screenY;
				changed = true;
			} else if (screenY > visibleH - marginY) {
				ty -= screenY - (visibleH - marginY);
				changed = true;
			}
			if (!changed) return snapshot();
			clampInternal(vw, vh, inset);
			return emit();
		},
		alignForKeyboard(mode: "top" | "bottom", vw: number, vh: number, keyboardInset: number) {
			anchor = mode;
			const safeH = Number.isFinite(vh) && vh > 0 ? vh : 0;
			const inset = Number.isFinite(keyboardInset) && keyboardInset > 0 ? Math.min(keyboardInset, safeH * 0.75) : 0;
			activeKeyboardInset = inset;
			if (nativeMode) return snapshot();
			if (inset <= 0) {
				if (scale <= minScale) ty = 0;
				clampInternal(vw, vh, 0);
				return emit();
			}
			if (mode === "top") {
				ty = 0;
			} else {
				ty = scale <= minScale ? -Math.min(inset, safeH * 0.6) : Math.min(0, safeH - inset - safeH * scale);
			}
			clampInternal(vw, vh, inset);
			return emit();
		},
		handleResize(vw: number, vh: number, orientationChanged = false, keyboardInset = activeKeyboardInset) {
			if (orientationChanged) return reset();
			clampInternal(vw, vh, keyboardInset);
			return emit();
		},
	};
}
