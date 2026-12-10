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
}) {
	const { scrollRef, messages, viewportRef, progUntilRef } = opts;
	const visibleMessages = opts.visibleMessages ?? messages;
	const visibleFirstId = visibleMessages[0]?.id;
	const convResetKey = opts.convResetKey ?? "";
	const prevResetKeyRef = useRef(convResetKey);
	const prevRenderedFirstIdRef = useRef<string | undefined>(visibleFirstId);
	const prevRenderedLenRef = useRef<number>(visibleMessages.length);
	const pendingAnchorRef = useRef<PrependAnchorSnapshot | null>(null);
	const [anchorLock, setAnchorLock] = useState(false);
	const anchorLockRef = useRef(false);
	const setAnchorLockBoth = useCallback((v: boolean) => {
		anchorLockRef.current = v;
		setAnchorLock(v);
	}, []);
	const settleRafRef = useRef(0);
	const settleBaseRef = useRef<{ id: string | null; top: number; sh: number; st: number } | null>(null);

	const findTopAnchor = useCallback((): { id: string | null; top: number } | null => {
		const el = scrollRef.current;
		if (!el) return null;
		const cTop = el.getBoundingClientRect().top;
		const nodes = el.querySelectorAll<HTMLElement>("[data-lazy-id]");
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i];
			const r = getElementVisualRect(node);
			if (r.height > 0 && r.bottom > cTop + 2) return { id: node.dataset.lazyId ?? null, top: r.top - cTop };
		}
		return null;
	}, [scrollRef]);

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
			const a = findTopAnchor();
			const anchor: PrependAnchorSnapshot = {
				sh: el ? el.scrollHeight : 0,
				st: el ? el.scrollTop : 0,
				id: a?.id ?? null,
				top: a?.top ?? 0,
				msgLen: override?.msgLen ?? messages.length,
				firstId: override?.firstId ?? messages[0]?.id,
			};
			pendingAnchorRef.current = anchor;
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_START", anchor });
		},
		[findTopAnchor, messages, scrollRef, viewportRef],
	);

	const restorePrependAnchor = useCallback(
		(pend: { sh: number; st: number; id: string | null; top: number }) => {
			const el = scrollRef.current;
			if (!el) return;
			if (pend.id) {
				let node: HTMLElement | null = null;
				try {
					node = el.querySelector<HTMLElement>('[data-lazy-id="' + CSS.escape(pend.id) + '"]');
				} catch {
					node = null;
				}
				if (node) {
					const rect = getElementVisualRect(node);
					if (rect.height > 0) {
						const drift = rect.top - el.getBoundingClientRect().top - pend.top;
						if (drift !== 0) writeProgrammaticScrollTop(el, progUntilRef, { delta: drift });
						return;
					}
				}
			}
			writeProgrammaticScrollTop(el, progUntilRef, pend.st + (el.scrollHeight - pend.sh));
		},
		[progUntilRef, scrollRef],
	);

	const settlePrepend = useCallback(() => {
		const pend = pendingAnchorRef.current;
		const el = scrollRef.current;
		if (!el || !pend) return;
		cancelSettle();
		setAnchorLockBoth(true);
		restorePrependAnchor(pend);
		const cur = findTopAnchor();
		settleBaseRef.current = {
			id: cur?.id ?? null,
			top: cur?.top ?? 0,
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
			// 不再靠 scrollTop 差值反推“用户滚动”：上方缩高触发浏览器钳位也会改变 scrollTop，
			// 若因此覆写 settleBaseRef 会把视口永久锁死在底部；用户主动滚动改由 cancelSettleByUser 显式中止。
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
				drift = root.scrollHeight - base.sh;
				const fresh = findTopAnchor();
				if (drift !== 0) writeProgrammaticScrollTop(root, progUntilRef, { delta: drift });
				settleBaseRef.current = {
					id: fresh?.id ?? null,
					top: fresh?.top ?? 0,
					sh: root.scrollHeight,
					st: root.scrollTop,
				};
			} else {
				if (drift !== 0) writeProgrammaticScrollTop(root, progUntilRef, { delta: drift });
				settleBaseRef.current = { ...base, sh: root.scrollHeight, st: root.scrollTop };
			}
			still = drift === 0 ? still + 1 : 0;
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
	}, [cancelSettle, findTopAnchor, restorePrependAnchor, scrollRef, setAnchorLockBoth, viewportRef]);

	const releaseStalePrependAnchor = useCallback(() => {
		if (!anchorLockRef.current && viewportRef.current.mode === "ANCHORED_PREPEND") {
			pendingAnchorRef.current = null;
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_SETTLED" });
		}
	}, [viewportRef]);

	if (prevResetKeyRef.current !== convResetKey) {
		prevResetKeyRef.current = convResetKey;
		prevRenderedFirstIdRef.current = visibleFirstId;
		prevRenderedLenRef.current = visibleMessages.length;
	} else {
		// DOM 尚未 commit：若本次渲染即将向可见列表顶部前插更早消息，
		// 在提交前的最后一刻从实时 DOM 采样视口锚点（规避异步等待期间继续滑动导致的旧快照过时，
		// 也避免默认模式下在 useLayoutEffect 中误用已前插后的 DOM 覆写锚点）。
		const prevDomFirstId = prevRenderedFirstIdRef.current;
		const isDomPrepend =
			prevDomFirstId !== undefined &&
			visibleFirstId !== undefined &&
			visibleFirstId !== prevDomFirstId &&
			visibleMessages.length > prevRenderedLenRef.current &&
			visibleMessages.some((m) => m.id === prevDomFirstId);
		if (isDomPrepend) {
			capturePrependAnchor({ firstId: prevDomFirstId, msgLen: prevRenderedLenRef.current });
		}
	}

	useLayoutEffect(() => {
		const prevDomFirstId = prevRenderedFirstIdRef.current;
		prevRenderedFirstIdRef.current = visibleFirstId;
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
	}, [visibleFirstId, visibleMessages.length, settlePrepend]);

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
