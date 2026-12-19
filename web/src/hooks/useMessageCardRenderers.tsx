import { useCallback, type ComponentProps } from "react";
import type { PromptAttachment, ToolStatus, UiMessage, UiState } from "../types";
import type { UiSlotEntry } from "../ui-slots";
import type { QuickAskTranslateStyle, QuickAskTranslateTarget, ThinkingLevel } from "../types";
import type { EditPromptAttachment } from "../question-attachments";
import { Message } from "../components/Message";
import { EMPTY_LIVE, EMPTY_TOOL_STATUSES, messageHasAnyToolId } from "../components/message-card-utils";

type MessageComponentProps = ComponentProps<typeof Message>;

export interface MessageCardRenderersParams {
	stableMessageRenderKey: (m: UiMessage) => string;
	state: Pick<UiState, "sessionId" | "sessionFile" | "turnTiming">;
	quietStreamingId: string | null;
	toolsWrap?: boolean;
	streamFoldTools?: boolean;
	toolImages?: boolean;
	thinkingWrap?: boolean;
	quickAskTranslateEnabled?: boolean;
	thinkingTranslateModel?: string | null;
	thinkingTranslatePrompt?: string;
	thinkingTranslateTarget?: QuickAskTranslateTarget;
	thinkingTranslateStyle?: QuickAskTranslateStyle;
	thinkingTranslateThinking?: ThinkingLevel;
	fallbackModelDisplay?: string | null;
	uiMessageActions?: UiSlotEntry[];
	uiContextMessage?: UiSlotEntry[];
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
	readOnly?: boolean;
	onUiAction?: (item: UiSlotEntry) => void;
	beforeCompactionIds: ReadonlySet<string>;
	toolResults: MessageComponentProps["toolResults"];
	liveOutputs: MessageComponentProps["liveOutputs"];
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	onKillBash?: () => void;
	lastId: string | null;
	onRetry?: () => void;
	onEdit?: (messageId: string, text: string, attachments?: PromptAttachment[]) => void;
	messageLabels?: ReadonlyMap<string, string>;
	rollbackEdit: (messageId: string) => void;
	precedingQuestions: ReadonlyMap<string, string>;
	questionAttachments: ReadonlyMap<string, EditPromptAttachment[]>;
	editRequest: { id: string; session: UiState["sessionFile"] } | null;
	clearEditRequest: () => void;
	hasSearchQuery: boolean;
	/** 编辑态下需要隐藏的旧 custom/file 附件卡片消息 id */
	hiddenMessageIds?: ReadonlySet<string>;
}

