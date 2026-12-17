export function classifyScroll(args: {
	dSt: number;
	dSh: number;
	escaped: boolean;
	graceActive: boolean;
	stuck: boolean;
	/** 是否存在明确的用户向上意图（如按住滚动条慢拖）：存在时放行 -4 <= dSt < 0 的小位移脱离 */
	hasUserUpwardIntent?: boolean;
}): { flipEscape: boolean; reassert: boolean } {
	const { dSt, dSh, escaped, graceActive, stuck, hasUserUpwardIntent } = args;
	if (graceActive) return { flipEscape: false, reassert: false };
	if (dSt >= 0) return { flipEscape: false, reassert: false };
	if (dSt >= -4 && !hasUserUpwardIntent) return { flipEscape: false, reassert: false };
	if (dSh < 0) {
		// 仅在内容塌陷导致浏览器原生钳位（dSh < 0 且大跳 <= -500）时忽略，避免把点击滚动条轨道大跳误判为钳位
		if (dSt <= -500) return { flipEscape: false, reassert: false };
		return { flipEscape: false, reassert: stuck && !escaped };
	}
	return { flipEscape: true, reassert: false };
}

export function shouldEscapeOnScroll(args: {
	decisionFlipEscape: boolean;
	hasUserUpwardIntent: boolean;
	stuck: boolean;
	escaped: boolean;
}): { shouldEscape: boolean; shouldReassert: boolean } {
	const { decisionFlipEscape, hasUserUpwardIntent, stuck, escaped } = args;
	if (!decisionFlipEscape) {
		return { shouldEscape: false, shouldReassert: false };
	}
	if (hasUserUpwardIntent) {
		return { shouldEscape: true, shouldReassert: false };
	}
	return {
		shouldEscape: false,
		shouldReassert: stuck && !escaped,
	};
}

export function shouldScrollToBottomOnStreamChange(args: {
	wasStreaming: boolean;
	isStreaming: boolean;
	escaped: boolean;
	hasJumpTarget: boolean;
}): boolean {
	const { wasStreaming, isStreaming, escaped, hasJumpTarget } = args;
	if (hasJumpTarget) return false;
	if (!wasStreaming && isStreaming) {
		return !escaped;
	}
	return false;
}

export function classifyQuestionAddedScroll(args: {
	convChanged: boolean;
	lastQuestionId: string | null;
	prevLastQuestionId: string | null;
	escaped: boolean;
	nearBottom?: boolean;
	hasJumpTarget: boolean;
}): { shouldScroll: boolean; reason: "conv_changed" | "question_added" | "initial_load" | "none" } {
	const { convChanged, lastQuestionId, prevLastQuestionId, escaped, hasJumpTarget } = args;
	if (hasJumpTarget) return { shouldScroll: false, reason: "none" };
	if (convChanged) {
		return { shouldScroll: true, reason: "conv_changed" };
	}
	const questionAdded = lastQuestionId !== null && prevLastQuestionId !== null && lastQuestionId !== prevLastQuestionId;
	if (questionAdded) {
		return { shouldScroll: !escaped, reason: "question_added" };
	}
	const initialLoad = prevLastQuestionId === null && lastQuestionId !== null;
	if (initialLoad) {
		return { shouldScroll: !escaped, reason: "initial_load" };
	}
	return { shouldScroll: false, reason: "none" };
}

/**
 * A disclosure opened inside the transcript (compaction card, compacted-history
 * panel, tool call, thinking block) grows the list by user action, not by new
 * content. Pinning to the bottom there yanks the viewport away from the card the
 * user just opened, so the mutation observer holds off until the hold expires.
 */
export function shouldPinOnDomMutation(args: {
	now: number;
	holdUntil: number;
	stuck: boolean;
	escaped: boolean;
}): boolean {
	const { now, holdUntil, stuck, escaped } = args;
	if (now < holdUntil) return false;
	return stuck && !escaped;
}

export function shouldPreloadEarlier(args: {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
	hasEarlier: boolean;
	isMovingUp: boolean;
}): boolean {
	const { scrollTop, scrollHeight, clientHeight, hasEarlier, isMovingUp } = args;
	if (!hasEarlier || !isMovingUp) return false;
	const threshold = Math.max(clientHeight * 2, scrollHeight * 0.5, 800);
	return scrollTop <= threshold;
}

/** 触摸步进方向判定阈值（px）：单步位移小于该值视为手指微颤，不切换方向 */
export const TOUCH_STEP_MIN_PX = 4;

