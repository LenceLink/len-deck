import {
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
	type CSSProperties,
	type MouseEvent,
	type PointerEvent,
} from "react";

type Position = { x: number; y: number };

interface DraggablePopoverOptions {
	/** 移动端输入法弹出时自动跟随 visualViewport 抬高并收缩最大高度，避免弹窗被键盘遮挡 */
	fitViewport?: boolean;
}

function readViewportMetrics() {
	const vv = typeof window !== "undefined" ? window.visualViewport : null;
	const iw = typeof window !== "undefined" ? window.innerWidth : 0;
	const ih = typeof window !== "undefined" ? window.innerHeight : 0;
	const vw = vv ? vv.width : iw;
	const vh = vv ? vv.height : ih;
	const ox = vv ? vv.offsetLeft : 0;
	const oy = vv ? vv.offsetTop : 0;
	const kb = vv ? Math.max(0, ih - (oy + vh)) : 0;
	return { iw, ih, vw, vh, ox, oy, kb };
}

export function useDraggablePopover<T extends HTMLElement = HTMLDivElement>(
	open: boolean,
	options?: DraggablePopoverOptions,
) {
	const fit = !!options?.fitViewport;
	const panelRef = useRef<T>(null);
	const positionRef = useRef<Position | null>(null);
	const dragRef = useRef<{
		pointerId: number;
		start: Position;
		origin: Position;
		moved: boolean;
	} | null>(null);
	const [position, setPosition] = useState<Position | null>(null);
	const [vp, setVp] = useState(readViewportMetrics);
	const [dragging, setDragging] = useState(false);
	const suppressClickRef = useRef(false);

	const place = useCallback((next: Position, save = true) => {
		const panel = panelRef.current;
		if (!panel) return;
		const v = readViewportMetrics();
		const { width, height } = panel.getBoundingClientRect();
		const margin = 8;
		const minX = Math.max(margin, v.ox + margin);
		const maxX = Math.max(minX, v.ox + v.vw - width - margin);
		const minY = Math.max(margin, v.oy + margin);
		const maxY = Math.max(minY, v.oy + v.vh - height - margin);
		const bounded = {
			x: Math.round(Math.max(minX, Math.min(next.x, maxX))),
			y: Math.round(Math.max(minY, Math.min(next.y, maxY))),
		};
		if (save) positionRef.current = next;
		setPosition((previous) => (previous?.x === bounded.x && previous.y === bounded.y ? previous : bounded));
	}, []);

	useLayoutEffect(() => {
		if (!open) {
			dragRef.current = null;
			setDragging(false);
			return;
		}
		const panel = panelRef.current;
		if (!panel) return;
		const timers: number[] = [];
		const sync = () => {
			const v = readViewportMetrics();
			setVp((prev) =>
				prev.vw === v.vw &&
				prev.vh === v.vh &&
				prev.ox === v.ox &&
				prev.oy === v.oy &&
				prev.kb === v.kb &&
				prev.ih === v.ih
					? prev
					: v,
			);
			if (positionRef.current) place(positionRef.current, false);
		};
		const onFocus = () => {
			sync();
			timers.push(window.setTimeout(sync, 100), window.setTimeout(sync, 300));
		};
		sync();
		// jsdom / 旧环境没有 ResizeObserver：跳过尺寸监听，拖动仍由 pointer 事件驱动
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(() => {
						if (positionRef.current) place(positionRef.current, false);
					});
		const vv = window.visualViewport;
		observer?.observe(panel);
		window.addEventListener("resize", sync);
		vv?.addEventListener("resize", sync);
		vv?.addEventListener("scroll", sync);
		panel.addEventListener("focusin", onFocus);
		panel.addEventListener("focusout", onFocus);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", sync);
			vv?.removeEventListener("resize", sync);
			vv?.removeEventListener("scroll", sync);
			panel.removeEventListener("focusin", onFocus);
			panel.removeEventListener("focusout", onFocus);
			timers.forEach((id) => window.clearTimeout(id));
		};
	}, [open, place]);

	const onPointerDown = (event: PointerEvent<HTMLElement>) => {
		const control =
			event.target instanceof Element
				? event.target.closest("button, select, input, textarea, a, [role='button'], [contenteditable='true']")
				: null;
		if (event.button !== 0 || !event.isPrimary || (control && control !== event.currentTarget)) {
			return false;
		}
		const panel = panelRef.current;
		if (!panel) return false;
		const rect = panel.getBoundingClientRect();
		dragRef.current = {
			pointerId: event.pointerId,
			start: { x: event.clientX, y: event.clientY },
			origin: { x: rect.left, y: rect.top },
			moved: false,
		};
		suppressClickRef.current = false;
		if (control !== event.currentTarget) event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		return true;
	};
	const onPointerMove = (event: PointerEvent<HTMLElement>) => {
		const drag = dragRef.current;
		if (!drag || drag.pointerId !== event.pointerId) return;
		const dx = event.clientX - drag.start.x;
		const dy = event.clientY - drag.start.y;
		if (!drag.moved && Math.hypot(dx, dy) < 3) return;
		drag.moved = true;
		suppressClickRef.current = true;
		setDragging(true);
		place({ x: drag.origin.x + dx, y: drag.origin.y + dy });
	};
	const endDrag = (event: PointerEvent<HTMLElement>) => {
		if (dragRef.current?.pointerId !== event.pointerId) return;
		dragRef.current = null;
		setDragging(false);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
	};

	const onClickCapture = (event: MouseEvent<HTMLElement>) => {
		if (suppressClickRef.current && event.detail !== 0) {
			event.preventDefault();
			event.stopPropagation();
		}
		suppressClickRef.current = false;
	};

	const kbActive = fit && (vp.kb > 1 || vp.vh < vp.ih - 2);
	const style: CSSProperties | undefined = position
		? {
				left: position.x,
				top: position.y,
				right: "auto",
				bottom: "auto",
				...(kbActive ? { maxHeight: Math.max(180, Math.round(vp.vh - 20)) } : {}),
			}
		: kbActive
			? {
					// 使用 GPU 合成层位移替代修改 bottom，配合 CSS transition 消除键盘弹出时的位置跳变
					transform: `translate3d(0, -${Math.round(vp.kb)}px, 0)`,
					maxHeight: Math.max(180, Math.round(vp.vh - 20)),
				}
			: undefined;
	return {
		panelRef,
		style,
		dragging,
		onPointerDown,
		onPointerMove,
		onPointerUp: endDrag,
		onPointerCancel: endDrag,
		onLostPointerCapture: endDrag,
		onClickCapture,
	};
}
