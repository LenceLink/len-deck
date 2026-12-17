import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { CSSProperties } from "react";
import { FiArrowDown } from "react-icons/fi";
import type {
	ClientMessage,
	PromptAttachment,
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	ThinkingLevel,
	ToolStatus,
	UiMessage,
	UiState,
} from "../types";
import { Message, asText } from "./Message";

import { collectQuestionAttachments } from "../question-attachments";
import { questionNavLayout } from "../question-nav";
import { useHideQuestionNav } from "../chat-width-settings";
import { useLiveStreamingMessage } from "../messages-store";

import { parseSkillBlock } from "../skill-block";
import { CollapsedMessage } from "./CollapsedMessage";
import { reviewFoldKind } from "../goal-review-fold";
import { useFlowStreamMode } from "../flow-mode";
import { foldQuietItems, summarizeQuietFold } from "../quiet-fold";
import { useQuietMode } from "../quiet-mode";
import { useLiveOutputs, useToolStatuses } from "../live-tool-store";
import { usePrependAnchor } from "../hooks/usePrependAnchor";
import { useFreeScrollAnchor } from "../hooks/useFreeScrollAnchor";
import { SearchBar } from "./SearchBar";
import { foldedSearchText, type FoldedMessage, type FoldedResultMessage } from "../search-folded";
import { useChatScroll } from "./use-chat-scroll";
import {
	createChatScrollFsmState,
	reduceChatScrollFsm,
	type ChatScrollFsmEvent,
	type ChatScrollFsmState,
} from "./chat-scroll-fsm";
import { deriveMessageWindowConfig, jumpToMessageElement } from "./scroll-viewport-controller";
import { EmptyTemplateCards } from "./PromptTemplates";
import { renderSlotToolbar } from "../slot-toolbar";
import { useT } from "../i18n";
import { useExportImage } from "../export-image-state";
import { StreamingWaitLine, TurnWorkCluster } from "./MessageListStatusCards";
import {
	useExportImageCatalogSync,
	useFreshCompactionId,
	useIsMobileViewport,
	useQuestionNavActive,
	useQuestionRailHeight,
	useSearchShortcut,
} from "../hooks/useMessageListExtras";
import { SaveImageDialog } from "./SaveImageDialog";
import { SelectionQuoteButton } from "./SelectionQuoteButton";
import { CompactionBanner, LazyToolCluster, QueuedMessage } from "./MessageListWidgets";
import { appSend } from "../app-globals";
import { resolveMessageIdForJump } from "../session-url";
import { isEchoTailMessage } from "../optimistic-queue";
import { TurnDiffSummaryCard } from "./TurnDiffSummaryCard";

const EMPTY_LIVE = new Map<string, { toolName: string; text: string }>();
const EMPTY_TOOL_STATUSES: ReadonlyMap<string, ToolStatus> = new Map();

function messageHasAnyToolId(m: UiMessage, map: ReadonlyMap<string, unknown>): boolean {
	if (map.size === 0 || !Array.isArray(m.content)) return false;
	for (const b of m.content) {
		if (b.type === "toolCall" && typeof (b as { id?: unknown }).id === "string" && map.has((b as { id: string }).id)) {
			return true;
		}
	}
	return false;
}

// 消息聚类 / 流式 key 同步 / 回合拆分纯逻辑已拆到 ./message-cluster，此处仅 re-export 保持既有导入路径
export {
	appendClusterMessage,
	clusterMessages,
	estimateClusterHeight,
	isPureToolMessage,
	splitTurnWork,
	syncStreamRenderKeys,
} from "./message-cluster";
export type { ClusterOptions, MessageClusterItem, StreamKeyTracker } from "./message-cluster";
import {
	appendClusterMessage,
	clusterMessages,
	isPureToolMessage,
	syncStreamRenderKeys,
	type ClusterOptions,
	type StreamKeyTracker,
} from "./message-cluster";

interface MessageListProps {
	messageLabels?: ReadonlyMap<string, string>;
	readOnly?: boolean;
	uiMessageActions?: import("../ui-slots").UiSlotEntry[];
	uiContextMessage?: import("../ui-slots").UiSlotEntry[];
	uiContextToolCall?: import("../ui-slots").UiSlotEntry[];
	uiToolCardFooter?: import("../ui-slots").UiSlotEntry[];
	uiChatEmpty?: import("../ui-slots").UiSlotEntry[];
	onUiAction?: (item: import("../ui-slots").UiSlotEntry) => void;
	state: UiState;
	liveOutputs?: ReadonlyMap<string, { toolName: string; text: string }>;
	toolStatuses?: ReadonlyMap<string, ToolStatus>;
	onEdit?: (messageId: string, text: string, attachments?: PromptAttachment[]) => void;
	onKillBash?: () => void;
	onRetry?: () => void;
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
	onRecallQueued?: (
		kind: "steer" | "followUp",
		text: string,
		index: number,
		id?: string,
		attachments?: PromptAttachment[],
	) => void;
	onSendQueuedNow?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
	thinkingWrap?: boolean;
	quickAskTranslateEnabled?: boolean;
	toolsWrap?: boolean;
	streamFoldTools?: boolean;
	mergeWorkCluster?: boolean;
	thinkingTranslateModel?: string | null;
	thinkingTranslatePrompt?: string;
	thinkingTranslateTarget?: QuickAskTranslateTarget;
	thinkingTranslateStyle?: QuickAskTranslateStyle;
	thinkingTranslateThinking?: ThinkingLevel;
	fallbackModel?: string | null;
	toolImages?: boolean;
	reversePagination?: boolean;
	keepRecent?: number;
	minimalNewChat?: boolean;
	jumpTarget?: { path: string; role: string; timestamp: number } | null;
	onJumpDone?: () => void;
	urlJumpMessageId?: string | null;
	onUrlJumpDone?: () => void;
	preview?: boolean;
	userPromptNonce?: number;
}

