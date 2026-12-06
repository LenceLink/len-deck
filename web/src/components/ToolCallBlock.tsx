import { memo, useRef, type ReactNode } from "react";
import {
	FiArchive,
	FiBookOpen,
	FiBox,
	FiCheck,
	FiCheckSquare,
	FiClock,
	FiCode,
	FiCompass,
	FiDatabase,
	FiEdit2,
	FiEdit3,
	FiFilePlus,
	FiFileText,
	FiFolder,
	FiGitBranch,
	FiGlobe,
	FiHelpCircle,
	FiImage,
	FiLayers,
	FiLock,
	FiMail,
	FiMessageSquare,
	FiMinus,
	FiPackage,
	FiSearch,
	FiServer,
	FiTerminal,
	FiTool,
	FiUsers,
	FiX,
	FiZap,
} from "react-icons/fi";
import { isFlowMode } from "../tool-inspector-state";
import { isQuestionnaireToolName } from "../tool-args";
import type { UiToolCallBlock } from "../types";
import type { UiSlotEntry } from "../ui-slots";
import { PRESENT_FILES_TOOL_NAME } from "../../../server/tool-manager.js";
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

const TOOL_ICONS: Record<string, ReactNode> = {
	bash: <FiTerminal />,
	delegate_task: <FiLayers />,
	conversation: <FiUsers />,
	read: <FiFileText />,
	write: <FiEdit3 />,
	edit: <FiEdit2 />,
	patch: <FiFilePlus />,
	grep: <FiSearch />,
	find: <FiCompass />,
	ls: <FiFolder />,
	codemode: <FiZap />,
	eval: <FiCode />,
	lsp: <FiCode />,
	tool_search: <FiSearch />,
	load_tools: <FiPackage />,
	ask_user_question: <FiHelpCircle />,
	ask_question: <FiHelpCircle />,
	[PRESENT_FILES_TOOL_NAME]: <FiImage />,
	browser_page: <FiGlobe />,
	conversation_read: <FiMessageSquare />,
	claim_files: <FiLock />,
	plan_update: <FiCheckSquare />,
	skill: <FiBookOpen />,
	schedule: <FiClock />,
	compact_context: <FiArchive />,
	mcp_manage: <FiBox />,
	sandbox: <FiBox />,
	worktree: <FiGitBranch />,
	sftp: <FiServer />,
	mail: <FiMail />,
	obs_recall: <FiDatabase />,
};

const DEFAULT_TOOL_ICON: ReactNode = <FiTool />;

const TOOL_ICON_CLASSES: Record<string, string> = {
	bash: "toolcall-icon tc-tone-exec",
	sftp: "toolcall-icon tc-tone-exec",
	read: "toolcall-icon tc-tone-read",
	ls: "toolcall-icon tc-tone-read",
	conversation_read: "toolcall-icon tc-tone-read",
	obs_recall: "toolcall-icon tc-tone-read",
	write: "toolcall-icon tc-tone-edit",
	edit: "toolcall-icon tc-tone-edit",
	patch: "toolcall-icon tc-tone-edit",
	claim_files: "toolcall-icon tc-tone-edit",
	grep: "toolcall-icon tc-tone-search",
	find: "toolcall-icon tc-tone-search",
	tool_search: "toolcall-icon tc-tone-search",
	load_tools: "toolcall-icon tc-tone-search",
	codemode: "toolcall-icon tc-tone-code",
	eval: "toolcall-icon tc-tone-code",
	lsp: "toolcall-icon tc-tone-code",
	skill: "toolcall-icon tc-tone-code",
	compact_context: "toolcall-icon tc-tone-code",
	delegate_task: "toolcall-icon tc-tone-agent",
	conversation: "toolcall-icon tc-tone-agent",
	worktree: "toolcall-icon tc-tone-agent",
	plan_update: "toolcall-icon tc-tone-agent",
	schedule: "toolcall-icon tc-tone-agent",
	ask_user_question: "toolcall-icon tc-tone-ui",
	ask_question: "toolcall-icon tc-tone-ui",
	[PRESENT_FILES_TOOL_NAME]: "toolcall-icon tc-tone-ui",
	browser_page: "toolcall-icon tc-tone-ui",
	mail: "toolcall-icon tc-tone-ui",
	mcp_manage: "toolcall-icon tc-tone-ui",
	sandbox: "toolcall-icon tc-tone-ui",
};

const DEFAULT_TOOL_ICON_CLASS = "toolcall-icon tc-tone-default";

function toolIcon(name: string): ReactNode {
	return TOOL_ICONS[name] ?? (isQuestionnaireToolName(name) ? <FiHelpCircle /> : DEFAULT_TOOL_ICON);
}

function toolIconClass(name: string): string {
	return (
		TOOL_ICON_CLASSES[name] ?? (isQuestionnaireToolName(name) ? "toolcall-icon tc-tone-ui" : DEFAULT_TOOL_ICON_CLASS)
	);
}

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
	const isFlow = isFlowMode(rootRef.current);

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
