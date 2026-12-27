import { useEffect, useRef, type RefObject } from "react";
import { INNER_CHILD_SCROLL_MIN_OVERFLOW_PX } from "../components/chat-scroll-helpers";

export interface WorkScrollTouchLockParams {
	mounted: boolean;
	scrollRef: RefObject<HTMLDivElement | null>;
	onWorkTouchLock?: () => void;
}

/**
 * 工作小窗移动端触摸边界门闩：
 * - 起手时若已在顶/底且朝外滑动，不拦截也不挂起外层跟随，放行给浏览器原生滚动链继续滑动外层页面；
 * - 门闩仅在用户实际向内滚动小窗（`scrollTop` 离开 `startScrollTop`）时撤销，流式吐字撑高小窗不会误清底边界门闩；
 * - 起手不在边界（或中途滚离边界）但同一笔手势滑到顶/底时，在本次抬手前通过非 passive touchmove `preventDefault` 挡住惯性余量，防翻小窗用力过猛带跑外层；
 * - 确认在小窗内纵向滚动时通过 `onWorkTouchLock` 挂起外层自动贴底，避免流式正文吐字顶走小窗；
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
		let startScrollTop = 0;
		let lockedAxis: "x" | "y" | null = null;
		let workLockNotified = false;
		let hasHorizChild = false;
		let startedAtTop = false;
		let startedAtBottom = false;

		const resetGesture = () => {
			lockedAxis = null;
			workLockNotified = false;
			hasHorizChild = false;
			startedAtTop = false;
			startedAtBottom = false;
		};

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
				if (max > INNER_CHILD_SCROLL_MIN_OVERFLOW_PX) {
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
			if (e.touches.length !== 1) {
				resetGesture();
				return;
			}
			startX = e.touches[0].clientX;
			startY = e.touches[0].clientY;
			lastY = startY;
			startScrollTop = el.scrollTop;
			lockedAxis = null;
			workLockNotified = false;
			hasHorizChild = detectHorizontalChild(e.target);
			const maxScroll = el.scrollHeight - el.clientHeight;
			startedAtTop = maxScroll > 1 && startScrollTop <= 1;
			startedAtBottom = maxScroll > 1 && startScrollTop >= maxScroll - 1;
		};

		const onTouchMove = (e: TouchEvent) => {
			if (e.touches.length !== 1) {
				resetGesture();
				return;
			}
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

			const effDy = dy !== 0 ? dy : totalDy;
			const maxScroll = el.scrollHeight - el.clientHeight;
			const atTop = el.scrollTop <= 1;
			const atBottom = el.scrollTop >= maxScroll - 1;
			// 仅当用户实际向内滚动离开起手位置时撤销对应起手边界放行资格，
			// 避免流式吐字撑高 maxScroll（el.scrollTop 未回拉）误清 startedAtBottom
			if (el.scrollTop > startScrollTop + 1) startedAtTop = false;
			if (el.scrollTop < startScrollTop - 1) startedAtBottom = false;

			const childScrollable = effDy !== 0 && hasScrollableChild(e.target, effDy);
			// 起手即在顶/底且朝边界外滑（且无内层子容器消费）：放行给外层对话流原生滚动，不挂起外层自动贴底
			const passThroughToOuter =
				effDy !== 0 && !childScrollable && ((startedAtTop && effDy > 0) || (startedAtBottom && effDy < 0));
			if (passThroughToOuter) return;

			// 首次确认为小窗内纵向手势时通知外层脱离自动贴底，避免流式正文撑高把小窗顶走
			if (lockedAxis === "y" && !workLockNotified) {
				if (maxScroll > 1) {
					workLockNotified = true;
					onWorkTouchLockRef.current?.();
				}
			}

			if (effDy === 0) return;

			// 小窗自身不可滚动且内部无竖向可滚子容器时，放行给外层消息流
			if (maxScroll <= 1 && !childScrollable) return;
			if (childScrollable) return;

			if ((effDy > 0 && atTop && !startedAtTop) || (effDy < 0 && atBottom && !startedAtBottom)) {
				if (e.cancelable) e.preventDefault();
			}
		};

		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: false });
		el.addEventListener("touchcancel", resetGesture, { passive: true });
		return () => {
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
			el.removeEventListener("touchcancel", resetGesture);
		};
	}, [mounted]);
}
