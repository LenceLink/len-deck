import { useEffect, useRef, type RefObject } from "react";

export interface WorkScrollTouchLockParams {
	mounted: boolean;
	scrollRef: RefObject<HTMLDivElement | null>;
	onWorkTouchLock?: () => void;
}

/**
 * 工作小窗移动端触摸防穿透（源头拦截）：
 * - 依赖 CSS `overscroll-behavior: contain` + 非 passive touchmove 顶/底边界 `preventDefault`；
 * - 确认纵向手势时通过 `onWorkTouchLock` 挂起外层自动贴底，避免流式正文吐字顶走小窗；
 * - 严禁在 `passive` scroll 回调中强行回写外层 `scrollTop`（与移动端合成器线程滚动互搏会产生每帧回弹抖动）。
 */
export function useWorkScrollTouchLock({ mounted, scrollRef, onWorkTouchLock }: WorkScrollTouchLockParams): void {
	const onWorkTouchLockRef = useRef(onWorkTouchLock);
	onWorkTouchLockRef.current = onWorkTouchLock;
	useEffect(() => {
		if (!mounted) return;
		const el = scrollRef.current;
		if (!el) return;
		let startX = 0;
		let startY = 0;
		let lastY = 0;
		let lockedAxis: "x" | "y" | null = null;
		let workLockNotified = false;
		let hasHorizChild = false;

		// 检查触摸目标到小窗之间是否存在可横向滚动的子容器（如长代码行）
		const detectHorizontalChild = (target: EventTarget | null): boolean => {
			let node = target instanceof HTMLElement ? target : null;
			while (node && node !== el) {
				if (node.scrollWidth - node.clientWidth > 1) {
					const overflowX = window.getComputedStyle(node).overflowX;
					if (overflowX === "auto" || overflowX === "scroll") return true;
				}
				node = node.parentElement;
			}
			return false;
		};

		// 检查触摸目标到小窗之间是否存在在当前方向仍可滚动的内层子容器（如展开的代码块）
		const hasScrollableChild = (target: EventTarget | null, dy: number): boolean => {
			let node = target instanceof HTMLElement ? target : null;
			while (node && node !== el) {
				const max = node.scrollHeight - node.clientHeight;
				// 忽略 1~4px 的亚像素/行高舍入误差，避免误判为可滚动子容器而放行
				if (max > 4) {
					const overflowY = window.getComputedStyle(node).overflowY;
					if (overflowY === "auto" || overflowY === "scroll") {
						if ((dy > 0 && node.scrollTop > 1) || (dy < 0 && node.scrollTop < max - 1)) {
							return true;
						}
					}
				}
				node = node.parentElement;
			}
			return false;
		};

		const onTouchStart = (e: TouchEvent) => {
			if (e.touches.length !== 1) return;
			startX = e.touches[0].clientX;
			startY = e.touches[0].clientY;
			lastY = startY;
			lockedAxis = null;
			workLockNotified = false;
			hasHorizChild = detectHorizontalChild(e.target);
		};

		const onTouchMove = (e: TouchEvent) => {
			if (e.touches.length !== 1) return;
			const curX = e.touches[0].clientX;
			const curY = e.touches[0].clientY;
			const totalDx = curX - startX;
			const totalDy = curY - startY;
			const dy = curY - lastY;
			lastY = curY;

			if (lockedAxis === null) {
				if (hasHorizChild && Math.abs(totalDx) >= 6 && Math.abs(totalDx) > Math.abs(totalDy) * 1.2) {
					lockedAxis = "x";
				} else if (!hasHorizChild && Math.abs(totalDx) >= 12 && Math.abs(totalDx) > Math.abs(totalDy) * 2.5) {
					lockedAxis = "x";
				} else if (Math.abs(totalDy) >= 6 && Math.abs(totalDy) >= Math.abs(totalDx)) {
					lockedAxis = "y";
				} else if (hasHorizChild && Math.abs(totalDx) > Math.abs(totalDy)) {
					// 内部确有可横向滚动容器时，slop 期内水平趋势暂不拦截，避免误杀横向滚动
					return;
				}
			}
			if (lockedAxis === "x") return;

			// 首次确认为纵向手势时通知外层脱离自动贴底，避免流式正文撑高把小窗顶走
			if (lockedAxis === "y" && !workLockNotified) {
				const maxScroll = el.scrollHeight - el.clientHeight;
				if (maxScroll > 1) {
					workLockNotified = true;
					onWorkTouchLockRef.current?.();
				}
			}

			const effDy = dy !== 0 ? dy : totalDy;
			if (effDy === 0) return;

			const maxScroll = el.scrollHeight - el.clientHeight;
			// 小窗自身不可滚动且内部无竖向可滚子容器时，放行给外层消息流
			if (maxScroll <= 1 && !hasScrollableChild(e.target, effDy)) return;
			if (hasScrollableChild(e.target, effDy)) return;

			const atTop = el.scrollTop <= 1;
			const atBottom = el.scrollTop >= maxScroll - 1;
			if ((effDy > 0 && atTop) || (effDy < 0 && atBottom)) {
				if (e.cancelable) e.preventDefault();
			}
		};

		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: false });
		return () => {
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
		};
	}, [mounted]);
}
