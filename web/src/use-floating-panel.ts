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

type FloatingAnchor = RefObject<HTMLElement | null> | HTMLElement | FloatingRect | DOMRect | null | undefined;

interface UseFloatingPanelOptions extends FloatingPositionOptions {
	open?: boolean;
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
		const anchorRect = targetEl && targetEl.isConnected ? targetEl.getBoundingClientRect() : resolveAnchorRect();

		if (!anchorRect) return;

		const vp = getVpRect();
		const nextPos = computeFloatingPosition(
			anchorRect,
			{ width: panelRect.width, height: panelRect.height },
			vp,
			{ align, side, gap, margin },
		);
		const mh = vp.kb ? Math.max(120, Math.round(vp.height - margin * 2)) : undefined;

		setPos((prev) =>
			prev?.x === nextPos.x && prev?.y === nextPos.y && prev?.mh === mh ? prev : { ...nextPos, mh },
		);
	};

	useLayoutEffect(() => {
		if (open) {
			measure();
		} else {
			setPos(null);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, anchor, anchorEl, align, side, gap, margin]);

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

		const onDown = (e: MouseEvent) => {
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
		window.addEventListener("resize", sched, true);
		window.addEventListener("scroll", sched, true);
		vv?.addEventListener("resize", sched);
		vv?.addEventListener("scroll", sched);
		document.addEventListener("focusin", onFocus, true);
		document.addEventListener("focusout", onFocus, true);

		return () => {
			document.removeEventListener("mousedown", onDown, true);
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
