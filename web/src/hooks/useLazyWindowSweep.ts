import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";
import { applyPlan, planWindow, type WinRect } from "../lazy-window";
import { getElementVisualRect, writeProgrammaticScrollTop } from "../components/scroll-viewport-controller";
import { PROGRAMMATIC_SCROLL_GRACE_MS } from "../components/use-chat-scroll";

const LAZY_MOUNT_MARGIN = 1200;
const LAZY_UNMOUNT_MARGIN = 2400;

export interface UseLazyWindowSweepParams {
	scrollRef: RefObject<HTMLDivElement | null>;
	elsRef: RefObject<Map<string, HTMLDivElement>>;
	virtualOnRef: RefObject<boolean>;
	hidden: ReadonlySet<string>;
	hiddenRef: RefObject<ReadonlySet<string>>;
	alwaysRef: RefObject<ReadonlySet<string>>;
	fpRef: RefObject<ReadonlyMap<string, number>>;
	stickRef?: RefObject<boolean>;
	anchorLockRef?: RefObject<boolean>;
	/** 与 useChatScroll 共享的程序化滚动宽限 ref；写入 scrollTop 前推进它，避免被误判为用户主动滚动 */
	progUntilRef?: RefObject<number>;
	setHidden: Dispatch<SetStateAction<Set<string>>>;
	recordMeasured: (id: string, h: number, fp?: number) => void;
	liveMessagesLength: number;
	visibleMessagesLength: number;
	conversationId: string | null | undefined;
	sessionFile: string | null | undefined;
	quietActive: boolean;
	searchOpen: boolean;
	cancelSettle: () => void;
}

/**
 * 协调消息列表虚拟窗口（LazyMount / LazyToolCluster）的视口挂载与卸载：
 * 1. 容器宽高为 0 时跳过判定，避免隐藏/未布局阶段误判视口；
 * 2. 切会话、窗口条数变化或切换安静模式后首帧立即 force sweep，消除顶部空白占位；
 * 3. 监听 window resize、容器 ResizeObserver 与页面 visibilitychange，确保恢复可见或键盘收起后同步挂载。
 */
