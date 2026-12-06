import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useCopyFeedback } from "../use-copy-feedback";
import {
	FiBookOpen,
	FiCheck,
	FiCode,
	FiCompass,
	FiCopy,
	FiCpu,
	FiEdit2,
	FiEdit3,
	FiFileText,
	FiGlobe,
	FiHelpCircle,
	FiLayers,
	FiMaximize2,
	FiMessageSquare,
	FiMinimize2,
	FiPackage,
	FiSearch,
	FiTerminal,
	FiUsers,
	FiX,
	FiZap,
} from "react-icons/fi";
import { useT } from "../i18n";
import { closeToolInspector, useToolInspectorState, type ToolInspectorState } from "../tool-inspector-state";
import { useOverlayZIndex } from "../overlay-stack";
import { isFileMutationTool } from "../file-diff";
import { Markdown } from "./Markdown";
import {
	InspectorTimeText,
	resolveInspectorStatus as resolveInspectorStatusImpl,
} from "./tool-inspector/inspector-shared";
import { BashInspectorDialog } from "./tool-inspector/BashInspectorDialog";
import { ReadInspectorDialog } from "./tool-inspector/ReadInspectorDialog";
import { FileDiffInspectorDialog } from "./tool-inspector/FileDiffInspectorDialog";
import { GenericInspectorDialog } from "./tool-inspector/GenericInspectorDialog";

const TOOL_ICONS: Record<string, ReactNode> = {
	bash: <FiTerminal />,
	skill: <FiBookOpen />,
	read: <FiFileText />,
	write: <FiEdit3 />,
	edit: <FiEdit2 />,
	grep: <FiSearch />,
	find: <FiCompass />,
	codemode: <FiZap />,
	eval: <FiCode />,
	lsp: <FiCode />,
	tool_search: <FiSearch />,
	conversation: <FiUsers />,
	delegate_task: <FiLayers />,
	present_files: <FiPackage />,
	browser_search: <FiSearch />,
	browser_use: <FiGlobe />,
	ask_user_question: <FiHelpCircle />,
	ask_question: <FiHelpCircle />,
	conversation_read: <FiMessageSquare />,
};

/**
 * 检查器状态机单源已下沉到 inspector-shared，这里保留同名导出供既有入口/单测继续使用。
 */
export function resolveInspectorStatus(state: ToolInspectorState, t: ReturnType<typeof useT>) {
	return resolveInspectorStatusImpl(state, t);
}

export function ToolInspectorModal() {
	const state = useToolInspectorState();
	if (!state || typeof document === "undefined") return null;
	return <ToolInspectorPortal state={state} />;
}

/**
 * 详情弹窗自己的叠栈层号要罩住里面的所有子浮层：用一个 fixed 壳子开 stacking context，
 * 内部背景层/全屏视图就算写了 z-index 100000+ 也只在这个壳子里排序。
 */
function ToolInspectorPortal({ state }: { state: ToolInspectorState }) {
	const zIndex = useOverlayZIndex();
	return createPortal(
		<div className="overlay-layer" style={{ zIndex }}>
			<ToolInspectorRouter state={state} />
		</div>,
		document.body,
	);
}

function ToolInspectorRouter({ state }: { state: ToolInspectorState }) {
	const [isMaximized, setIsMaximized] = useState(false);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopPropagation();
				closeToolInspector();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const onToggleMaximize = () => setIsMaximized((prev) => !prev);

	if (state.isThinking) {
		return <ThinkingInspectorDialog state={state} isMaximized={isMaximized} onToggleMaximize={onToggleMaximize} />;
	}

	const name = state.name || "";

	const isFileChange = isFileMutationTool(name);
	if (isFileChange) {
		return <FileDiffInspectorDialog state={state} isMaximized={isMaximized} onToggleMaximize={onToggleMaximize} />;
	}

	if (name === "bash") {
		return <BashInspectorDialog state={state} isMaximized={isMaximized} onToggleMaximize={onToggleMaximize} />;
	}

	const isReadOrSearch =
		name === "read" || name === "ls" || name === "grep" || name === "find" || name === "tool_search";
	if (isReadOrSearch) {
		return (
			<ReadInspectorDialog
				state={state}
				isMaximized={isMaximized}
				onToggleMaximize={onToggleMaximize}
				toolIcons={TOOL_ICONS}
			/>
		);
	}

	return (
		<GenericInspectorDialog
			state={state}
			isMaximized={isMaximized}
			onToggleMaximize={onToggleMaximize}
			toolIcons={TOOL_ICONS}
		/>
	);
}