/** 消息列表静态/实时卡片渲染回调（原 MessageList 内联 useCallback 原样抽离）。 */
export function useMessageCardRenderers({
	stableMessageRenderKey,
	state,
	quietStreamingId,
	toolsWrap,
	streamFoldTools,
	toolImages,
	thinkingWrap,
	quickAskTranslateEnabled,
	thinkingTranslateModel,
	thinkingTranslatePrompt,
	thinkingTranslateTarget,
	thinkingTranslateStyle,
	thinkingTranslateThinking,
	fallbackModelDisplay,
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	uiToolCardFooter,
	readOnly,
	onUiAction,
	beforeCompactionIds,
	toolResults,
	liveOutputs,
	toolStatuses,
	onKillBash,
	lastId,
	onRetry,
	onEdit,
	messageLabels,
	rollbackEdit,
	precedingQuestions,
	questionAttachments,
	editRequest,
	clearEditRequest,
	hasSearchQuery,
	hiddenMessageIds,
}: MessageCardRenderersParams) {
	// 无活跃实时工具输出/状态的历史轮次复用此稳定回调，避免 liveOutputs/toolStatuses 高频变化击穿历史 TurnWorkCluster 的 memo
	const renderStaticMessageCard = useCallback(
		(m: UiMessage, isDenseCluster = false) => {
			if (hiddenMessageIds?.has(m.id)) return null;
			const isStreamingThis =
				Boolean(quietStreamingId && m.id === quietStreamingId) && (m.role === "assistant" || !m.role);
			const renderKey = stableMessageRenderKey(m);
			const effectiveToolsWrap = isDenseCluster ? (isStreamingThis ? toolsWrap : false) : toolsWrap;
			return (
				<Message
					sessionId={state.sessionId}
					uiMessageActions={uiMessageActions}
					uiContextMessage={uiContextMessage}
					uiContextToolCall={uiContextToolCall}
					uiToolCardFooter={uiToolCardFooter}
					onUiAction={readOnly ? undefined : onUiAction}
					key={renderKey}
					message={m}
					beforeCompaction={beforeCompactionIds.has(m.id)}
					toolResults={toolResults}
					liveOutputs={EMPTY_LIVE}
					toolStatuses={EMPTY_TOOL_STATUSES}
					streaming={isStreamingThis}
					onKillBash={readOnly ? undefined : onKillBash}
					onRetry={!readOnly && m.id === lastId ? onRetry : undefined}
					toolsWrap={effectiveToolsWrap}
					streamFoldTools={streamFoldTools}
					toolImages={toolImages}
					thinkingWrap={thinkingWrap}
					translateEnabled={quickAskTranslateEnabled}
					thinkingTranslateModel={thinkingTranslateModel}
					thinkingTranslatePrompt={thinkingTranslatePrompt}
					thinkingTranslateTarget={thinkingTranslateTarget}
					thinkingTranslateStyle={thinkingTranslateStyle}
					thinkingTranslateThinking={thinkingTranslateThinking}
					fallbackModel={fallbackModelDisplay}
					isLast={m.id === lastId}
					turnFinishedAt={m.id === lastId ? state.turnTiming?.finishedAt : undefined}
					onEdit={readOnly ? undefined : onEdit}
					readOnly={readOnly}
					messageLabel={messageLabels?.get(m.id)}
					onRollbackEdit={rollbackEdit}
					canRollbackEdit={!readOnly && !!onEdit && precedingQuestions.has(m.id)}
					questionAttachments={questionAttachments.get(m.id)}
					editRequest={
						editRequest && editRequest.session === state.sessionFile && editRequest.id === m.id
							? editRequest
							: undefined
					}
					onEditRequestConsumed={clearEditRequest}
					searchActive={hasSearchQuery}
				/>
			);
		},
		[
			quietStreamingId,
			stableMessageRenderKey,
			toolsWrap,
			state.sessionId,
			state.sessionFile,
			state.turnTiming?.finishedAt,
			uiMessageActions,
			uiContextMessage,
			uiContextToolCall,
			uiToolCardFooter,
			readOnly,
			onUiAction,
			beforeCompactionIds,
			toolResults,
			onKillBash,
			lastId,
			onRetry,
			streamFoldTools,
			toolImages,
			thinkingWrap,
			quickAskTranslateEnabled,
			thinkingTranslateModel,
			thinkingTranslatePrompt,
			thinkingTranslateTarget,
			thinkingTranslateStyle,
			thinkingTranslateThinking,
			fallbackModelDisplay,
			onEdit,
			messageLabels,
			rollbackEdit,
			precedingQuestions,
			questionAttachments,
			editRequest,
			clearEditRequest,
			hasSearchQuery,
			hiddenMessageIds,
		],
	);

	// 仅在轮次内包含当前活跃工具时使用，按 toolCall.id 精准传入 liveOutputs/toolStatuses
	const renderLiveMessageCard = useCallback(
		(m: UiMessage, isDenseCluster = false) => {
			if (hiddenMessageIds?.has(m.id)) return null;
			const hasLiveOut = messageHasAnyToolId(m, liveOutputs);
			const hasLiveStatus = messageHasAnyToolId(m, toolStatuses);
			if (!hasLiveOut && !hasLiveStatus) return renderStaticMessageCard(m, isDenseCluster);
			const isStreamingThis =
				Boolean(quietStreamingId && m.id === quietStreamingId) && (m.role === "assistant" || !m.role);
			const renderKey = stableMessageRenderKey(m);
			const effectiveToolsWrap = isDenseCluster ? (isStreamingThis ? toolsWrap : false) : toolsWrap;
			return (
				<Message
					sessionId={state.sessionId}
					uiMessageActions={uiMessageActions}
					uiContextMessage={uiContextMessage}
					uiContextToolCall={uiContextToolCall}
					uiToolCardFooter={uiToolCardFooter}
					onUiAction={readOnly ? undefined : onUiAction}
					key={renderKey}
					message={m}
					beforeCompaction={beforeCompactionIds.has(m.id)}
					toolResults={toolResults}
					liveOutputs={hasLiveOut ? liveOutputs : EMPTY_LIVE}
					toolStatuses={hasLiveStatus ? toolStatuses : EMPTY_TOOL_STATUSES}
					streaming={isStreamingThis}
					onKillBash={readOnly ? undefined : onKillBash}
					onRetry={!readOnly && m.id === lastId ? onRetry : undefined}
					toolsWrap={effectiveToolsWrap}
					streamFoldTools={streamFoldTools}
					toolImages={toolImages}
					thinkingWrap={thinkingWrap}
					translateEnabled={quickAskTranslateEnabled}
					thinkingTranslateModel={thinkingTranslateModel}
					thinkingTranslatePrompt={thinkingTranslatePrompt}
					thinkingTranslateTarget={thinkingTranslateTarget}
					thinkingTranslateStyle={thinkingTranslateStyle}
					thinkingTranslateThinking={thinkingTranslateThinking}
					fallbackModel={fallbackModelDisplay}
					isLast={m.id === lastId}
					turnFinishedAt={m.id === lastId ? state.turnTiming?.finishedAt : undefined}
					onEdit={readOnly ? undefined : onEdit}
					readOnly={readOnly}
					messageLabel={messageLabels?.get(m.id)}
					onRollbackEdit={rollbackEdit}
					canRollbackEdit={!readOnly && !!onEdit && precedingQuestions.has(m.id)}
					questionAttachments={questionAttachments.get(m.id)}
					editRequest={
						editRequest && editRequest.session === state.sessionFile && editRequest.id === m.id
							? editRequest
							: undefined
					}
					onEditRequestConsumed={clearEditRequest}
					searchActive={hasSearchQuery}
				/>
			);
		},
		[
			renderStaticMessageCard,
			liveOutputs,
			toolStatuses,
			quietStreamingId,
			stableMessageRenderKey,
			toolsWrap,
			state.sessionId,
			state.sessionFile,
			state.turnTiming?.finishedAt,
			uiMessageActions,
			uiContextMessage,
			uiContextToolCall,
			uiToolCardFooter,
			readOnly,
			onUiAction,
			beforeCompactionIds,
			toolResults,
			onKillBash,
			lastId,
			onRetry,
			streamFoldTools,
			toolImages,
			thinkingWrap,
			quickAskTranslateEnabled,
			thinkingTranslateModel,
			thinkingTranslatePrompt,
			thinkingTranslateTarget,
			thinkingTranslateStyle,
			thinkingTranslateThinking,
			fallbackModelDisplay,
			onEdit,
			messageLabels,
			rollbackEdit,
			precedingQuestions,
			questionAttachments,
			editRequest,
			clearEditRequest,
			hasSearchQuery,
			hiddenMessageIds,
		],
	);

	return { renderStaticMessageCard, renderLiveMessageCard };
}
