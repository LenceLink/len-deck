import { memo, useRef } from "react";
import { FiCheck, FiMinus, FiX } from "react-icons/fi";
import { useFlowStreamMode } from "../flow-mode";
import { isFlowMode } from "../tool-inspector-state";
import { toolIcon, toolIconClass } from "../tool-visual";
import type { UiToolCallBlock } from "../types";
import type { UiSlotEntry } from "../ui-slots";
import { HalfRingSpinner } from "./HalfRingSpinner";
import { ToolCallCapsule } from "./tool-call/ToolCallCapsule";
import { ToolCallCard } from "./tool-call/ToolCallCard";
import { type ToolView } from "./tool-call/ToolCallExtras";

// 公开符号（ToolView / TerminalCommand / ToolSearchDetails / DelegateBrief / CodemodeCard / formatDuration）
// 均从子模块迁出，此处统一 re-export，保持对外契约不变。
export type { ToolView } from "./tool-call/ToolCallExtras";
export {
	CodemodeCard,
	DelegateBrief,
	TerminalCommand,
	ToolSearchDetails,
	formatDuration,
} from "./tool-call/ToolCallExtras";

type KillBashHandler = () => void;

export interface ToolCallBlockProps {
	block: UiToolCallBlock;
	view: ToolView;
	onKillBash?: KillBashHandler;
	wrap?: boolean;
	showImages?: boolean;
	forceOpen?: boolean;
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}

/**
 * 工具状态图标：错误 / 完成 / 运行中（半圆环）/ 未开始。
 * 该组件定义在主文件并作为 props 下发子组件，避免子组件反向 import 造成循环依赖。
 */
function ToolStatusBadge({
	isError,
	done,
	isActive,
	statusLabel,
	exitHint,
}: {
	isError: boolean;
	done: boolean;
	isActive: boolean;
	statusLabel: string;
	exitHint: string;
}) {
	return (
		<span
			className="toolcall-status"
			title={exitHint ? `${statusLabel} · ${exitHint}` : statusLabel}
			aria-label={exitHint ? `${statusLabel} · ${exitHint}` : statusLabel}
		>
			{isError ? <FiX /> : done ? <FiCheck /> : isActive ? <HalfRingSpinner /> : <FiMinus />}
		</span>
	);
}

export const ToolCallBlock = memo(function ToolCallBlock(props: ToolCallBlockProps) {
	const rootRef = useRef<HTMLDivElement>(null);
	const flowStreamMode = useFlowStreamMode();
	const isFlow = flowStreamMode || isFlowMode(rootRef.current);

	if (isFlow) {
		return (
			<ToolCallCapsule
				block={props.block}
				view={props.view}
				onKillBash={props.onKillBash}
				uiContextToolCall={props.uiContextToolCall}
				onUiAction={props.onUiAction}
				rootRef={rootRef}
				toolIcon={toolIcon}
				toolIconClass={toolIconClass}
				StatusBadge={ToolStatusBadge}
			/>
		);
	}
	return (
		<ToolCallCard
			{...props}
			rootRef={rootRef}
			toolIcon={toolIcon}
			toolIconClass={toolIconClass}
			StatusBadge={ToolStatusBadge}
		/>
	);
});
