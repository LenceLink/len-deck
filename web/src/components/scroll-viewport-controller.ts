/**
 * MessageList 单一滚动/视口状态机（纯函数决策器，零 DOM / React 依赖）
 *
 * 互斥 4 态：
 * - SWITCHING: 切会话首帧期，静默冻结 lazy sweep 与预加载，防止切换抖动与首帧跳顶
 * - PINNED_BOTTOM: 粘底跟随态，新消息/流式输出/输入框增高时自动贴底
 * - ANCHORED_PREPEND: 上拉加载更早消息锁锚态，按首条可见消息 ID 维持相对视口位置
 * - FREE_SCROLL: 用户自由浏览态，绝不强抢 scrollTop，允许上拉触顶预加载与 sweep
 */
export type ScrollViewportMode = "SWITCHING" | "PINNED_BOTTOM" | "ANCHORED_PREPEND" | "FREE_SCROLL";

export interface PrependAnchorSnapshot {
	id: string | null;
	top: number;
	sh: number;
	st: number;
	msgLen: number;
	firstId?: string;
}

export interface ScrollViewportState {
	mode: ScrollViewportMode;
	convKey: string;
	anchor: PrependAnchorSnapshot | null;
}

export type ScrollViewportEvent =
	| { type: "CONV_SWITCH"; convKey: string }
	| { type: "SWITCH_SETTLED"; jumpToMessage?: boolean }
	| { type: "USER_SCROLL_UP" }
	| { type: "JUMP_TO_MESSAGE" }
	| { type: "REACHED_BOTTOM" }
	| { type: "PIN_TO_BOTTOM" }
	| { type: "PREPEND_START"; anchor: PrependAnchorSnapshot }
	| { type: "PREPEND_SETTLED" };

export interface MessageWindowConfig {
	keepRecentCount: number;
	initialWindow: number;
	virtualMin: number;
	preloadStep: number;
}

const KEEP_RECENT_DEFAULT = 15;
const KEEP_RECENT_MIN = 5;
const KEEP_RECENT_MAX = 100;
const VIRTUAL_MIN_DESKTOP = 120;
const VIRTUAL_MIN_MOBILE = 120;

/**
 * 窗口阈值单一衍生配置函数：
 * 从公式上严格保证 virtualMin > initialWindow，杜绝两者倒挂导致首屏即触发虚拟化抖动。
 */
export function deriveMessageWindowConfig(opts: {
	keepRecent?: number;
	flowStream?: boolean;
	isMobile?: boolean;
}): MessageWindowConfig {
	const rawKeep = Number(opts.keepRecent);
	const keepRecentCount = Math.min(
		KEEP_RECENT_MAX,
		Math.max(KEEP_RECENT_MIN, Number.isFinite(rawKeep) && rawKeep > 0 ? Math.floor(rawKeep) : KEEP_RECENT_DEFAULT),
	);
	const initialWindow = opts.flowStream ? Math.max(240, keepRecentCount * 2) : Math.max(100, keepRecentCount * 2);
	const baseVirtualMin = opts.isMobile ? VIRTUAL_MIN_MOBILE : VIRTUAL_MIN_DESKTOP;
	const virtualMin = Math.max(baseVirtualMin, initialWindow + 20);
	const preloadStep = opts.isMobile ? 250 : 300;
	return {
		keepRecentCount,
		initialWindow,
		virtualMin,
		preloadStep,
	};
}

export function createScrollViewportState(convKey = ""): ScrollViewportState {
	return {
		mode: convKey ? "SWITCHING" : "PINNED_BOTTOM",
		convKey,
		anchor: null,
	};
}

export function reduceScrollViewport(state: ScrollViewportState, event: ScrollViewportEvent): ScrollViewportState {
	switch (event.type) {
		case "CONV_SWITCH": {
			if (event.convKey === state.convKey && state.mode === "SWITCHING") return state;
			return {
				mode: "SWITCHING",
				convKey: event.convKey,
				anchor: null,
			};
		}
		case "SWITCH_SETTLED": {
			if (state.mode !== "SWITCHING") return state;
			return {
				...state,
				mode: event.jumpToMessage ? "FREE_SCROLL" : "PINNED_BOTTOM",
				anchor: null,
			};
		}
		case "PIN_TO_BOTTOM":
		case "REACHED_BOTTOM": {
			if (state.mode === "ANCHORED_PREPEND") return state;
			return {
				...state,
				mode: "PINNED_BOTTOM",
				anchor: null,
			};
		}
		case "USER_SCROLL_UP":
		case "JUMP_TO_MESSAGE": {
			if (state.mode === "ANCHORED_PREPEND") return state;
			return {
				...state,
				mode: "FREE_SCROLL",
				anchor: null,
			};
		}
		case "PREPEND_START": {
			if (state.mode === "SWITCHING") return state;
			return {
				...state,
				mode: "ANCHORED_PREPEND",
				anchor: event.anchor,
			};
		}
		case "PREPEND_SETTLED": {
			if (state.mode !== "ANCHORED_PREPEND") return state;
			return {
				...state,
				mode: "FREE_SCROLL",
				anchor: null,
			};
		}
	}
}

