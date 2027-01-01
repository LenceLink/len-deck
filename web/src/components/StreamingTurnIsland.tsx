import {
	Fragment,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	type ComponentProps,
	type MutableRefObject,
} from "react";
import type {
	PromptAttachment,
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	ThinkingLevel,
	ToolStatus,
	UiMessage,
	UiState,
} from "../types";
import type { UiSlotEntry } from "../ui-slots";
import type { EditPromptAttachment } from "../question-attachments";
import { useLiveStreamingMessage } from "../messages-store";
import { foldQuietItems } from "../quiet-fold";
import { reviewFoldKind } from "../goal-review-fold";
import { foldedSearchText, type FoldedMessage, type FoldedResultMessage } from "../search-folded";
import { useT } from "../i18n";
import { useMessageCardRenderers } from "../hooks/useMessageCardRenderers";
import { Message } from "./Message";
import { CollapsedMessage } from "./CollapsedMessage";
import { QuietFoldItem } from "./QuietFoldItem";
import { TurnWorkCluster } from "./MessageListStatusCards";
import { LazyToolCluster } from "./MessageListWidgets";
import { TurnDiffSummaryCard } from "./TurnDiffSummaryCard";
import { EMPTY_LIVE, EMPTY_TOOL_STATUSES, messageHasAnyToolId } from "./message-card-utils";
import { findFinalReplyMessageId } from "./chat-scroll-helpers";
import {
	appendClusterMessage,
	clusterMessages,
	isPureToolMessage,
	syncStreamRenderKeys,
	type ClusterOptions,
	type StreamKeyTracker,
} from "./message-cluster";

export interface StreamingTurnIslandProps {
	convKey: string;
	liveMessages: UiMessage[];
	tailCommittedMessages: UiMessage[];
	prevUserTsMap: ReadonlyMap<string, number>;
	tailTurnDiffs: NonNullable<UiState["turnDiffs"]>;
	qnIndex: ReadonlyMap<string, number>;
	activeIdx: number;
	streamKeyTrackerRef: MutableRefObject<StreamKeyTracker>;
	state: Pick<
		UiState,
		| "conversationId"
		| "sessionId"
		| "sessionFile"
		| "streamingMessage"
		| "isStreaming"
		| "externalWorking"
		| "turnTiming"
	>;
	preview: boolean;
	quietActive: boolean;
	quietStyle: ComponentProps<typeof QuietFoldItem>["style"];
	quietExpanded: ReadonlySet<string>;
	toggleQuietFold: (id: string) => void;
	flowStream: boolean;
	mergeWorkCluster: boolean;
	clusterOptions: ClusterOptions;
	liveOutputs: ReadonlyMap<string, { toolName: string; text: string }>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	toolResults: ReadonlyMap<string, UiMessage>;
	beforeCompactionIds: ReadonlySet<string>;
	expanded: ReadonlySet<string>;
	expand: (id: string) => void;
	collapse: (id: string) => void;
	pinned: ReadonlySet<string>;
	searchOpen: boolean;
	searchQuery: string;
	hasSearchQuery: boolean;
	readAway: boolean;
	scrollBottomNonce: number;
	onWorkAwayChange: (clusterId: string, away: boolean) => void;
	onWorkTouchLock: () => void;
	attachEl: (el: HTMLDivElement | null) => void;
	onStreamGrowth?: () => void;
	syncStreamingFinalReply?: (active: boolean, rawId: string | null, stableKey: string | null) => void;
	fallbackModelDisplay?: string | null;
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
	uiMessageActions?: UiSlotEntry[];
	uiContextMessage?: UiSlotEntry[];
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
	readOnly?: boolean;
	onUiAction?: (item: UiSlotEntry) => void;
	onKillBash?: () => void;
	onRetry?: () => void;
	onEdit?: (messageId: string, text: string, attachments?: PromptAttachment[]) => void;
	messageLabels?: ReadonlyMap<string, string>;
	rollbackEdit: (messageId: string) => void;
	precedingQuestions: ReadonlyMap<string, string>;
	questionAttachments: ReadonlyMap<string, EditPromptAttachment[]>;
	editRequest: { id: string; session: UiState["sessionFile"] } | null;
	clearEditRequest: () => void;
	handleEditingChange: (messageId: string, editing: boolean) => void;
	jumpTo: (id: string) => void;
	editingHiddenAttachmentIds: ReadonlySet<string>;
}

