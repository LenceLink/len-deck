import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
import {
	getElementVisualRect,
	reduceScrollViewport,
	writeProgrammaticScrollTop,
	type PrependAnchorSnapshot,
	type ScrollViewportState,
} from "../components/scroll-viewport-controller";
import type { UiMessage } from "../types";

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
	/** 可选用户交互状态查询（如触摸进行中），为真时结算循环立即让权 */
	isUserInteracting?: () => boolean;
}) {
	const { scrollRef, messages, viewportRef, progUntilRef, isUserInteracting } = opts;
	const isUserInteractingRef = useRef(isUserInteracting);
	isUserInteractingRef.current = isUserInteracting;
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
	const [anchorLock, setAnchorLock] = useState(false);
	const anchorLockRef = useRef(false);
	const setAnchorLockBoth = useCallback((v: boolean) => {
		anchorLockRef.current = v;
		setAnchorLock(v);
	}, []);
	const settleRafRef = useRef(0);
	const settleBaseRef = useRef<{ id: string | null; top: number; sh: number; st: number } | null>(null);

	/** 采样视口内前 maxCount 个有正高度的锚点候选，防止首个节点被懒窗口/工具簇合并后失锚 */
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

	const cancelSettle = useCallback(() => {
		if (settleRafRef.current) {
			cancelAnimationFrame(settleRafRef.current);
			settleRafRef.current = 0;
		}
		settleBaseRef.current = null;
	}, []);

	/** 用户主动滚动（滚轮/触摸/非程序化滚动）时显式中止前插结算并交还视口控制权 */
	const cancelSettleByUser = useCallback(() => {
		if (!settleRafRef.current && !settleBaseRef.current) return;
		cancelSettle();
		if (anchorLockRef.current) setAnchorLockBoth(false);
		viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_SETTLED" });
	}, [cancelSettle, setAnchorLockBoth, viewportRef]);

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

	/** 按候选锚点链补偿 scrollTop；返回命中的锚点，全失锚时绝不用 scrollHeight 差值盲推 */
	const restorePrependAnchor = useCallback(
		(pend: { id: string | null; top: number }): { id: string; top: number } | null => {
			const el = scrollRef.current;
			if (!el) return null;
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
					return cand;
				}
			}
			return null;
		},
		[progUntilRef, scrollRef],
	);

	const settlePrepend = useCallback(() => {
		const pend = pendingAnchorRef.current;
		const el = scrollRef.current;
		if (!el || !pend) return;
		cancelSettle();
		const matched = restorePrependAnchor(pend);
		if (!matched) {
			// 所有候选锚点均已失效（如列表整体替换/节点全卸载）：不盲推 scrollTop，直接结束结算
			if (anchorLockRef.current) setAnchorLockBoth(false);
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_SETTLED" });
			return;
		}
		setAnchorLockBoth(true);
		settleBaseRef.current = {
			id: matched.id,
			top: matched.top,
			sh: el.scrollHeight,
			st: el.scrollTop,
		};
		let frames = 0;
		let still = 0;
		const step = () => {
			settleRafRef.current = 0;
			const root = scrollRef.current;
			const base = settleBaseRef.current;
			if (!root || !base) {
				setAnchorLockBoth(false);
				return;
			}
			// 让位层：触摸进行中，或非“缩高贴底钳位”的 scrollTop 偏离（如惯性滚动/拖拽滚动条），立即中止结算
			const stDelta = root.scrollTop - base.st;
			const shDelta = root.scrollHeight - base.sh;
			const isShrinkClamp = stDelta < -2 && shDelta < -2 && root.scrollTop >= root.scrollHeight - root.clientHeight - 4;
			if (isUserInteractingRef.current?.() || (Math.abs(stDelta) > 2 && !isShrinkClamp)) {
				cancelSettleByUser();
				return;
			}
			let drift = 0;
			let found = false;
			if (base.id) {
				let node: HTMLElement | null = null;
				try {
					node = root.querySelector<HTMLElement>('[data-lazy-id="' + CSS.escape(base.id) + '"]');
				} catch {
					node = null;
				}
				if (node) {
					const rect = getElementVisualRect(node);
					if (rect.height > 0) {
						found = true;
						drift = rect.top - root.getBoundingClientRect().top - base.top;
					}
				}
			}
			if (!found) {
				// 锚点消失后不再用 scrollHeight 总差值硬推，直接交还控制权
				cancelSettleByUser();
				return;
			}
			if (Math.abs(drift) >= 1) writeProgrammaticScrollTop(root, progUntilRef, { delta: drift });
			settleBaseRef.current = { ...base, sh: root.scrollHeight, st: root.scrollTop };
			still = Math.abs(drift) < 1 ? still + 1 : 0;
			frames++;
			if ((still >= 3 && frames >= 4) || frames >= 30) {
				settleBaseRef.current = null;
				setAnchorLockBoth(false);
				viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_SETTLED" });
				return;
			}
			settleRafRef.current = requestAnimationFrame(step);
		};
		settleRafRef.current = requestAnimationFrame(step);
	}, [cancelSettle, cancelSettleByUser, progUntilRef, restorePrependAnchor, scrollRef, setAnchorLockBoth, viewportRef]);

	const releaseStalePrependAnchor = useCallback(() => {
		if (!anchorLockRef.current && viewportRef.current.mode === "ANCHORED_PREPEND") {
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
		// 仅当已有显式发起的前插等待（requestServerPage / loadEarlier）且尾部未变、旧首条后移时，
		// 在 DOM commit 前最后一刻从实时 DOM 重采样锚点；杜绝切会话首次快照（3条→100条）误判为前插。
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
		// 仅当实际渲染进 DOM 的首条消息真正变化时才结算锚点，
		// 避免 reversePagination 模式下 Render #1 尚未更新 visibleMessages 就提前清空锚点。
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
		anchorLock,
		anchorLockRef,
		setAnchorLockBoth,
		findTopAnchor,
		cancelSettle,
		cancelSettleByUser,
		capturePrependAnchor,
		settlePrepend,
		releaseStalePrependAnchor,
	};
}
