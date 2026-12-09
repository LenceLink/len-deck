import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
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
import {
	DISCLOSURE_PIN_HOLD_MS,
	PROGRAMMATIC_SCROLL_GRACE_MS,
	attachGlobalScrollGuards,
	computeFinalReplyPinTop,
	findFinalReplyMessageId,
	isScrollableInnerTarget,
} from "./chat-scroll-helpers";
import type { UseChatScrollOptions, UseChatScrollReturn } from "./chat-scroll-helpers";

// 5.7 单 B：纯常量 / 类型 / 纯几何工具已搬到 ./chat-scroll-helpers，此处 re-export 保持既有导入路径不变
export {
	DISCLOSURE_PIN_HOLD_MS,
	PRELOAD_EARLIER_THRESHOLD_PX,
	PROGRAMMATIC_SCROLL_GRACE_MS,
	shouldCompensateComposerGrowth,
} from "./chat-scroll-helpers";
export type { UseChatScrollOptions, UseChatScrollReturn } from "./chat-scroll-helpers";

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
	const { contentRef } = opts;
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
	const touchInnerElRef = useRef<HTMLElement | null>(null); // 起点命中的可滚动内层容器：仅当内层 scrollTop > 0 时不脱离外层吸底
	const finalReplyIdRef = useRef<string | null>(findFinalReplyMessageId(messages));
	finalReplyIdRef.current = findFinalReplyMessageId(messages);
	const userPinnedReplyIdRef = useRef<string | null>(finalReplyIdRef.current);
	// 当前是否处于“超长最终回复顶部停靠”状态（仅用于 UI 显示回到底部按钮与用户向下浏览判定，不修改 escapedRef）
	const atReplyStopRef = useRef(false);
	// 用户主动发送/重新提问/编辑重发后、新流式尚未开始前的等待保护标记：
	// 记录发送前已存在的 assistant 回复 ID，防止服务端截断或重载历史时先下发中间快照，误把上一轮旧回复当成新回复触发停靠。
	const pendingPromptRef = useRef(false);
	const pendingPromptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const prePromptReplyIdsRef = useRef<Set<string>>(new Set());
	const latestMessagesRef = useRef(messages);
	latestMessagesRef.current = messages;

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
		pendingPromptRef.current = false;
		prePromptReplyIdsRef.current.clear();
		if (pendingPromptTimerRef.current) {
			clearTimeout(pendingPromptTimerRef.current);
			pendingPromptTimerRef.current = null;
		}
		atReplyStopRef.current = false;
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
				(!force && isTouchingRef.current)
			) {
				return;
			}
			const finalId = finalReplyIdRef.current;
			const isPendingOldReply =
				pendingPromptRef.current && finalId !== null && prePromptReplyIdsRef.current.has(finalId);
			const stopTop =
				!force && !isPendingOldReply && finalId !== userPinnedReplyIdRef.current
					? computeFinalReplyPinTop(el, finalId)
					: null;
			writeProgrammaticScrollTop(el, progUntilRef, stopTop ?? el.scrollHeight, PROGRAMMATIC_SCROLL_GRACE_MS);
			prevStRef.current = el.scrollTop;
			prevScrollHeightRef.current = el.scrollHeight;
			// 超长回复停靠只做纯位置钳制，不修改 escapedRef/stickRef：若后续出现 toolCall 导致 stopTop 回到 null，可自动恢复追底
			const atReplyStop = stopTop !== null;
			atReplyStopRef.current = atReplyStop;
			setStickBottom((prev) => (prev !== !atReplyStop ? !atReplyStop : prev));
		},
		[scrollRef],
	);

	// 区分用户主动回底（强拉到底并豁免当前最终回复）与系统自动滚底（不覆盖豁免标记且尊重最终回复刹车）
	const scrollToBottomInternal = useCallback(
		(userInitiated: boolean) => {
			const el = scrollRef.current;
			if (!el) return;
			clearScrollTimers();
			atReplyStopRef.current = false;
			userUpwardGestureTimeRef.current = 0;
			touchEndUpwardTimeRef.current = 0;
			touchMovedUpwardRef.current = false;
			stickRef.current = true;
			escapedRef.current = false;
			if (userInitiated) userPinnedReplyIdRef.current = finalReplyIdRef.current;
			setStickBottom(true);
			opts.onScrollToBottom?.();
			const runPin = () => pinToBottom(userInitiated);
			runPin();
			requestAnimationFrame(() => requestAnimationFrame(runPin));
			scrollTimersRef.current.push(setTimeout(runPin, 120));
		},
		[pinToBottom, clearScrollTimers, scrollRef],
	);

	const scrollToBottom = useCallback(() => {
		scrollToBottomInternal(true);
	}, [scrollToBottomInternal]);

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
				const innerScroll = isScrollableInnerTarget(e.target);
				if (innerScroll && innerScroll.scrollTop > 0) {
					return;
				}
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				maybePreloadEarlier(true);
			} else if (e.deltaY > 0) {
				userUpwardGestureTimeRef.current = 0;
				const el = scrollRef.current;
				if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					if (atReplyStopRef.current || escapedRef.current) {
						userPinnedReplyIdRef.current = finalReplyIdRef.current;
					}
					atReplyStopRef.current = false;
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
					opts.onScrollToBottom?.();
				} else if (atReplyStopRef.current) {
					// 停靠在长回复开头时用户向下滚看中间内容：交还控制权，避免下次增量又拉回开头
					disengageStick();
				}
			}
		},
		[disengageStick, maybePreloadEarlier, scrollRef],
	);

	const handleTouchStart = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			if (e.touches.length > 0) {
				clearScrollTimers();
				isTouchingRef.current = true;
				touchMovedUpwardRef.current = false;
				touchStartYRef.current = e.touches[0].clientY;
				touchLastYRef.current = e.touches[0].clientY;
				// 对齐 handleWheel：仅当起点内层容器自身可滚动且尚未到顶时交给内层消费
				touchInnerElRef.current = isScrollableInnerTarget(e.target);
			}
		},
		[clearScrollTimers],
	);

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
				if (touchInnerElRef.current && touchInnerElRef.current.scrollTop > 0) return; // 内层未到顶时手指下滑先交给内层回滚
				touchMovedUpwardRef.current = true;
				disengageStick();
				maybePreloadEarlier(true);
			} else {
				touchMovedUpwardRef.current = false;
				userUpwardGestureTimeRef.current = 0;
				touchEndUpwardTimeRef.current = 0;
				const el = scrollRef.current;
				if (el && shouldTouchRepin(el.scrollHeight - el.scrollTop - el.clientHeight)) {
					if (atReplyStopRef.current || escapedRef.current) {
						userPinnedReplyIdRef.current = finalReplyIdRef.current;
					}
					atReplyStopRef.current = false;
					escapedRef.current = false;
					stickRef.current = true;
					setStickBottom(true);
					opts.onScrollToBottom?.();
				} else if (atReplyStopRef.current) {
					disengageStick();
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
			}),
		[disengageStick, suppressAutoPin],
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
				// 用户脱离粘底/停靠后主动向下滚到底（含手机触摸惯性滑到底、滚轮、拖动滚动条），即豁免当前最终回复顶部停靠
				if (dSt > 0 && (escapedRef.current || atReplyStopRef.current || isPointerDownRef.current)) {
					userPinnedReplyIdRef.current = finalReplyIdRef.current;
				}
				atReplyStopRef.current = false;
				stickRef.current = true;
				escapedRef.current = false;
				opts.onScrollToBottom?.();
			} else if (dSt > 0 && atReplyStopRef.current) {
				// 停靠在开头时用户通过滚动条/键盘向下查看中间区域，脱离停靠钳制
				disengageStick();
			}
		}
		// 内容折叠导致 dSh < 0 时浏览器会钳位减小 scrollTop，不视为用户向上翻阅，避免误触发上拉预加载
		const isMovingUp = (dSt < 0 && dSh >= 0) || Date.now() - userUpwardGestureTimeRef.current < 800;
		maybePreloadEarlier(isMovingUp);
		const nextStickUi = stickRef.current && !atReplyStopRef.current;
		setStickBottom((prev) => (prev !== nextStickUi ? nextStickUi : prev));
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
			scrollToBottomInternal(false);
			return;
		}
		if (was && !isStreaming && !escapedRef.current) {
			const snap = () => {
				if (scrollRef.current && !escapedRef.current) {
					stickRef.current = true;
					pinToBottom();
				}
			};
			requestAnimationFrame(() => requestAnimationFrame(snap));
		}
	}, [isStreaming, jumpTarget, urlJumpMessageId, scrollToBottomInternal, pinToBottom, scrollRef]);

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
			pendingPromptRef.current = false;
			prePromptReplyIdsRef.current.clear();
			if (pendingPromptTimerRef.current) {
				clearTimeout(pendingPromptTimerRef.current);
				pendingPromptTimerRef.current = null;
			}
			atReplyStopRef.current = false;
			userPinnedReplyIdRef.current = finalReplyIdRef.current;
			if (!jumpTarget && !urlJumpMessageId) {
				escapedRef.current = false;
				stickRef.current = true;
				setStickBottom(true);
			}
			pendingConvBottomRef.current = !jumpTarget && !urlJumpMessageId && messages.length === 0;
		}
		if (shouldScroll || isOptimisticEcho) {
			scrollToBottomInternal(convChanged);
		}
	}, [
		conversationId,
		sessionFile,
		lastQuestionId,
		jumpTarget,
		urlJumpMessageId,
		messages.length,
		scrollToBottomInternal,
	]);

	useLayoutEffect(() => {
		if (
			pendingConvBottomRef.current &&
			messages.length > 0 &&
			!jumpTarget &&
			!urlJumpMessageId &&
			!escapedRef.current
		) {
			pendingConvBottomRef.current = false;
			scrollToBottomInternal(false);
		}
	}, [messages.length, jumpTarget, urlJumpMessageId, scrollToBottomInternal]);

	const prevUserPromptNonceRef = useRef(userPromptNonce ?? 0);
	useLayoutEffect(() => {
		const nonce = userPromptNonce ?? 0;
		if (nonce > prevUserPromptNonceRef.current) {
			prevUserPromptNonceRef.current = nonce;
			// 用户主动发送（含重新发送/编辑重发）必须强制贴底；仅在 10s 等待期内豁免发送前已存在的旧回复，
			// 新产生的回复（含非流式秒回）到达后可立即正常启用顶部停靠。
			const preIds = new Set<string>();
			for (const m of latestMessagesRef.current) {
				if (m.role === "assistant" && m.id) preIds.add(m.id);
			}
			prePromptReplyIdsRef.current = preIds;
			pendingPromptRef.current = true;
			if (pendingPromptTimerRef.current) clearTimeout(pendingPromptTimerRef.current);
			pendingPromptTimerRef.current = setTimeout(() => {
				pendingPromptRef.current = false;
				prePromptReplyIdsRef.current.clear();
				pendingPromptTimerRef.current = null;
			}, 10_000);
			userPinnedReplyIdRef.current = null;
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
			scrollToBottomInternal(false);
			return;
		}
		const el = scrollRef.current;
		if (el && stickRef.current && !escapedRef.current) {
			pinToBottom();
		}
	}, [queueSig, queueTotal, scrollToBottomInternal, pinToBottom, scrollRef]);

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
				// 视口变高（如移动端软键盘收起/输入框变矮）时，浏览器会自动向下钳位 scrollTop；
				// 必须无条件续期 programmatic 保护窗并同步 prevStRef，避免 onScroll 把钳位负 dSt 误判为需要 reassert/pinToBottom，
				// 进而把已在底部阅读的视图倒车拉回超长回复顶部。
				progUntilRef.current = Math.max(progUntilRef.current, Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS);
				const clamped = Math.min(el.scrollTop, sh - h);
				if (clamped !== el.scrollTop) {
					writeProgrammaticScrollTop(el, progUntilRef, clamped, PROGRAMMATIC_SCROLL_GRACE_MS);
				}
				prevStRef.current = el.scrollTop;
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

	useEffect(
		() => () => {
			clearScrollTimers();
			if (pendingPromptTimerRef.current) {
				clearTimeout(pendingPromptTimerRef.current);
				pendingPromptTimerRef.current = null;
			}
		},
		[clearScrollTimers],
	);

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