/** 仅 PINNED_BOTTOM 允许自动贴底（FREE_SCROLL / SWITCHING / ANCHORED_PREPEND 绝不抢 scrollTop） */
export function canAutoPinToBottom(state: ScrollViewportState): boolean {
	return state.mode === "PINNED_BOTTOM";
}

/** 仅非切换且非前插锁锚期间允许执行 lazy sweep，避免切会话或上拉加载时容器高度跳动 */
export function canRunLazySweep(state: ScrollViewportState): boolean {
	return state.mode === "PINNED_BOTTOM" || state.mode === "FREE_SCROLL";
}

/** 仅 FREE_SCROLL 允许触发上拉预加载，防止切会话首帧或锁锚恢复期间重入 */
export function canTriggerPreload(state: ScrollViewportState): boolean {
	return state.mode === "FREE_SCROLL";
}

/** 默认程序化滚动宽限时间（与 use-chat-scroll 的 PROGRAMMATIC_SCROLL_GRACE_MS 对齐） */
export const DEFAULT_PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/**
 * 唯一程序化 scrollTop 写入出口：
 * 所有非用户手势发起的 scrollTop 写入（自动贴底、视口增高钳位、上拉翻页锚点补偿、懒加载窗口漂移补偿）
 * 均通过此函数推进共享的 progUntilRef 宽限时间，避免触发的 onScroll 被误判为用户主动滚动。
 */
export function writeProgrammaticScrollTop(
	el: HTMLElement | null | undefined,
	progUntilRef: { current: number } | undefined,
	next: number | { delta: number },
	graceMs = DEFAULT_PROGRAMMATIC_SCROLL_GRACE_MS,
): number {
	if (!el) return 0;
	if (typeof next === "object" && next.delta === 0) return el.scrollTop;
	if (progUntilRef) {
		progUntilRef.current = Math.max(progUntilRef.current, Date.now() + graceMs);
	}
	if (typeof next === "number") {
		el.scrollTop = next;
	} else {
		el.scrollTop += next.delta;
	}
	return el.scrollTop;
}

/**
 * 计算节点在视口中的视觉边界：
 * 对 `display: contents` 元素（如 LazyToolCluster variant="contents"、flow 主题下的 .msg / .msg-body），
 * 其自身 getBoundingClientRect() 恒为 0x0，需递归穿透并聚合其非空子孙元素的包围盒。
 */
export function getElementVisualRect(el: HTMLElement, maxDepth = 6): { top: number; bottom: number; height: number } {
	const r = el.getBoundingClientRect();
	if (r.width > 0 || r.height > 0 || el.children.length === 0 || maxDepth <= 0) {
		return { top: r.top, bottom: r.bottom, height: r.bottom - r.top };
	}
	let minTop = Infinity;
	let maxBottom = -Infinity;
	for (let i = 0; i < el.children.length; i++) {
		const child = el.children[i];
		if (!(child instanceof HTMLElement)) continue;
		const cr = getElementVisualRect(child, maxDepth - 1);
		if (cr.height <= 0 && cr.top === 0 && cr.bottom === 0) continue;
		if (cr.top < minTop) minTop = cr.top;
		if (cr.bottom > maxBottom) maxBottom = cr.bottom;
	}
	if (minTop === Infinity || maxBottom === -Infinity) {
		return { top: r.top, bottom: r.bottom, height: r.bottom - r.top };
	}
	return { top: minTop, bottom: maxBottom, height: Math.max(0, maxBottom - minTop) };
}

/** 将目标消息滚动到视口顶部、触发一次高亮闪烁，并经由 writeProgrammaticScrollTop 登记宽限时间；返回是否应脱离吸底 */
export function jumpToMessageElement(
	scroller: HTMLElement | null | undefined,
	contentEl: HTMLElement | null | undefined,
	msgId: string | null | undefined,
	progUntilRef: { current: number } | undefined,
	graceMs = DEFAULT_PROGRAMMATIC_SCROLL_GRACE_MS,
): boolean {
	if (!scroller || !msgId) return false;
	const el = scroller.querySelector<HTMLElement>(`[data-msg-id="${msgId}"]`);
	if (!el) return false;
	scroller.querySelectorAll(".msg-flash").forEach((n) => n.classList.remove("msg-flash"));
	const nextTop = Math.max(0, scroller.scrollTop + getElementVisualRect(el).top - scroller.getBoundingClientRect().top);
	writeProgrammaticScrollTop(scroller, progUntilRef, nextTop, graceMs);
	void el.offsetWidth;
	el.classList.add("msg-flash");
	return el !== (contentEl?.lastElementChild ?? scroller.lastElementChild);
}
