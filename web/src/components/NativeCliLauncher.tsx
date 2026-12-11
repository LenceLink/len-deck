import { createPortal } from "react-dom";
import { FiCommand } from "react-icons/fi";
import { useAppField } from "../app-globals";
import { useT } from "../i18n";
import { useDraggablePopover } from "../use-draggable-popover";

/**
 * 「新建 CLI 对话」浮动入口（独立组件）。
 *
 * 从顶栏内联 chip 拆出来：不再占用顶栏横向空间，改为挂在 body 上的浮层按钮，
 * 可直接按住拖动（触屏 / 鼠标同一套 pointer 逻辑），位置由 useDraggablePopover 自动限制在可视区内。
 * 可用性判定与 NativeCliCreateEntry 保持一致：终端标签关闭或未注入回调时不渲染。
 */
export function NativeCliLauncher({
	cwd,
	onCreateCli,
}: {
	/** 指定新建对话的工作目录；缺省时由上层回落到当前工作区 */
	cwd?: string;
	onCreateCli?: (cwd?: string) => void;
}) {
	const t = useT();
	const tabs = useAppField("tabs");
	const available = Boolean(onCreateCli) && (!tabs || tabs.includes("terminal"));
	const drag = useDraggablePopover<HTMLButtonElement>(available);
	if (!available || !onCreateCli) return null;
	return createPortal(
		<button
			ref={drag.panelRef}
			type="button"
			className={`native-cli-launcher${drag.dragging ? " is-dragging" : ""}`}
			style={drag.style}
			title={t("nativeCliCreate")}
			aria-label={t("nativeCliCreate")}
			onPointerDown={drag.onPointerDown}
			onPointerMove={drag.onPointerMove}
			onPointerUp={drag.onPointerUp}
			onPointerCancel={drag.onPointerCancel}
			onLostPointerCapture={drag.onLostPointerCapture}
			onClickCapture={drag.onClickCapture}
			onClick={() => onCreateCli(cwd)}
		>
			<FiCommand size={16} aria-hidden="true" />
			<span className="native-cli-launcher-label">{t("nativeCli")}</span>
		</button>,
		document.body,
	);
}
