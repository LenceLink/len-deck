/**
 * 消息列表视口几何与程序化滚动工具单源（状态机已统一收拢至 ./chat-scroll-fsm.ts）。
 */

export interface PrependAnchorSnapshot {
	id: string | null;
	top: number;
	sh: number;
	st: number;
	msgLen: number;
	firstId?: string;
}

export interface MessageWindowConfig {
	keepRecentCount: number;
	initialWindow: number;
	preloadStep: number;
}

const KEEP_RECENT_DEFAULT = 15;
const KEEP_RECENT_MIN = 5;
const KEEP_RECENT_MAX = 100;

/** 窗口与分页步长单一衍生配置函数 */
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
	const preloadStep = opts.isMobile ? 250 : 300;
	return {
		keepRecentCount,
		initialWindow,
		preloadStep,
	};
}

/** 默认程序化滚动宽限时间（与 use-chat-scroll 的 PROGRAMMATIC_SCROLL_GRACE_MS 对齐） */
export const DEFAULT_PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/**
 * 唯一程序化 scrollTop 写入出口：
 * 所有非用户手势发起的 scrollTop 写入（自动贴底、视口增高钳位、上拉翻页锚点补偿、自由浏览塌陷补偿）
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
 * 用户显式改布局代数（展开/收起长消息等）：每次点击 +1。
 * `useFreeScrollAnchor` 见到代数变化即跳过当帧阅读锚点补偿 —— 用户亲手点开的折叠块应当原地长高、
 * 把下方内容推下去，而不是把视口中心的阅读锚点钉住（那会把刚展开的内容整块顶出视口，实测整屏跳 1164px）。
 * 只用于「这一帧别补偿」，不承担任何滚动写入。
 */
let userLayoutChangeGen = 0;

/** 登记一次用户显式改布局（折叠块展开/收起），使下一次自由浏览锚点补偿让位 */
export function noteUserLayoutChange(): void {
	userLayoutChangeGen += 1;
}

/** 当前用户改布局代数（与快照里记下的值比对） */
export function userLayoutChangeGeneration(): number {
	return userLayoutChangeGen;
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

/**
 * 判断程序化跳转后是否需要因离屏元素（content-visibility: auto / 懒加载占位）真实排版导致的高度变化而二次对齐。
 * 若目标仍在视口顶部下方但容器已滚到最底，说明已达最大可滚动位置，无需继续校正。
 */
export function computeJumpRealignScrollTop(
	scroller: HTMLElement | null | undefined,
	msgId: string | null | undefined,
	tolerancePx = 4,
): number | null {
	if (!scroller || !msgId) return null;
	const el = scroller.querySelector<HTMLElement>(`[data-msg-id="${msgId}"]`);
	if (!el) return null;
	const delta = getElementVisualRect(el).top - scroller.getBoundingClientRect().top;
	if (Math.abs(delta) <= tolerancePx) return null;
	const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
	const desired = Math.max(0, Math.min(maxScrollTop, scroller.scrollTop + delta));
	if (Math.abs(desired - scroller.scrollTop) <= tolerancePx) return null;
	return desired;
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