function ThinkingInspectorDialog({
	state,
	isMaximized,
	onToggleMaximize,
}: {
	state: ToolInspectorState;
	isMaximized: boolean;
	onToggleMaximize: () => void;
}) {
	const t = useT();
	const { copy, copied } = useCopyFeedback({ duration: 1200 });
	const text = state.thinking || state.output || "";
	const chars = text.length;
	const lines = text ? text.split("\n").length : 0;
	// 流式时自动跟随到底部；用户手动上翻后不再强行拉回
	const bodyRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	useEffect(() => {
		stickRef.current = true;
	}, [state.toolCallId]);
	useLayoutEffect(() => {
		if (!state.streaming) return;
		const el = bodyRef.current;
		if (!el || !stickRef.current) return;
		el.scrollTop = el.scrollHeight;
	}, [text, state.streaming]);

	return (
		<div
			className={`tool-inspector-backdrop pi-we-inspector-backdrop open${isMaximized ? " is-maximized" : ""}`}
			onClick={(e) => {
				if (e.target === e.currentTarget) closeToolInspector();
			}}
		>
			<div
				className={`tool-inspector-dialog pi-we-inspector-dialog is-file-diff${isMaximized ? " is-maximized" : ""}`}
				role="dialog"
				aria-modal="true"
			>
				<div className="file-diff-inspector-header" onDoubleClick={onToggleMaximize}>
					<div className="file-diff-inspector-title-group">
						<FiCpu className="file-diff-file-icon" />
						<span className="file-diff-path">{t("toolInspectorThinkingSection").replace(/^💭\s*/, "")}</span>
						<span className="file-diff-lang">{t("toolInspectorStats", { chars, lines })}</span>
						<span className={`file-diff-status-pill ${state.streaming ? "run" : "ok"}`}>
							{state.streaming ? t("toolInspectorThinkingStatusRunning") : t("toolInspectorThinkingStatusDone")}
						</span>
					</div>

					<div className="file-diff-inspector-actions">
						<button
							type="button"
							className={`file-diff-action-btn${copied ? " copied" : ""}`}
							title={copied ? t("toolInspectorCopied") : t("toolInspectorCopyAll")}
							onClick={(e) => {
								e.stopPropagation();
								void copy(text);
							}}
						>
							{copied ? <FiCheck /> : <FiCopy />}
						</button>
						<button
							type="button"
							className="file-diff-action-btn"
							title={isMaximized ? t("diffRestoreScreen") : t("diffFullscreen")}
							onClick={(e) => {
								e.stopPropagation();
								onToggleMaximize();
							}}
						>
							{isMaximized ? <FiMinimize2 /> : <FiMaximize2 />}
						</button>
						<button
							type="button"
							className="file-diff-action-btn"
							title={`${t("close")} (ESC)`}
							onClick={(e) => {
								e.stopPropagation();
								closeToolInspector();
							}}
						>
							<FiX />
						</button>
					</div>
				</div>

				<div
					className="file-diff-inspector-body"
					ref={bodyRef}
					onWheel={(e) => {
						if (e.deltaY < 0) stickRef.current = false;
						else if (e.deltaY > 0 && bodyRef.current) {
							const el = bodyRef.current;
							if (el.scrollHeight - el.scrollTop - el.clientHeight < 32) stickRef.current = true;
						}
					}}
					onScroll={(e) => {
						const el = e.currentTarget;
						if (el.scrollHeight - el.scrollTop - el.clientHeight < 24) stickRef.current = true;
					}}
				>
					<div className="thinking-inspector-content">
						{text ? (
							<div className="markdown thinking-markdown">
								<Markdown text={text} />
								{state.streaming && <span className="stream-cursor" />}
							</div>
						) : (
							<div className="diff-empty-tip">{t("toolInspectorEmptyThinking")}</div>
						)}
					</div>
				</div>

				<div className="file-diff-inspector-footer">
					<div className="file-diff-footer-status">
						<span className="file-diff-status-icon">💭</span>
						<span className="file-diff-status-text">
							{state.streaming
								? t("toolInspectorThinkingFooterRunning")
								: t("toolInspectorThinkingFooterLines", { lines })}
						</span>
					</div>
					<div className="file-diff-footer-meta">
						<InspectorTimeText state={state} />
					</div>
				</div>
			</div>
		</div>
	);
}
