import {
	memo,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ComponentType,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { openContextMenu } from "../../context-menu-state";
import { isFileMutationTool, isFileReadTool, parseFileMutationArgs } from "../../file-diff";
import { useT } from "../../i18n";
import { parsePresentArgs } from "../../present-items";
import {
	isBashToolName,
	isQuestionnaireToolName,
	parseCodemodeArgs,
	parseDelegateArgs,
	parseQuestionnaireArgs,
	resolveToolHeadline,
	resolveToolSemanticKind,
	toolArgHints,
} from "../../tool-args";
import { deriveToolCallState, formatToolCallStatusLabel } from "../../tool-call-state";
import { openToolInfo } from "../../tool-info-state";
import { isFlowMode, openToolInspector } from "../../tool-inspector-state";
import type { UiImageBlock, UiToolCallBlock } from "../../types";
import { createHostSlotEntry, type UiSlotEntry } from "../../ui-slots";
import { useCopyFeedback } from "../../use-copy-feedback";
import { PRESENT_FILES_TOOL_NAME } from "../../../../server/tool-manager.js";
import { CollapsibleHead } from "../CollapsibleHead";
import { FileChangeCard } from "../FileChangeCard";
import { PresentedFiles } from "../PresentedFiles";
import { QuestionnaireCard } from "../QuestionnaireCard";
import { dispatchOpenToolDiff } from "../tool-diff-events";
import {
	ToolCallCardHead,
	ToolCallFooter,
	ToolCallOutput,
	ToolCallTimeFooter,
	ToolResultImages,
} from "./ToolCallCardParts";
import {
	CodemodeCard,
	DelegateBrief,
	TerminalCommand,
	ToolSearchDetails,
	tryOpenPresentPreview,
	useToolInspectorLiveSync,
	type ToolView,
} from "./ToolCallExtras";

/** 常规桌面模式下的完整工具卡（可折叠，展开后含参数、输出、文件变更等）。 */
export const ToolCallCard = memo(function ToolCallCard({
	block,
	view,
	onKillBash,
	wrap = true,
	showImages = true,
	forceOpen = false,
	uiContextToolCall,
	uiToolCardFooter,
	onUiAction,
	rootRef,
	toolIcon,
	toolIconClass,
	StatusBadge,
}: {
	block: UiToolCallBlock;
	view: ToolView;
	onKillBash?: () => void;
	wrap?: boolean;
	showImages?: boolean;
	forceOpen?: boolean;
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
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
	const [open, setOpen] = useState<boolean | null>(null);
	const isPresent = block.name === PRESENT_FILES_TOOL_NAME || resolveToolSemanticKind(block.name) === "present";
	const expanded = open ?? (isPresent ? true : wrap);
	const shown = expanded || forceOpen;
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const { copied: outputCopied, copy: copyOutput } = useCopyFeedback({ duration: 1200 });

	const durationMsRef = useRef<number | undefined>(undefined);
	const statusDuration = view.status?.durationMs;
	const resultDuration = (view.result as unknown as { durationMs?: number } | undefined)?.durationMs;
	useEffect(() => {
		if (statusDuration !== undefined) durationMsRef.current = statusDuration;
		if (typeof resultDuration === "number") durationMsRef.current = resultDuration;
	}, [statusDuration, resultDuration]);

	const toolState = deriveToolCallState(view, durationMsRef.current);
	const isBash = isBashToolName(block.name);
	const isBashRunning = isBash && toolState.isRunning;
	const {
		statusClass,
		durationMs,
		duration,
		timeRange,
		exitHint,
		isError,
		isRunning: running,
		isWaitingModel: waitingModel,
		isActive,
		isDone: done,
	} = toolState;
	const statusLabel = formatToolCallStatusLabel(toolState, t);

	const outputPreRef = useRef<HTMLPreElement>(null);
	const outputStickRef = useRef(true);

	const rawOutput = useMemo(() => {
		if (!shown) return "";
		return view.result
			? view.result.content.map((b) => (b.type === "text" ? b.text : "")).join("")
			: (view.liveOutput ?? "");
	}, [shown, view.result, view.liveOutput]);

	const output = useMemo(() => {
		if (!shown || !rawOutput) return "";
		return rawOutput.replace(/…\[LIVE_OMIT:(\d+)\]…\n/, (_, n) => t("liveOutputOmitted", { n }));
	}, [shown, rawOutput, t]);

	// 绘制前同步吸底，避免工具输出展开或流式更新时先画首行再跳到底
	useLayoutEffect(() => {
		if (shown && isActive && outputStickRef.current && outputPreRef.current) {
			outputPreRef.current.scrollTop = outputPreRef.current.scrollHeight;
		}
	}, [shown, output, isActive]);

	const resultImages = useMemo(() => {
		if (!showImages) return [];
		const content = view.result?.content ?? [];
		return content.filter(
			(b): b is UiImageBlock =>
				b.type === "image" &&
				typeof (b as UiImageBlock).dataUrl === "string" &&
				(((b as UiImageBlock).dataUrl as string).startsWith("data:") ||
					((b as UiImageBlock).dataUrl as string).startsWith("/")),
		);
	}, [showImages, view.result]);

	const semanticKind = resolveToolSemanticKind(block.name);
	const isDelegate = semanticKind === "delegate";
	const delegateArgs = useMemo(() => {
		if (!isDelegate || !shown) return {};
		return parseDelegateArgs(block.argumentsText);
	}, [isDelegate, shown, block.argumentsText]);

	const isCodemode = semanticKind === "codemode";
	const codemodeArgs = useMemo(
		() => (isCodemode && shown ? parseCodemodeArgs(block.argumentsText) : null),
		[isCodemode, shown, block.argumentsText],
	);

	// codebuddy-acp 等引擎上报驼峰 AskUserQuestion，需归一化后命中问卷卡片分支
	const isQuestionnaire = isQuestionnaireToolName(block.name);
	const questionnaireArgs = useMemo(
		() => (isQuestionnaire && shown ? parseQuestionnaireArgs(block.argumentsText) : null),
		[isQuestionnaire, shown, block.argumentsText],
	);

	const isFileChange = isFileMutationTool(block.name);
	const isFileRead = isFileReadTool(block.name);

	const fileChangeData = useMemo(() => {
		if (!isFileChange) return null;
		return parseFileMutationArgs(block.name, block.argumentsText, view.result?.details, output);
	}, [isFileChange, block.name, block.argumentsText, view.result?.details, output]);

	const hasImages = resultImages.length > 0;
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

	const presentArgs = useMemo(
		() => (isPresent && shown ? parsePresentArgs(block.argumentsText) : null),
		[isPresent, shown, block.argumentsText],
	);

	const detailsObj =
		isDelegate && view.result && typeof view.result.details === "object"
			? (view.result.details as Record<string, unknown> | null)
			: null;
	const detailsConv = (detailsObj?.convId ?? detailsObj?.sessionId ?? detailsObj?.agentId) as string | undefined;

	const delegateConvId = useMemo(() => {
		if (!isDelegate) return undefined;
		if (detailsConv) return detailsConv;
		const text = view.result?.content?.[0];
		if (text && typeof text === "object" && "text" in text && typeof (text as { text: unknown }).text === "string") {
			return /sa-[0-9a-f]{8}/.exec((text as { text: string }).text)?.[0];
		}
		return undefined;
	}, [isDelegate, detailsConv, view.result?.content]);

	const hints = toolArgHints(block.argumentsText);
	const bashCommand = isBashToolName(block.name) ? hints.command : undefined;
	const headline = resolveToolHeadline({
		name: block.name,
		argumentsText: block.argumentsText,
		hints,
		isCollapsed: !shown,
	});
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

	const copyArgs = () => {
		if (block.argumentsText) {
			void copy(block.argumentsText);
		}
	};

	const onHeadContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
		const el = e.target;
		if (el instanceof Element && el.closest("pre, code, a, input, textarea, [contenteditable='true']")) return;
		const sel = window.getSelection?.();
		if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;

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

	const isFlow = false;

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

	const handleFlowClick = (e?: ReactMouseEvent | ReactKeyboardEvent) => {
		if (isFileChange && fileChangeData && !e?.altKey) {
			dispatchOpenToolDiff(fileChangeData);
			return;
		}
		if (isPresent && !e?.altKey) {
			if (tryOpenPresentPreview(block.argumentsText, view.result?.details)) {
				return;
			}
		}
		handleOpenInspector();
	};

	const handleToggle = () => {
		if (isFlowMode(rootRef.current)) {
			handleFlowClick();
			return;
		}
		setOpen(!expanded);
	};

	return (
		<div
			ref={rootRef}
			className={`toolcall ${statusClass}${resultImages.length > 0 ? " has-images" : ""}`}
			onClick={(e) => {
				if (!isFlowMode(rootRef.current)) return;
				const target = e.target as HTMLElement | null;
				if (
					target?.closest("button, a, .toolcall-kill, .toolcall-open, .toolcall-image, .file-diff-action-btn, .btn-tag")
				) {
					return;
				}
				e.preventDefault();
				e.stopPropagation();
				handleFlowClick(e);
			}}
		>
			<CollapsibleHead
				open={!isFlow && shown}
				headClassName="toolcall-head"
				toggleClassName="toolcall-toggle"
				titleText={shown ? t("collapseMsg") : t("expandMsg")}
				onToggle={handleToggle}
				onHeadContextMenu={onHeadContextMenu}
				icon={toolIcon(block.name)}
				iconClassName={toolIconClass(block.name)}
				titleClassName="toolcall-name"
				after={
					<ToolCallCardHead
						isError={isError}
						done={done}
						isActive={isActive}
						statusLabel={statusLabel}
						exitHint={exitHint}
						StatusBadge={StatusBadge}
						hasImages={hasImages}
						hasMarkdown={hasMarkdown}
						duration={duration}
						headline={headline}
						isFileRead={isFileRead}
						isFileChange={isFileChange}
						hints={hints}
						fileChangeData={fileChangeData}
						copied={copied}
						onCopyArgs={copyArgs}
						isBashRunning={isBashRunning}
						onKillBash={onKillBash}
						isDelegate={isDelegate}
						delegateConvId={delegateConvId}
					/>
				}
			>
				{block.name}
			</CollapsibleHead>
			{resultImages.length > 0 && <ToolResultImages images={resultImages} />}
			{!isFlow && shown && (
				<div className="toolcall-body">
					{isPresent && presentArgs ? (
						<PresentedFiles
							args={presentArgs}
							details={view.result?.details}
							toolCallId={view.result?.toolCallId ?? block.id}
							resultTimestamp={view.result?.timestamp}
						/>
					) : isDelegate ? (
						<DelegateBrief args={delegateArgs} />
					) : isCodemode && codemodeArgs?.code ? (
						<CodemodeCard
							code={codemodeArgs.code}
							options={codemodeArgs.options}
							details={view.result?.details}
							output={output}
						/>
					) : isQuestionnaire && questionnaireArgs ? (
						<QuestionnaireCard
							questions={questionnaireArgs.questions}
							details={view.result?.details}
							output={output}
							isError={isError}
							waiting={isActive}
						/>
					) : isFileChange ? (
						<FileChangeCard
							toolName={block.name}
							argumentsText={block.argumentsText}
							details={view.result?.details}
							output={output}
							isError={isError}
							onOpenInspector={handleOpenInspector}
						/>
					) : (
						block.name !== "hook" &&
						block.argumentsText && (
							<div className="toolcall-args">
								{bashCommand ? <TerminalCommand command={bashCommand} /> : <pre>{block.argumentsText}</pre>}
							</div>
						)
					)}
					{block.name === "tool_search" && <ToolSearchDetails details={view.result?.details} />}
					{output.length > 0 && !(isQuestionnaire && questionnaireArgs) && (
						<ToolCallOutput
							output={output}
							isError={isError}
							isActive={isActive}
							copied={outputCopied}
							onCopy={() => void copyOutput(output)}
							preRef={outputPreRef}
							stickRef={outputStickRef}
						/>
					)}
					{running && output.length === 0 && (
						<div className="toolcall-waiting">
							<span className="cursor" /> {t("waitingOutput")}
						</div>
					)}
					{waitingModel && output.length === 0 && (
						<div className="toolcall-waiting">
							<span className="cursor" /> {t("waitingModel")}
						</div>
					)}
					{(timeRange.start !== undefined || timeRange.end !== undefined) && (
						<ToolCallTimeFooter timeRange={timeRange} />
					)}
					{uiToolCardFooter && uiToolCardFooter.length > 0 && (
						<ToolCallFooter footer={uiToolCardFooter} onUiAction={onUiAction} />
					)}
				</div>
			)}
		</div>
	);
});
