import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import type { QuietItem } from "../quiet-fold";
import {
	buildVirtualLayout,
	computeVirtualWindow,
	DEFAULT_OVERSCAN_PX,
	DEFAULT_TAIL_PIN_COUNT,
	estimateVirtualItemHeight,
	findItemIndexByMessageId,
	VIRTUALIZE_MIN_ITEMS,
	type VirtualWindowPlan,
} from "../components/message-virtualizer";
import { getElementVisualRect } from "../components/scroll-viewport-controller";

export interface UseMessageVirtualWindowOptions {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	items: readonly QuietItem[];
	itemKeys: readonly string[];
	/** 是否允许启用虚拟化（搜索/导出长图/预览态传 false，强制全量挂载）。 */
	enabled: boolean;
	convResetKey: string;
	mergeWorkCluster: boolean;
	quietExpanded: ReadonlySet<string>;
	quietStyle: string;
	/** 是否在首帧/切会话尚未收到真实滚动位置前默认对齐底部窗口（避免长会话进入时首帧渲染顶部再贴底空白）。 */
	initialAlignBottom?: boolean;
	/** 需要强制保留挂载的消息/聚类 ID 列表（如待跳转目标、正在编辑的消息、前插锚点）。 */
	pinnedMessageIds?: readonly (string | null | undefined)[];
	overscanPx?: number;
	minItems?: number;
	tailPinCount?: number;
}

export interface UseMessageVirtualWindowResult {
	plan: VirtualWindowPlan;
	/** 绑定到虚拟项容器的 ref 工厂，用于实测高度写入缓存。 */
	measureItemElement: (key: string, el: HTMLElement | null) => void;
	/** 查询某项在当前布局表中的估算/实测顶部偏移（用于跨视口跳转预定位）。 */
	getItemOffset: (index: number) => number;
}

/**
 * 消息流最小高度缓存虚拟窗口 Hook：
 * - 短会话（<= VIRTUALIZE_MIN_ITEMS）或搜索/导出/预览态零开销退化为全量渲染；
 * - 长会话按 scrollTop + viewportHeight + overscanPx 仅渲染可见窗口 + 尾部/锚定项；
 * - 滚动监听通过 rAF 合并，仅当 scrollTop/viewportHeight 显著变化时更新状态，不干扰现有滚动状态机。
 */
