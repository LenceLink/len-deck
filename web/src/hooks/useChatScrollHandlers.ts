import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from "react";
import type React from "react";
import {
	classifyScroll,
	classifyTouchStepAxis,
	shouldEscapeOnScroll,
	shouldRenewTouchUpwardIntent,
	shouldTouchRepin,
} from "../components/scroll-classify";
import {
	canFsmTriggerPreload,
	isFsmAtReplyStop,
	isFsmAutoFollowing,
	isFsmEscaped,
	type ChatScrollFsmEvent,
	type ChatScrollFsmState,
	type ChatScrollMode,
} from "../components/chat-scroll-fsm";
import {
	AUTO_LOAD_EARLIER_SETTLE_MS,
	AUTO_LOAD_EARLIER_TOP_PX,
	attachGlobalScrollGuards,
	hasScrollableInnerInDirection,
	isScrollableInnerTarget,
} from "../components/chat-scroll-helpers";

export interface ChatScrollHandlersParams {
	scrollRef: RefObject<HTMLDivElement | null>;
	onUserScroll?: () => void;
	canExemptCurrentReply: (el: HTMLElement | null) => boolean;
	readFsm: () => ChatScrollFsmState;
	dispatchFsm: (event: ChatScrollFsmEvent) => ChatScrollFsmState;
	pinToBottom: (force?: boolean) => void;
	disengageStick: () => void;
	leaveReplyStop: () => void;
	suppressAutoPin: (ms?: number) => void;
	clearScrollTimers: () => void;
	clearAutoLoadTimer: () => void;
	scheduleAutoLoadEarlier: () => void;
	scheduleActiveFromScroll: () => void;
	prevStRef: MutableRefObject<number>;
	prevScrollHeightRef: MutableRefObject<number>;
	progUntilRef: MutableRefObject<number>;
	workSuspendRef: MutableRefObject<{ mode: ChatScrollMode; scrollTop: number } | null>;
	finalReplyKeyRef: MutableRefObject<string | null>;
	userUpwardGestureTimeRef: MutableRefObject<number>;
	touchEndUpwardTimeRef: MutableRefObject<number>;
	lastUserScrollAtRef: MutableRefObject<number>;
	isTouchingRef: MutableRefObject<boolean>;
	touchMovedUpwardRef: MutableRefObject<boolean>;
	isPointerDownRef: MutableRefObject<boolean>;
	middleDownRef: MutableRefObject<boolean>;
	touchStartXRef: MutableRefObject<number>;
	touchLastXRef: MutableRefObject<number>;
	touchStartYRef: MutableRefObject<number>;
	touchLastYRef: MutableRefObject<number>;
	touchHorizontalLockedRef: MutableRefObject<boolean>;
	touchInnerElRef: MutableRefObject<HTMLElement | null>;
	lastInputWasTouchRef: MutableRefObject<boolean>;
}

/**
 * 消息列表滚动手势与 onScroll 处理（原 use-chat-scroll 内联逻辑原样抽离）。
 * 仅持有事件回调，不改变滚动状态机或任何 ref 语义。
 */
