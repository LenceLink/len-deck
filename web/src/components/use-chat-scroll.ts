import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type React from "react";
import { isEchoMessageId } from "../optimistic-queue";
import { KBD_DISMISS_HOLD_EVENT } from "../hooks/useAppHostBridges";
import {
	classifyQuestionAddedScroll,
	classifyScroll,
	shouldEscapeOnScroll,
	shouldPinOnDomMutation,
	shouldScrollToBottomOnStreamChange,
	classifyTouchStepAxis,
	shouldRenewTouchUpwardIntent,
	shouldTouchRepin,
} from "./scroll-classify";
import { writeProgrammaticScrollTop } from "./scroll-viewport-controller";
import {
	canFsmAutoPin,
	canFsmTriggerPreload,
	createChatScrollFsmState,
	isFsmAtReplyStop,
	isFsmAutoFollowing,
	isFsmEscaped,
	isFsmStickBottomUi,
	isReplyExemptFromStop,
	reduceChatScrollFsm,
	shouldPinOnLayoutGrowth,
	shouldPinOnViewportShrink,
	type ChatScrollFsmEvent,
	type ChatScrollFsmState,
	type ChatScrollMode,
} from "./chat-scroll-fsm";
import {
	AUTO_LOAD_EARLIER_SETTLE_MS,
	AUTO_LOAD_EARLIER_TOP_PX,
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
		userPromptNonce,
		preview = false,
		onUserScroll,
	} = opts;

	const internalScrollRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = opts.scrollRef ?? internalScrollRef;
	const { contentRef } = opts;
	const railRef = useRef<HTMLDivElement | null>(null);
	const internalFsmRef = useRef<ChatScrollFsmState>(createChatScrollFsmState(null, Boolean(isStreaming)));
	const fsmRef = opts.fsmRef ?? internalFsmRef;
	const stickListenersRef = useRef(new Set<() => void>());
	const lastNotifiedStickRef = useRef<boolean>(isFsmStickBottomUi(fsmRef.current));
	const subscribeStick = useCallback((listener: () => void) => {
		stickListenersRef.current.add(listener);
		return () => {
			stickListenersRef.current.delete(listener);
		};
	}, []);
	const getStickSnapshot = useCallback(() => isFsmStickBottomUi(fsmRef.current), [fsmRef]);
	// 仅在 stickBottom UI 投影实际变化时通知外部订阅者
	const syncStickUi = useCallback(() => {
		const nextStickUi = isFsmStickBottomUi(fsmRef.current);
		if (nextStickUi === lastNotifiedStickRef.current) return;
		lastNotifiedStickRef.current = nextStickUi;
		for (const listener of stickListenersRef.current) listener();
	}, [fsmRef]);
	const stickBottom = useSyncExternalStore(subscribeStick, getStickSnapshot, getStickSnapshot);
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
	const touchStartXRef = useRef(0);
	const touchLastXRef = useRef(0);
	const touchHorizontalLockedRef = useRef(false); // 本手势已锁为横向（如左/右滑开抽屉），忽略纵向判向
	const touchInnerElRef = useRef<HTMLElement | null>(null); // 起点命中的可滚动内层容器：仅当内层 scrollTop > 0 时不脱离外层吸底
	// 工作小窗挂起外层跟随时的快照（原跟随模式 + 脱离时 scrollTop）：仅用于回收由工作小窗触发的脱离，
	// 避免误拉回用户在外层主动上翻的自由浏览态；脱离前模式用于恢复 pinned-reply-top
	const workSuspendRef = useRef<{ mode: ChatScrollMode; scrollTop: number } | null>(null);
	const rawFinalReplyId = findFinalReplyMessageId(messages);
	const rawFinalReplyIdRef = useRef<string | null>(rawFinalReplyId);
	rawFinalReplyIdRef.current = rawFinalReplyId;
	const stableKeyMapRef = useRef<ReadonlyMap<string, string> | undefined>(opts.stableKeyMap);
	stableKeyMapRef.current = opts.stableKeyMap;
	const resolveReplyKey = (id: string | null): string | null => (id ? (stableKeyMapRef.current?.get(id) ?? id) : null);
	// 稳定回复身份键：流式消息落盘换 ID（stream-xxx -> 持久 ID）时保持与豁免记录一致
	const finalReplyKeyRef = useRef<string | null>(resolveReplyKey(rawFinalReplyId));
	finalReplyKeyRef.current = resolveReplyKey(rawFinalReplyId);
	const isStreamingRef = useRef<boolean>(Boolean(isStreaming));
	isStreamingRef.current = Boolean(isStreaming);
	// 流式未结束时，仅当最终回复已超出一屏（computeFinalReplyPinTop !== null）才允许用户主动豁免停靠；
	// 未满一屏时滑到底/点回底不提前豁免，待后续长满一屏时仍可停靠在回复开头。
	const canExemptCurrentReply = useCallback((el: HTMLElement | null): boolean => {
		if (!isStreamingRef.current) return true;
		const domFinalId = rawFinalReplyIdRef.current;
		if (!el || !domFinalId) return false;
		return computeFinalReplyPinTop(el, domFinalId) !== null;
	}, []);
	// 统一互斥 5 态滚动状态机（优先复用外部传入的 fsmRef，与 usePrependAnchor / MessageList 共享单源）
	// （fsmRef 初始化已提前至 stickBottom 订阅处）
	// 读取状态机前同步外部旁路对 escapedRef 的直接写入（如 jumpToMessageElement）
	const readFsm = useCallback((): ChatScrollFsmState => {
		if (escapedRef.current && !isFsmEscaped(fsmRef.current)) {
			fsmRef.current = reduceChatScrollFsm(fsmRef.current, { type: "USER_ESCAPE" });
			stickRef.current = false;
			syncStickUi();
		}
		return fsmRef.current;
	}, [escapedRef, fsmRef, stickRef, syncStickUi]);
	// 唯一状态迁移出口：同步投影到外部兼容 ref（stickRef / escapedRef）与 UI stickBottom
	const dispatchFsm = useCallback(
		(event: ChatScrollFsmEvent): ChatScrollFsmState => {
			const cur = readFsm();
			const next = reduceChatScrollFsm(cur, event);
			fsmRef.current = next;
			stickRef.current = isFsmAutoFollowing(next);
			escapedRef.current = isFsmEscaped(next);
			syncStickUi();
			return next;
		},
		[readFsm, fsmRef, escapedRef, stickRef, syncStickUi],
	);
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
		workSuspendRef.current = null;
		dispatchFsm({ type: "USER_ESCAPE" });
	}, [clearScrollTimers, dispatchFsm]);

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
		// 用户主动脱离（滚轮/触摸上滑/键盘/中键）或其它脱离一律作废工作小窗挂起快照，避免事后误拉回
		workSuspendRef.current = null;
		userUpwardGestureTimeRef.current = Date.now();
		progUntilRef.current = 0;
		dispatchFsm({ type: "USER_ESCAPE" });
	}, [clearScrollTimers, dispatchFsm, progUntilRef]);

	const pinToBottom = useCallback(
		(force = false) => {
			const el = scrollRef.current;
			if (!el) return;
			const fsm = readFsm();
			if (
				(!force && !canFsmAutoPin(fsm)) ||
				!isFsmAutoFollowing(fsm) ||
				Date.now() - userUpwardGestureTimeRef.current < 500 ||
				(!force && isTouchingRef.current)
			) {
				return;
			}
			const domFinalId = rawFinalReplyIdRef.current;
			const finalKey = finalReplyKeyRef.current;
			const isPendingOldReply =
				pendingPromptRef.current &&
				((domFinalId !== null && prePromptReplyIdsRef.current.has(domFinalId)) ||
					(finalKey !== null && prePromptReplyIdsRef.current.has(finalKey)));
			const stopTop =
				!force && !isPendingOldReply && !isReplyExemptFromStop(fsm, finalKey)
					? computeFinalReplyPinTop(el, domFinalId)
					: null;
			const targetTop = stopTop ?? Math.max(0, el.scrollHeight - el.clientHeight);
			if (Math.abs(el.scrollTop - targetTop) >= 1) {
				writeProgrammaticScrollTop(el, progUntilRef, stopTop ?? el.scrollHeight, PROGRAMMATIC_SCROLL_GRACE_MS);
			}
			prevStRef.current = el.scrollTop;
			prevScrollHeightRef.current = el.scrollHeight;
			// 超长回复停靠只做纯位置钳制（切入 pinned-reply-top），若后续出现 toolCall 导致 stopTop 回到 null，自动回 stick-bottom
			dispatchFsm({ type: "PIN_SETTLED", atReplyStop: stopTop !== null });
		},
		[scrollRef, readFsm, dispatchFsm, progUntilRef],
	);

	/**
	 * 工作小窗翻看/触摸会挂起外层自动贴底（如流式正文吐字、防穿透锁场景），
	 * 脱离前记录快照供小窗回底后按原模式恢复；外层本就处于自由浏览时不接管。
	 */
	const suspendStickForWork = useCallback(() => {
		const el = scrollRef.current;
		const cur = readFsm();
		// 首次挂起（仍处于自动跟随）记录脱离前模式与 scrollTop；多小窗/重复通知已脱离时保留既有快照
		const snapshot =
			el && isFsmAutoFollowing(cur) ? { mode: cur.mode, scrollTop: el.scrollTop } : workSuspendRef.current;
		disengageStick();
		workSuspendRef.current = snapshot;
	}, [disengageStick, readFsm, scrollRef]);

	/**
	 * 工作小窗回到底部后按快照恢复外层跟随：
	 * - 无快照（外层用户主动自由浏览）直接返回，不拉回、不清外层上翻保护窗；
	 * - 挂起期间外层 scrollTop 被改动（用户滚动过外层）则丢弃快照，不抢控制权；
	 * - scrollTop 未变但流式正文增高 ≥36px 时仍按原模式恢复并立即对齐（修复触摸锁期间外层增高后浮标常驻）；
	 * - 原模式为 pinned-reply-top 时由 pinToBottom 重新计算停靠点并 PIN_SETTLED 切回。
	 */
	const resumeStickAfterWork = useCallback(() => {
		const el = scrollRef.current;
		const snapshot = workSuspendRef.current;
		if (!el || !snapshot) return;
		const cur = readFsm();
		if (isFsmAutoFollowing(cur)) {
			workSuspendRef.current = null;
			return;
		}
		if (cur.mode !== "user-free") {
			workSuspendRef.current = null;
			return;
		}
		if (Math.abs(el.scrollTop - snapshot.scrollTop) > 2) {
			// 外层位置已被用户改动（主动上翻/跳转等）：作废快照，不把用户拉回底部
			workSuspendRef.current = null;
			return;
		}
		workSuspendRef.current = null;
		// 仅确认是工作小窗挂起时清除上翻保护窗并恢复原跟随模式
		userUpwardGestureTimeRef.current = 0;
		touchEndUpwardTimeRef.current = 0;
		touchMovedUpwardRef.current = false;
		dispatchFsm({
			type: "USER_REACH_BOTTOM",
			finalReplyId: finalReplyKeyRef.current,
			explicitDownward: false,
			canExempt: false,
		});
		// 按原模式立即对齐：超长回复停靠由 pinToBottom 重新计算并 PIN_SETTLED 回 pinned-reply-top
		pinToBottom();
	}, [scrollRef, readFsm, dispatchFsm, pinToBottom]);

	// 区分用户主动回底（强拉到底并按条件豁免当前最终回复）与系统自动滚底（不覆盖豁免标记且尊重最终回复刹车）
	const scrollToBottomInternal = useCallback(
		(userInitiated: boolean) => {
			const el = scrollRef.current;
			if (!el) return;
			clearScrollTimers();
			workSuspendRef.current = null;
			userUpwardGestureTimeRef.current = 0;
			touchEndUpwardTimeRef.current = 0;
			touchMovedUpwardRef.current = false;
			const allowExempt = userInitiated && canExemptCurrentReply(el);
			dispatchFsm({
				type: "SCROLL_TO_BOTTOM",
				userInitiated,
				finalReplyId: finalReplyKeyRef.current,
				canExempt: allowExempt,
			});
			const runPin = () => pinToBottom(allowExempt);
			runPin();
			requestAnimationFrame(() => requestAnimationFrame(runPin));
			scrollTimersRef.current.push(setTimeout(runPin, 120));
		},
		[pinToBottom, clearScrollTimers, scrollRef, dispatchFsm, canExemptCurrentReply],
	);

	const scrollToBottom = useCallback(() => {
		scrollToBottomInternal(true);
	}, [scrollToBottomInternal]);

	const hasEarlierRef = useRef(hasEarlier);
	hasEarlierRef.current = hasEarlier;
	const loadEarlierRef = useRef(loadEarlier);
	loadEarlierRef.current = loadEarlier;
	const autoLoadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastInputWasTouchRef = useRef(false);
	const clearAutoLoadTimer = useCallback(() => {
		if (autoLoadTimerRef.current) {
			clearTimeout(autoLoadTimerRef.current);
			autoLoadTimerRef.current = null;
		}
	}, []);
	/** 距顶 <= 600px 且未触摸时自动加载更早消息：桌面端 0ms 立即触发，触屏端停稳 50ms 后触发 */
	const scheduleAutoLoadEarlier = useCallback(() => {
		clearAutoLoadTimer();
		const el = scrollRef.current;
		if (!el || !hasEarlierRef.current || isTouchingRef.current) return;
		if (el.scrollTop > AUTO_LOAD_EARLIER_TOP_PX) return;
		if (!lastInputWasTouchRef.current) {
			loadEarlierRef.current();
			return;
		}
		autoLoadTimerRef.current = setTimeout(() => {
			autoLoadTimerRef.current = null;
			const cur = scrollRef.current;
			if (!cur || isTouchingRef.current || !hasEarlierRef.current) return;
			if (cur.scrollTop <= AUTO_LOAD_EARLIER_TOP_PX) loadEarlierRef.current();
		}, AUTO_LOAD_EARLIER_SETTLE_MS);
	}, [clearAutoLoadTimer, scrollRef]);

	useEffect(() => {
		if (!hasEarlier) clearAutoLoadTimer();
		return clearAutoLoadTimer;
	}, [hasEarlier, conversationId, sessionFile, preview, clearAutoLoadTimer]);

	const handleWheel = useCallback(
		(e: React.WheelEvent<HTMLDivElement>) => {
			lastInputWasTouchRef.current = false;
			clearAutoLoadTimer();
			if (e.deltaY < 0) {
				const innerScroll = isScrollableInnerTarget(e.target);
				if (innerScroll && innerScroll.scrollTop > 0) return;
				onUserScroll?.();
				userUpwardGestureTimeRef.current = Date.now();
				disengageStick();
				// 已在顶部继续向上滚轮时（可能不触发 scroll 事件），同样触发距顶自动加载
				scheduleAutoLoadEarlier();
			} else if (e.deltaY > 0) {
				const innerScroll = isScrollableInnerTarget(e.target);
				if (innerScroll && innerScroll.scrollTop + innerScroll.clientHeight < innerScroll.scrollHeight - 1) return;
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
					disengageStick();
				}
			}
		},
		[
			clearAutoLoadTimer,
			disengageStick,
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
			lastUserScrollAtRef.current = Date.now();
			const el = scrollRef.current;
			if (direction === "up") {
				if (touchInnerElRef.current && touchInnerElRef.current.scrollTop > 0) return;
				onUserScroll?.();
				touchMovedUpwardRef.current = true;
				disengageStick();
			} else {
				if (
					touchInnerElRef.current &&
					touchInnerElRef.current.scrollTop + touchInnerElRef.current.clientHeight <
						touchInnerElRef.current.scrollHeight - 1
				) {
					return;
				}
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
					disengageStick();
				}
			}
		},
		[clearAutoLoadTimer, disengageStick, scrollRef, dispatchFsm, readFsm, canExemptCurrentReply, onUserScroll],
	);

	const handleTouchEnd = useCallback(() => {
		isTouchingRef.current = false;
		touchHorizontalLockedRef.current = false;
		scheduleAutoLoadEarlier();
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
					if (isFsmAtReplyStop(readFsm())) disengageStick();
				},
			}),
		[disengageStick, suppressAutoPin, readFsm],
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
				// 停靠在开头时用户通过滚动条/键盘向下查看中间区域，脱离停靠钳制
				disengageStick();
			}
		}
		// 距顶 <= 600px 自动加载：排除程序化写入与内容折叠缩高钳位（dSt < 0 && dSh < 0），且仅 user-free 态允许
		if (!programmatic && !(dSt < 0 && dSh < 0) && canFsmTriggerPreload(readFsm())) scheduleAutoLoadEarlier();
		scheduleActiveFromScroll();
	}, [
		scheduleActiveFromScroll,
		pinToBottom,
		disengageStick,
		scrollRef,
		readFsm,
		dispatchFsm,
		canExemptCurrentReply,
		onUserScroll,
		scheduleAutoLoadEarlier,
	]);

	const wasStreamingRef = useRef(!!isStreaming);
	useLayoutEffect(() => {
		const was = wasStreamingRef.current;
		wasStreamingRef.current = !!isStreaming;
		const fsm = readFsm();
		if (
			shouldScrollToBottomOnStreamChange({
				wasStreaming: was,
				isStreaming: !!isStreaming,
				escaped: isFsmEscaped(fsm),
				hasJumpTarget: Boolean(jumpTarget || urlJumpMessageId),
			})
		) {
			if (fsm.mode === "switching") {
				dispatchFsm({ type: "SWITCH_SETTLED", jumpToMessage: false });
			}
			scrollToBottomInternal(false);
			return;
		}
		if (was && !isStreaming && isFsmAutoFollowing(fsm)) {
			// 在浏览器首帧绘制前同步对齐，避免流式结束瞬间上方工作块收起或底部元素变化导致先闪 2 帧再拉回
			if (scrollRef.current && isFsmAutoFollowing(readFsm())) {
				dispatchFsm({ type: "STREAM_END_SNAP" });
				pinToBottom();
			}
		}
	}, [isStreaming, jumpTarget, urlJumpMessageId, scrollToBottomInternal, pinToBottom, scrollRef, readFsm, dispatchFsm]);

	const lastQuestionId = questions.length > 0 ? questions[questions.length - 1].id : null;
	const prevConvKeyRef = useRef(`${conversationId ?? ""}:${sessionFile ?? ""}:${preview ? "1" : "0"}`);
	const prevLastQuestionIdRef = useRef<string | null>(lastQuestionId);
	const pendingConvBottomRef = useRef(!jumpTarget && !urlJumpMessageId);
	useLayoutEffect(() => {
		const convKey = `${conversationId ?? ""}:${sessionFile ?? ""}:${preview ? "1" : "0"}`;
		const convChanged = convKey !== prevConvKeyRef.current;
		const el = scrollRef.current;
		const nearBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 36 : true;
		const isNewOptimisticEcho = Boolean(
			!jumpTarget &&
			!urlJumpMessageId &&
			lastQuestionId &&
			lastQuestionId !== prevLastQuestionIdRef.current &&
			isEchoMessageId(lastQuestionId),
		);
		const { shouldScroll } = classifyQuestionAddedScroll({
			convChanged,
			lastQuestionId,
			prevLastQuestionId: prevLastQuestionIdRef.current,
			escaped: isFsmEscaped(readFsm()),
			nearBottom,
			hasJumpTarget: Boolean(jumpTarget || urlJumpMessageId),
		});
		prevConvKeyRef.current = convKey;
		prevLastQuestionIdRef.current = lastQuestionId;
		if (convChanged) {
			pendingPromptRef.current = false;
			prePromptReplyIdsRef.current.clear();
			workSuspendRef.current = null;
			if (pendingPromptTimerRef.current) {
				clearTimeout(pendingPromptTimerRef.current);
				pendingPromptTimerRef.current = null;
			}
			const hasJump = Boolean(jumpTarget || urlJumpMessageId);
			dispatchFsm({
				type: "CONV_CHANGE",
				convKey,
				awaitingInitialMessages: !hasJump && messages.length === 0,
				hasJumpTarget: hasJump,
				finalReplyId: finalReplyKeyRef.current,
				isStreaming: isStreamingRef.current,
			});
			pendingConvBottomRef.current = !hasJump && messages.length === 0;
		}
		if (shouldScroll || isNewOptimisticEcho) {
			if (readFsm().mode === "switching") {
				dispatchFsm({ type: "SWITCH_SETTLED", jumpToMessage: false });
			}
			scrollToBottomInternal(convChanged && !isStreamingRef.current);
		}
	}, [
		conversationId,
		sessionFile,
		preview,
		lastQuestionId,
		jumpTarget,
		urlJumpMessageId,
		messages.length,
		scrollToBottomInternal,
		readFsm,
		dispatchFsm,
	]);

	useLayoutEffect(() => {
		const fsm = readFsm();
		if (
			pendingConvBottomRef.current &&
			messages.length > 0 &&
			!jumpTarget &&
			!urlJumpMessageId &&
			(fsm.mode === "switching" || isFsmAutoFollowing(fsm))
		) {
			pendingConvBottomRef.current = false;
			if (fsm.mode === "switching") {
				dispatchFsm({ type: "SWITCH_SETTLED", jumpToMessage: false });
			}
			// 与同步切换保持一致：非流式历史会话异步补齐首屏时豁免末尾旧回复，直接滚到最底
			scrollToBottomInternal(!isStreamingRef.current);
		} else if (fsm.mode === "switching" && (jumpTarget || urlJumpMessageId)) {
			pendingConvBottomRef.current = false;
			dispatchFsm({ type: "SWITCH_SETTLED", jumpToMessage: true });
		}
	}, [messages.length, jumpTarget, urlJumpMessageId, scrollToBottomInternal, readFsm, dispatchFsm]);

	const prevUserPromptNonceRef = useRef(userPromptNonce ?? 0);
	useLayoutEffect(() => {
		const nonce = userPromptNonce ?? 0;
		if (nonce > prevUserPromptNonceRef.current) {
			prevUserPromptNonceRef.current = nonce;
			// 用户主动发送（含重新发送/编辑重发）必须强制贴底；仅在 10s 等待期内豁免发送前已存在的旧回复，
			// 新产生的回复（含非流式秒回）到达后可立即正常启用顶部停靠。
			const preIds = new Set<string>();
			for (const m of latestMessagesRef.current) {
				if (m.role === "assistant" && m.id) {
					preIds.add(m.id);
					const stableKey = stableKeyMapRef.current?.get(m.id);
					if (stableKey) preIds.add(stableKey);
				}
			}
			prePromptReplyIdsRef.current = preIds;
			pendingPromptRef.current = true;
			// 用户已在当前空会话主动发送消息，取消切会话异步补齐首屏的旧豁免标记，避免首条非流式秒回被误豁免
			pendingConvBottomRef.current = false;
			if (readFsm().mode === "switching") {
				dispatchFsm({ type: "SWITCH_SETTLED", jumpToMessage: false });
			}
			if (pendingPromptTimerRef.current) clearTimeout(pendingPromptTimerRef.current);
			pendingPromptTimerRef.current = setTimeout(() => {
				pendingPromptRef.current = false;
				prePromptReplyIdsRef.current.clear();
				pendingPromptTimerRef.current = null;
			}, 10_000);
			scrollToBottom();
		}
	}, [userPromptNonce, scrollToBottom, readFsm, dispatchFsm]);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		if (shouldPinOnLayoutGrowth(readFsm())) {
			pinToBottom();
		}
	}, [messages, isStreaming, liveOutputs, toolStatuses, pinToBottom, scrollRef, readFsm]);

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
		if (el && shouldPinOnLayoutGrowth(readFsm())) {
			pinToBottom();
		}
	}, [queueSig, queueTotal, scrollToBottomInternal, pinToBottom, scrollRef, readFsm]);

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
			// 视口变矮前距底距离：用变化前的视口高度与 scrollHeight 计算
			const distBefore = prevScrollH - prevH - el.scrollTop;
			prevH = h;
			prevScrollH = sh;
			if (grew > 0) {
				// 视口变高（如移动端软键盘收起/输入框变矮）时，状态机显式 no-op，
				// 并无条件续期 programmatic 保护窗且同步 prevStRef，避免 onScroll 把浏览器钳位负 dSt 误判为需要 pinToBottom。
				dispatchFsm({ type: "VIEWPORT_GROW" });
				progUntilRef.current = Math.max(progUntilRef.current, Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS);
				const clamped = Math.min(el.scrollTop, sh - h);
				if (clamped !== el.scrollTop) {
					writeProgrammaticScrollTop(el, progUntilRef, clamped, PROGRAMMATIC_SCROLL_GRACE_MS);
				}
				prevStRef.current = el.scrollTop;
			} else if (grew < 0) {
				// 视口变矮（如移动端软键盘弹起）：仅吸底或变化前距底 <=60px 时才同步贴底，
				// 非底部阅读（含 pinned-reply-top）保持 scrollTop 不动，避免上方消息区被顶走。
				if (shouldPinOnViewportShrink(readFsm(), distBefore)) pinToBottom();
			} else if (scrollGrew > 0 && shouldPinOnLayoutGrowth(readFsm())) {
				// padding-block-end 增大（如目标按钮出现）撑大 scrollHeight 时，粘底态立即同步贴底
				pinToBottom();
			}
		});
		ro.observe(el);
		const onKbdDismissHold = () => {
			// 仅吸底态补回因“视口先拉高、随后被 --kbd-dismiss-pad 压回”而被浏览器钳位丢失的 scrollTop；
			// 非底部浏览态（escaped / pinned-reply-top）保持当前位置不动。
			if (isFsmStickBottomUi(readFsm())) {
				pinToBottom();
			}
		};
		window.addEventListener(KBD_DISMISS_HOLD_EVENT, onKbdDismissHold);
		return () => {
			window.removeEventListener(KBD_DISMISS_HOLD_EVENT, onKbdDismissHold);
			ro.disconnect();
		};
	}, [pinToBottom, scrollRef, readFsm, dispatchFsm, progUntilRef]);

	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		let queued = false;
		const pinIfAllowed = () => {
			const el2 = scrollRef.current;
			if (!el2) return;
			const fsm = readFsm();
			if (
				shouldPinOnDomMutation({
					now: Date.now(),
					holdUntil: holdPinUntilRef.current,
					stuck: isFsmAutoFollowing(fsm),
					escaped: isFsmEscaped(fsm),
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
	}, [pinToBottom, scrollRef, contentRef, readFsm]);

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
				workSuspendRef.current = null;
				if (el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
					dispatchFsm({
						type: "USER_REACH_BOTTOM",
						finalReplyId: finalReplyKeyRef.current,
						explicitDownward: true,
						canExempt: canExemptCurrentReply(el),
					});
				} else if (isFsmAtReplyStop(readFsm())) {
					disengageStick();
				}
			}
			el.scrollTop += e.deltaY;
		};
		rail.addEventListener("wheel", onWheel, { passive: false });
		return () => rail.removeEventListener("wheel", onWheel);
	}, [disengageStick, scrollRef, dispatchFsm, readFsm, canExemptCurrentReply]);

	const isRecentUserScroll = useCallback((ms = 400) => Date.now() - lastUserScrollAtRef.current < ms, []);

	useEffect(
		() => () => {
			clearScrollTimers();
			clearAutoLoadTimer();
			if (pendingPromptTimerRef.current) {
				clearTimeout(pendingPromptTimerRef.current);
				pendingPromptTimerRef.current = null;
			}
		},
		[clearScrollTimers, clearAutoLoadTimer],
	);

	return {
		scrollRef,
		railRef,
		stickBottom,
		escapedRef,
		stickRef,
		dispatchFsm,
		scrollToBottom,
		pinToBottom,
		disengageStick,
		suspendStickForWork,
		resumeStickAfterWork,
		pauseForSelection,
		suppressAutoPin,
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handleTouchEnd,
		handlePointerDown,
		onScroll,
		isRecentUserScroll,
		isTouchingRef,
	};
}