/**
 * 末尾轮次流式孤岛（DF-05）：
 * - 独自订阅 `useLiveStreamingMessage`，使高频 `message_delta` 仅重渲染当前最后一轮，
 *   主 `MessageList` 与前面全部历史消息卡片 0 重渲染。
 * - 最后一轮从空帧 → 思考 → 工具 → 正文 → 定稿 → 空闲态全程驻留同一父节点，
 *   严格保持 `docs/streaming-stability.md` 身份稳定性与空闲态 `isLast` 语义。
 */
export const StreamingTurnIsland = memo(function StreamingTurnIsland({
	convKey,
	liveMessages,
	tailCommittedMessages,
	prevUserTsMap,
	tailTurnDiffs,
	qnIndex,
	activeIdx,
	streamKeyTrackerRef,
	state,
	preview,
	quietActive,
	quietStyle,
	quietExpanded,
	toggleQuietFold,
	flowStream,
	mergeWorkCluster,
	clusterOptions,
	liveOutputs,
	toolStatuses,
	toolResults,
	beforeCompactionIds,
	expanded,
	expand,
	collapse,
	pinned,
	searchOpen,
	searchQuery,
	hasSearchQuery,
	readAway,
	scrollBottomNonce,
	onWorkAwayChange,
	onWorkTouchLock,
	attachEl,
	onStreamGrowth,
	syncStreamingFinalReply,
	fallbackModelDisplay,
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
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	uiToolCardFooter,
	readOnly,
	onUiAction,
	onKillBash,
	onRetry,
	onEdit,
	messageLabels,
	rollbackEdit,
	precedingQuestions,
	questionAttachments,
	editRequest,
	clearEditRequest,
	handleEditingChange,
	jumpTo,
	editingHiddenAttachmentIds,
}: StreamingTurnIslandProps) {
	const t = useT();
	const liveStreamingMessage = useLiveStreamingMessage(state.conversationId, state.streamingMessage ?? null, !preview);
	const visibleStreamingMessage =
		liveStreamingMessage &&
		(liveStreamingMessage.role !== "assistant" ||
			liveStreamingMessage.content.length > 0 ||
			Boolean(liveStreamingMessage.errorMessage))
			? liveStreamingMessage
			: null;

	const stableKeyMap = syncStreamRenderKeys(streamKeyTrackerRef.current, convKey, liveMessages, liveStreamingMessage);
	const stableMessageRenderKey = useCallback(
		(m: UiMessage): string => {
			if (m.clientTurnId) {
				if (m.role === "user") return `ct:${m.clientTurnId}:user`;
				if (m.role === "custom" && typeof m.clientAttachmentIndex === "number") {
					return `ct:${m.clientTurnId}:att:${m.clientAttachmentIndex}`;
				}
			}
			const baseId = m.id.endsWith(":work") ? m.id.slice(0, -5) : m.id;
			return stableKeyMap.get(baseId) ?? baseId;
		},
		[stableKeyMap],
	);

	const tailMessages = useMemo(() => {
		if (!visibleStreamingMessage) return tailCommittedMessages;
		if (tailCommittedMessages.some((m) => m.id === visibleStreamingMessage.id)) return tailCommittedMessages;
		return [...tailCommittedMessages, visibleStreamingMessage];
	}, [tailCommittedMessages, visibleStreamingMessage]);

	// 渲染阶段同步流式最终回复 ID 与稳定键给外层 useChatScroll：
	// 确保 ResizeObserver / useLayoutEffect(onStreamGrowth) / 用户滚轮在任意时刻都能读到正在流式输出的回复 ID，
	// 从而在超出一屏时即时停靠在回复开头，且豁免记录在落盘换 ID 前后保持同一稳定键。
	const streamingFinalRawId = visibleStreamingMessage ? findFinalReplyMessageId(tailMessages) : null;
	const streamingFinalKey = streamingFinalRawId ? (stableKeyMap.get(streamingFinalRawId) ?? streamingFinalRawId) : null;
	syncStreamingFinalReply?.(Boolean(visibleStreamingMessage), streamingFinalRawId, streamingFinalKey);

	useEffect(() => {
		return () => {
			syncStreamingFinalReply?.(false, null, null);
		};
	}, [syncStreamingFinalReply]);

	// 流式输出更新时通知外层滚动控制器在贴底模式下即时对齐（兜底无 ResizeObserver 场景）
	useLayoutEffect(() => {
		if (!visibleStreamingMessage) return;
		onStreamGrowth?.();
	}, [visibleStreamingMessage, onStreamGrowth]);

	const tailLastId = useMemo(() => {
		for (let i = tailMessages.length - 1; i >= 0; i--) {
			const role = tailMessages[i].role;
			if (role !== "system" && role !== "toolResult") return tailMessages[i].id;
		}
		return null;
	}, [tailMessages]);

	const quietStreamingId = liveStreamingMessage?.id ?? null;
	const persistedTailClustered = useMemo(
		() => clusterMessages(tailCommittedMessages, clusterOptions),
		[tailCommittedMessages, clusterOptions],
	);
	const tailClusteredItems = useMemo(() => {
		const items =
			visibleStreamingMessage && !tailCommittedMessages.some((m) => m.id === visibleStreamingMessage.id)
				? appendClusterMessage(persistedTailClustered, visibleStreamingMessage, clusterOptions)
				: persistedTailClustered;
		if (!quietActive) return items;
		return foldQuietItems(items, {
			streamingId: quietStreamingId,
			keepIds: state.isStreaming && tailLastId ? new Set([tailLastId]) : undefined,
		});
	}, [
		persistedTailClustered,
		visibleStreamingMessage,
		tailCommittedMessages,
		clusterOptions,
		quietActive,
		quietStreamingId,
		state.isStreaming,
		tailLastId,
	]);

	const searchMatchedClusterIds = useMemo(() => {
		const matched = new Set<string>();
		if (!searchOpen || !searchQuery) return matched;
		const needle = searchQuery.toLowerCase();
		const resMap = toolResults as ReadonlyMap<string, FoldedResultMessage>;
		for (const it of tailClusteredItems) {
			if (it.type !== "tool_cluster") continue;
			for (const m of it.messages) {
				if (
					foldedSearchText(m as unknown as FoldedMessage, resMap)
						.toLowerCase()
						.includes(needle)
				) {
					matched.add(it.id);
					break;
				}
			}
		}
		return matched;
	}, [searchOpen, searchQuery, tailClusteredItems, toolResults]);

	const { renderStaticMessageCard, renderLiveMessageCard } = useMessageCardRenderers({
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
		lastId: tailLastId,
		onRetry,
		onEdit,
		messageLabels,
		rollbackEdit,
		precedingQuestions,
		questionAttachments,
		editRequest,
		clearEditRequest,
		hasSearchQuery,
		hiddenMessageIds: editingHiddenAttachmentIds,
	});

	const tailTurnDiffAfterItemIndex = useMemo(() => {
		const map = new Map<number, NonNullable<UiState["turnDiffs"]>[number]>();
		if (tailTurnDiffs.length === 0 || tailClusteredItems.length === 0) return map;
		const lastIdxByUserMsgId = new Map<string, number>();
		let activeUserId: string | null = null;
		for (let i = 0; i < tailClusteredItems.length; i++) {
			const it = tailClusteredItems[i];
			if (it.type === "single" && it.message.role === "user") {
				activeUserId = it.message.id;
				lastIdxByUserMsgId.set(activeUserId, i);
			} else if (activeUserId) {
				lastIdxByUserMsgId.set(activeUserId, i);
			}
		}
		for (const d of tailTurnDiffs) {
			const anchorId =
				d.anchorUserMessageId && lastIdxByUserMsgId.has(d.anchorUserMessageId)
					? d.anchorUserMessageId
					: d.userMessageId;
			if (anchorId && lastIdxByUserMsgId.has(anchorId)) {
				map.set(lastIdxByUserMsgId.get(anchorId)!, d);
			}
		}
		return map;
	}, [tailTurnDiffs, tailClusteredItems]);

	if (tailClusteredItems.length === 0) return null;

	return (
		<>
			{tailClusteredItems.map((item, itemIdx) => {
				const itemWrapKey =
					item.type === "quiet_fold"
						? item.id
						: item.type === "tool_cluster"
							? `cluster-${stableKeyMap.get(item.messages[0].id) ?? item.messages[0].id}`
							: stableMessageRenderKey(item.message);
				const afterDiff = tailTurnDiffAfterItemIndex.get(itemIdx);
				const renderItemNode = () => {
					if (item.type === "quiet_fold") {
						return (
							<QuietFoldItem
								key={itemWrapKey}
								id={item.id}
								messages={item.messages}
								open={quietExpanded.has(item.id)}
								style={quietStyle}
								onToggle={toggleQuietFold}
								renderMessage={renderLiveMessageCard}
							/>
						);
					}
					if (item.type === "tool_cluster") {
						const streamingId = liveStreamingMessage?.id;
						const isStreamingCluster =
							(streamingId ? item.messages.some((m) => m.id === streamingId) : false) ||
							((state.isStreaming || Boolean(state.externalWorking)) &&
								tailLastId !== null &&
								item.messages.some((m) => m.id === tailLastId));
						const isClusterPinned = item.messages.some((m) => pinned.has(m.id));
						const transparent = !flowStream && !item.messages.every(isPureToolMessage);
						const isDenseCluster = item.messages.filter(isPureToolMessage).length >= 4;
						const isLatestTurn = tailLastId !== null && item.messages.some((m) => m.id === tailLastId);
						const firstMsgId = item.messages[0]?.id;
						const prevUserTs = firstMsgId ? prevUserTsMap.get(firstMsgId) : undefined;
						const useWorkCluster = mergeWorkCluster && !flowStream;
						const clusterHasLiveTool =
							(liveOutputs.size > 0 || toolStatuses.size > 0) &&
							item.messages.some((m) => messageHasAnyToolId(m, liveOutputs) || messageHasAnyToolId(m, toolStatuses));
						const clusterRenderCard = clusterHasLiveTool ? renderLiveMessageCard : renderStaticMessageCard;

						return (
							<LazyToolCluster
								key={itemWrapKey}
								id={item.id}
								attachEl={attachEl}
								variant={flowStream ? "flow" : useWorkCluster || transparent ? "contents" : "trail"}
							>
								{useWorkCluster ? (
									<TurnWorkCluster
										clusterId={item.id}
										msgs={item.messages}
										isWorking={isStreamingCluster}
										isLatestTurn={isLatestTurn}
										turnTiming={isLatestTurn ? state.turnTiming : undefined}
										prevUserTs={prevUserTs}
										fallbackModel={fallbackModelDisplay}
										forceOpen={isClusterPinned}
										searchActive={hasSearchQuery && searchMatchedClusterIds.has(item.id)}
										readAway={readAway}
										scrollBottomNonce={scrollBottomNonce}
										onWorkAwayChange={onWorkAwayChange}
										onWorkTouchLock={onWorkTouchLock}
										renderCard={clusterRenderCard}
									/>
								) : (
									item.messages.map((m) => clusterRenderCard(m, isDenseCluster))
								)}
							</LazyToolCluster>
						);
					}

					const m = item.message;
					if (editingHiddenAttachmentIds.has(m.id)) return null;
					const fold = reviewFoldKind(m);
					if (fold && !expanded.has(m.id)) {
						return (
							<CollapsedMessage
								key={m.id}
								message={m}
								onExpand={expand}
								summary={
									fold.kind === "prompt"
										? t("goalBarReviewing")
										: fold.verdict === "pass"
											? t("goalBarPassed")
											: t("goalBarFailed")
								}
							/>
						);
					}
					const qIdx = m.role === "user" ? qnIndex.get(m.id) : undefined;
					const isStreamingThis =
						Boolean(liveStreamingMessage && m.id === liveStreamingMessage.id) && (m.role === "assistant" || !m.role);
					const renderKey = stableMessageRenderKey(m);
					return (
						<div key={renderKey} ref={attachEl} data-lazy-id={m.id}>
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
								qnIndex={qIdx}
								qnActive={qIdx !== undefined ? qIdx === activeIdx : undefined}
								onJump={jumpTo}
								toolResults={toolResults}
								liveOutputs={messageHasAnyToolId(m, liveOutputs) ? liveOutputs : EMPTY_LIVE}
								toolStatuses={messageHasAnyToolId(m, toolStatuses) ? toolStatuses : EMPTY_TOOL_STATUSES}
								streaming={isStreamingThis}
								onKillBash={readOnly ? undefined : onKillBash}
								onRetry={!readOnly && m.id === tailLastId ? onRetry : undefined}
								toolsWrap={toolsWrap}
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
								isLast={m.id === tailLastId}
								turnFinishedAt={m.id === tailLastId ? state.turnTiming?.finishedAt : undefined}
								onEdit={readOnly ? undefined : onEdit}
								readOnly={readOnly}
								messageLabel={messageLabels?.get(m.id)}
								onRollbackEdit={rollbackEdit}
								canRollbackEdit={!readOnly && !!onEdit && precedingQuestions.has(m.id)}
								editRequest={
									editRequest && editRequest.session === state.sessionFile && editRequest.id === m.id
										? editRequest
										: undefined
								}
								onEditRequestConsumed={clearEditRequest}
								onEditingChange={handleEditingChange}
								questionAttachments={questionAttachments.get(m.id)}
								onCollapse={fold ? collapse : undefined}
								searchActive={hasSearchQuery}
								autoExpand={false}
							/>
						</div>
					);
				};
				return (
					<Fragment key={itemWrapKey}>
						{renderItemNode()}
						{afterDiff && (
							<TurnDiffSummaryCard key={afterDiff.turnId} diff={afterDiff} isStreaming={state.isStreaming} />
						)}
					</Fragment>
				);
			})}
		</>
	);
});
