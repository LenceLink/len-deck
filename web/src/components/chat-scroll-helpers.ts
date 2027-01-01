// use-chat-scroll 的纯常量 / 类型 / 无副作用 DOM 几何工具（5.7 单 B 抽离，逻辑原样搬运）。
// 本文件不得持有任何 ref / 状态，滚动状态机仍只住在 use-chat-scroll.ts。
import type React from "react";
import type { ToolStatus, UiMessage, UiState } from "../types";
import { NEAR_BOTTOM_SYNC_PX, type ChatScrollFsmEvent, type ChatScrollFsmState } from "./chat-scroll-fsm";
import { splitTurnWork } from "./message-cluster";
import { getElementVisualRect } from "./scroll-viewport-controller";

type BoolRef = React.MutableRefObject<boolean>;
type NumRef = React.MutableRefObject<number>;

/** 内层可滚动容器选择器（工作小窗/思考窗/工具输出/代码块/压缩摘要）：命中且自身可滚动时不脱离外层吸底 */
export const INNER_SCROLL_SELECTOR =
	".work-cluster-scroll, .thinking-body, .toolcall-output pre, .toolcall-args pre, .codemode-code, .compaction-summary";

/** 非工作小窗的嵌套子容器（如思考块/代码块）可滚动溢出阈值：忽略 1~4px 亚像素/行高舍入误差 */
export const INNER_CHILD_SCROLL_MIN_OVERFLOW_PX = 4;

function getInnerScrollMinOverflow(node: HTMLElement): number {
	return node.classList.contains("work-cluster-scroll") ? 1 : INNER_CHILD_SCROLL_MIN_OVERFLOW_PX;
}

export const PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/** How long a user-opened disclosure stops stick-to-bottom from pinning. */
export const DISCLOSURE_PIN_HOLD_MS = 900;

export const PRELOAD_EARLIER_THRESHOLD_PX = 400;
/** 到顶自动加载更早消息的距顶阈值（px） */
export const AUTO_LOAD_EARLIER_TOP_PX = 600;
/** 触屏松手后等待惯性停止的防抖时长（ms）；桌面端非触摸 0ms 立即触发 */
export const AUTO_LOAD_EARLIER_SETTLE_MS = 50;

/** 高度变化 >=1px 且变化前距底 <=60px 才补偿 scrollTop，用户在上方翻历史时保持位置不动 */
export function shouldCompensateComposerGrowth(grew: number, list: HTMLElement, stBefore: number): boolean {
	return Math.abs(grew) >= 1 && list.scrollHeight - list.clientHeight - stBefore <= NEAR_BOTTOM_SYNC_PX;
}

/**
 * 识别当前轮末尾是否已有 AI 最终文字回复：
 * 直接复用渲染层 splitTurnWork 判定，使同一条消息内前置 hook/toolCall/thinking + 末尾最终正文
 * （agy-acp / universal-session 常见形态）及末尾纯 hook 收尾消息均与 DOM [data-msg-id] 严格一致。
 */
export function findFinalReplyMessageId(messages: readonly UiMessage[]): string | null {
	const turnMsgs: UiMessage[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "user" && !m.customType) break;
		if (m.role === "system" || m.role === "toolResult") continue;
		if ((m.role === "assistant" || !m.role) && !m.customType) {
			turnMsgs.push(m);
		}
	}
	if (turnMsgs.length === 0) return null;
	turnMsgs.reverse();
	const { fin } = splitTurnWork(turnMsgs);
	if (!fin || !Array.isArray(fin.content)) return null;
	const hasText = fin.content.some(
		(b) =>
			b &&
			typeof b === "object" &&
			(b as { type?: string; text?: string }).type === "text" &&
			typeof (b as { text?: string }).text === "string" &&
			(b as { text: string }).text.trim().length > 0,
	);
	return hasText ? fin.id : null;
}

/**
 * 计算最终回复开头停靠位置：若直接滚到列表最底会把该消息开头推出视口上方，
 * 则返回停在消息顶部的 scrollTop（默认 topInsetPx = 3，落在 .work-cluster 4px gap 安全区内，
 * 既给正文顶边留呼吸感，又在收起/展开态都不露上方元素）；
 * 若整条回复在一屏内完整可见则返回 null。
 */
export function computeFinalReplyPinTop(scrollEl: HTMLElement, msgId: string | null, topInsetPx = 3): number | null {
	if (!msgId) return null;
	let msgEl: HTMLElement | null = null;
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
		msgEl = scrollEl.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(msgId)}"]`);
	} else {
		const nodes = scrollEl.querySelectorAll<HTMLElement>("[data-msg-id]");
		for (const node of nodes) {
			if (node.getAttribute("data-msg-id") === msgId) {
				msgEl = node;
				break;
			}
		}
	}
	if (!msgEl) return null;
	const msgTop = getElementVisualRect(msgEl).top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
	const anchorTop = Math.max(0, Math.floor(msgTop - topInsetPx));
	const bottomTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
	return bottomTop > anchorTop ? anchorTop : null;
}

