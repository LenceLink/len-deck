import { useCallback, useLayoutEffect, useRef } from "react";
import type React from "react";
import {
	getElementVisualRect,
	reduceScrollViewport,
	writeProgrammaticScrollTop,
	type PrependAnchorSnapshot,
	type ScrollViewportState,
} from "../components/scroll-viewport-controller";
import type { UiMessage } from "../types";

/**
 * 顶部前插更早消息时的单次同步视口对齐 Hook：
 * 1. 发起前插（到顶停稳自动触发 / 点击顶部按钮）时采样视口顶部前 3 个候选锚点；
 * 2. 前插 DOM commit 后在 useLayoutEffect 里按首个仍可见的候选锚点做 1 次同步 scrollTop += drift 对齐；
 * 3. 不再运行多帧 rAF 追踪循环，也不锁定 overflow-anchor，彻底避免与用户手势拉锯。
 */
export function usePrependAnchor(opts: {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	messages: UiMessage[];
	/** 当前实际渲染到 DOM 的消息切片；省略时默认等于 messages */
	visibleMessages?: UiMessage[];
	/** 会话/预览切换重置键；变化时不把首条变化视为前插 */
	convResetKey?: string;
	viewportRef: React.MutableRefObject<ScrollViewportState>;
	/** 与 useChatScroll 共享的程序化滚动宽限 ref；补偿 scrollTop 前推进，避免被误判为用户主动滚动 */
	progUntilRef?: React.MutableRefObject<number>;
}) {
	const { scrollRef, messages, viewportRef, progUntilRef } = opts;
	const visibleMessages = opts.visibleMessages ?? messages;
	const visibleFirstId = visibleMessages[0]?.id;
	const visibleLastId = visibleMessages[visibleMessages.length - 1]?.id;
	const convResetKey = opts.convResetKey ?? "";
	const prevResetKeyRef = useRef(convResetKey);
	const prevRenderedFirstIdRef = useRef<string | undefined>(visibleFirstId);
	const prevRenderedLastIdRef = useRef<string | undefined>(visibleLastId);
	const prevRenderedLenRef = useRef<number>(visibleMessages.length);
	const pendingAnchorRef = useRef<PrependAnchorSnapshot | null>(null);
	const pendingAnchorsRef = useRef<Array<{ id: string; top: number }>>([]);
	// 前插补偿代数：每次真正执行补偿后自增，供 useFreeScrollAnchor 判断「本帧已有别处补偿」而跳过，避免双重补偿
	const settleNonceRef = useRef(0);

	/** 采样视口内前 maxCount 个有正高度的锚点候选，防止首个节点被工具簇合并后失锚 */
	const findTopAnchors = useCallback(
		(maxCount = 3): Array<{ id: string; top: number }> => {
			const el = scrollRef.current;
			if (!el) return [];
			const cTop = el.getBoundingClientRect().top;
			const nodes = el.querySelectorAll<HTMLElement>("[data-lazy-id]");
			const out: Array<{ id: string; top: number }> = [];
			for (let i = 0; i < nodes.length && out.length < maxCount; i++) {
				const node = nodes[i];
				const id = node.dataset.lazyId;
				if (!id) continue;
				const r = getElementVisualRect(node);
				if (r.height > 0 && r.bottom > cTop + 2) out.push({ id, top: r.top - cTop });
			}
			return out;
		},
		[scrollRef],
	);

	const findTopAnchor = useCallback((): { id: string | null; top: number } | null => {
		const list = findTopAnchors(1);
		return list.length > 0 ? list[0] : null;
	}, [findTopAnchors]);

	const capturePrependAnchor = useCallback(
		(override?: { firstId?: string; msgLen?: number }) => {
			const el = scrollRef.current;
			const anchors = findTopAnchors(3);
			const a = anchors[0] ?? null;
			const anchor: PrependAnchorSnapshot = {
				sh: el ? el.scrollHeight : 0,
				st: el ? el.scrollTop : 0,
				id: a?.id ?? null,
				top: a?.top ?? 0,
				msgLen: override?.msgLen ?? messages.length,
				firstId: override?.firstId ?? messages[0]?.id,
			};
			pendingAnchorsRef.current = anchors;
			pendingAnchorRef.current = anchor;
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_START", anchor });
		},
		[findTopAnchors, messages, scrollRef, viewportRef],
	);

	/** 按候选锚点链执行单次同步 scrollTop 补偿；全失锚时不盲推 scrollHeight 差值 */
	const restorePrependAnchor = useCallback(
		(pend: { id: string | null; top: number }): boolean => {
			const el = scrollRef.current;
			if (!el) return false;
			const candidates =
				pendingAnchorsRef.current.length > 0
					? pendingAnchorsRef.current
					: pend.id
						? [{ id: pend.id, top: pend.top }]
						: [];
			for (const cand of candidates) {
				let node: HTMLElement | null = null;
				try {
					node = el.querySelector<HTMLElement>('[data-lazy-id="' + CSS.escape(cand.id) + '"]');
				} catch {
					node = null;
				}
				if (!node) continue;
				const rect = getElementVisualRect(node);
				if (rect.height > 0) {
					const drift = rect.top - el.getBoundingClientRect().top - cand.top;
					if (Math.abs(drift) >= 1) writeProgrammaticScrollTop(el, progUntilRef, { delta: drift });
					return true;
				}
			}
			return false;
		},
		[progUntilRef, scrollRef],
	);

	const settlePrepend = useCallback(() => {
		const pend = pendingAnchorRef.current;
		if (!pend) return;
		restorePrependAnchor(pend);
		settleNonceRef.current += 1;
		viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_SETTLED" });
	}, [restorePrependAnchor, viewportRef]);

	const releaseStalePrependAnchor = useCallback(() => {
		if (viewportRef.current.mode === "ANCHORED_PREPEND") {
			pendingAnchorRef.current = null;
			pendingAnchorsRef.current = [];
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_SETTLED" });
		}
	}, [viewportRef]);

	if (prevResetKeyRef.current !== convResetKey) {
		prevResetKeyRef.current = convResetKey;
		prevRenderedFirstIdRef.current = visibleFirstId;
		prevRenderedLastIdRef.current = visibleLastId;
		prevRenderedLenRef.current = visibleMessages.length;
		pendingAnchorRef.current = null;
		pendingAnchorsRef.current = [];
	} else if (pendingAnchorRef.current) {
		// 仅当已有显式发起的前插等待且尾部未变、旧首条后移时，在 DOM commit 前重采样实时锚点
		const prevDomFirstId = prevRenderedFirstIdRef.current;
		const prevDomLastId = prevRenderedLastIdRef.current;
		const isDomPrepend =
			prevDomFirstId !== undefined &&
			visibleFirstId !== undefined &&
			visibleFirstId !== prevDomFirstId &&
			visibleLastId === prevDomLastId &&
			visibleMessages.length > prevRenderedLenRef.current &&
			visibleMessages.some((m) => m.id === prevDomFirstId);
		if (isDomPrepend) {
			capturePrependAnchor({ firstId: prevDomFirstId, msgLen: prevRenderedLenRef.current });
		}
	}

	useLayoutEffect(() => {
		const prevDomFirstId = prevRenderedFirstIdRef.current;
		prevRenderedFirstIdRef.current = visibleFirstId;
		prevRenderedLastIdRef.current = visibleLastId;
		prevRenderedLenRef.current = visibleMessages.length;

		const pend = pendingAnchorRef.current;
		if (!pend) return;
		const domPrepended =
			visibleFirstId !== undefined &&
			pend.firstId !== undefined &&
			visibleFirstId !== pend.firstId &&
			prevDomFirstId !== visibleFirstId;
		if (!domPrepended) return;
		settlePrepend();
		pendingAnchorRef.current = null;
		pendingAnchorsRef.current = [];
	}, [visibleFirstId, visibleLastId, visibleMessages.length, settlePrepend]);

	return {
		pendingAnchorRef,
		settleNonceRef,
		findTopAnchor,
		capturePrependAnchor,
		settlePrepend,
		releaseStalePrependAnchor,
	};
}
