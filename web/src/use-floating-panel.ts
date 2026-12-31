import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useEscapeKey } from "./shortcut-stack";

interface FloatingRect {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

interface FloatingSize {
	width: number;
	height: number;
}

interface FloatingPositionOptions {
	align?: "left" | "right";
	side?: "bottom" | "top";
	gap?: number;
	margin?: number;
}

interface FloatingViewport extends FloatingSize {
	left?: number;
	top?: number;
}

export function computeFloatingPosition(
	anchor: FloatingRect,
	panel: FloatingSize,
	viewport: FloatingViewport,
	options: FloatingPositionOptions = {},
): { x: number; y: number } {
	const { align = "right", side = "bottom", gap = 6, margin = 8 } = options;

	const vpLeft = viewport.left ?? 0;
	const vpTop = viewport.top ?? 0;
	const w = panel.width;
	const h = panel.height;
	const minX = vpLeft + margin;
	const maxX = Math.max(minX, vpLeft + viewport.width - w - margin);
	const minY = vpTop + margin;
	const maxY = Math.max(minY, vpTop + viewport.height - h - margin);

	let x = align === "left" ? anchor.left : anchor.right - w;
	x = Math.max(minX, Math.min(x, maxX));

	let y: number;
	if (side === "top") {
		y = anchor.top - h - gap;
		if (y < minY && anchor.bottom + gap + h <= vpTop + viewport.height - margin) {
			y = anchor.bottom + gap;
		}
	} else {
		y = anchor.bottom + gap;
		if (y + h > vpTop + viewport.height - margin && anchor.top - h - gap >= minY) {
			y = anchor.top - h - gap;
		}
	}

	if (y > maxY) y = maxY;
	if (y < minY) y = minY;

	return { x: Math.round(x), y: Math.round(y) };
}

/** 面板可用高度下限：视口极小时也不塌成一条（与键盘弹起时的兜底同一常量） */
const MIN_PANEL_HEIGHT = 120;

/**
 * 计算面板可用的 max-height（方案 A：上限只由锚点周边真实可用空间决定）。
 *
 * - `content.height` 传内容自然高度（含滚动溢出），不能传已被上限裁剪后的盒高，否则会反复上限 / 撤销上限来回抖。
 * - 上下任一侧能完整放下就不下发上限（返回 undefined，保持既有 CSS 行为）。
 * - 两侧都放不下时取空间更大的一侧收敛：下方更大就贴锚点下方填到视口底部安全区，上方更大则由
 *   `computeFloatingPosition` 翻转到上方，避免越出视口，也避免盖住触发按钮；超出部分由面板自身滚动。
 */
export function computePanelMaxHeight(
	anchor: FloatingRect,
	content: FloatingSize,
	viewport: FloatingViewport,
	options: FloatingPositionOptions = {},
): number | undefined {
	const { gap = 6, margin = 8 } = options;
	const vpTop = viewport.top ?? 0;
	const availBelow = Math.max(0, vpTop + viewport.height - margin - (anchor.bottom + gap));
	const availAbove = Math.max(0, anchor.top - gap - (vpTop + margin));

	if (content.height <= availBelow || content.height <= availAbove) return undefined;
	return Math.max(MIN_PANEL_HEIGHT, Math.round(Math.max(availBelow, availAbove)));
}

type FloatingAnchor = RefObject<HTMLElement | null> | HTMLElement | FloatingRect | DOMRect | null | undefined;

interface UseFloatingPanelOptions extends FloatingPositionOptions {
	open?: boolean;
	/** 按锚点周边可用空间下发 max-height（顶栏溢出菜单这类长清单需要；默认关闭以免改变其他浮层尺寸） */
	fitSide?: boolean;
	anchor: FloatingAnchor;
	anchorEl?: HTMLElement | null;
	onClose: () => void;
	isInside?: (target: Node) => boolean;
}

interface UseFloatingPanelResult {
	panelRef: RefObject<HTMLDivElement | null>;
	pos: { x: number; y: number } | null;
	style: CSSProperties;
	measure: () => void;
}

export function useFloatingPanel(options: UseFloatingPanelOptions): UseFloatingPanelResult {
	const {
		open = true,
		anchor,
		anchorEl,
		onClose,
		isInside,
		align = "right",
		side = "bottom",
		gap = 6,
		margin = 8,
		fitSide = false,
	} = options;

	const panelRef = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ x: number; y: number; mh?: number } | null>(null);

	const onCloseRef = useRef(onClose);
	useLayoutEffect(() => {
		onCloseRef.current = onClose;
	});

	const resolveAnchorRect = (): FloatingRect | null => {
		if (!anchor) return null;
		if ("current" in anchor) {
			return anchor.current?.getBoundingClientRect() ?? null;
		}
		if (typeof (anchor as HTMLElement).getBoundingClientRect === "function") {
			return (anchor as HTMLElement).getBoundingClientRect();
		}
		const r = anchor as FloatingRect;
		if (
			typeof r.left === "number" &&
			typeof r.right === "number" &&
			typeof r.top === "number" &&
			typeof r.bottom === "number"
		) {
			return r;
		}
		return null;
	};