export function MessageList({
	state,
	liveOutputs: liveOutputsProp,
	toolStatuses: toolStatusesProp,
	onEdit,
	onKillBash,
	onRetry,
	onRemoveQueued,
	onRecallQueued,
	onSendQueuedNow,
	thinkingWrap,
	quickAskTranslateEnabled = true,
	toolsWrap,
	streamFoldTools = true,
	mergeWorkCluster = true,
	thinkingTranslateModel,
	thinkingTranslatePrompt,
	thinkingTranslateTarget,
	thinkingTranslateStyle,
	thinkingTranslateThinking,
	fallbackModel,
	toolImages,
	keepRecent,
	minimalNewChat = false,
	jumpTarget,
	onJumpDone,
	urlJumpMessageId,
	onUrlJumpDone,
	preview = false,
	userPromptNonce,
	messageLabels,
	readOnly = false,
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	uiToolCardFooter,
	uiChatEmpty,
	onUiAction,
}: MessageListProps) {
	const storeLiveOutputs = useLiveOutputs(liveOutputsProp === undefined);
	const storeToolStatuses = useToolStatuses(toolStatusesProp === undefined);
	const liveOutputs = liveOutputsProp ?? storeLiveOutputs;
	const toolStatuses = toolStatusesProp ?? storeToolStatuses;
	// pushMessageDelta 仅更新 streamingMessage / tokens，不改 messages；直接读 state.messages 可保证与 historyStart 同帧同步，避免前插锚点被滞后一帧误杀
	const liveMessages = state.messages;
	const liveStreamingMessage = useLiveStreamingMessage(state.conversationId, state.streamingMessage ?? null, !preview);
	const t = useT();
	const exportImage = useExportImage();
	const isMobileViewport = useIsMobileViewport();
	const flowStream = useFlowStreamMode();
	const windowConfig = useMemo(
		() => deriveMessageWindowConfig({ keepRecent, flowStream, isMobile: isMobileViewport }),
		[keepRecent, flowStream, isMobileViewport],
	);
	const scrollRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	const escapedRef = useRef(false);
	// useChatScroll / usePrependAnchor / useFreeScrollAnchor 共用的程序化滚动宽限截止时间
	const progUntilRef = useRef(0);
	const contentRef = useRef<HTMLDivElement | null>(null);

	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const hasSearchQuery = searchOpen && searchQuery.length > 0;
	// 首包未到达前，部分引擎（如 universal-session）会提前下发 content 为空的 assistant 占位消息；
	// 统一将其视为尚未开始输出内容，交由 StreamingWaitLine 渲染 `Working Xs`，保证全引擎等待体验一致。
	const visibleStreamingMessage =
		liveStreamingMessage &&
		(liveStreamingMessage.role !== "assistant" ||
			liveStreamingMessage.content.length > 0 ||
			!!liveStreamingMessage.errorMessage)
			? liveStreamingMessage
			: null;
	const messages = useMemo(() => {
		if (!visibleStreamingMessage) return liveMessages;
		// 防止极端时序下 streamingMessage 与已落盘的同 ID 消息同时渲染
		if (liveMessages.some((m) => m.id === visibleStreamingMessage.id)) return liveMessages;
		return [...liveMessages, visibleStreamingMessage];
	}, [liveMessages, visibleStreamingMessage]);
	const lastMessage = messages[messages.length - 1];
	// 空闲态刚发送普通消息时，前端会立即插入 echo- 乐观用户气泡；带附件时尾部是 custom 卡片，需跳过它们再判断。
	// 此时同步提前渲染 StreamingWaitLine，避免服务端 isStreaming 到达后突然插入工作块导致消息列表向上跳动。
	const hasOptimisticPendingTurn =
		!state.isStreaming && !state.compaction && !visibleStreamingMessage && isEchoTailMessage(messages);
	const fallbackModelDisplay =
		fallbackModel ??
		(state.model ? (state.model.provider ? `${state.model.provider}/${state.model.id}` : state.model.id) : null);
	const showStreamingWaitLine =
		hasOptimisticPendingTurn ||
		((state.isStreaming || Boolean(state.externalWorking)) &&
			(messages.length === 0 ||
				((lastMessage?.role === "user" || lastMessage?.role === "custom") &&
					visibleStreamingMessage?.role !== "assistant")));
	const streamingWaitStartedAt = hasOptimisticPendingTurn
		? typeof lastMessage?.timestamp === "number"
			? lastMessage.timestamp
			: undefined
		: typeof state.turnTiming?.startedAt === "number"
			? state.turnTiming.startedAt
			: typeof lastMessage?.timestamp === "number"
				? lastMessage.timestamp
				: undefined;
	const toolResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of liveMessages) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [liveMessages]);
	const questionAttachments = useMemo(() => collectQuestionAttachments(liveMessages), [liveMessages]);
	const precedingQuestions = useMemo(() => {
		const targets = new Map<string, string>();
		let questionId: string | undefined;
		for (const message of liveMessages) {
			if (message.role === "user") questionId = message.id;
			if (questionId) targets.set(message.id, questionId);
		}
		return targets;
	}, [liveMessages]);
	/** 每条消息之前最近一条用户消息的时间戳，供 TurnWorkCluster 兜底计算整轮耗时 */
	const prevUserTsMap = useMemo(() => {
		const map = new Map<string, number>();
		let lastUserTs: number | undefined;
		for (const message of liveMessages) {
			if (message.role === "user" && typeof message.timestamp === "number") {
				lastUserTs = message.timestamp;
			}
			if (lastUserTs !== undefined) map.set(message.id, lastUserTs);
		}
		return map;
	}, [liveMessages]);
	// 流式消息只追加在尾部：每个 message_delta 不要全量 O(N) 重建 Map，仅 O(1) 补齐它自己的条目。
	if (visibleStreamingMessage && !prevUserTsMap.has(visibleStreamingMessage.id)) {
		const streamTs =
			visibleStreamingMessage.role === "user" && typeof visibleStreamingMessage.timestamp === "number"
				? visibleStreamingMessage.timestamp
				: prevUserTsMap.get(liveMessages[liveMessages.length - 1]?.id ?? "");
		if (streamTs !== undefined) prevUserTsMap.set(visibleStreamingMessage.id, streamTs);
	}
	const [editRequest, setEditRequest] = useState<{ id: string; session: typeof state.sessionFile } | null>(null);
	const clearEditRequest = useCallback(() => setEditRequest(null), []);
	const lastId = useMemo(() => {
		// clusterMessages 会跳过 system 与 toolResult；若工具执行完刚写入 toolResult 且下一轮尚未开始流式输出，
		// lastId 仍须指向最后一条可渲染消息，否则正在工作中的 TurnWorkCluster 会因匹配不到而提前收起。
		for (let i = messages.length - 1; i >= 0; i--) {
			const role = messages[i].role;
			if (role !== "system" && role !== "toolResult") return messages[i].id;
		}
		return null;
	}, [messages]);
	const keepRecentCount = windowConfig.keepRecentCount;

	const collapsedIds = useMemo(() => {
		const s = new Set<string>();
		for (const m of liveMessages) {
			if (m.role === "toolResult") continue;
			const fold = reviewFoldKind(m);
			if (fold && !expanded.has(m.id)) {
				s.add(m.id);
			}
		}
		return s;
	}, [liveMessages, expanded]);

	const quietMode = useQuietMode();
	// 安静模式：纯展示层开关（issue #956）。搜索 / 导出图片时必须看到全量活动，
	// 与 needsFullHistory 同一条约定；历史与执行链路一条不动。
	const quietActive = quietMode.enabled && !searchOpen && !exportImage.open;
	const [quietExpanded, setQuietExpanded] = useState<Set<string>>(() => new Set());
	const toggleQuietFold = useCallback((id: string) => {
		setQuietExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);
	const clusterOptions = useMemo<ClusterOptions>(() => ({ mergeTurns: true }), []);
	// 跳转目标消息时临时固定展开所在工作簇（TurnWorkCluster.forceOpen）
	const [pinned, setPinned] = useState<Set<string>>(() => new Set());
	const elsRef = useRef(new Map<string, HTMLDivElement>());

	const earlierPageSize = windowConfig.preloadStep;
	const convKey = `${state.conversationId ?? ""}:${state.sessionFile ?? ""}`;
	const convResetKey = `${convKey}:${preview ? "1" : "0"}`;
	// 唯一统一滚动状态机（与 useChatScroll / usePrependAnchor 共享，所有迁移统一经由 dispatchFsm）
	const scrollFsmRef = useRef<ChatScrollFsmState>(
		createChatScrollFsmState(null, Boolean(state.isStreaming), convResetKey),
	);
	const dispatchFsmRef = useRef<((event: ChatScrollFsmEvent) => ChatScrollFsmState) | null>(null);
	const dispatchScrollFsm = useCallback((event: ChatScrollFsmEvent): ChatScrollFsmState => {
		if (dispatchFsmRef.current) return dispatchFsmRef.current(event);
		const next = reduceChatScrollFsm(scrollFsmRef.current, event);
		scrollFsmRef.current = next;
		return next;
	}, []);
	const prevConvResetKeyRef = useRef(convResetKey);
	const prevFirstMsgIdRef = useRef(messages[0]?.id);
	const pagePendingRef = useRef(false);
	const pagePendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const setPagePending = useCallback((v: boolean) => {
		pagePendingRef.current = v;
		setLoadingEarlier(v);
		if (!v && pagePendingTimerRef.current) {
			clearTimeout(pagePendingTimerRef.current);
			pagePendingTimerRef.current = null;
		}
	}, []);
	// 单源服务端分页：服务端已控制首屏窗口（250~300 条），前端拿到多少渲染多少，不再做本地二次截断
	const visibleMessages = messages;
	const { pendingAnchorRef, capturePrependAnchor, releaseStalePrependAnchor, settleNonceRef } = usePrependAnchor({
		scrollRef,
		messages,
		visibleMessages,
		convResetKey,
		fsmRef: scrollFsmRef,
		dispatchFsm: dispatchScrollFsm,
		progUntilRef,
	});

	if (prevConvResetKeyRef.current !== convResetKey) {
		prevConvResetKeyRef.current = convResetKey;
		prevFirstMsgIdRef.current = messages[0]?.id;
		pendingAnchorRef.current = null;
		pagePendingRef.current = false;
		if (pagePendingTimerRef.current) {
			clearTimeout(pagePendingTimerRef.current);
			pagePendingTimerRef.current = null;
		}
	}

	useLayoutEffect(() => {
		setPagePending(false);
	}, [convResetKey, setPagePending]);

	useLayoutEffect(() => {
		const firstId = messages[0]?.id;
		const isPrepend = firstId !== prevFirstMsgIdRef.current;
		prevFirstMsgIdRef.current = firstId;
		if (isPrepend) setPagePending(false);
	}, [messages.length, setPagePending]);

	useEffect(() => {
		setPagePending(false);
	}, [state.historyStart, state.historyTotal, setPagePending]);
	useEffect(() => {
		return () => {
			if (pagePendingTimerRef.current) {
				clearTimeout(pagePendingTimerRef.current);
				pagePendingTimerRef.current = null;
			}
		};
	}, []);
	const historyStart = Math.max(0, state.historyStart ?? 0);
	const historyStartRef = useRef(historyStart);
	historyStartRef.current = historyStart;
	const earlierCount = historyStart;
	const hasEarlier = !preview && !exportImage.open && !searchOpen && earlierCount > 0;

	const requestServerPage = useCallback(
		(opts: { count?: number; all?: boolean }): boolean => {
			if (preview || readOnly) return false;
			if (pagePendingRef.current) return false;
			setPagePending(true);
			capturePrependAnchor();
			const firstMsgId = messages[0]?.id;
			const curStart = historyStartRef.current;
			appSend(
				opts.all
					? ({
							type: "load_earlier_messages",
							all: true,
							conversationId: state.conversationId ?? undefined,
							beforeId: firstMsgId,
							before: curStart,
						} satisfies ClientMessage)
					: ({
							type: "load_earlier_messages",
							count: opts.count ?? earlierPageSize,
							conversationId: state.conversationId ?? undefined,
							beforeId: firstMsgId,
							before: curStart,
						} satisfies ClientMessage),
			);
			if (pagePendingTimerRef.current) clearTimeout(pagePendingTimerRef.current);
			pagePendingTimerRef.current = setTimeout(() => {
				setPagePending(false);
				releaseStalePrependAnchor();
			}, 3000);
			return true;
		},
		[
			preview,
			readOnly,
			messages,
			earlierPageSize,
			capturePrependAnchor,
			releaseStalePrependAnchor,
			state.conversationId,
			setPagePending,
		],
	);

	const loadEarlier = useCallback(
		(count?: number) => {
			if (preview) return;
			if (historyStartRef.current > 0) requestServerPage({ count: count ?? earlierPageSize });
		},
		[preview, requestServerPage, earlierPageSize],
	);

	const needsFullHistory = !preview && (searchOpen || exportImage.open);
	useEffect(() => {
		if (!needsFullHistory) return;
		if (historyStartRef.current > 0) requestServerPage({ all: true });
	}, [needsFullHistory, requestServerPage]);

	// 若首屏内容不足一屏（无滚动条导致无法上滑）且仍有更早消息，自动补拉一页（每会话最多 2 次且同快照不重复触发）
	const autoFillStateRef = useRef<{ convKey: string; count: number; lastKey: string }>({
		convKey: "",
		count: 0,
		lastKey: "",
	});
	useEffect(() => {
		if (!hasEarlier || pagePendingRef.current || readOnly) return;
		if (autoFillStateRef.current.convKey !== convKey) {
			autoFillStateRef.current = { convKey, count: 0, lastKey: "" };
		}
		if (autoFillStateRef.current.count >= 2) return;
		const snapKey = `${visibleMessages.length}:${historyStart}`;
		if (autoFillStateRef.current.lastKey === snapKey) return;
		const raf = requestAnimationFrame(() => {
			if (pagePendingRef.current) return;
			const el = scrollRef.current;
			if (!el || el.clientHeight <= 0) return;
			if (el.scrollHeight <= el.clientHeight + 20) {
				autoFillStateRef.current.count += 1;
				autoFillStateRef.current.lastKey = snapKey;
				loadEarlier();
			}
		});
		return () => cancelAnimationFrame(raf);
	}, [convKey, hasEarlier, readOnly, visibleMessages.length, historyStart, loadEarlier, scrollRef]);

	const quietStreamingId = liveStreamingMessage?.id ?? null;
	const quietStreaming = state.isStreaming;
	// 已落盘消息的聚类结果独立缓存，流式吐字期间仅尾部增量合并，避免前面历史 tool_cluster 引用变化击穿 memo
	const persistedClusteredItems = useMemo(
		() => clusterMessages(liveMessages, clusterOptions),
		[liveMessages, clusterOptions],
	);
	const clusteredItems = useMemo(() => {
		const items =
			visibleStreamingMessage && !liveMessages.some((m) => m.id === visibleStreamingMessage.id)
				? appendClusterMessage(persistedClusteredItems, visibleStreamingMessage, clusterOptions)
				: persistedClusteredItems;
		if (!quietActive) return items;
		// 流式输出中的那条消息永不折叠：有的引擎只给 isStreaming 不给 streamingMessage。
		return foldQuietItems(items, {
			streamingId: quietStreamingId,
			keepIds: quietStreaming && lastId ? new Set([lastId]) : undefined,
		});
	}, [
		persistedClusteredItems,
		liveMessages,
		visibleStreamingMessage,
		clusterOptions,
		quietActive,
		quietStreamingId,
		quietStreaming,
		lastId,
	]);

	// 页内搜索时仅在数据层预筛命中的 tool_cluster，避免打开搜索框就无条件展开全部历史工具簇导致卡顿
	const searchMatchedClusterIds = useMemo(() => {
		const matched = new Set<string>();
		if (!searchOpen || !searchQuery) return matched;
		const needle = searchQuery.toLowerCase();
		const resMap = toolResults as ReadonlyMap<string, FoldedResultMessage>;
		for (const it of clusteredItems) {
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
	}, [searchOpen, searchQuery, clusteredItems, toolResults]);

	// 会话或预览态切换时清理失效的节点引用
	const prevElsConvKeyRef = useRef(convResetKey);
	const elsReset = prevElsConvKeyRef.current !== convResetKey;
	if (elsReset) prevElsConvKeyRef.current = convResetKey;

	useLayoutEffect(() => {
		if (!elsReset) return;
		const keep = new Set(liveMessages.map((m) => m.id));
		// 复用已缓存的 clusteredItems，避免切会话时重复全量执行 clusterMessages
		for (const it of clusteredItems) if (it.type === "tool_cluster") keep.add(it.id);
		for (const id of elsRef.current.keys()) {
			if (!keep.has(id)) elsRef.current.delete(id);
		}
	}, [elsReset, liveMessages, clusteredItems]);

	const streamKeyTrackerRef = useRef<StreamKeyTracker>({
		convKey,
		pending: null,
		finalizedMap: new Map(),
	});
	const stableKeyMap = syncStreamRenderKeys(streamKeyTrackerRef.current, convKey, liveMessages, liveStreamingMessage);

	const attachEl = useCallback((el: HTMLDivElement | null) => {
		if (el) elsRef.current.set(el.dataset.lazyId ?? "", el);
	}, []);

	useEffect(() => {
		const ids = new Set(liveMessages.map((m) => m.id));
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") ids.add(it.id);
		}
		for (const id of elsRef.current.keys()) {
			if (!ids.has(id)) elsRef.current.delete(id);
		}
	}, [liveMessages, clusteredItems, expanded]);

	const questions = useMemo(() => {
		const qs: { id: string; text: string }[] = [];
		for (const m of liveMessages) {
			if (m.role !== "user") continue;
			const joined = m.content
				.map((b) => asText(b)?.text ?? "")
				.filter(Boolean)
				.join(" ");
			const sb = parseSkillBlock(joined);
			const text = sb ? (sb.userMessage ?? `skill:${sb.name}`) : joined.trim();
			if (!text) continue;
			qs.push({ id: m.id, text });
		}
		return qs;
	}, [liveMessages]);

	const qnIndex = useMemo(() => {
		const m = new Map<string, number>();
		questions.forEach((q, i) => m.set(q.id, i));
		return m;
	}, [questions]);

	const { activeIdx, setActiveIdx, activeIdxRef, questionsRef, scheduleActiveFromScroll } = useQuestionNavActive({
		questions,
		scrollRef,
		elsRef,
		stickRef,
		escapedRef,
	});

	const expand = useCallback((id: string) => {
		setExpanded((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
	}, []);

	const collapse = useCallback((id: string) => {
		setExpanded((prev) => {
			if (!prev.has(id)) return prev;
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	}, []);

	useExportImageCatalogSync({ liveMessages, exportImage, expand, setPinned });
	useSearchShortcut(setSearchOpen);

	// 跳转目标先记录、由 useLayoutEffect 在目标节点挂载后同步定位，避免在 React 生命周期内 flushSync
	const pendingJumpIdRef = useRef<string | null>(null);
	const [jumpNonce, setJumpNonce] = useState(0);
	const jumpTo = useCallback(
		(id: string) => {
			pendingJumpIdRef.current = id;
			expand(id);
			setPinned((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
			const qIdx = questionsRef.current.findIndex((q) => q.id === id);
			activeIdxRef.current = qIdx;
			setActiveIdx(qIdx);
			// 即使目标节点原本已可见/已高亮，也递增 nonce 保证触发下方 useLayoutEffect 完成滚动定位
			setJumpNonce((n) => n + 1);
		},
		[expand],
	);
	useLayoutEffect(() => {
		const id = pendingJumpIdRef.current;
		if (!id || !scrollRef.current?.querySelector(`[data-msg-id="${id}"]`)) return;
		pendingJumpIdRef.current = null;
		if (jumpToMessageElement(scrollRef.current, contentRef.current, id, progUntilRef)) {
			dispatchScrollFsm({ type: "JUMP_TO_MESSAGE" });
		}
	}, [jumpNonce, pinned, expanded, scrollRef, dispatchScrollFsm]);

	const rollbackEdit = useCallback(
		(messageId: string) => {
			const id = precedingQuestions.get(messageId);
			if (!id || !onEdit) return;
			jumpTo(id);
			setEditRequest({ id, session: state.sessionFile });
		},
		[precedingQuestions, onEdit, jumpTo, state.sessionFile],
	);

	const { freshCompactionId, jumpedCompactionRef } = useFreshCompactionId({
		liveMessages,
		conversationId: state.conversationId,
		isCompacting: Boolean(state.compaction),
	});
	const jumpMsgId = useMemo(() => {
		if (!jumpTarget) return null;
		return liveMessages.find((m) => m.role === jumpTarget.role && m.timestamp === jumpTarget.timestamp)?.id ?? null;
	}, [liveMessages, jumpTarget]);
	const jumpFullHistoryRequestedRef = useRef<string | null>(null);
	const urlJumpFullHistoryRequestedRef = useRef<string | null>(null);

	useEffect(() => {
		if (freshCompactionId && jumpedCompactionRef.current !== freshCompactionId) {
			jumpedCompactionRef.current = freshCompactionId;
			dispatchScrollFsm({ type: "JUMP_TO_MESSAGE" });
			jumpTo(freshCompactionId);
		}
		if (!jumpTarget) {
			jumpFullHistoryRequestedRef.current = null;
		} else if (jumpMsgId) {
			jumpFullHistoryRequestedRef.current = null;
			dispatchScrollFsm({ type: "JUMP_TO_MESSAGE" });
			jumpTo(jumpMsgId);
			onJumpDone?.();
		} else if (historyStartRef.current > 0 && !preview && !readOnly) {
			// 目标不在首屏窗口：先拉全量历史，不提前结束跳转
			const key = `${jumpTarget.path}|${jumpTarget.role}|${jumpTarget.timestamp}`;
			if (jumpFullHistoryRequestedRef.current !== key && requestServerPage({ all: true })) {
				jumpFullHistoryRequestedRef.current = key;
			}
		} else if (state.sessionFile === jumpTarget.path && liveMessages.length > 0) {
			jumpFullHistoryRequestedRef.current = null;
			onJumpDone?.();
		}
		if (!urlJumpMessageId) {
			urlJumpFullHistoryRequestedRef.current = null;
		} else {
			const resolved = resolveMessageIdForJump(liveMessages, urlJumpMessageId);
			if (resolved) {
				urlJumpFullHistoryRequestedRef.current = null;
				dispatchScrollFsm({ type: "JUMP_TO_MESSAGE" });
				jumpTo(resolved);
				onUrlJumpDone?.();
			} else if (historyStartRef.current > 0 && !preview && !readOnly) {
				if (urlJumpFullHistoryRequestedRef.current !== urlJumpMessageId && requestServerPage({ all: true })) {
					urlJumpFullHistoryRequestedRef.current = urlJumpMessageId;
				}
			} else if (liveMessages.length > 0) {
				urlJumpFullHistoryRequestedRef.current = null;
				onUrlJumpDone?.();
			}
		}
	}, [
		freshCompactionId,
		jumpTarget,
		jumpMsgId,
		onJumpDone,
		state.sessionFile,
		urlJumpMessageId,
		liveMessages,
		jumpTo,
		onUrlJumpDone,
		dispatchScrollFsm,
		historyStart,
		requestServerPage,
		preview,
		readOnly,
	]);

	const {
		railRef,
		stickBottom,
		dispatchFsm,
		scrollToBottom: rawScrollToBottom,
		pinToBottom,
		disengageStick,
		suspendStickForWork,
		resumeStickAfterWork,
		pauseForSelection,
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handleTouchEnd,
		handlePointerDown,
		onScroll,
		isRecentUserScroll,
		isTouchingRef,
	} = useChatScroll({
		scrollRef,
		contentRef,
		stickRef,
		escapedRef,
		fsmRef: scrollFsmRef,
		progUntilRef,
		stableKeyMap,
		messages,
		isStreaming: state.isStreaming,
		liveOutputs,
		toolStatuses,
		queue: state.queue,
		conversationId: state.conversationId,
		sessionFile: state.sessionFile,
		questions,
		jumpTarget,
		urlJumpMessageId,
		hasEarlier,
		preview,
		loadEarlier,
		scheduleActiveFromScroll,
		userPromptNonce,
	});
	dispatchFsmRef.current = dispatchFsm;
	// 用户已脱离跟随（自由浏览）：此时收尾塌陷会把阅读位置整屏抬走，故推迟工作区收起
	const readAway = escapedRef.current;
	// 自由浏览态阅读位置保护：内容塌陷（工具卡自动折叠 / 工作区收起 / 正文重排）时同步补偿 scrollTop。
	// 声明在 usePrependAnchor 之后：同帧前插补偿会推进 settleNonce，本 Hook 据此跳过，避免双重补偿。
	useFreeScrollAnchor({
		scrollRef,
		escapedRef,
		progUntilRef,
		touchingRef: isTouchingRef,
		resetKey: convResetKey,
		prependNonceRef: settleNonceRef,
	});
	const [scrollBottomNonce, setScrollBottomNonce] = useState(0);
	// 工作小窗内部滚动脱离底部的聚类 ID 集合：任一存在时都要显示外层「回到底部」浮标
	const [workAwayClusterIds, setWorkAwayClusterIds] = useState<ReadonlySet<string>>(() => new Set());
	// 同步镜像集合：回调中需立即判断移除后是否还有其它脱离小窗，避免并发 setState 读到旧值
	const workAwayClusterIdsRef = useRef<Set<string>>(new Set());
	const handleWorkAwayChange = useCallback(
		(clusterId: string, away: boolean) => {
			const prev = workAwayClusterIdsRef.current;
			const has = prev.has(clusterId);
			if (away === has) {
				// 集合未变时（如触摸锁触发外层脱离但小窗始终贴底）也要尝试回收外层脱离态；
				// 是否真正恢复由 useChatScroll 内的挂起快照决定，外层用户自由浏览不受影响
				if (!away) resumeStickAfterWork();
				return;
			}
			const next = new Set(prev);
			if (away) next.add(clusterId);
			else next.delete(clusterId);
			workAwayClusterIdsRef.current = next;
			// 用户在工作小窗内主动上翻查看历史过程时，外层同步挂起自动贴底（记录原跟随快照），避免下方正文吐字把小窗拖走；
			// 所有小窗都回到底部时按快照恢复外层跟随并隐藏浮标
			if (away) suspendStickForWork();
			else if (next.size === 0) resumeStickAfterWork();
			setWorkAwayClusterIds(next);
		},
		[suspendStickForWork, resumeStickAfterWork],
	);
	const scrollToBottom = useCallback(() => {
		workAwayClusterIdsRef.current = new Set();
		setWorkAwayClusterIds((prev) => (prev.size > 0 ? new Set() : prev));
		setScrollBottomNonce((n) => n + 1);
		rawScrollToBottom();
	}, [rawScrollToBottom]);
	// 发送新消息由 useChatScroll 内部直接滚底（不走上面的包装函数）：同步清理旧小窗脱离记录并通知小窗回底，避免浮标残留
	const prevUserPromptNonceRef = useRef(userPromptNonce ?? 0);
	useLayoutEffect(() => {
		const nonce = userPromptNonce ?? 0;
		if (nonce <= prevUserPromptNonceRef.current) return;
		prevUserPromptNonceRef.current = nonce;
		workAwayClusterIdsRef.current = new Set();
		setWorkAwayClusterIds((prev) => (prev.size > 0 ? new Set() : prev));
		setScrollBottomNonce((n) => n + 1);
	}, [userPromptNonce]);

	const hideQuestionNav = useHideQuestionNav();
	const hasQuestions = questions.length > 0 && !hideQuestionNav;
	const railH = useQuestionRailHeight(railRef, hasQuestions);
	const {
		indices: railIndices,
		gap: railGap,
		many,
	} = useMemo(() => questionNavLayout(questions.length, railH, activeIdx), [questions.length, railH, activeIdx]);

	const beforeCompactionIds = useMemo(() => {
		const set = new Set<string>();
		let lastCmpIdx = -1;
		for (let i = state.messages.length - 1; i >= 0; i--) {
			if (state.messages[i]?.role === "compactionSummary") {
				lastCmpIdx = i;
				break;
			}
		}
		for (let i = 0; i < lastCmpIdx; i++) {
			const id = state.messages[i]?.id;
			if (id) set.add(id);
		}
		return set;
	}, [state.messages]);

	const stableMessageRenderKey = useCallback(
		(m: UiMessage): string => {
			if (m.clientTurnId) {
				if (m.role === "user") return `ct:${m.clientTurnId}:user`;
				if (m.role === "custom" && typeof m.clientAttachmentIndex === "number") {
					return `ct:${m.clientTurnId}:att:${m.clientAttachmentIndex}`;
				}
			}
			// 剥离 splitTurnWork 追加的 :work 后缀，避免末尾出现正文时工作区卡片换 key 重挂导致内部展开状态丢失
			const baseId = m.id.endsWith(":work") ? m.id.slice(0, -5) : m.id;
			return stableKeyMap.get(baseId) ?? baseId;
		},
		[stableKeyMap],
	);

	// 无活跃实时工具输出/状态的历史轮次复用此稳定回调，避免 liveOutputs/toolStatuses 高频变化击穿历史 TurnWorkCluster 的 memo
	const renderStaticMessageCard = useCallback(
		(m: UiMessage, isDenseCluster = false) => {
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
		],
	);

	// 仅在轮次内包含当前活跃工具时使用，按 toolCall.id 精准传入 liveOutputs/toolStatuses
	const renderLiveMessageCard = useCallback(
		(m: UiMessage, isDenseCluster = false) => {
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
		],
	);

	const turnDiffAfterItemIndex = useMemo(() => {
		const diffs = state.turnDiffs ?? [];
		const map = new Map<number, (typeof diffs)[number]>();
		if (diffs.length === 0 || clusteredItems.length === 0) return map;
		const lastIdxByUserMsgId = new Map<string, number>();
		let activeUserId: string | null = null;
		for (let i = 0; i < clusteredItems.length; i++) {
			const it = clusteredItems[i];
			if (it.type === "single" && it.message.role === "user") {
				activeUserId = it.message.id;
				lastIdxByUserMsgId.set(activeUserId, i);
			} else if (activeUserId) {
				lastIdxByUserMsgId.set(activeUserId, i);
			}
		}
		for (const d of diffs) {
			const anchorId = d.anchorUserMessageId || d.userMessageId;
			if (anchorId && lastIdxByUserMsgId.has(anchorId)) {
				map.set(lastIdxByUserMsgId.get(anchorId)!, d);
			}
		}
		return map;
	}, [state.turnDiffs, clusteredItems]);

	return (
		<div className={`messages-wrap${exportImage.open ? " messages-exporting" : ""}`}>
			<SelectionQuoteButton
				rootRef={scrollRef}
				sessionId={state.sessionId}
				enabled={!exportImage.open}
				translateEnabled={quickAskTranslateEnabled}
				onSelect={pauseForSelection}
			/>
			{/* 自由浏览态（escaped）在流式输出期间也保留 .anchor-live（overflow-anchor: auto），避免移动端弹起/收起软键盘时消息区抖动；贴底态由 !escapedRef.current 屏蔽 */}
			<div
				className={`messages${searchOpen || !escapedRef.current ? "" : " anchor-live"}`}
				ref={scrollRef}
				onScroll={onScroll}
				onWheel={handleWheel}
				onTouchStart={handleTouchStart}
				onTouchMove={handleTouchMove}
				onTouchEnd={handleTouchEnd}
				onTouchCancel={handleTouchEnd}
				onPointerDown={handlePointerDown}
			>
				<div className="messages-content" ref={contentRef}>
					{liveMessages.length === 0 && !liveStreamingMessage && !minimalNewChat && (
						<div className="empty-state">
							<EmptyTemplateCards />
							{!readOnly && uiChatEmpty && uiChatEmpty.length > 0 && (
								<div className="chat-empty-slots">{renderSlotToolbar(uiChatEmpty, onUiAction)}</div>
							)}
						</div>
					)}

					{visibleMessages.length > 0 && !preview && !exportImage.open && !searchOpen && (
						<div
							className={`messages-top-indicator${loadingEarlier ? " is-loading" : hasEarlier ? " is-more" : " is-top"}`}
							aria-live="polite"
						>
							{loadingEarlier ? (
								<span className="messages-top-pill">
									<span className="messages-top-spinner" aria-hidden="true" />
									<span>{t("messagesTopLoading")}</span>
								</span>
							) : hasEarlier ? (
								<button type="button" className="messages-top-btn" onClick={() => loadEarlier()}>
									{t("messagesTopLoadEarlier", { count: earlierCount })}
								</button>
							) : (
								<span className="messages-top-reached">{t("messagesTopReached")}</span>
							)}
						</div>
					)}

					{clusteredItems.map((item, itemIdx) => {
						const afterDiff = turnDiffAfterItemIndex.get(itemIdx);
						const renderItemNode = () => {
							// 安静模式折叠项（issue #956）：同一份判定，两种呈现 —— fold 折叠行 / zero 零痕迹。
							if (item.type === "quiet_fold") {
								const open = quietExpanded.has(item.id);
								const summary = summarizeQuietFold(item.messages);
								const label = t("quietHidden", { count: summary.total });
								const chips: string[] = [];
								if (summary.thinking) chips.push(`${t("thinking")} ${summary.thinking}`);
								if (summary.tools) chips.push(`${t("toolCalls")} ${summary.tools}`);
								if (summary.bash) chips.push(`${t("bashRuns")} ${summary.bash}`);
								if (summary.collab) chips.push(`${t("subagentBadge")} ${summary.collab}`);
								const toggle = () => toggleQuietFold(item.id);
								const onKeyDown = (e: React.KeyboardEvent) => {
									if (e.key !== "Enter" && e.key !== " ") return;
									e.preventDefault();
									toggle();
								};
								return (
									<Fragment key={item.id}>
										{quietMode.style === "zero" ? (
											<div
												className="quiet-gap"
												role="button"
												tabIndex={0}
												aria-expanded={open}
												title={label}
												aria-label={label}
												onClick={toggle}
												onKeyDown={onKeyDown}
											/>
										) : (
											<div
												className="msg-collapsed"
												role="button"
												tabIndex={0}
												aria-expanded={open}
												title={label}
												onClick={toggle}
												onKeyDown={onKeyDown}
											>
												<span className="msg-collapsed-role">{t("quietActivity")}</span>
												<span className="msg-collapsed-body">
													<span className="msg-collapsed-preview">{label}</span>
													{chips.length > 0 && (
														<span className="msg-collapsed-chips">
															{chips.map((c, i) => (
																<span key={i} className="msg-collapsed-chip">
																	{c}
																</span>
															))}
														</span>
													)}
												</span>
												<span className="msg-collapsed-action">{open ? t("collapseMsg") : t("expandMsg")}</span>
											</div>
										)}
										{open && (
											<div className="turn-tools-trail">{item.messages.map((m) => renderLiveMessageCard(m))}</div>
										)}
									</Fragment>
								);
							}
							if (item.type === "tool_cluster") {
								const streamingId = liveStreamingMessage?.id;
								const isStreamingCluster =
									(streamingId ? item.messages.some((m) => m.id === streamingId) : false) ||
									((state.isStreaming || Boolean(state.externalWorking)) && item.messages.some((m) => m.id === lastId));
								const isClusterPinned = item.messages.some((m) => pinned.has(m.id));
								const transparent = !flowStream && !item.messages.every(isPureToolMessage);
								const isDenseCluster = item.messages.filter(isPureToolMessage).length >= 4;

								const isLatestTurn = lastId !== null && item.messages.some((m) => m.id === lastId);
								const firstMsgId = item.messages[0]?.id;
								const prevUserTs = firstMsgId ? prevUserTsMap.get(firstMsgId) : undefined;
								const useWorkCluster = mergeWorkCluster && !flowStream;
								const clusterHasLiveTool =
									(liveOutputs.size > 0 || toolStatuses.size > 0) &&
									item.messages.some(
										(m) => messageHasAnyToolId(m, liveOutputs) || messageHasAnyToolId(m, toolStatuses),
									);
								const clusterRenderCard = clusterHasLiveTool ? renderLiveMessageCard : renderStaticMessageCard;

								return (
									<LazyToolCluster
										key={`cluster-${stableKeyMap.get(item.messages[0].id) ?? item.messages[0].id}`}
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
												onWorkAwayChange={handleWorkAwayChange}
												onWorkTouchLock={suspendStickForWork}
												outerProgUntilRef={progUntilRef}
												renderCard={clusterRenderCard}
											/>
										) : (
											item.messages.map((m) => clusterRenderCard(m, isDenseCluster))
										)}
									</LazyToolCluster>
								);
							}

							const m = item.message;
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
								Boolean(liveStreamingMessage && m.id === liveStreamingMessage.id) &&
								(m.role === "assistant" || !m.role);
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
										onRetry={!readOnly && m.id === lastId ? onRetry : undefined}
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
										isLast={m.id === lastId}
										turnFinishedAt={m.id === lastId ? state.turnTiming?.finishedAt : undefined}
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
										questionAttachments={questionAttachments.get(m.id)}
										onCollapse={fold ? collapse : undefined}
										searchActive={hasSearchQuery}
										autoExpand={false}
									/>
								</div>
							);
						};
						const itemWrapKey =
							item.type === "quiet_fold"
								? item.id
								: item.type === "tool_cluster"
									? `cluster-${stableKeyMap.get(item.messages[0].id) ?? item.messages[0].id}`
									: stableMessageRenderKey(item.message);
						// 外层始终使用稳定 key，避免 afterDiff 到达/消失时切换 Fragment 导致最终消息被卸载重挂
						return (
							<Fragment key={itemWrapKey}>
								{renderItemNode()}
								{afterDiff && (
									<TurnDiffSummaryCard key={afterDiff.turnId} diff={afterDiff} isStreaming={state.isStreaming} />
								)}
							</Fragment>
						);
					})}
					{state.retry && state.isStreaming && (
						<div className="retry-notice" role="status" title={state.retry.errorMessage || undefined}>
							<span className="retry-pulse" />
							<span className="retry-text">
								{state.retry.maxAttempts > 0
									? t("retryingApi", {
											attempt: Math.max(1, state.retry.attempt),
											max: state.retry.maxAttempts,
											error: state.retry.errorMessage,
										})
									: t("retryingApiSoon", { error: state.retry.errorMessage })}
							</span>
						</div>
					)}
					{state.compaction && <CompactionBanner compaction={state.compaction} />}
					{showStreamingWaitLine && (
						<StreamingWaitLine startedAt={streamingWaitStartedAt} model={fallbackModelDisplay} />
					)}
					{(state.queue.entries?.steering ?? state.queue.steering).map((item, i) => {
						const isObj = typeof item !== "string";
						const text = isObj ? item.text : item;
						const id = isObj ? item.id : undefined;
						const committed = isObj ? item.committed : undefined;
						const attachments = isObj ? item.attachments : undefined;
						return (
							<QueuedMessage
								key={id || `q-steer-${i}`}
								kind="steer"
								text={text}
								index={i}
								id={id}
								committed={committed}
								attachments={attachments}
								onRemoveQueued={readOnly ? undefined : onRemoveQueued}
								onRecallQueued={readOnly ? undefined : onRecallQueued}
								onSendQueuedNow={readOnly ? undefined : onSendQueuedNow}
							/>
						);
					})}
					{(state.queue.entries?.followUp ?? state.queue.followUp).map((item, i) => {
						const isObj = typeof item !== "string";
						const text = isObj ? item.text : item;
						const id = isObj ? item.id : undefined;
						const committed = isObj ? item.committed : undefined;
						const attachments = isObj ? item.attachments : undefined;
						return (
							<QueuedMessage
								key={id || `q-fu-${i}`}
								kind="followUp"
								text={text}
								index={i}
								id={id}
								committed={committed}
								attachments={attachments}
								onRemoveQueued={readOnly ? undefined : onRemoveQueued}
								onRecallQueued={readOnly ? undefined : onRecallQueued}
								onSendQueuedNow={readOnly ? undefined : onSendQueuedNow}
							/>
						);
					})}
					{!readOnly && state.actionSuggestions && state.actionSuggestions.length > 0 && (
						<div className="action-suggestions" aria-label={t("actionSuggestions")}>
							<div className="action-suggestions-list">
								{state.actionSuggestions.map((action) => (
									<button
										key={action.id}
										type="button"
										className="action-suggestion-chip"
										title={
											action.prompt !== action.label
												? t("actionSuggestionsTip", { prompt: action.prompt })
												: action.label
										}
										disabled={state.isStreaming}
										onClick={() => {
											scrollToBottom();
											appSend({ type: "prompt", text: action.prompt });
										}}
									>
										<span className="action-suggestion-label">{action.label}</span>
										<span className="action-suggestion-icon" aria-hidden="true">
											↵
										</span>
									</button>
								))}
							</div>
						</div>
					)}
				</div>
			</div>
			{(!stickBottom || workAwayClusterIds.size > 0) && (
				<button
					type="button"
					className="scroll-bottom"
					title={t("backToBottom")}
					aria-label={t("backToBottom")}
					onClick={() => {
						if (isRecentUserScroll(400)) return;
						scrollToBottom();
					}}
				>
					<FiArrowDown />
					<span className="scroll-bottom-label">{t("backToBottom")}</span>
				</button>
			)}
			<SearchBar
				containerRef={scrollRef}
				messages={messages}
				collapsedIds={collapsedIds}
				toolResults={toolResults}
				onExpand={expand}
				onProgrammaticScroll={() => {
					pauseForSelection();
				}}
				open={searchOpen}
				onClose={() => setSearchOpen(false)}
				onQueryChange={setSearchQuery}
			/>
			{questions.length > 0 && !hideQuestionNav && (
				<div
					className={`qn-rail ${many ? "many" : ""}`}
					ref={railRef}
					aria-label={t("questionNavTitle")}
					style={{ "--rail-gap": `${railGap}px` } as CSSProperties}
				>
					{railIndices.map((i) => {
						const q = questions[i];
						return (
							<button
								type="button"
								key={q.id}
								className={`qn-bar ${i === activeIdx ? "active" : ""}`}
								aria-label={`${i + 1}. ${q.text}`}
								onClick={() => jumpTo(q.id)}
							>
								<span className="qn-bar-text">
									{i + 1}. {q.text}
								</span>
							</button>
						);
					})}
					{many && (
						<div className="qn-list">
							{questions.map((q, i) => (
								<button
									type="button"
									key={q.id}
									className={`qn-list-item ${i === activeIdx ? "active" : ""}`}
									aria-label={`${i + 1}. ${q.text}`}
									onClick={() => jumpTo(q.id)}
								>
									<span className="qn-list-idx">{i + 1}</span>
									<span className="qn-list-text">{q.text}</span>
								</button>
							))}
						</div>
					)}
				</div>
			)}
			<SaveImageDialog />
		</div>
	);
}