export function useLazyWindowSweep({
	scrollRef,
	elsRef,
	virtualOnRef,
	hidden,
	hiddenRef,
	alwaysRef,
	fpRef,
	stickRef,
	anchorLockRef,
	progUntilRef,
	setHidden,
	recordMeasured,
	liveMessagesLength,
	visibleMessagesLength,
	conversationId,
	sessionFile,
	quietActive,
	searchOpen,
	cancelSettle,
}: UseLazyWindowSweepParams) {
	const sweepRafRef = useRef(0);
	const lastSweepStRef = useRef(0);
	const lastSweepCountRef = useRef(0);
	const sweepIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const sweepAnchorRef = useRef<{ id: string; top: number } | null>(null);

	const sweep = useCallback(
		(force = false) => {
			const root = scrollRef.current;
			if (!root) return;
			if (!virtualOnRef.current) {
				setHidden((prev) => (prev.size ? new Set<string>() : prev));
				return;
			}

			const rootRect = root.getBoundingClientRect();
			if (rootRect.width === 0 || rootRect.height === 0) return;

			if (!force) {
				const dSt = Math.abs(root.scrollTop - lastSweepStRef.current);
				if (dSt < 200 && liveMessagesLength === lastSweepCountRef.current) {
					return;
				}
			}
			lastSweepStRef.current = root.scrollTop;
			lastSweepCountRef.current = liveMessagesLength;

			const mountViewport = {
				top: rootRect.top - LAZY_MOUNT_MARGIN,
				bottom: rootRect.bottom + LAZY_MOUNT_MARGIN,
			};
			const unmountViewport = {
				top: rootRect.top - LAZY_UNMOUNT_MARGIN,
				bottom: rootRect.bottom + LAZY_UNMOUNT_MARGIN,
			};
			const items: WinRect[] = [];
			const itemHeights = new Map<string, number>();
			for (const [id, el] of elsRef.current) {
				const b = getElementVisualRect(el);
				items.push({ id, top: b.top, bottom: b.bottom });
				itemHeights.set(id, b.height);
				if (!hiddenRef.current.has(id) && b.height > 0) recordMeasured(id, b.height, fpRef.current.get(id));
			}
			const plan = planWindow(items, mountViewport, alwaysRef.current, hiddenRef.current, unmountViewport);
			for (const id of plan.hide) {
				const el = elsRef.current.get(id);
				const h = itemHeights.get(id) ?? el?.offsetHeight ?? 0;
				if (h > 0) recordMeasured(id, h, fpRef.current.get(id));
			}
			// 非贴底且非翻页锁定期时，由于 .messages 默认 overflow-anchor: none，
			// 上方占位展开/收起需在同帧 useLayoutEffect 按视口内首条消息补偿 scrollTop，防止上滑跳顶
			if (
				(plan.show.length > 0 || plan.hide.length > 0) &&
				root.scrollTop > 2 &&
				!stickRef?.current &&
				!anchorLockRef?.current
			) {
				const hideSet = new Set(plan.hide);
				let bestMounted: { id: string; top: number } | null = null;
				let bestFallback: { id: string; top: number } | null = null;
				for (const it of items) {
					if (hideSet.has(it.id)) continue;
					if (it.bottom <= rootRect.top + 2) continue;
					const topOffset = it.top - rootRect.top;
					if (!hiddenRef.current.has(it.id)) {
						if (!bestMounted || it.top < bestMounted.top) {
							bestMounted = { id: it.id, top: topOffset };
						}
					} else if (!bestFallback || it.top < bestFallback.top) {
						bestFallback = { id: it.id, top: topOffset };
					}
				}
				sweepAnchorRef.current = bestMounted ?? bestFallback;
			}
			setHidden((prev) => applyPlan(prev, plan));
		},
		[
			scrollRef,
			elsRef,
			virtualOnRef,
			hiddenRef,
			alwaysRef,
			fpRef,
			stickRef,
			anchorLockRef,
			setHidden,
			recordMeasured,
			liveMessagesLength,
		],
	);

	useLayoutEffect(() => {
		const anchor = sweepAnchorRef.current;
		sweepAnchorRef.current = null;
		const root = scrollRef.current;
		if (!root || anchorLockRef?.current) return;
		// 贴底态下若 sweep 增删了上方挂载项，同帧同步贴底，避免等下一帧 ResizeObserver 再拉回造成文字跳动
		if (stickRef?.current) {
			writeProgrammaticScrollTop(root, progUntilRef, root.scrollHeight, PROGRAMMATIC_SCROLL_GRACE_MS);
			return;
		}
		if (!anchor) return;
		const node = elsRef.current.get(anchor.id);
		if (!node || !node.isConnected) return;
		const nodeRect = getElementVisualRect(node);
		if (nodeRect.height <= 0) return;
		const drift = nodeRect.top - root.getBoundingClientRect().top - anchor.top;
		if (Math.abs(drift) >= 1) {
			writeProgrammaticScrollTop(root, progUntilRef, { delta: drift }, PROGRAMMATIC_SCROLL_GRACE_MS);
		}
	}, [hidden, scrollRef, elsRef, stickRef, anchorLockRef, progUntilRef]);

	const scheduleSweep = useCallback(() => {
		if (sweepIdleTimerRef.current) {
			clearTimeout(sweepIdleTimerRef.current);
		}
		sweepIdleTimerRef.current = setTimeout(() => {
			sweepIdleTimerRef.current = null;
			sweep(true);
		}, 120);

		if (sweepRafRef.current) return;
		sweepRafRef.current = requestAnimationFrame(() => {
			sweepRafRef.current = 0;
			sweep(false);
		});
	}, [sweep]);

	useEffect(() => {
		const rafId = requestAnimationFrame(() => sweep(true));
		scheduleSweep();
		return () => cancelAnimationFrame(rafId);
	}, [sweep, scheduleSweep, conversationId, sessionFile, liveMessagesLength, visibleMessagesLength, quietActive]);

	const prevSearchRef = useRef(searchOpen);
	useLayoutEffect(() => {
		if (prevSearchRef.current && !searchOpen) sweep(true);
		prevSearchRef.current = searchOpen;
	}, [searchOpen, sweep]);

	useEffect(() => {
		const onVisible = () => {
			if (!document.hidden) scheduleSweep();
		};
		window.addEventListener("resize", scheduleSweep);
		document.addEventListener("visibilitychange", onVisible);
		const el = scrollRef.current;
		const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => scheduleSweep()) : null;
		if (el && ro) ro.observe(el);
		return () => {
			window.removeEventListener("resize", scheduleSweep);
			document.removeEventListener("visibilitychange", onVisible);
			ro?.disconnect();
		};
	}, [scheduleSweep, scrollRef]);

	useEffect(
		() => () => {
			cancelAnimationFrame(sweepRafRef.current);
			cancelSettle();
			if (sweepIdleTimerRef.current) clearTimeout(sweepIdleTimerRef.current);
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[],
	);

	return { sweep, scheduleSweep };
}