/** 触摸横向锁轴阈值（px）：累计横向位移达到该值且明显大于纵向时，整个手势按横向处理 */
export const TOUCH_AXIS_LOCK_PX = 12;

/** 累计横向位移需超过纵向的倍数才锁横向（与抽屉滑动手势的轴锁比例一致） */
export const TOUCH_AXIS_RATIO = 2;

/** 向下看底部时允许重新吸底的最大距底距离（px），与 onScroll 的 nearBottom 判定保持一致 */
export const TOUCH_REPIN_NEAR_BOTTOM_PX = 36;

/** 触摸结束后向上意图的保护窗（ms），长惯性滚动中持续续期，避免被流式/布局抖动拉回底 */
export const TOUCH_UPWARD_INTENT_MS = 1800;

export type TouchStepDirection = "up" | "down" | "none";

/**
 * 步进增量方向判定：只看相邻两次 touchmove 的位移，不累积起点偏移。
 * 手指向下滑（stepY >= 4）→ 视口向上看历史；手指向上滑（stepY <= -4）→ 视口向下看底部；
 * |stepY| < 4 视为微颤返回 "none"，避免往返滑动时方向横跳。
 */
export function classifyTouchStep(stepY: number): TouchStepDirection {
	if (stepY >= TOUCH_STEP_MIN_PX) return "up";
	if (stepY <= -TOUCH_STEP_MIN_PX) return "down";
	return "none";
}

export interface TouchStepAxisDecision {
	/** 是否已锁定为横向手势（锁定后整个手势忽略纵向判向，防止左/右滑开抽屉误触发脱离吸底） */
	horizontalLocked: boolean;
	/** 本步是否因横向位移占优而抑制纵向判向（调用方应同步重置步进基准，避免 Y 偏移累积） */
	suppressed: boolean;
	direction: TouchStepDirection;
}

/**
 * 触摸步进方向 + 横轴锁联合判定：
 * - 累计横向位移达到 TOUCH_AXIS_LOCK_PX 且超过纵向 TOUCH_AXIS_RATIO 倍 → 锁定横向手势；
 * - 横向已移动且不小于纵向，或单步横向占优 → 抑制纵向判向（防横向滑动时手指 Y 抖动被误判为上下滑）；
 * - 其余情况（含纯纵向滑动）保持原有 classifyTouchStep 判定，阈值与时机不变。
 */
export function classifyTouchStepAxis(args: {
	stepX: number;
	stepY: number;
	totalDx: number;
	totalDy: number;
	horizontalLocked: boolean;
}): TouchStepAxisDecision {
	const { stepX, stepY, totalDx, totalDy, horizontalLocked } = args;
	if (horizontalLocked) return { horizontalLocked: true, suppressed: false, direction: "none" };
	const ax = Math.abs(totalDx);
	const ay = Math.abs(totalDy);
	if (ax >= TOUCH_AXIS_LOCK_PX && ax > ay * TOUCH_AXIS_RATIO) {
		return { horizontalLocked: true, suppressed: true, direction: "none" };
	}
	if (ax >= TOUCH_STEP_MIN_PX && ax >= ay) {
		return { horizontalLocked: false, suppressed: true, direction: "none" };
	}
	if (Math.abs(stepX) >= TOUCH_STEP_MIN_PX && Math.abs(stepX) >= Math.abs(stepY)) {
		return { horizontalLocked: false, suppressed: true, direction: "none" };
	}
	return { horizontalLocked: false, suppressed: false, direction: classifyTouchStep(stepY) };
}

/**
 * 触摸结束后向上意图是否因长惯性滚动需要续期：非程序化滚动、仍在向上滚（dSt < 0），
 * 且处于保护窗内或手指仍按住并已向上滑，则把保护窗起点顺延到当前时刻。
 */
export function shouldRenewTouchUpwardIntent(args: {
	dSt: number;
	programmatic: boolean;
	now: number;
	touchEndUpwardAt: number;
	isTouching: boolean;
	touchMovedUpward: boolean;
}): boolean {
	const { dSt, programmatic, now, touchEndUpwardAt, isTouching, touchMovedUpward } = args;
	if (programmatic || dSt >= 0) return false;
	return now - touchEndUpwardAt < TOUCH_UPWARD_INTENT_MS || (isTouching && touchMovedUpward);
}

/**
 * 重新吸底距离判定：向下看底部时距底 < 36px 才允许吸底（与 onScroll 的 nearBottom 一致），
 * 避免距底 80px 时被提前拉回底部。
 */
export function shouldTouchRepin(distanceToBottom: number): boolean {
	return distanceToBottom < TOUCH_REPIN_NEAR_BOTTOM_PX;
}
