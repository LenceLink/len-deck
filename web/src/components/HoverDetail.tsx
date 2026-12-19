import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { TIP_MARGIN, computeTipPosition } from "../tip-position";

const CLOSE_GRACE_MS = 150;

export function HoverDetail({
	anchorRef,
	enabled = true,
	className,
	children,
	hover = true,
	tapToggle = false,
}: {
	anchorRef: RefObject<HTMLElement | null>;
	enabled?: boolean;
	className?: string;
	children: ReactNode;
	/** 是否响应悬停/焦点（触屏可设为 false，改用点击切换）。 */
	hover?: boolean;
	/** 点击锚点切换浮层并阻止冒泡；点击外部或按 Esc 关闭（手机无悬停时用）。 */
	tapToggle?: boolean;
}) {
	const bubbleRef = useRef<HTMLDivElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [open, setOpen] = useState(false);
	const [pos, setPos] = useState({ left: 0, top: 0 });

	const cancelClose = useCallback(() => {
		if (timer.current !== null) {
			clearTimeout(timer.current);
			timer.current = null;
		}
	}, []);
	const scheduleClose = useCallback(() => {
		cancelClose();
		timer.current = setTimeout(() => setOpen(false), CLOSE_GRACE_MS);
	}, [cancelClose]);

	useEffect(() => {
		// 禁用态（如无悬停能力的触屏设备）不绑定任何鼠标/焦点事件，避免点击派发的兼容 mouseenter 误弹窗
		if (!enabled) {
			cancelClose();
			setOpen(false);
			return;
		}
		const a = anchorRef.current;
		if (!a) return;
		const cleanups: Array<() => void> = [];
		if (hover) {
			const enter = () => {
				cancelClose();
				setOpen(true);
			};
			const leave = (e: MouseEvent) => {
				const rt = e.relatedTarget as Node | null;
				if (rt && bubbleRef.current?.contains(rt)) return;
				scheduleClose();
			};
			a.addEventListener("mouseenter", enter);
			a.addEventListener("mouseleave", leave);
			a.addEventListener("focus", enter);
			a.addEventListener("blur", scheduleClose);
			cleanups.push(() => {
				a.removeEventListener("mouseenter", enter);
				a.removeEventListener("mouseleave", leave);
				a.removeEventListener("focus", enter);
				a.removeEventListener("blur", scheduleClose);
			});
		}
		if (tapToggle) {
			const toggle = (e: MouseEvent) => {
				// 描述文本常嵌在外层卡片按钮内，阻止冒泡避免点击时误触发卡片选择
				e.stopPropagation();
				cancelClose();
				setOpen((v) => !v);
			};
			a.addEventListener("click", toggle);
			cleanups.push(() => a.removeEventListener("click", toggle));
		}
		return () => {
			cancelClose();
			cleanups.forEach((fn) => fn());
		};
	}, [anchorRef, enabled, hover, tapToggle, cancelClose, scheduleClose]);

	useEffect(() => {
		if (!open || !tapToggle) return;
		const a = anchorRef.current;
		const onPointerDown = (e: Event) => {
			const target = e.target as Node | null;
			if (!target) return;
			if (a?.contains(target) || bubbleRef.current?.contains(target)) return;
			setOpen(false);
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open, tapToggle, anchorRef]);

	useLayoutEffect(() => {
		if (!open) return;
		const ar = anchorRef.current?.getBoundingClientRect();
		if (!ar) return;
		const next = { left: Math.max(TIP_MARGIN, ar.left - TIP_MARGIN), top: ar.bottom + TIP_MARGIN };
		setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
	}, [open, anchorRef]);

	useLayoutEffect(() => {
		if (!open) return;
		const b = bubbleRef.current;
		const a = anchorRef.current;
		if (!b || !a) return;
		const next = computeTipPosition(a.getBoundingClientRect(), b.getBoundingClientRect(), {
			width: window.innerWidth,
			height: window.innerHeight,
		});
		setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
	}, [open, anchorRef, children]);

	useEffect(() => {
		if (!open) return;
		const close = () => setOpen(false);
		window.addEventListener("scroll", close, true);
		window.addEventListener("resize", close);
		return () => {
			window.removeEventListener("scroll", close, true);
			window.removeEventListener("resize", close);
		};
	}, [open]);

	if (!enabled || !open) return null;
	return createPortal(
		<div
			ref={bubbleRef}
			className={`set-tip-bubble open${className ? ` ${className}` : ""}`}
			role="tooltip"
			style={{ position: "fixed", left: pos.left, top: pos.top }}
			onMouseEnter={cancelClose}
			onMouseLeave={scheduleClose}
		>
			{children}
		</div>,
		document.body,
	);
}
