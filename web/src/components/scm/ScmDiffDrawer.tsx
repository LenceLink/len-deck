import { type RefObject, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { useOverlayZIndex } from "../../overlay-stack";
import { computeScmDrawerGeometry, shouldUseScmDiffDrawer } from "../../scm-sidebar";
import { ScmDiffPanel, type ScmDiffPanelProps } from "./ScmDiffPanel";

export interface ScmContainerLayout {
	useDiffDrawer: boolean;
	left: number;
	viewportWidth: number;
}

/**
 * 监测 SCM 主体容器宽度与左边缘位置：
 * 桌面端右栏较窄（< 680px）时切换为单栏列表 + 宽抽屉看 Diff，拉宽后自动恢复栏内并列分栏。
 */
export function useScmCompactLayout(
	bodyRef: RefObject<HTMLDivElement | null>,
	active: boolean,
	isNarrow: boolean,
): ScmContainerLayout {
	const [metrics, setMetrics] = useState<{ width: number; left: number; viewportWidth: number }>({
		width: 0,
		left: 0,
		viewportWidth: typeof window !== "undefined" ? window.innerWidth : 1280,
	});

	useEffect(() => {
		const el = bodyRef.current;
		if (!el) return;
		const measure = () => {
			const rect = el.getBoundingClientRect();
			const width = Math.round(rect.width);
			const left = Math.round(rect.left);
			const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
			setMetrics((prev) =>
				prev.width === width && prev.left === left && prev.viewportWidth === viewportWidth
					? prev
					: { width, left, viewportWidth },
			);
		};
		measure();
		const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
		ro?.observe(el);
		window.addEventListener("resize", measure);
		return () => {
			ro?.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [bodyRef, active]);

	return {
		useDiffDrawer: shouldUseScmDiffDrawer(metrics.width, isNarrow),
		left: metrics.left,
		viewportWidth: metrics.viewportWidth,
	};
}

export interface ScmDiffDrawerProps extends Omit<ScmDiffPanelProps, "isNarrow" | "onClose"> {
	open: boolean;
	/** 命令面板打开时暂不抢占 Escape 键 */
	escapeDisabled?: boolean;
	panelLeft: number;
	viewportWidth: number;
	onClose: () => void;
}

/**
 * 桌面端窄右栏下用于展示 Git Diff / 提交详情的宽抽屉：
 * 左侧空间充足时紧贴右栏左边缘停靠，不遮挡右侧文件列表，方便连续点选切换。
 */
export function ScmDiffDrawer({
	open,
	escapeDisabled = false,
	panelLeft,
	viewportWidth,
	onClose,
	...diffProps
}: ScmDiffDrawerProps) {
	const t = useT();
	const drawerZIndex = useOverlayZIndex(open);
	const geometry = useMemo(() => computeScmDrawerGeometry(panelLeft, viewportWidth), [panelLeft, viewportWidth]);

	useEffect(() => {
		if (!open || escapeDisabled) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, escapeDisabled, onClose]);

	if (!open || typeof document === "undefined") return null;

	return createPortal(
		<>
			{!geometry.dockedBesidePanel && (
				<div className="scm-diff-drawer-backdrop" style={{ zIndex: drawerZIndex }} onClick={onClose} />
			)}
			<aside
				className={`scm-diff-drawer${geometry.dockedBesidePanel ? " docked" : ""}`}
				style={{
					zIndex: drawerZIndex,
					right: `${geometry.right}px`,
					width: `${geometry.width}px`,
				}}
				aria-label={t("scmDiff")}
			>
				<ScmDiffPanel {...diffProps} isNarrow={false} onClose={onClose} />
			</aside>
		</>,
		document.body,
	);
}
