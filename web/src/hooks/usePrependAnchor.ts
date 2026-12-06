import { useCallback, useRef, useState } from "react";
import type React from "react";
import {
	reduceScrollViewport,
	writeProgrammaticScrollTop,
	type PrependAnchorSnapshot,
	type ScrollViewportState,
} from "../components/scroll-viewport-controller";
import type { UiMessage } from "../types";

export function usePrependAnchor(opts: {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	messages: UiMessage[];
	viewportRef: React.MutableRefObject<ScrollViewportState>;
	/** 与 useChatScroll 共享的程序化滚动宽限 ref；补偿 scrollTop 前推进，避免被误判为用户主动滚动 */
	progUntilRef?: React.MutableRefObject<number>;
}) {
	const { scrollRef, messages, viewportRef, progUntilRef } = opts;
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
			const r = node.getBoundingClientRect();
			if (r.bottom > cTop + 2) return { id: node.dataset.lazyId ?? null, top: r.top - cTop };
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

	const capturePrependAnchor = useCallback(() => {
		const el = scrollRef.current;
		const a = findTopAnchor();
		const anchor: PrependAnchorSnapshot = {
			sh: el ? el.scrollHeight : 0,
			st: el ? el.scrollTop : 0,
			id: a?.id ?? null,
			top: a?.top ?? 0,
			msgLen: messages.length,
			firstId: messages[0]?.id,
		};
		pendingAnchorRef.current = anchor;
		viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PREPEND_START", anchor });
	}, [findTopAnchor, messages, scrollRef, viewportRef]);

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
					const drift = node.getBoundingClientRect().top - el.getBoundingClientRect().top - pend.top;
					if (drift !== 0) writeProgrammaticScrollTop(el, progUntilRef, { delta: drift });
					return;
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
			if (Math.abs(root.scrollTop - base.st) > 2) {
				const fresh = findTopAnchor();
				settleBaseRef.current = {
					id: fresh?.id ?? null,
					top: fresh?.top ?? 0,
					sh: root.scrollHeight,
					st: root.scrollTop,
				};
				still = 0;
			} else {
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
						found = true;
						drift = node.getBoundingClientRect().top - root.getBoundingClientRect().top - base.top;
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
			}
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

	return {
		pendingAnchorRef,
		anchorLock,
		anchorLockRef,
		setAnchorLockBoth,
		findTopAnchor,
		cancelSettle,
		capturePrependAnchor,
		settlePrepend,
	};
}
