import { type RefObject, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { useOverlayZIndexHandle } from "../../overlay-stack";
import { shouldUseScmDiffDrawer } from "../../scm-sidebar";
import { useEscapeKey } from "../../shortcut-stack";
import { useModalGeometry, type ResizeDirection } from "../../use-modal-geometry";
import { ScmDiffPanel, type ScmDiffPanelProps } from "./ScmDiffPanel";

const RESIZE_DIRS: readonly ResizeDirection[] = ["n", "s", "e", "w", "nw", "ne", "sw", "se"];

/**
 * 监测 SCM 主体容器宽度：
 * 桌面端右栏较窄（< 680px）时切换为单栏列表 + 浮窗看 Diff，拉宽后自动恢复栏内并列分栏。
 */
export function useScmCompactLayout(
	bodyRef: RefObject<HTMLDivElement | null>,
	active: boolean,
	isNarrow: boolean,
): { useDiffDrawer: boolean } {
	const [width, setWidth] = useState(0);

	useEffect(() => {
		const el = bodyRef.current;
		if (!el) return;
		const measure = () => {
			const next = Math.round(el.getBoundingClientRect().width);
			setWidth((prev) => (prev === next ? prev : next));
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
		useDiffDrawer: shouldUseScmDiffDrawer(width, isNarrow),
	};
}

export interface ScmDiffDrawerProps extends Omit<
	ScmDiffPanelProps,
	"isNarrow" | "onClose" | "onHeaderPointerDown" | "onHeaderDoubleClick" | "fullscreen" | "onToggleFullscreen"
> {
	open: boolean;
	/** 命令面板打开时暂不抢占 Escape 键 */
	escapeDisabled?: boolean;
	onClose: () => void;
}

/**
 * 与文件预览弹窗（FilePreview）一致的桌面非模态浮窗：
 * - 背景透传，不阻塞右侧文件列表与聊天输入框操作；
 * - 支持标题栏拖拽移动、8 方向边缘缩放、全屏切换、记忆位置与尺寸（scm-diff）；
 * - 接入统一浮层叠栈（点击置顶）与 Escape 快捷键叠栈。
 */
export function ScmDiffDrawer({ open, escapeDisabled = false, onClose, ...diffProps }: ScmDiffDrawerProps) {
	const t = useT();
	const [fullscreen, setFullscreen] = useState(false);
	const { zIndex, bringToFront } = useOverlayZIndexHandle(open);
	const { modalRef, canManipulate, hasCustomGeometry, geometryStyle, startMove, startResize } = useModalGeometry({
		storageKey: "scm-diff",
		open,
		isFullscreen: fullscreen,
	});

	// 每次关闭后复位全屏态，避免下次打开直接铺满
	useEffect(() => {
		if (!open) setFullscreen(false);
	}, [open]);

	const handleEscape = useCallback(() => {
		if (fullscreen) {
			setFullscreen(false);
		} else {
			onClose();
		}
	}, [fullscreen, onClose]);

	useEscapeKey(handleEscape, open && !escapeDisabled);

	const toggleFullscreen = useCallback(() => {
		setFullscreen((f) => !f);
	}, []);

	if (!open || typeof document === "undefined") return null;

	return createPortal(
		<div
			className={`scm-diff-overlay${fullscreen ? " fullscreen" : ""}`}
			style={{ zIndex }}
			onClick={(e) => {
				if (fullscreen && e.target === e.currentTarget) setFullscreen(false);
			}}
		>
			<div
				ref={modalRef}
				className={`scm-diff-window${fullscreen ? " fullscreen" : ""}${hasCustomGeometry ? " has-custom-geo" : ""}`}
				style={geometryStyle}
				role="dialog"
				aria-label={t("scmDiff")}
				onPointerDown={bringToFront}
				onClick={(e) => e.stopPropagation()}
			>
				{canManipulate &&
					RESIZE_DIRS.map((dir) => (
						<div
							key={dir}
							className={`modal-resize-handle modal-resize-${dir}`}
							onPointerDown={(e) => startResize(dir, e)}
						/>
					))}
				<ScmDiffPanel
					{...diffProps}
					isNarrow={false}
					fullscreen={fullscreen}
					onToggleFullscreen={toggleFullscreen}
					onHeaderPointerDown={canManipulate ? startMove : undefined}
					onHeaderDoubleClick={toggleFullscreen}
					onClose={onClose}
				/>
			</div>
		</div>,
		document.body,
	);
}