	const resolveAnchorElement = (): HTMLElement | null => {
		if (anchorEl) return anchorEl;
		if (anchor && "current" in anchor) return anchor.current;
		if (anchor && typeof (anchor as HTMLElement).getBoundingClientRect === "function") {
			return anchor as HTMLElement;
		}
		return null;
	};

	const getVpRect = () => {
		const vv = typeof window !== "undefined" ? window.visualViewport : null;
		const iw = typeof window !== "undefined" ? window.innerWidth : 0;
		const ih = typeof window !== "undefined" ? window.innerHeight : 0;
		return vv
			? {
					left: vv.offsetLeft,
					top: vv.offsetTop,
					width: vv.width,
					height: vv.height,
					kb: vv.height < ih - 2 || vv.offsetTop > 1,
				}
			: { left: 0, top: 0, width: iw, height: ih, kb: false };
	};

	const measure = () => {
		if (!open) return;
		const panelEl = panelRef.current;
		if (!panelEl) return;
		const panelRect = panelEl.getBoundingClientRect();
		if (panelRect.width === 0 && panelRect.height === 0) return;

		const targetEl = resolveAnchorElement();
		// 锚点元素已卸载（如溢出菜单收起）时 getBoundingClientRect() 会归零，保留上次位置避免浮层跳到左上角。
		if (targetEl && !targetEl.isConnected) return;
		const anchorRect = targetEl ? targetEl.getBoundingClientRect() : resolveAnchorRect();

		if (!anchorRect) return;

		const vp = getVpRect();
		const nextPos = computeFloatingPosition(anchorRect, { width: panelRect.width, height: panelRect.height }, vp, {
			align,
			side,
			gap,
			margin,
		});
		// 内容自然高度：盒高可能已被 max-height 裁过，scrollHeight 才是真实内容高度
		const contentHeight = Math.max(panelRect.height, panelEl.scrollHeight);
		const sideMh = fitSide
			? computePanelMaxHeight(anchorRect, { width: panelRect.width, height: contentHeight }, vp, { gap, margin })
			: undefined;
		const kbMh = vp.kb ? Math.max(MIN_PANEL_HEIGHT, Math.round(vp.height - margin * 2)) : undefined;
		const mh = sideMh === undefined ? kbMh : kbMh === undefined ? sideMh : Math.min(sideMh, kbMh);

		setPos((prev) => (prev?.x === nextPos.x && prev?.y === nextPos.y && prev?.mh === mh ? prev : { ...nextPos, mh }));
	};

	useLayoutEffect(() => {
		if (open) {
			measure();
		} else {
			setPos(null);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, anchor, anchorEl, align, side, gap, margin, fitSide]);

	useEscapeKey(() => {
		onCloseRef.current();
	}, open);

	useEffect(() => {
		if (!open) return;
		const timers: number[] = [];
		let rafId = 0;
		const sched = () => {
			measure();
			if (!rafId) {
				rafId = window.requestAnimationFrame(() => {
					rafId = 0;
					measure();
				});
			}
		};
		const onFocus = () => {
			sched();
			timers.push(window.setTimeout(measure, 100), window.setTimeout(measure, 300));
		};

		const checkInside = (target: EventTarget | null): boolean => {
			if (!(target instanceof Node)) return false;
			if (panelRef.current?.contains(target)) return true;
			const el = resolveAnchorElement();
			if (el?.contains(target)) return true;
			if (isInside?.(target)) return true;
			return false;
		};

		const onDown = (e: MouseEvent | TouchEvent) => {
			if (!checkInside(e.target)) {
				onCloseRef.current();
			}
		};

		const vv = window.visualViewport;
		const anc = resolveAnchorElement();
		const pop = anc?.closest?.(".quick-ask-popover");
		const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sched) : null;
		const mo = pop && typeof MutationObserver !== "undefined" ? new MutationObserver(sched) : null;
		if (panelRef.current) ro?.observe(panelRef.current);
		if (anc) ro?.observe(anc);
		if (pop) {
			ro?.observe(pop);
			mo?.observe(pop, { attributes: true, attributeFilter: ["style", "class"] });
		}

		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("touchstart", onDown, true);
		window.addEventListener("resize", sched, true);
		window.addEventListener("scroll", sched, true);
		vv?.addEventListener("resize", sched);
		vv?.addEventListener("scroll", sched);
		document.addEventListener("focusin", onFocus, true);
		document.addEventListener("focusout", onFocus, true);

		return () => {
			document.removeEventListener("mousedown", onDown, true);
			document.removeEventListener("touchstart", onDown, true);
			window.removeEventListener("resize", sched, true);
			window.removeEventListener("scroll", sched, true);
			vv?.removeEventListener("resize", sched);
			vv?.removeEventListener("scroll", sched);
			document.removeEventListener("focusin", onFocus, true);
			document.removeEventListener("focusout", onFocus, true);
			ro?.disconnect();
			mo?.disconnect();
			if (rafId) window.cancelAnimationFrame(rafId);
			timers.forEach((id) => window.clearTimeout(id));
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, anchor, anchorEl]);

	const style: CSSProperties = {
		position: "fixed",
		left: pos?.x ?? -9999,
		top: pos?.y ?? -9999,
		visibility: pos ? "visible" : "hidden",
		...(pos?.mh ? { maxHeight: pos.mh } : {}),
	};

	return { panelRef, pos, style, measure };
}
