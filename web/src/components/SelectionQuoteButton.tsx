import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { TextQuote } from "../types";
import { useT } from "../i18n";
import { readQuoteSelection } from "../quote-selection";
import { selectionToMarkdown } from "../selection-markdown";
import { copyTextToClipboard } from "../use-copy-feedback";
import { composeToComposer, focusComposer } from "../composer-bridge";
import { randomUuid } from "../uuid";
import { openQuickAsk } from "../quick-ask";
import { isImeComposingKey } from "../ime-guard";

export function SelectionQuoteButton({
	rootRef,
	sessionId,
	enabled = true,
	translateEnabled = true,
	onSelect,
}: {
	rootRef: RefObject<HTMLDivElement | null>;
	sessionId: string;
	enabled?: boolean;
	translateEnabled?: boolean;
	onSelect?: () => void;
}) {
	const t = useT();
	const [pending, setPending] = useState<{ quote: TextQuote; docked: boolean; left: number; top: number } | null>(null);
	const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
	const copyTimerRef = useRef<number>(0);

	useEffect(() => {
		return () => {
			window.clearTimeout(copyTimerRef.current);
		};
	}, []);

	useEffect(() => {
		setPending(null);
		setCopyState("idle");
		window.clearTimeout(copyTimerRef.current);
		const root = rootRef.current;
		if (!root || !enabled) return;
		let selecting = false;
		let frame = 0;
		const isCoarse = () => Boolean(window.matchMedia?.("(pointer: coarse)")?.matches || window.innerWidth <= 768);
		const clear = () => {
			cancelAnimationFrame(frame);
			setPending(null);
		};
		const update = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				const selection = window.getSelection();
				const quote = readQuoteSelection(root, selection, sessionId);
				if (!quote || !selection) {
					setPending(null);
					return;
				}
				const rect = selection.getRangeAt(0).getBoundingClientRect();
				if (!rect.width && !rect.height) {
					setPending(null);
					return;
				}
				onSelect?.();
				const vv = window.visualViewport;
				const vw = vv?.width ?? window.innerWidth;
				const vh = vv?.height ?? window.innerHeight;
				const vTop = vv?.offsetTop ?? 0;
				if (isCoarse()) {
					// 移动端避开系统原生选区浮条，居中停靠在底部输入框上方，并夹紧在可视视口内（适配软键盘弹起）
					const box = document.querySelector('[data-pi-anchor="composer"], .inputbox')?.getBoundingClientRect();
					const anchorTop = box && box.height > 0 ? box.top : vTop + vh - 130;
					const clampedTop = Math.min(Math.max(vTop + 56, Math.round(anchorTop - 46)), Math.round(vTop + vh - 46));
					setPending({
						quote,
						docked: true,
						left: Math.round(vw / 2),
						top: clampedTop,
					});
				} else {
					setPending({
						quote,
						docked: false,
						left: Math.max(
							8,
							Math.min(rect.right - (translateEnabled ? 336 : 256), vw - (translateEnabled ? 344 : 264)),
						),
						top: Math.max(vTop + 8, Math.min(rect.top >= vTop + 44 ? rect.top - 40 : rect.bottom + 8, vTop + vh - 42)),
					});
				}
			});
		};
		const onScrollOrResize = () => {
			if (isCoarse()) update();
			else clear();
		};
		const down = (event: MouseEvent) => {
			if ((event.target as Element)?.closest?.(".quote-selection-toolbar, .quick-ask-popover")) return;
			selecting = event.button === 0 && root.contains(event.target as Node);
			clear();
		};
		const up = (event: MouseEvent) => {
			selecting = false;
			if (event.button === 0) update();
		};
		const change = () => {
			if (!selecting) update();
		};
		const key = (event: KeyboardEvent) => {
			if (isImeComposingKey(event)) return;
			if (event.key === "Escape") clear();
		};
		const vv = window.visualViewport;
		document.addEventListener("mousedown", down);
		document.addEventListener("mouseup", up);
		document.addEventListener("selectionchange", change);
		document.addEventListener("keydown", key);
		window.addEventListener("scroll", onScrollOrResize, true);
		window.addEventListener("resize", onScrollOrResize);
		vv?.addEventListener("resize", onScrollOrResize);
		vv?.addEventListener("scroll", onScrollOrResize);
		window.addEventListener("blur", clear);
		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("mousedown", down);
			document.removeEventListener("mouseup", up);
			document.removeEventListener("selectionchange", change);
			document.removeEventListener("keydown", key);
			window.removeEventListener("scroll", onScrollOrResize, true);
			window.removeEventListener("resize", onScrollOrResize);
			vv?.removeEventListener("resize", onScrollOrResize);
			vv?.removeEventListener("scroll", onScrollOrResize);
			window.removeEventListener("blur", clear);
		};
	}, [rootRef, sessionId, enabled, translateEnabled, onSelect]);
	if (!enabled) return null;
	if (!pending || pending.quote.sessionId !== sessionId) return null;
	return createPortal(
		<div
			className={`quote-selection-toolbar${pending.docked ? " is-mobile-docked" : ""}`}
			role="group"
			style={
				pending.docked
					? { left: "50%", top: pending.top, transform: "translateX(-50%)" }
					: { left: pending.left, top: pending.top }
			}
			onMouseDown={(event) => event.preventDefault()}
		>
			<button
				type="button"
				className="quote-selection-button"
				onClick={() => {
					const accepted = composeToComposer({
						attachments: [{ path: "", name: t("quoteText"), mode: "quote", quote: pending.quote, key: randomUuid() }],
					});
					if (!accepted) return;
					setPending(null);
					window.getSelection()?.removeAllRanges();
					focusComposer();
				}}
			>
				<span aria-hidden="true">↪</span> {t("quoteSelection")}
			</button>
			<button
				type="button"
				className="quote-selection-button selection-explain-trigger"
				onClick={(event) => {
					const rect = event.currentTarget.parentElement!.getBoundingClientRect();
					openQuickAsk({
						selection: pending.quote.text,
						action: "explain",
						anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
					});
					setPending(null);
					window.getSelection()?.removeAllRanges();
				}}
			>
				{t("explainSelection")}
			</button>
			{translateEnabled && (
				<button
					type="button"
					className="quote-selection-button selection-translate-trigger"
					onClick={(event) => {
						const rect = event.currentTarget.parentElement!.getBoundingClientRect();
						openQuickAsk({
							selection: pending.quote.text,
							action: "translate",
							anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
						});
						setPending(null);
						window.getSelection()?.removeAllRanges();
					}}
				>
					{t("quickAskTranslate")}
				</button>
			)}
			<button
				type="button"
				className={`quote-selection-button selection-copy-md-trigger${copyState === "copied" ? " is-copied" : ""}`}
				onClick={() => {
					const md = selectionToMarkdown(window.getSelection()) || pending.quote.text;
					void copyTextToClipboard(md).then((ok) => {
						window.clearTimeout(copyTimerRef.current);
						if (ok) {
							setCopyState("copied");
							copyTimerRef.current = window.setTimeout(() => {
								setCopyState("idle");
								setPending(null);
							}, 900);
						} else {
							setCopyState("failed");
							copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 1500);
						}
					});
				}}
			>
				{copyState === "copied" ? t("copied") : copyState === "failed" ? t("copyFailed") : t("copySelectionMarkdown")}
			</button>
		</div>,
		document.body,
	);
}
