// use-chat-scroll 的纯常量 / 类型 / 无副作用 DOM 几何工具（5.7 单 B 抽离，逻辑原样搬运）。
// 本文件不得持有任何 ref / 状态，滚动状态机仍只住在 use-chat-scroll.ts。
import type React from "react";
import type { ToolStatus, UiMessage, UiState } from "../types";

type BoolRef = React.MutableRefObject<boolean>;
type NumRef = React.MutableRefObject<number>;

/** 内层可滚动容器选择器（工具输出/代码块/压缩摘要）：命中且自身可滚动时不脱离外层吸底 */
export const INNER_SCROLL_SELECTOR = ".toolcall-output pre, .toolcall-args pre, .codemode-code, .compaction-summary";

export const PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/** How long a user-opened disclosure stops stick-to-bottom from pinning. */
export const DISCLOSURE_PIN_HOLD_MS = 900;

export const PRELOAD_EARLIER_THRESHOLD_PX = 400;

/** 高度变化 >=1px 且变化前距底 <=60px 才补偿 scrollTop，用户在上方翻历史时保持位置不动 */
export function shouldCompensateComposerGrowth(grew: number, list: HTMLElement, stBefore: number): boolean {
	return Math.abs(grew) >= 1 && list.scrollHeight - list.clientHeight - stBefore <= 60;
}

/**
 * wheel/touchstart 事件目标是否落在“自身可滚动”的内层容器（工具输出/代码块等）内：
 * 命中时由内层消费该手势，外层不脱离吸底。纯 DOM 几何判断，无副作用。
 */
export function isScrollableInnerTarget(target: EventTarget | null): HTMLElement | null {
	const innerScroll = target instanceof Element ? target.closest<HTMLElement>(INNER_SCROLL_SELECTOR) : null;
	return innerScroll && innerScroll.scrollHeight > innerScroll.clientHeight ? innerScroll : null;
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
	scheduleSweep: () => void;
	userPromptNonce?: number;
	scrollRef?: React.RefObject<HTMLDivElement | null>;
	/** 可选内容包装器 ref：存在时用单一 ResizeObserver 监听内容高度变化，替代整棵子树 MutationObserver */
	contentRef?: React.RefObject<HTMLDivElement | null>;
	stickRef?: React.MutableRefObject<boolean>;
	escapedRef?: React.MutableRefObject<boolean>;
	/** 可选外部共享的程序化滚动宽限 ref，与旁路写 scrollTop 方共用，避免误判为用户滚动 */
	progUntilRef?: React.MutableRefObject<number>;
	/** 可选自动贴底总闸（如 ScrollViewportController.canAutoPinToBottom） */
	canAutoPin?: () => boolean;
	/** 主动执行 scrollToBottom 时通知外部视口状态机进入 PINNED_BOTTOM */
	onScrollToBottom?: () => void;
}

export interface UseChatScrollReturn {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	railRef: React.RefObject<HTMLDivElement | null>;
	stickBottom: boolean;
	escapedRef: React.MutableRefObject<boolean>;
	stickRef: React.MutableRefObject<boolean>;
	scrollToBottom: () => void;
	pinToBottom: () => void;
	disengageStick: () => void;
	pauseForSelection: () => void;
	suppressAutoPin: (ms?: number) => void;
	handleWheel: (e: React.WheelEvent<HTMLDivElement>) => void;
	handleTouchStart: (e: React.TouchEvent<HTMLDivElement>) => void;
	handleTouchMove: (e: React.TouchEvent<HTMLDivElement>) => void;
	handlePointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
	onScroll: () => void;
	/** 最近 ms 毫秒内是否发生过用户主动滚动/滑动（用于防止“回到底部”按钮在惯性停滚时误触） */
	isRecentUserScroll: (ms?: number) => boolean;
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
		if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") {
			disengageStick();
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
