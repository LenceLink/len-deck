import "../styles/tool-inspector.css";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FiCheck, FiCopy, FiCpu, FiMaximize2, FiMinimize2, FiX } from "react-icons/fi";
import { useCopyFeedback } from "../use-copy-feedback";
import { useT } from "../i18n";
import { closeToolInspector, useToolInspectorState, type ToolInspectorState } from "../tool-inspector-state";
import { useOverlayZIndex } from "../overlay-stack";
import { isFileMutationTool } from "../file-diff";
import { resolveToolSemanticKind } from "../tool-args";
import { toolIcon } from "../tool-visual";
import { Markdown } from "./Markdown";
import {
	InspectorTimeText,
	resolveInspectorStatus as resolveInspectorStatusImpl,
	useInspectorAutoScroll,
} from "./tool-inspector/inspector-shared";
import { BashInspectorDialog } from "./tool-inspector/BashInspectorDialog";
import { ReadInspectorDialog } from "./tool-inspector/ReadInspectorDialog";
import { FileDiffInspectorDialog } from "./tool-inspector/FileDiffInspectorDialog";
import { GenericInspectorDialog } from "./tool-inspector/GenericInspectorDialog";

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
			if (e.defaultPrevented) return;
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
	const semanticKind = resolveToolSemanticKind(name);

	const isFileChange = isFileMutationTool(name);
	if (isFileChange) {
		return <FileDiffInspectorDialog state={state} isMaximized={isMaximized} onToggleMaximize={onToggleMaximize} />;
	}

	// 按语义类别而非硬编码 pi 工具名路由，agy 的 run_command / read_file 等别名同样命中。
	if (semanticKind === "shell") {
		return <BashInspectorDialog state={state} isMaximized={isMaximized} onToggleMaximize={onToggleMaximize} />;
	}

	if (semanticKind === "read" || semanticKind === "search") {
		return (
			<ReadInspectorDialog
				state={state}
				isMaximized={isMaximized}
				onToggleMaximize={onToggleMaximize}
				toolIcon={toolIcon}
			/>
		);
	}

	return (
		<GenericInspectorDialog
			state={state}
			isMaximized={isMaximized}
			onToggleMaximize={onToggleMaximize}
			toolIcon={toolIcon}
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
	// 流式时自动跟随到底部；用户通过滚轮、触摸或拖动滚动条上翻后不再强行拉回
	const bodyScrollProps = useInspectorAutoScroll<HTMLDivElement>({
		active: Boolean(state.streaming),
		content: text,
		resetKey: state.toolCallId,
	});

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

				<div className="file-diff-inspector-body" {...bodyScrollProps}>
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
