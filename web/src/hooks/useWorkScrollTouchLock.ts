import { useEffect, useRef, type RefObject } from "react";

export interface WorkScrollTouchLockParams {
	mounted: boolean;
	scrollRef: RefObject<HTMLDivElement | null>;
	onWorkTouchLock?: () => void;
	outerProgUntilRef?: { current: number };
}

/**
 * 工作小窗移动端触摸锁：非 passive touchmove + 外层 scrollTop 锁定双保险，
 * 原 MessageListStatusCards 内联 effect 原样抽离，保持事件绑定与清理顺序不变。
 */
export function useWorkScrollTouchLock({
	mounted,
	scrollRef,
	onWorkTouchLock,
	outerProgUntilRef,
}: WorkScrollTouchLockParams): void {
	const onWorkTouchLockRef = useRef(onWorkTouchLock);
	onWorkTouchLockRef.current = onWorkTouchLock;
	const outerProgUntilRefHolder = useRef(outerProgUntilRef);
	outerProgUntilRefHolder.current = outerProgUntilRef;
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
		let outerEl: HTMLElement | null = null;
		let outerLockedTop = 0;
		let outerLockActive = false;
		let outerUnlockTimer: number | null = null;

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

		const onOuterScroll = () => {
			if (!outerLockActive || !outerEl || (hasHorizChild && lockedAxis === "x")) return;
			// 放行外层合法的程序化滚动（阅读锚点补偿/前插补偿/显式回底等），同步推进锁定基线，杜绝双向覆盖闪烁
			const progUntil = outerProgUntilRefHolder.current?.current ?? 0;
			if (progUntil > 0 && Date.now() < progUntil) {
				outerLockedTop = outerEl.scrollTop;
				return;
			}
			if (Math.abs(outerEl.scrollTop - outerLockedTop) > 0.5) {
				outerEl.scrollTop = outerLockedTop;
			}
		};

		// 用户在小窗外（外层消息流）发起新触摸或滚轮时，立即解除小窗残留的惯性锁定
		const onOuterNewGesture = (ev: Event) => {
			if (ev.target instanceof Node && el.contains(ev.target)) return;
			releaseOuterLock();
		};

		const releaseOuterLock = () => {
			if (outerUnlockTimer !== null) {
				window.clearTimeout(outerUnlockTimer);
				outerUnlockTimer = null;
			}
			if (outerEl) {
				outerEl.removeEventListener("scroll", onOuterScroll);
				outerEl.removeEventListener("touchstart", onOuterNewGesture, true);
				outerEl.removeEventListener("wheel", onOuterNewGesture, true);
				outerEl = null;
			}
			outerLockActive = false;
		};

		const onTouchStart = (e: TouchEvent) => {
			if (e.touches.length !== 1) return;
			releaseOuterLock();
			startX = e.touches[0].clientX;
			startY = e.touches[0].clientY;
			lastY = startY;
			lockedAxis = null;
			workLockNotified = false;
			hasHorizChild = detectHorizontalChild(e.target);

			const maxScroll = el.scrollHeight - el.clientHeight;
			if (maxScroll > 1) {
				const outer = el.closest<HTMLElement>(".messages");
				if (outer) {
					// 触摸可滚动工作小窗时先锁外层位置；确认纵向手势后再通知外层脱离自动贴底，
					// 避免横向左/右滑开抽屉时起手就误脱离吸底
					outerEl = outer;
					outerLockedTop = outer.scrollTop;
					outerLockActive = true;
					outer.addEventListener("scroll", onOuterScroll, { passive: true });
					outer.addEventListener("touchstart", onOuterNewGesture, { capture: true, passive: true });
					outer.addEventListener("wheel", onOuterNewGesture, { capture: true, passive: true });
				}
			}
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
					outerLockActive = false;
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

			// 首次确认为纵向手势时通知外层脱离自动贴底（保持原有防穿透锁与流式撑高不拉锯语义）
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

		const onTouchEnd = () => {
			if (!outerLockActive) return;
			// 覆盖松手后惯性滚动尾部穿透，若用户在此期间触摸小窗外部则由 onOuterNewGesture 立即释放
			outerUnlockTimer = window.setTimeout(releaseOuterLock, 400);
		};

		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: false });
		el.addEventListener("touchend", onTouchEnd, { passive: true });
		el.addEventListener("touchcancel", onTouchEnd, { passive: true });
		return () => {
			releaseOuterLock();
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
			el.removeEventListener("touchend", onTouchEnd);
			el.removeEventListener("touchcancel", onTouchEnd);
		};
	}, [mounted]);
}
