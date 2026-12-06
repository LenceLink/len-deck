import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
import type { ToolStatus, UiMessage, UiState } from "../types";
import { isEchoMessageId } from "../optimistic-queue";
import {
	classifyQuestionAddedScroll,
	classifyScroll,
	shouldEscapeOnScroll,
	shouldPinOnDomMutation,
	shouldPreloadEarlier,
	shouldScrollToBottomOnStreamChange,
	classifyTouchStep,
	shouldRenewTouchUpwardIntent,
	shouldTouchRepin,
} from "./scroll-classify";
import { writeProgrammaticScrollTop } from "./scroll-viewport-controller";

/** 内层可滚动容器选择器（工具输出/代码块/压缩摘要）：命中且自身可滚动时不脱离外层吸底 */
const INNER_SCROLL_SELECTOR = ".toolcall-output pre, .toolcall-args pre, .codemode-code, .compaction-summary";

export const PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/** How long a user-opened disclosure stops stick-to-bottom from pinning. */
export const DISCLOSURE_PIN_HOLD_MS = 900;

export const PRELOAD_EARLIER_THRESHOLD_PX = 400;

/** 高度变化 >=1px 且变化前距底 <=60px 才补偿 scrollTop，用户在上方翻历史时保持位置不动 */
export function shouldCompensateComposerGrowth(grew: number, list: HTMLElement, stBefore: number): boolean {
	return Math.abs(grew) >= 1 && list.scrollHeight - list.clientHeight - stBefore <= 60;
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

export function useChatScroll(opts: UseChatScrollOptions): UseChatScrollReturn {
	const {
		messages,
		isStreaming,
		liveOutputs,
		toolStatuses,
		queue,
		conversationId,
		sessionFile,
		questions,
		jumpTarget,
		urlJumpMessageId,
		hasEarlier,
		loadEarlier,
		scheduleActiveFromScroll,
		scheduleSweep,
		userPromptNonce,
	} = opts;

	const internalScrollRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = opts.scrollRef ?? internalScrollRef;
	const contentRef = opts.contentRef;
	const railRef = useRef<HTMLDivElement | null>(null);

	const [stickBottom, setStickBottom] = useState(true);
	const internalStickRef = useRef(true);
	const stickRef = opts.stickRef ?? internalStickRef;
	const internalEscapedRef = useRef(false);
	const escapedRef = opts.escapedRef ?? internalEscapedRef;
	const internalProgUntilRef = useRef(0);
	const progUntilRef = opts.progUntilRef ?? internalProgUntilRef;

	const prevStRef = useRef(0);
	const prevScrollHeightRef = useRef(0);
	const holdPinUntilRef = useRef(0);
	const userUpwardGestureTimeRef = useRef(0);
	const touchEndUpwardTimeRef = useRef(0);
	const lastUserScrollAtRef = useRef(0);
	const isTouchingRef = useRef(false);
	const touchMovedUpwardRef = useRef(false);
	const isPointerDownRef = useRef(false);
	const middleDownRef = useRef(false);
	const touchStartYRef = useRef(0);
	const touchLastYRef = useRef(0); // 上一次 touchmove 的 clientY：步进增量判向，避免累积起点偏移导致方向横跳
	const touchInnerScrollRef = useRef(false); // 起点命中可滚动内层容器：本次触摸不脱离外层吸底

	const scrollTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
	const clearScrollTimers = useCallback(() => {
		for (const t of scrollTimersRef.current) clearTimeout(t);
		scrollTimersRef.current = [];
	}, []);

	const pauseForSelection = useCallback(() => {
		clearScrollTimers();
		escapedRef.current = true;
		stickRef.current = false;
		setStickBottom(false);
	}, [clearScrollTimers]);

	/**
	 * A disclosure just opened/closes inside the transcript. Its extra height is
	 * user-driven, so the mutation observer must not treat it as new content and
	 * jump to the bottom; stick state stays untouched.
	 */
	const suppressAutoPin = useCallback((ms = DISCLOSURE_PIN_HOLD_MS) => {
		holdPinUntilRef.current = Math.max(holdPinUntilRef.current, Date.now() + Math.max(0, ms));
	}, []);

	const disengageStick = useCallback(() => {
		clearScrollTimers();
		userUpwardGestureTimeRef.current = Date.now();
		progUntilRef.current = 0;
		escapedRef.current = true;
		stickRef.current = false;
		setStickBottom(false);
	}, [clearScrollTimers]);

	const pinToBottom = useCallback(
		(force = false) => {
			const el = scrollRef.current;
			if (!el) return;
			if (!force && opts.canAutoPin && !opts.canAutoPin()) return;
			if (
				escapedRef.current ||
				!stickRef.current ||
				Date.now() - userUpwardGestureTimeRef.current < 500 ||
				(isTouchingRef.current && touchMovedUpwardRef.current)
			) {
				return;
			}
			writeProgrammaticScrollTop(el, progUntilRef, el.scrollHeight, PROGRAMMATIC_SCROLL_GRACE_MS);
			prevStRef.current = el.scrollTop;
			prevScrollHeightRef.current = el.scrollHeight;
		},
		[scrollRef],
	);

	const scrollToBottom = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		clearScrollTimers();
		userUpwardGestureTimeRef.current = 0;
		touchEndUpwardTimeRef.current = 0;
		touchMovedUpwardRef.current = false;
		stickRef.current = true;
		escapedRef.current = false;
		setStickBottom(true);
		opts.onScrollToBottom?.();
		const forcePin = () => pinToBottom(true);
		forcePin();
		requestAnimationFrame(() => requestAnimationFrame(forcePin));
		scrollTimersRef.current.push(setTimeout(forcePin, 120));
	}, [pinToBottom, clearScrollTimers, scrollRef]);

	const hasEarlierRef = useRef(hasEarlier);
	hasEarlierRef.current = hasEarlier;
	const loadEarlierRef = useRef(loadEarlier);
	loadEarlierRef.current = loadEarlier;

	const maybePreloadEarlier = useCallback(
		(isMovingUp: boolean) => {
			const el = scrollRef.current;
			if (!el) return;
			if (
				shouldPreloadEarlier({
					scrollTop: el.scrollTop,
					scrollHeight: el.scrollHeight,
					clientHeight: el.clientHeight,
					hasEarlier: hasEarlierRef.current,
					isMovingUp,
				})
			) {
				loadEarlierRef.current();
			}
		},
		[scrollRef],
	);

	const handleWheel = useCallback(
		(e: React.WheelEvent<HTMLDivElement>) => {
			if (e.deltaY < 0) {
				const target = e.target instanceof Element ? e.target : null;
				const innerScroll = target?.closest<HTMLElement>(INNER_SCROLL_SELECTOR);
				if (innerScroll && innerScroll.scrollHeight > innerScroll.clientHeight && innerScroll.scrollTop > 0) {
					return;
				}
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				maybePreloadEarlier(true);
			} else if (e.deltaY > 0) {
				userUpwardGestureTimeRef.current = 0;
				const el = scrollRef.current;
				if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
					opts.onScrollToBottom?.();
				}
			}
		},
		[disengageStick, maybePreloadEarlier, scrollRef],
	);

	const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
		if (e.touches.length > 0) {
			isTouchingRef.current = true;
			touchMovedUpwardRef.current = false;
			touchStartYRef.current = e.touches[0].clientY;
			touchLastYRef.current = e.touches[0].clientY;
			// 对齐 handleWheel：起点落在可滚动内层容器时由内层消费，不脱离外层吸底
			const innerScroll = e.target instanceof Element ? e.target.closest<HTMLElement>(INNER_SCROLL_SELECTOR) : null;
			touchInnerScrollRef.current = Boolean(innerScroll && innerScroll.scrollHeight > innerScroll.clientHeight);
		}
	}, []);

	const handleTouchMove = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			if (e.touches.length === 0) return;
			const curY = e.touches[0].clientY;
			const stepY = curY - touchLastYRef.current;
			const direction = classifyTouchStep(stepY);
			if (direction === "none") return;
			touchLastYRef.current = curY;
			lastUserScrollAtRef.current = Date.now();
			if (direction === "up") {
				if (touchInnerScrollRef.current) return; // 内层可滚动时手指下滑先交给内层回滚
				touchMovedUpwardRef.current = true;
				disengageStick();
				maybePreloadEarlier(true);
			} else {
				touchMovedUpwardRef.current = false;
				userUpwardGestureTimeRef.current = 0;
				touchEndUpwardTimeRef.current = 0;
				const el = scrollRef.current;
				if (el && shouldTouchRepin(el.scrollHeight - el.scrollTop - el.clientHeight)) {
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
					opts.onScrollToBottom?.();
				}
			}
		},
		[disengageStick, maybePreloadEarlier, scrollRef],
	);

	const handlePointerDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			if (e.target instanceof Element && e.target.closest("[data-disclosure]")) suppressAutoPin();
			if (e.button === 1) {
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				return;
			}
			if (e.button !== 0) return;
			const el = e.currentTarget;
			if (e.target === el && e.clientX >= el.getBoundingClientRect().left + el.clientWidth) {
				isPointerDownRef.current = true;
			}
		},
		[disengageStick, suppressAutoPin],
	);

	useEffect(() => {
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
	}, [disengageStick, suppressAutoPin]);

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

		const decision = classifyScroll({
			dSt,
			dSh,
			escaped: escapedRef.current,
			graceActive: programmatic,
			stuck: stickRef.current,
		});
		if (decision.reassert && !hasUserUpwardIntent) {
			pinToBottom();
		}
		const { shouldEscape, shouldReassert } = shouldEscapeOnScroll({
			decisionFlipEscape: decision.flipEscape,
			hasUserUpwardIntent,
			stuck: stickRef.current,
			escaped: escapedRef.current,
		});
		if (shouldEscape) {
			escapedRef.current = true;
			stickRef.current = false;
		} else if (shouldReassert) {
			pinToBottom();
		}

		if (!programmatic && !hasUserUpwardIntent) {
			if (dSt < 0) {
			} else if (nearBottom && (dSt > 0 || !escapedRef.current)) {
				stickRef.current = true;
				escapedRef.current = false;
				opts.onScrollToBottom?.();
			}
		}
		// 内容折叠导致 dSh < 0 时浏览器会钳位减小 scrollTop，不视为用户向上翻阅，避免误触发上拉预加载
		const isMovingUp = (dSt < 0 && dSh >= 0) || Date.now() - userUpwardGestureTimeRef.current < 800;
		maybePreloadEarlier(isMovingUp);
		setStickBottom((prev) => (prev !== stickRef.current ? stickRef.current : prev));
		scheduleActiveFromScroll();
		scheduleSweep();
	}, [scheduleActiveFromScroll, scheduleSweep, pinToBottom, disengageStick, maybePreloadEarlier, scrollRef]);

	const wasStreamingRef = useRef(!!isStreaming);
	useEffect(() => {
		const was = wasStreamingRef.current;
		wasStreamingRef.current = !!isStreaming;
		if (
			shouldScrollToBottomOnStreamChange({
				wasStreaming: was,
				isStreaming: !!isStreaming,
				escaped: escapedRef.current,
				hasJumpTarget: Boolean(jumpTarget || urlJumpMessageId),
			})
		) {
			scrollToBottom();
			return;
		}
		if (was && !isStreaming && !escapedRef.current) {
			const snap = () => {
				if (scrollRef.current && !escapedRef.current) {
					stickRef.current = true;
					setStickBottom(true);
					pinToBottom();
				}
			};
			requestAnimationFrame(() => requestAnimationFrame(snap));
		}
	}, [isStreaming, jumpTarget, urlJumpMessageId, scrollToBottom, pinToBottom, scrollRef]);

	const lastQuestionId = questions.length > 0 ? questions[questions.length - 1].id : null;
	const prevConvKeyRef = useRef(`${conversationId ?? ""}:${sessionFile ?? ""}`);
	const prevLastQuestionIdRef = useRef<string | null>(lastQuestionId);
	const pendingConvBottomRef = useRef(!jumpTarget && !urlJumpMessageId);
	useLayoutEffect(() => {
		const convKey = `${conversationId ?? ""}:${sessionFile ?? ""}`;
		const convChanged = convKey !== prevConvKeyRef.current;
		const el = scrollRef.current;
		const nearBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 36 : true;
		const isOptimisticEcho = Boolean(lastQuestionId && isEchoMessageId(lastQuestionId));
		const { shouldScroll } = classifyQuestionAddedScroll({
			convChanged,
			lastQuestionId,
			prevLastQuestionId: prevLastQuestionIdRef.current,
			escaped: escapedRef.current,
			nearBottom,
			hasJumpTarget: Boolean(jumpTarget || urlJumpMessageId),
		});
		prevConvKeyRef.current = convKey;
		prevLastQuestionIdRef.current = lastQuestionId;
		if (convChanged) {
			if (!jumpTarget && !urlJumpMessageId) {
				escapedRef.current = false;
				stickRef.current = true;
				setStickBottom(true);
			}
			pendingConvBottomRef.current = !jumpTarget && !urlJumpMessageId && messages.length === 0;
		}
		if (shouldScroll || isOptimisticEcho) {
			scrollToBottom();
		}
	}, [conversationId, sessionFile, lastQuestionId, jumpTarget, urlJumpMessageId, messages.length, scrollToBottom]);

	useLayoutEffect(() => {
		if (
			pendingConvBottomRef.current &&
			messages.length > 0 &&
			!jumpTarget &&
			!urlJumpMessageId &&
			!escapedRef.current
		) {
			pendingConvBottomRef.current = false;
			scrollToBottom();
		}
	}, [messages.length, jumpTarget, urlJumpMessageId, scrollToBottom]);

	const prevUserPromptNonceRef = useRef(userPromptNonce ?? 0);
	useEffect(() => {
		const nonce = userPromptNonce ?? 0;
		if (nonce > prevUserPromptNonceRef.current) {
			prevUserPromptNonceRef.current = nonce;
			scrollToBottom();
		}
	}, [userPromptNonce, scrollToBottom]);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		if (stickRef.current && !escapedRef.current) {
			pinToBottom();
		}
	}, [messages, isStreaming, liveOutputs, toolStatuses, pinToBottom, scrollRef]);

	const queueSig = queue ? queue.steering.join("\u0000") + "\u0001" + queue.followUp.join("\u0000") : "";
	const queueTotal = queue ? queue.steering.length + queue.followUp.length : 0;
	const prevQueueTotalRef = useRef(queueTotal);
	useLayoutEffect(() => {
		const added = queueTotal > prevQueueTotalRef.current;
		prevQueueTotalRef.current = queueTotal;
		if (added) {
			scrollToBottom();
			return;
		}
		const el = scrollRef.current;
		if (el && stickRef.current && !escapedRef.current) {
			pinToBottom();
		}
	}, [queueSig, queueTotal, scrollToBottom, pinToBottom, scrollRef]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let prevH = el.clientHeight;
		let prevScrollH = el.scrollHeight;
		const ro = new ResizeObserver(() => {
			const h = el.clientHeight;
			const sh = el.scrollHeight;
			const grew = h - prevH;
			const scrollGrew = sh - prevScrollH;
			prevH = h;
			prevScrollH = sh;
			if (grew > 0) {
				const clamped = Math.min(el.scrollTop, sh - h);
				if (clamped !== el.scrollTop) {
					writeProgrammaticScrollTop(el, progUntilRef, clamped, PROGRAMMATIC_SCROLL_GRACE_MS);
				}
			} else if ((grew < 0 || scrollGrew > 0) && stickRef.current && !escapedRef.current) {
				// 底部输入区/工具栏增高导致视口变矮，或 padding-block-end 增大（如目标按钮出现）撑大 scrollHeight 时，粘底态立即同步贴底
				pinToBottom();
			}
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, [pinToBottom, scrollRef]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		let queued = false;
		const pinIfAllowed = () => {
			const el2 = scrollRef.current;
			if (!el2) return;
			if (
				shouldPinOnDomMutation({
					now: Date.now(),
					holdUntil: holdPinUntilRef.current,
					stuck: stickRef.current,
					escaped: escapedRef.current,
				})
			) {
				pinToBottom();
				setStickBottom(true);
			}
		};
		const schedulePin = () => {
			if (queued) return;
			queued = true;
			requestAnimationFrame(() => {
				queued = false;
				pinIfAllowed();
			});
		};
		const contentEl = contentRef?.current;
		let ro: ResizeObserver | null = null;
		let mo: MutationObserver | null = null;
		if (contentEl && typeof ResizeObserver !== "undefined") {
			// 内容层尺寸变化时同帧直接贴底，避免等下一帧 rAF 引起流式上跳闪动
			ro = new ResizeObserver(pinIfAllowed);
			ro.observe(contentEl);
		} else if (typeof MutationObserver !== "undefined") {
			mo = new MutationObserver(schedulePin);
			mo.observe(el, { childList: true, subtree: true, characterData: true });
		}
		// 监听 content-visibility: auto 切换为真实布局以及图片加载导致的高度后涨
		el.addEventListener("contentvisibilityautostatechange", schedulePin, true);
		el.addEventListener("load", schedulePin, true);
		return () => {
			ro?.disconnect();
			mo?.disconnect();
			el.removeEventListener("contentvisibilityautostatechange", schedulePin, true);
			el.removeEventListener("load", schedulePin, true);
		};
	}, [pinToBottom, scrollRef, contentRef]);

	useEffect(() => {
		const rail = railRef.current;
		const el = scrollRef.current;
		if (!rail || !el) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const list = rail.querySelector<HTMLElement>(".qn-list");
			if (list && list.contains(e.target as Node) && list.scrollHeight > list.clientHeight) {
				list.scrollTop += e.deltaY;
				return;
			}
			if (e.deltaY < 0) {
				disengageStick();
			} else if (e.deltaY > 0) {
				userUpwardGestureTimeRef.current = 0;
				if (el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
					opts.onScrollToBottom?.();
				}
			}
			el.scrollTop += e.deltaY;
		};
		rail.addEventListener("wheel", onWheel, { passive: false });
		return () => rail.removeEventListener("wheel", onWheel);
	}, [disengageStick, scrollRef]);

	const isRecentUserScroll = useCallback((ms = 400) => Date.now() - lastUserScrollAtRef.current < ms, []);

	useEffect(() => () => clearScrollTimers(), [clearScrollTimers]);

	return {
		scrollRef,
		railRef,
		stickBottom,
		escapedRef,
		stickRef,
		scrollToBottom,
		pinToBottom,
		disengageStick,
		pauseForSelection,
		suppressAutoPin,
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handlePointerDown,
		onScroll,
		isRecentUserScroll,
	};
}
