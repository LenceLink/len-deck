import {
	memo,
	useMemo,
	useRef,
	type ComponentType,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { FiFileText, FiImage } from "react-icons/fi";
import { openContextMenu } from "../../context-menu-state";
import { useT } from "../../i18n";
import { openToolInfo } from "../../tool-info-state";
import { openToolInspector } from "../../tool-inspector-state";
import { isBashToolName, resolveToolHeadline, resolveToolSemanticKind, toolArgHints } from "../../tool-args";
import { deriveToolCallState, formatToolCallStatusLabel } from "../../tool-call-state";
import type { UiImageBlock, UiToolCallBlock } from "../../types";
import { createHostSlotEntry, type UiSlotEntry } from "../../ui-slots";
import { PRESENT_FILES_TOOL_NAME } from "../../../../server/tool-manager.js";
import { parsePresentArgs } from "../../present-items";
import { tryOpenPresentPreview, useToolInspectorLiveSync, type ToolView } from "./ToolCallExtras";

/** 极简行文（flow）模式下的工具微胶囊：只渲染卡头，点击按需唤起检查器。 */
export const ToolCallCapsule = memo(function ToolCallCapsule({
	block,
	view,
	onKillBash,
	uiContextToolCall,
	onUiAction,
	rootRef,
	toolIcon,
	toolIconClass,
	StatusBadge,
}: {
	block: UiToolCallBlock;
	view: ToolView;
	onKillBash?: () => void;
	uiContextToolCall?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	rootRef: RefObject<HTMLDivElement | null>;
	toolIcon: (name: string) => ReactNode;
	toolIconClass: (name: string) => string;
	StatusBadge: ComponentType<{
		isError: boolean;
		done: boolean;
		isActive: boolean;
		statusLabel: string;
		exitHint: string;
	}>;
}) {
	const t = useT();
	const isPresent = block.name === PRESENT_FILES_TOOL_NAME || resolveToolSemanticKind(block.name) === "present";
	const isBash = isBashToolName(block.name);

	// 记忆最近一次已知耗时，防止流式结束瞬间耗时短闪消失（与 ToolCallCard 对齐）
	const durationMsRef = useRef<number | undefined>(undefined);
	const toolState = deriveToolCallState(view, durationMsRef.current);
	if (toolState.durationMs !== undefined) durationMsRef.current = toolState.durationMs;
	const isBashRunning = isBash && toolState.isRunning;
	const { statusClass, durationMs, duration, timeRange, exitHint, isError, isDone: done, isActive } = toolState;
	const statusLabel = formatToolCallStatusLabel(toolState, t);
	const hints = toolArgHints(block.argumentsText);
	const headline = resolveToolHeadline({ name: block.name, argumentsText: block.argumentsText, hints });
	const inspectorTitle = headline ? `${block.name}(${headline.text})` : `${block.name}()`;

	useToolInspectorLiveSync({
		blockId: block.id,
		view,
		title: inspectorTitle,
		args: block.argumentsText,
		hints,
		statusClass,
		statusLabel,
		duration,
		durationMs,
		startTimestamp: timeRange.start,
		endTimestamp: timeRange.end,
		exitHint,
		isError,
		isBash,
		onKillBash,
		t,
	});

	const hasImages = useMemo(() => {
		const content = view.result?.content;
		if (!Array.isArray(content)) return false;
		return content.some((b) => b.type === "image");
	}, [view.result?.content]);

	const hasMarkdown = useMemo(() => {
		const content = view.result?.content;
		if (!Array.isArray(content)) return false;
		for (const b of content) {
			if (b.type === "text" && typeof (b as { text?: unknown }).text === "string") {
				const str = (b as { text: string }).text;
				if (/(?:```|#\s+|\|\s*[-:]+\s*\|)/m.test(str.slice(0, 500))) return true;
			}
		}
		return false;
	}, [view.result?.content]);

	const onHeadContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
		const baseEntries = uiContextToolCall ?? [];
		const entries: UiSlotEntry[] = [];
		if (isBash && onKillBash) {
			entries.push(
				createHostSlotEntry({
					id: "host:kill-bash",
					slot: "contextmenu.toolcall",
					label: t("toolInspectorStopBash"),
					icon: "■",
					kind: "action",
					order: -1,
					when: isBashRunning ? undefined : ["disabled"],
				}),
			);
		}
		entries.push(...baseEntries);
		if (entries.length === 0) return;

		e.preventDefault();
		e.stopPropagation();
		openContextMenu({
			x: e.clientX,
			y: e.clientY,
			slot: "contextmenu.toolcall",
			target: { id: block.id, kind: "toolcall", label: block.name },
			entries,
			onHostAction: (entry) => {
				if (entry.id === "host:kill-bash") {
					onKillBash?.();
					return undefined;
				}
				if (entry.id === "host:tool-info") {
					openToolInfo(block.name);
					return undefined;
				}
				onUiAction?.(entry);
				return undefined;
			},
		});
	};

	const handleOpenInspector = () => {
		const currentRaw = view.result
			? view.result.content.map((b) => (b.type === "text" ? b.text : "")).join("")
			: (view.liveOutput ?? "");
		const currentOutput = currentRaw.replace(/…\[LIVE_OMIT:(\d+)\]…\n/, (_, n) => t("liveOutputOmitted", { n }));

		const currentImages = (view.result?.content ?? [])
			.filter(
				(b): b is UiImageBlock =>
					b.type === "image" &&
					typeof (b as UiImageBlock).dataUrl === "string" &&
					(((b as UiImageBlock).dataUrl as string).startsWith("data:") ||
						((b as UiImageBlock).dataUrl as string).startsWith("/")),
			)
			.map((b) => b.dataUrl as string);

		const currentPresentArgs = isPresent ? parsePresentArgs(block.argumentsText) : null;

		openToolInspector({
			isThinking: false,
			name: block.name,
			title: inspectorTitle,
			status: statusLabel,
			statusClass,
			duration,
			durationMs,
			startTimestamp: timeRange.start,
			endTimestamp: timeRange.end,
			exitHint,
			hints,
			args: block.argumentsText || "",
			rawOutput: currentRaw,
			output: currentOutput,
			details: view.result?.details,
			images: currentImages,
			isError,
			toolCallId: view.result?.toolCallId ?? block.id,
			resultTimestamp: view.result?.timestamp,
			onKillBash: isBash ? onKillBash : undefined,
			presentData:
				isPresent && currentPresentArgs
					? {
							title: currentPresentArgs.title,
							note: currentPresentArgs.note,
							items: currentPresentArgs.items,
						}
					: null,
		});
	};

	const handleClick = (e?: ReactMouseEvent | ReactKeyboardEvent) => {
		if (isPresent && !e?.altKey) {
			if (tryOpenPresentPreview(block.argumentsText, view.result?.details)) {
				return;
			}
		}
		handleOpenInspector();
	};

	return (
		<div
			ref={rootRef}
			className={`toolcall ${statusClass}`}
			onClick={(e) => {
				e.preventDefault();
				e.stopPropagation();
				handleClick(e);
			}}
			onContextMenu={onHeadContextMenu}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					handleClick(e);
				}
			}}
			role="button"
			tabIndex={0}
			title={`${block.name}(${headline ? headline.text : ""}) · ${statusLabel}`}
		>
			<div className="toolcall-head chead">
				<span className={`toolcall-icon chead-icon ${toolIconClass(block.name)}`}>{toolIcon(block.name)}</span>
				<span className="toolcall-name chead-title">{block.name}</span>
				<StatusBadge isError={isError} done={done} isActive={isActive} statusLabel={statusLabel} exitHint={exitHint} />
				{hasImages && (
					<span className="toolcall-out-badge img" title={t("toolImageZoom")} aria-label="image output">
						<FiImage />
					</span>
				)}
				{hasMarkdown && (
					<span className="toolcall-out-badge md" title={t("toolCallContainsMarkdown")} aria-label="markdown output">
						<FiFileText />
					</span>
				)}
			</div>
		</div>
	);
});
