import { useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { FiAlertCircle, FiAlertTriangle, FiChevronLeft, FiChevronRight, FiInfo, FiX } from "react-icons/fi";
import type { Notice } from "../chat/chat-types";
import { isZhLocale, useI18n, useT, type Translate } from "../i18n";
import type { MessageKey } from "../i18n/catalog";
import { getNoticeDurationMs } from "../notice-policy";
import { PANEL_DEFAULT, PANEL_MIN, panelMax, panelWidthKey, type PanelSide } from "../hooks/useAppViewLayout";

export type TransitionView = {
	textKey?: MessageKey;
	textVars?: Record<string, string | number>;
	text: string;
	textEn: string;
};

/** Client transitions carry a dictionary key; server progress messages still ship pre-rendered text. */
export function transitionLabel(transition: TransitionView, locale: string, t: Translate): string {
	if (transition.textKey) return t(transition.textKey, transition.textVars);
	return !isZhLocale(locale) && transition.textEn ? transition.textEn : transition.text;
}

export function NoticeToast({ notice, onDismiss }: { notice: Notice; onDismiss: (id: number) => void }) {
	const t = useT();
	const { locale } = useI18n();
	const text = !isZhLocale(locale) && notice.textEn ? notice.textEn : notice.text;
	const [paused, setPaused] = useState(false);
	useEffect(() => {
		if (paused) return;
		const timer = setTimeout(() => onDismiss(notice.id), getNoticeDurationMs(notice.level));
		return () => clearTimeout(timer);
	}, [paused, notice.id, notice.level, onDismiss]);
	const Icon = notice.level === "error" ? FiAlertCircle : notice.level === "warning" ? FiAlertTriangle : FiInfo;
	return (
		<div
			className={`notice notice-${notice.level}${paused ? " paused" : ""}`}
			role="status"
			onMouseEnter={() => setPaused(true)}
			onMouseLeave={() => setPaused(false)}
			onClick={() => {
				if (window.getSelection?.()?.toString()) return;
				onDismiss(notice.id);
			}}
		>
			<Icon className="notice-icon" />
			<span className="notice-text">{text}</span>
			<button
				type="button"
				className="notice-close"
				title={t("close")}
				onClick={(e) => {
					e.stopPropagation();
					onDismiss(notice.id);
				}}
			>
				<FiX />
			</button>
		</div>
	);
}

export function ResizeHandle({
	side,
	width,
	onResize,
}: {
	side: PanelSide;
	width: number;
	onResize: (w: number) => void;
}) {
	const t = useT();
	const onPointerDown = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			const startX = e.clientX;
			const startW = width;
			let last = startW;
			const move = (ev: PointerEvent) => {
				const delta = side === "left" ? ev.clientX - startX : startX - ev.clientX;
				last = Math.min(panelMax(side), Math.max(PANEL_MIN, Math.round(startW + delta)));
				onResize(last);
			};
			const up = () => {
				window.removeEventListener("pointermove", move);
				window.removeEventListener("pointerup", up);
				window.removeEventListener("pointercancel", up);
				document.body.classList.remove("panel-resizing");
				try {
					localStorage.setItem(panelWidthKey(side), String(last));
				} catch {}
			};
			window.addEventListener("pointermove", move);
			window.addEventListener("pointerup", up);
			window.addEventListener("pointercancel", up);
			document.body.classList.add("panel-resizing");
		},
		[side, width, onResize],
	);
	return (
		<div
			className={`resize-handle resize-${side}`}
			title={t("dragToResize")}
			onPointerDown={onPointerDown}
			onDoubleClick={() => onResize(PANEL_DEFAULT)}
		/>
	);
}

export function PanelRail({ side, onClick }: { side: PanelSide; onClick: () => void }) {
	const t = useT();
	return (
		<button type="button" className={`panel-rail panel-rail-${side}`} title={t("expandPanel")} onClick={onClick}>
			{side === "left" ? <FiChevronRight /> : <FiChevronLeft />}
		</button>
	);
}