export function useMessageVirtualWindow(opts: UseMessageVirtualWindowOptions): UseMessageVirtualWindowResult {
	const {
		scrollRef,
		items,
		itemKeys,
		enabled,
		convResetKey,
		mergeWorkCluster,
		quietExpanded,
		quietStyle,
		initialAlignBottom = true,
		pinnedMessageIds,
		overscanPx = DEFAULT_OVERSCAN_PX,
		minItems = VIRTUALIZE_MIN_ITEMS,
		tailPinCount = DEFAULT_TAIL_PIN_COUNT,
	} = opts;

	const shouldVirtualize = enabled && items.length > minItems;
	const heightCacheRef = useRef<Map<string, number>>(new Map());
	const viewportSyncedConvRef = useRef<string | null>(null);
	const prevConvResetRef = useRef(convResetKey);
	if (prevConvResetRef.current !== convResetKey) {
		prevConvResetRef.current = convResetKey;
		heightCacheRef.current = new Map();
		viewportSyncedConvRef.current = null;
	}

	const [viewport, setViewport] = useState<{ scrollTop: number; height: number }>(() => ({
		scrollTop: 0,
		// 首帧按视口高度估算（长会话立即可虚拟化，避免首帧先全量挂 300 条再卸载）；
		// 仅当 useLayoutEffect 实测容器 clientHeight === 0（隐藏/jsdom）时再降级为 0 关闭裁剪
		height: typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 900,
	}));
	const [measureEpoch, setMeasureEpoch] = useState(0);
	const measureFlushRafRef = useRef<number | null>(null);
	const mountedElementsRef = useRef<Map<string, HTMLElement>>(new Map());

	const scheduleMeasureEpoch = useCallback(() => {
		if (measureFlushRafRef.current !== null) return;
		measureFlushRafRef.current = requestAnimationFrame(() => {
			measureFlushRafRef.current = null;
			setMeasureEpoch((n) => n + 1);
		});
	}, []);

	useEffect(() => {
		return () => {
			if (measureFlushRafRef.current !== null) {
				cancelAnimationFrame(measureFlushRafRef.current);
				measureFlushRafRef.current = null;
			}
		};
	}, []);

	// 仅在启用虚拟化时挂载滚动与尺寸监听；用 useLayoutEffect 在首帧同帧对齐真实视口，避免与 useChatScroll 贴底错位
	useLayoutEffect(() => {
		if (!shouldVirtualize) return;
		const el = scrollRef.current;
		if (!el) return;

		let rafId: number | null = null;
		const syncViewport = () => {
			rafId = null;
			const nextTop = el.scrollTop;
			// 容器隐藏或无真实布局视口（如 clientHeight === 0）时不启用虚拟裁剪，避免盲目卸载已挂载节点
			const nextH = el.clientHeight > 0 ? el.clientHeight : 0;
			const wasSynced = viewportSyncedConvRef.current === convResetKey;
			viewportSyncedConvRef.current = convResetKey;
			setViewport((prev) => {
				if (wasSynced && Math.abs(prev.scrollTop - nextTop) < 32 && Math.abs(prev.height - nextH) < 16) {
					return prev;
				}
				return { scrollTop: nextTop, height: nextH };
			});
		};
		const scheduleSync = () => {
			if (rafId !== null) return;
			rafId = requestAnimationFrame(syncViewport);
		};

		syncViewport();
		el.addEventListener("scroll", scheduleSync, { passive: true });
		let ro: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			ro = new ResizeObserver(scheduleSync);
			ro.observe(el);
		}
		return () => {
			el.removeEventListener("scroll", scheduleSync);
			ro?.disconnect();
			if (rafId !== null) cancelAnimationFrame(rafId);
		};
	}, [shouldVirtualize, scrollRef, convResetKey]);

	const estimates = useMemo(() => {
		const out = new Array<number>(items.length);
		const estOpts = { mergeWorkCluster, quietExpanded, quietStyle };
		for (let i = 0; i < items.length; i++) {
			out[i] = estimateVirtualItemHeight(items[i]!, estOpts);
		}
		return out;
	}, [items, mergeWorkCluster, quietExpanded, quietStyle]);

	const layout = useMemo(() => {
		// measureEpoch 触发后重算前缀和偏移表
		void measureEpoch;
		return buildVirtualLayout(itemKeys, estimates, heightCacheRef.current);
	}, [itemKeys, estimates, measureEpoch]);

	const pinnedKey = pinnedMessageIds ? pinnedMessageIds.filter(Boolean).join("\u0000") : "";
	const pinnedIndices = useMemo(() => {
		if (!shouldVirtualize || !pinnedKey) return undefined;
		const indices: number[] = [];
		for (const id of pinnedKey.split("\u0000")) {
			if (!id) continue;
			const idx = findItemIndexByMessageId(items, id);
			if (idx >= 0) indices.push(idx);
		}
		return indices.length > 0 ? indices : undefined;
	}, [shouldVirtualize, pinnedKey, items]);

	// 首帧或切换会话尚未读取真实 scrollTop 前，若默认贴底则直接按底部窗口渲染，避免首帧顶部渲染 + 底部 spacer 空白
	const effectiveScrollTop =
		viewportSyncedConvRef.current === convResetKey
			? viewport.scrollTop
			: initialAlignBottom
				? Math.max(0, layout.totalHeight - viewport.height)
				: 0;

	const effectiveVirtualize = shouldVirtualize && viewport.height > 0;
	const plan = useMemo(
		() =>
			computeVirtualWindow({
				layout,
				scrollTop: effectiveScrollTop,
				viewportHeight: viewport.height,
				enabled: effectiveVirtualize,
				minItems,
				overscanPx,
				tailPinCount,
				pinnedIndices,
			}),
		[
			layout,
			effectiveScrollTop,
			viewport.height,
			effectiveVirtualize,
			minItems,
			overscanPx,
			tailPinCount,
			pinnedIndices,
		],
	);

	const measureItemElement = useCallback(
		(key: string, el: HTMLElement | null) => {
			if (!el) {
				mountedElementsRef.current.delete(key);
				return;
			}
			mountedElementsRef.current.set(key, el);
			const rect = getElementVisualRect(el);
			if (rect.height > 0) {
				const prev = heightCacheRef.current.get(key);
				if (prev === undefined || Math.abs(prev - rect.height) >= 2) {
					heightCacheRef.current.set(key, rect.height);
					if (shouldVirtualize) scheduleMeasureEpoch();
				}
			}
		},
		[shouldVirtualize, scheduleMeasureEpoch],
	);

	// 每次渲染后静默回写已挂载项的最新高度（覆盖折叠展开、图片加载、流式增高）
	useLayoutEffect(() => {
		if (!shouldVirtualize) return;
		let changed = false;
		for (const [key, el] of mountedElementsRef.current) {
			if (!el.isConnected) {
				mountedElementsRef.current.delete(key);
				continue;
			}
			const rect = getElementVisualRect(el);
			if (rect.height > 0) {
				const prev = heightCacheRef.current.get(key);
				if (prev === undefined || Math.abs(prev - rect.height) >= 2) {
					heightCacheRef.current.set(key, rect.height);
					changed = true;
				}
			}
		}
		if (changed) scheduleMeasureEpoch();
	});

	const getItemOffset = useCallback(
		(index: number) => {
			if (index < 0 || index >= layout.count) return 0;
			return layout.offsets[index] ?? 0;
		},
		[layout],
	);

	return { plan, measureItemElement, getItemOffset };
}
