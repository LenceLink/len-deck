import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
	DRAWER_HIDDEN_RATIO,
	drawerWidth,
	followOffset,
	lockAxis,
	openProgress,
	swipeCandidate,
	swipePull,
	swipeShouldOpen,
	type DrawerSide,
	type GestureAxis,
} from "./swipe-drawer";

export interface SwipeDrawerOptions {
	enabled: boolean;
	open: DrawerSide | null;
	onOpenChange: (side: DrawerSide | null) => void;
	container: RefObject<HTMLElement | null>;
	panelSelector?: (side: DrawerSide) => string;
	backdropSelector?: string | null;
}

const SCROLLABLE_OVERFLOW_X = new Set(["auto", "scroll", "overlay"]);

function hasHorizontalScroller(target: EventTarget | null, root: HTMLElement): boolean {
	let el: Element | null = target instanceof Element ? target : null;
	while (el) {
		if (el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 4) {
			if (SCROLLABLE_OVERFLOW_X.has(getComputedStyle(el).overflowX)) return true;
		}
		if (el === root) break;
		el = el.parentElement;
	}
	return false;
}

function suppressNextClick(): void {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const cleanup = () => {
		window.removeEventListener("click", swallow, { capture: true });
		window.removeEventListener("touchstart", cleanup, { capture: true });
		window.removeEventListener("pointerdown", cleanup, { capture: true });
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};
	const swallow = (ev: MouseEvent) => {
		ev.stopPropagation();
		ev.preventDefault();
		cleanup();
	};
	// 仅拦截本次滑动松手残留的 ghost click；一旦收到新的 touchstart/pointerdown（用户主动开始下一次点击），立即解除拦截，避免在 400ms 内吞掉侧栏首次点击
	window.addEventListener("click", swallow, { capture: true });
	window.addEventListener("touchstart", cleanup, { capture: true });
	window.addEventListener("pointerdown", cleanup, { capture: true });
	timer = setTimeout(cleanup, 400);
}

/** 判断目标或其祖先是否为可编辑元素（输入框 / contenteditable） */
function isEditableTarget(target: EventTarget | null, root: HTMLElement): boolean {
	let el: Element | null = target instanceof Element ? target : null;
	while (el) {
		if (el instanceof HTMLElement && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) {
			return true;
		}
		if (el === root) break;
		el = el.parentElement;
	}
	return false;
}

/** 抽屉拉出/打开时让抽屉外的输入框失焦，防止移动端系统光标水滴（caret handle）穿透浮在侧栏列表上层 */
function blurEditableOutside(drawerEl: HTMLElement | null): void {
	const active = document.activeElement;
	if (active instanceof HTMLElement) {
		const isEditable = active.tagName === "TEXTAREA" || active.tagName === "INPUT" || active.isContentEditable;
		if (isEditable && (!drawerEl || !drawerEl.contains(active))) {
			active.blur();
		}
	}
	const sel = window.getSelection?.();
	if (sel && sel.rangeCount > 0) {
		const anchor = sel.anchorNode;
		const inDrawer = drawerEl && anchor ? drawerEl.contains(anchor) : false;
		if (!inDrawer) sel.removeAllRanges();
	}
}

/** 滑动结束后短窗口内抑制抽屉外输入框被松手合成事件误聚焦（避免亮出光标/蓝色水滴），返回清理函数 */
function suppressEditableFocus(drawerEl: HTMLElement | null): () => void {
	blurEditableOutside(drawerEl);
	const onFocusIn = (ev: FocusEvent) => {
		const target = ev.target;
		if (!(target instanceof HTMLElement)) return;
		const isEditable = target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable;
		if (!isEditable) return;
		if (drawerEl && drawerEl.contains(target)) return;
		target.blur();
	};
	window.addEventListener("focusin", onFocusIn, { capture: true });
	let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
		timer = null;
		window.removeEventListener("focusin", onFocusIn, { capture: true });
	}, 350);
	const cleanup = () => {
		window.removeEventListener("focusin", onFocusIn, { capture: true });
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};
	return cleanup;
}