export function useChatScrollHandlers({
	scrollRef,
	onUserScroll,
	canExemptCurrentReply,
	readFsm,
	dispatchFsm,
	pinToBottom,
	disengageStick,
	leaveReplyStop,
	suppressAutoPin,
	clearScrollTimers,
	clearAutoLoadTimer,
	scheduleAutoLoadEarlier,
	scheduleActiveFromScroll,
	prevStRef,
	prevScrollHeightRef,
	progUntilRef,
	workSuspendRef,
	finalReplyKeyRef,
	userUpwardGestureTimeRef,
	touchEndUpwardTimeRef,
	lastUserScrollAtRef,
	isTouchingRef,
	touchMovedUpwardRef,
	isPointerDownRef,
	middleDownRef,
	touchStartXRef,
	touchLastXRef,
	touchStartYRef,
	touchLastYRef,
	touchHorizontalLockedRef,
	touchInnerElRef,
	lastInputWasTouchRef,
}: ChatScrollHandlersParams) {
	// 记录本次触摸是否实际驱动了外层容器：仅在小窗内滑动松手时不误触发外层 scheduleAutoLoadEarlier
	const touchDroveOuterRef = useRef(false);
	const handleWheel = useCallback(
		(e: React.WheelEvent<HTMLDivElement>) => {
			lastInputWasTouchRef.current = false;
			clearAutoLoadTimer();
			if (e.deltaY < 0) {
				if (hasScrollableInnerInDirection(e.target, "up")) return;
				onUserScroll?.();
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				// 已在顶部继续向上滚轮时（可能不触发 scroll 事件），同样触发距顶自动加载
				scheduleAutoLoadEarlier();
			} else if (e.deltaY > 0) {
				if (hasScrollableInnerInDirection(e.target, "down")) return;
				onUserScroll?.();
				workSuspendRef.current = null;
				userUpwardGestureTimeRef.current = 0;
				const el = scrollRef.current;
				if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					dispatchFsm({
						type: "USER_REACH_BOTTOM",
						finalReplyId: finalReplyKeyRef.current,
						explicitDownward: true,
						canExempt: canExemptCurrentReply(el),
					});
				} else if (isFsmAtReplyStop(readFsm())) {
					leaveReplyStop();
				}
			}
		},
		[
			clearAutoLoadTimer,
			disengageStick,
			leaveReplyStop,
			scheduleAutoLoadEarlier,
			scrollRef,
			dispatchFsm,
			readFsm,
			canExemptCurrentReply,
			onUserScroll,
		],
	);

	const handleTouchStart = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			if (e.touches.length === 0) return;
			clearScrollTimers();
			clearAutoLoadTimer();
			isTouchingRef.current = true;
			lastInputWasTouchRef.current = true;
			touchMovedUpwardRef.current = false;
			const startY = e.touches[0].clientY;
			const startX = e.touches[0].clientX;
			touchStartXRef.current = startX;
			touchLastXRef.current = startX;
			touchStartYRef.current = startY;
			touchLastYRef.current = startY;
			touchHorizontalLockedRef.current = false;
			touchInnerElRef.current = isScrollableInnerTarget(e.target);
			touchDroveOuterRef.current = false;
			onUserScroll?.();
		},
		[clearScrollTimers, clearAutoLoadTimer, onUserScroll],
	);

	const handleTouchMove = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			if (e.touches.length === 0) return;
			clearAutoLoadTimer();
			const curX = e.touches[0].clientX;
			const curY = e.touches[0].clientY;
			const decision = classifyTouchStepAxis({
				stepX: curX - touchLastXRef.current,
				stepY: curY - touchLastYRef.current,
				totalDx: curX - touchStartXRef.current,
				totalDy: curY - touchStartYRef.current,
				horizontalLocked: touchHorizontalLockedRef.current,
			});
			if (decision.horizontalLocked) {
				// 横向手势（如滑开侧栏抽屉）锁定后整个手势不再参与纵向脱离/回底判定
				touchHorizontalLockedRef.current = true;
				touchLastXRef.current = curX;
				touchLastYRef.current = curY;
				return;
			}
			if (decision.suppressed) {
				// 横向位移占优：同步重置步进基准，避免 Y 偏移累积后在后续帧误判为上下滑
				touchLastXRef.current = curX;
				touchLastYRef.current = curY;
				return;
			}
			const direction = decision.direction;
			if (direction === "none") return;
			touchLastXRef.current = curX;
			touchLastYRef.current = curY;
			const el = scrollRef.current;
			if (direction === "up") {
				if (
					hasScrollableInnerInDirection(e.target, "up") ||
					hasScrollableInnerInDirection(touchInnerElRef.current, "up")
				) {
					return;
				}
				touchDroveOuterRef.current = true;
				lastUserScrollAtRef.current = Date.now();
				onUserScroll?.();
				touchMovedUpwardRef.current = true;
				disengageStick();
			} else {
				if (
					hasScrollableInnerInDirection(e.target, "down") ||
					hasScrollableInnerInDirection(touchInnerElRef.current, "down")
				) {
					return;
				}
				touchDroveOuterRef.current = true;
				lastUserScrollAtRef.current = Date.now();
				onUserScroll?.();
				workSuspendRef.current = null;
				touchMovedUpwardRef.current = false;
				userUpwardGestureTimeRef.current = 0;
				touchEndUpwardTimeRef.current = 0;
				if (el && shouldTouchRepin(el.scrollHeight - el.scrollTop - el.clientHeight)) {
					dispatchFsm({
						type: "USER_REACH_BOTTOM",
						finalReplyId: finalReplyKeyRef.current,
						explicitDownward: true,
						canExempt: canExemptCurrentReply(el),
					});
				} else if (isFsmAtReplyStop(readFsm())) {
					leaveReplyStop();
				}
			}
		},
		[
			clearAutoLoadTimer,
			disengageStick,
			leaveReplyStop,
			scrollRef,
			dispatchFsm,
			readFsm,
			canExemptCurrentReply,
			onUserScroll,
		],
	);

	const handleTouchEnd = useCallback(() => {
		// 先于 window touchend 冒泡至此：在清 isTouchingRef 前记录上滑保护窗，避免短路 onTouchEndGlobal 的 1800ms 保护
		if (isTouchingRef.current && touchMovedUpwardRef.current) {
			const now = Date.now();
			userUpwardGestureTimeRef.current = now;
			touchEndUpwardTimeRef.current = now;
		}
		isTouchingRef.current = false;
		touchMovedUpwardRef.current = false;
		touchHorizontalLockedRef.current = false;
		const shouldCheckEarlier = touchDroveOuterRef.current || !touchInnerElRef.current;
		touchDroveOuterRef.current = false;
		if (shouldCheckEarlier) scheduleAutoLoadEarlier();
	}, [scheduleAutoLoadEarlier]);

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (e.pointerType !== "touch") lastInputWasTouchRef.current = false;
			if (e.target instanceof Element && e.target.closest("[data-disclosure]")) suppressAutoPin();
			if (e.button === 1) {
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				return;
			}
			if (e.button !== 0) return;
			const el = e.currentTarget;
			const rect = el.getBoundingClientRect();
			const scrollbarWidth = el.offsetWidth - el.clientWidth - el.clientLeft;
			const scrollbarLeft = scrollbarWidth > 0 ? rect.left + el.clientLeft + el.clientWidth : rect.right - 16;
			if (e.target === el && e.clientX >= scrollbarLeft) {
				isPointerDownRef.current = true;
			}
		},
		[disengageStick, suppressAutoPin],
	);

	// 全局指针/触摸/键盘监听：仅做监听器搬运（attachGlobalScrollGuards 原样绑定并返回清理函数），判定逻辑不变
	useEffect(
		() =>
			attachGlobalScrollGuards({
				isPointerDownRef,
				middleDownRef,
				userUpwardGestureTimeRef,
				touchEndUpwardTimeRef,
				isTouchingRef,
				touchMovedUpwardRef,
				disengageStick,
				suppressAutoPin,
				onReplyStopDownwardKey: () => {
					if (isFsmAtReplyStop(readFsm())) leaveReplyStop();
				},
			}),
		[disengageStick, leaveReplyStop, suppressAutoPin, readFsm],
	);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const dSt = el.scrollTop - prevStRef.current;
		const dSh = el.scrollHeight - prevScrollHeightRef.current;
		prevStRef.current = el.scrollTop;
		prevScrollHeightRef.current = el.scrollHeight;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
		const now = Date.now();
		const programmatic = now < progUntilRef.current;
		if (!programmatic && dSt !== 0) {
			lastUserScrollAtRef.current = now;
			// 内容折叠导致 dSh < 0 时浏览器会钳位减小 scrollTop，不算用户主动滚动
			if (!(dSt < 0 && dSh < 0)) onUserScroll?.();
		}

		if (middleDownRef.current && dSt < 0) {
			userUpwardGestureTimeRef.current = now;
			disengageStick();
		}

		// 长惯性滚动自动续期：仍在向上滚且处于触摸保护窗内时，把窗口起点顺延到当前时刻，避免 >1.8s 后被拉回底
		if (
			shouldRenewTouchUpwardIntent({
				dSt,
				programmatic,
				now,
				touchEndUpwardAt: touchEndUpwardTimeRef.current,
				isTouching: isTouchingRef.current,
				touchMovedUpward: touchMovedUpwardRef.current,
			})
		) {
			touchEndUpwardTimeRef.current = now;
		}

		const hasUserUpwardIntent =
			now - userUpwardGestureTimeRef.current < 800 ||
			(isTouchingRef.current && touchMovedUpwardRef.current) ||
			now - touchEndUpwardTimeRef.current < 1800 ||
			(isPointerDownRef.current && dSt < 0) ||
			middleDownRef.current;

		const fsm = readFsm();
		const decision = classifyScroll({
			dSt,
			dSh,
			escaped: isFsmEscaped(fsm),
			graceActive: programmatic,
			stuck: isFsmAutoFollowing(fsm),
			hasUserUpwardIntent,
		});
		if (decision.reassert && !hasUserUpwardIntent) {
			pinToBottom();
		}
		const afterDecision = readFsm();
		const { shouldEscape, shouldReassert } = shouldEscapeOnScroll({
			decisionFlipEscape: decision.flipEscape,
			hasUserUpwardIntent,
			stuck: isFsmAutoFollowing(afterDecision),
			escaped: isFsmEscaped(afterDecision),
		});
		if (shouldEscape) {
			// 用户在外层主动向上滚离底部：作废工作小窗挂起快照，后续小窗回底绝不拉回外层
			workSuspendRef.current = null;
			dispatchFsm({ type: "USER_ESCAPE" });
		} else if (shouldReassert) {
			pinToBottom();
		}

		if ((!programmatic || isPointerDownRef.current) && !hasUserUpwardIntent) {
			const curFsm = readFsm();
			if (dSt < 0) {
			} else if (nearBottom && (dSt > 0 || !isFsmEscaped(curFsm))) {
				// 用户脱离粘底/停靠后主动向下滚到底（含手机触摸惯性滑到底、滚轮、拖动滚动条），由状态机按条件豁免当前最终回复
				workSuspendRef.current = null;
				dispatchFsm({
					type: "USER_REACH_BOTTOM",
					finalReplyId: finalReplyKeyRef.current,
					explicitDownward: dSt > 0,
					viaPointerScrollbar: isPointerDownRef.current,
					canExempt: canExemptCurrentReply(el),
				});
			} else if (dSt > 0 && isFsmAtReplyStop(curFsm)) {
				// 停靠在开头时用户通过滚动条/键盘向下查看中间区域，脱离停靠钳制但不记录上滑意图
				leaveReplyStop();
			}
		}
		// 距顶 <= 600px 自动加载：排除程序化写入与内容折叠缩高钳位（dSt < 0 && dSh < 0），且仅 user-free 态允许
		if (!programmatic && !(dSt < 0 && dSh < 0) && canFsmTriggerPreload(readFsm())) scheduleAutoLoadEarlier();
		scheduleActiveFromScroll();
	}, [
		scheduleActiveFromScroll,
		pinToBottom,
		disengageStick,
		leaveReplyStop,
		scrollRef,
		readFsm,
		dispatchFsm,
		canExemptCurrentReply,
		onUserScroll,
		scheduleAutoLoadEarlier,
	]);

	return {
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handleTouchEnd,
		handlePointerDown,
		onScroll,
	};
}