/**
 * wheel/touchstart 事件目标是否落在“自身可滚动”的内层容器（工具输出/代码块等）内：
 * 沿祖先链查找第一个自身可滚动的内层容器，避免内层不可滚动子块遮蔽外层工作小窗。纯 DOM 几何判断，无副作用。
 */
export function isScrollableInnerTarget(target: EventTarget | null): HTMLElement | null {
	let node = target instanceof Element ? target.closest<HTMLElement>(INNER_SCROLL_SELECTOR) : null;
	while (node) {
		if (node.scrollHeight - node.clientHeight > getInnerScrollMinOverflow(node)) return node;
		node = node.parentElement ? node.parentElement.closest<HTMLElement>(INNER_SCROLL_SELECTOR) : null;
	}
	return null;
}

/**
 * 检查事件目标沿祖先链是否存在“在当前滚动方向上仍可继续滚动”的内层容器
 * （例如工作小窗内嵌展开的思考块/代码块）：命中时由内层消费该手势，外层不脱离吸底。
 * 溢出与边界容差与 useWorkScrollTouchLock 共享，避免高分屏浮点或行高舍入造成内外层判定分裂。
 */
export function hasScrollableInnerInDirection(target: EventTarget | null, direction: "up" | "down"): boolean {
	let node = target instanceof Element ? target.closest<HTMLElement>(INNER_SCROLL_SELECTOR) : null;
	while (node) {
		const maxScroll = node.scrollHeight - node.clientHeight;
		if (maxScroll > getInnerScrollMinOverflow(node)) {
			if (direction === "up" && node.scrollTop > 1) return true;
			if (direction === "down" && node.scrollTop < maxScroll - 1) return true;
		}
		node = node.parentElement ? node.parentElement.closest<HTMLElement>(INNER_SCROLL_SELECTOR) : null;
	}
	return false;
}

export interface UseChatScrollOptions {
	messages: UiMessage[];
	isStreaming?: boolean;
	liveOutputs?: ReadonlyMap<string, { toolName: string; text: string }> | Map<string, string>;
	toolStatuses?: ReadonlyMap<string, ToolStatus>;
	queue?: UiState["queue"];
	conversationId?: string | null;
	sessionFile?: string | null;
	questions: { id: string; text: string }[];
	jumpTarget?: unknown;
	urlJumpMessageId?: string | null;
	hasEarlier: boolean;
	loadEarlier: () => void;
	scheduleActiveFromScroll: () => void;
	userPromptNonce?: number;
	scrollRef?: React.RefObject<HTMLDivElement | null>;
	/** 可选内容包装器 ref：存在时用单一 ResizeObserver 监听内容高度变化，替代整棵子树 MutationObserver */
	contentRef?: React.RefObject<HTMLDivElement | null>;
	/** 可选外部共享的统一滚动状态机 ref（与 usePrependAnchor / MessageList 共享同一份状态源） */
	fsmRef?: React.MutableRefObject<ChatScrollFsmState>;
	/** 可选外部共享的程序化滚动宽限 ref，与旁路写 scrollTop 方共用，避免误判为用户滚动 */
	progUntilRef?: React.MutableRefObject<number>;
	/** 持久消息 ID -> 流式临时键映射：用于流式落盘换 ID 时保持回复豁免身份连续，避免从底部猛跳回回复开头 */
	stableKeyMap?: ReadonlyMap<string, string>;
	/** 是否处于静态预览态（不触发自动加载，切换到正式态时按全新首屏贴底） */
	preview?: boolean;
	/** 用户主动发起滚动（滚轮/触摸/非程序化滚动）时通知外部中止前插结算等自动锚定 */
	onUserScroll?: () => void;
}