export function useSwipeDrawer(options: SwipeDrawerOptions): void {
	const { enabled, open, onOpenChange, container } = options;
	const { panelSelector, backdropSelector } = options;
	const pendingClearRef = useRef<{ panel: HTMLElement | null; backdrop: HTMLElement | null } | null>(null);
	// 滑动结束后 focusin 抑制的清理函数：卸载时兜底移除监听并清掉 350ms 定时器
	const suppressFocusCleanupRef = useRef<(() => void) | null>(null);
	const setSuppressFocusCleanup = (cleanup: () => void) => {
		suppressFocusCleanupRef.current?.();
		suppressFocusCleanupRef.current = cleanup;
	};

	useEffect(
		() => () => {
			suppressFocusCleanupRef.current?.();
			suppressFocusCleanupRef.current = null;
		},
		[],
	);

	useLayoutEffect(() => {
		const pending = pendingClearRef.current;
		if (pending) {
			pendingClearRef.current = null;
			if (pending.panel) {
				pending.panel.classList.remove("drawer-dragging");
				pending.panel.style.transform = "";
			}
			if (pending.backdrop) pending.backdrop.style.opacity = "";
		}
		if (enabled && open) {
			const root = container.current;
			const selector = panelSelector ? panelSelector(open) : `.panel-drawer.drawer-${open}`;
			blurEditableOutside(root?.querySelector<HTMLElement>(selector) ?? null);
		}
	}, [enabled, open, container, panelSelector]);

	useEffect(() => {
		const root = container.current;
		if (!enabled || !root) return;

		let side: DrawerSide | null = null;
		let locked: GestureAxis = "none";
		let startX = 0;
		let startY = 0;
		let startT = 0;
		let pull = 0;
		let wasOpen = false;
		let width = 0;
		let hidden = 0;
		let panel: HTMLElement | null = null;
		let backdrop: HTMLElement | null = null;

		const release = () => {
			if (panel) {
				panel.classList.remove("drawer-dragging");
				panel.style.transform = "";
			}
			if (backdrop) backdrop.style.opacity = "";
			side = null;
			locked = "none";
			panel = null;
			backdrop = null;
			pull = 0;
			wasOpen = false;
		};

		const onStart = (e: TouchEvent) => {
			release();
			if (e.touches.length !== 1) return;
			const touch = e.touches[0]!;
			const candidate = swipeCandidate(touch.clientX, window.innerWidth, open);
			if (!candidate || hasHorizontalScroller(e.target, root)) return;
			// 抽屉关闭时，起手落在输入框内不接管为侧边栏滑动，避免误拉抽屉或触发光标水滴
			if (!open && isEditableTarget(e.target, root)) return;
			side = candidate;
			startX = touch.clientX;
			startY = touch.clientY;
			startT = Date.now();
		};

		const onMove = (e: TouchEvent) => {
			const active = side;
			if (!active || e.touches.length !== 1) return;
			const touch = e.touches[0]!;
			const dx = touch.clientX - startX;
			const dy = touch.clientY - startY;

			if (locked === "none") {
				const axis = lockAxis(dx, dy);
				if (axis === "none") return;
				if (axis === "vertical") {
					side = null;
					return;
				}
				const startedOpen = open === active;
				// 抽屉关闭时仅正向拉出才接管横向拖拽，反方向斜滑直接放行，避免锁死垂直滚动
				if (!startedOpen && swipePull(active, dx) <= 0) {
					side = null;
					return;
				}
				locked = "horizontal";
				wasOpen = startedOpen;
				width = drawerWidth(window.innerWidth);
				hidden = width * DRAWER_HIDDEN_RATIO;
				const box = root.querySelector<HTMLElement>(
					panelSelector ? panelSelector(active) : `.panel-drawer.drawer-${active}`,
				);
				if (!box) {
					side = null;
					return;
				}
				panel = box;
				if (!startedOpen) blurEditableOutside(box);
				backdrop =
					backdropSelector === null ? null : root.querySelector<HTMLElement>(backdropSelector ?? ".drawer-backdrop");
				box.classList.add("drawer-dragging");
			}

			const box = panel;
			if (!box) return;
			pull = swipePull(active, dx);
			const offset = followOffset(hidden, pull, wasOpen);
			box.style.transform = `translateX(${active === "left" ? offset : -offset}px)`;
			if (backdrop) backdrop.style.opacity = String(openProgress(hidden, pull, wasOpen));
			e.preventDefault();
		};

		const onFinish = () => {
			const active = side;
			const dragging = locked === "horizontal" && active !== null && panel !== null;
			const total = pull;
			const elapsed = Date.now() - startT;
			const startedOpen = wasOpen;
			const curPanel = panel;
			const curBackdrop = backdrop;
			const shouldOpen = dragging
				? swipeShouldOpen({ wasOpen: startedOpen, pull: total, width, durationMs: elapsed })
				: false;
			if (dragging && active && shouldOpen !== (open === active)) {
				// 状态即将切换：先恢复 CSS transition 并保留当前拖拽 transform，等 React 同步切换 .open 后再清内联样式，避免先跳回原位再动画
				if (curPanel) curPanel.classList.remove("drawer-dragging");
				pendingClearRef.current = { panel: curPanel, backdrop: curBackdrop };
				side = null;
				locked = "none";
				panel = null;
				backdrop = null;
				pull = 0;
				wasOpen = false;
				suppressNextClick();
				setSuppressFocusCleanup(suppressEditableFocus(shouldOpen ? curPanel : null));
				onOpenChange(shouldOpen ? active : null);
				return;
			}
			if (dragging) {
				suppressNextClick();
				setSuppressFocusCleanup(suppressEditableFocus(open ? curPanel : null));
			}
			release();
		};

		const onCancel = () => release();

		root.addEventListener("touchstart", onStart, { passive: true });
		root.addEventListener("touchmove", onMove, { passive: false });
		root.addEventListener("touchend", onFinish);
		root.addEventListener("touchcancel", onCancel);
		return () => {
			release();
			root.removeEventListener("touchstart", onStart);
			root.removeEventListener("touchmove", onMove);
			root.removeEventListener("touchend", onFinish);
			root.removeEventListener("touchcancel", onCancel);
		};
	}, [enabled, open, onOpenChange, container, panelSelector, backdropSelector]);
}
