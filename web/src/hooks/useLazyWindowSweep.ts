import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { applyPlan, planWindow, type WinRect } from "../lazy-window";

const LAZY_MOUNT_MARGIN = 1200;
const LAZY_UNMOUNT_MARGIN = 2400;

export interface UseLazyWindowSweepParams {
	scrollRef: RefObject<HTMLDivElement | null>;
	elsRef: RefObject<Map<string, HTMLDivElement>>;
	virtualOnRef: RefObject<boolean>;
	hiddenRef: RefObject<ReadonlySet<string>>;
	alwaysRef: RefObject<ReadonlySet<string>>;
	fpRef: RefObject<ReadonlyMap<string, number>>;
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
	hiddenRef,
	alwaysRef,
	fpRef,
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
			for (const [id, el] of elsRef.current) {
				const b = el.getBoundingClientRect();
				items.push({ id, top: b.top, bottom: b.bottom });
				if (!hiddenRef.current.has(id)) recordMeasured(id, b.bottom - b.top, fpRef.current.get(id));
			}
			const plan = planWindow(items, mountViewport, alwaysRef.current, hiddenRef.current, unmountViewport);
			for (const id of plan.hide) {
				const el = elsRef.current.get(id);
				if (el) recordMeasured(id, el.offsetHeight, fpRef.current.get(id));
			}
			setHidden((prev) => applyPlan(prev, plan));
		},
		[scrollRef, elsRef, virtualOnRef, hiddenRef, alwaysRef, fpRef, setHidden, recordMeasured, liveMessagesLength],
	);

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