export interface UseChatScrollReturn {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	railRef: React.RefObject<HTMLDivElement | null>;
	stickBottom: boolean;
	/** 只读镜像：是否已脱离跟随（唯一写入入口为内部 dispatchFsm） */
	escapedRef: Readonly<{ current: boolean }>;
	/** 只读镜像：是否处于自动跟随链路（唯一写入入口为内部 dispatchFsm） */
	stickRef: Readonly<{ current: boolean }>;
	/** 唯一状态机迁移派发器（同步更新 fsmRef / stickRef / escapedRef / stickBottom） */
	dispatchFsm: (event: ChatScrollFsmEvent) => ChatScrollFsmState;
	scrollToBottom: () => void;
	pinToBottom: () => void;
	/** 由流式孤岛同步当前流式最终回复的 DOM ID 与稳定键，确保超长流式回复在吐字期间即可顶部停靠 */
	syncStreamingFinalReply: (active: boolean, rawId: string | null, stableKey: string | null) => void;
	disengageStick: () => void;
	/** 工作小窗挂起外层自动跟随：仅当外层当前自动跟随（贴底/超长回复停靠）时记录脱离前快照，供小窗回底后按原模式恢复 */
	suspendStickForWork: () => void;
	/** 工作小窗回到底部后按挂起快照恢复外层跟随；外层被用户主动上翻或本就自由浏览时不受影响 */
	resumeStickAfterWork: () => void;
	pauseForSelection: () => void;
	suppressAutoPin: (ms?: number) => void;
	handleWheel: (e: React.WheelEvent<HTMLDivElement>) => void;
	handleTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void;
	handleTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void;
	handleTouchEnd: () => void;
	handlePointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
	onScroll: () => void;
	/** 最近 ms 毫秒内是否发生过用户主动滚动/滑动（用于防止“回到底部”按钮在惯性停滚时误触） */
	isRecentUserScroll: (ms?: number) => boolean;
	/** 当前是否正处于用户触摸中 */
	isTouchingRef: React.MutableRefObject<boolean>;
}

/** attachGlobalScrollGuards 需要的 live ref 与回调（由 useChatScroll 传入，ref 身份全程不变） */
export interface GlobalScrollGuardArgs {
	isPointerDownRef: BoolRef;
	middleDownRef: BoolRef;
	userUpwardGestureTimeRef: NumRef;
	touchEndUpwardTimeRef: NumRef;
	isTouchingRef: BoolRef;
	touchMovedUpwardRef: BoolRef;
	disengageStick: () => void;
	suppressAutoPin: () => void;
	/** 当处于超长回复顶部停靠（pinned-reply-top）且用户按向下翻页键时脱离停靠 */
	onReplyStopDownwardKey?: () => void;
}

/**
 * 挂载 window 级 pointer / touch / keyboard 监听并返回清理函数。
 * 5.7 单 B 从 use-chat-scroll 的 useEffect 原样搬出：监听器类型、顺序、capture/passive 选项与判定条件一律不变。
 */
export function attachGlobalScrollGuards(args: GlobalScrollGuardArgs): () => void {
	const {
		isPointerDownRef,
		middleDownRef,
		userUpwardGestureTimeRef,
		touchEndUpwardTimeRef,
		isTouchingRef,
		touchMovedUpwardRef,
		disengageStick,
		suppressAutoPin,
		onReplyStopDownwardKey,
	} = args;
	const onPointerUp = (e?: MouseEvent | PointerEvent) => {
		isPointerDownRef.current = false;
		if (!e || (e as MouseEvent).button === 1) middleDownRef.current = false;
	};
	const onPointerDownGlobal = (e: MouseEvent | PointerEvent) => {
		if (e.button === 1) {
			middleDownRef.current = true;
			userUpwardGestureTimeRef.current = Date.now();
			disengageStick();
		}
	};
	const onKeyDown = (e: KeyboardEvent) => {
		const target = e.target as HTMLElement | null;
		if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
			return;
		}
		if ((e.key === "Enter" || e.key === " ") && target?.closest?.("[data-disclosure]")) {
			suppressAutoPin();
			return;
		}
		if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home" || (e.key === " " && e.shiftKey)) {
			disengageStick();
		} else if (e.key === "PageDown" || e.key === "ArrowDown" || (e.key === " " && !e.shiftKey)) {
			onReplyStopDownwardKey?.();
		} else if (e.key === "End") {
			userUpwardGestureTimeRef.current = 0;
		}
	};
	const onTouchEndGlobal = () => {
		if (isTouchingRef.current && touchMovedUpwardRef.current) {
			const now = Date.now();
			userUpwardGestureTimeRef.current = now;
			touchEndUpwardTimeRef.current = now;
		}
		isTouchingRef.current = false;
		touchMovedUpwardRef.current = false;
	};
	window.addEventListener("pointerup", onPointerUp);
	window.addEventListener("pointercancel", onPointerUp);
	window.addEventListener("touchend", onTouchEndGlobal, { passive: true });
	window.addEventListener("touchcancel", onTouchEndGlobal, { passive: true });
	window.addEventListener("pointerdown", onPointerDownGlobal, { capture: true });
	window.addEventListener("keydown", onKeyDown);
	return () => {
		window.removeEventListener("pointerup", onPointerUp);
		window.removeEventListener("pointercancel", onPointerUp);
		window.removeEventListener("touchend", onTouchEndGlobal);
		window.removeEventListener("touchcancel", onTouchEndGlobal);
		window.removeEventListener("pointerdown", onPointerDownGlobal, { capture: true });
		window.removeEventListener("keydown", onKeyDown);
	};
}
