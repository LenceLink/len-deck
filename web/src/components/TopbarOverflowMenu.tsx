import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFloatingPanel } from "../use-floating-panel";

/** 顶栏「更多」溢出菜单：定位跟随锚点按钮，挂到 body 门户层。 */
export function TopbarOverflowMenu({
	anchorRef,
	open,
	onClose,
	children,
}: {
	anchorRef: React.RefObject<HTMLButtonElement | null>;
	open: boolean;
	onClose: () => void;
	children: ReactNode;
}) {
	const {
		panelRef: menuRef,
		style,
		measure,
	} = useFloatingPanel({
		open,
		anchor: anchorRef,
		// 条目多时按锚点下方真实可用空间下发 max-height，超高改为滚动（不再写死 60vh + 压扁行）
		fitSide: true,
		onClose,
		// 嵌套 portal（如 EnginePicker）里的点击不算「点击外部」，避免选引擎时把父菜单关掉
		isInside: (target) => target instanceof Element && Boolean(target.closest(".engine-picker-panel")),
	});

	useLayoutEffect(() => {
		if (open) measure();
	}, [open, children, measure]);

	if (!open) return null;
	return createPortal(
		<div ref={menuRef} className="plugin-topbar-menu portal" role="menu" style={style}>
			{children}
		</div>,
		document.body,
	);
}

/** 顶栏移动端断点（768px）：与 CSS 媒体查询保持同一阈值。 */
export function useIsMobileTopbar(): boolean {
	const [isMobile, setIsMobile] = useState(
		() =>
			typeof window !== "undefined" &&
			typeof window.matchMedia !== "undefined" &&
			window.matchMedia("(max-width: 768px)").matches,
	);
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia === "undefined") return;
		const mq = window.matchMedia("(max-width: 768px)");
		const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
		if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
		else mq.addListener(onChange);
		return () => {
			if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", onChange);
			else mq.removeListener(onChange);
		};
	}, []);
	return isMobile;
}
