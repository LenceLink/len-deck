import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { CSSProperties } from "react";
import { FiArrowDown } from "react-icons/fi";
import type { ClientMessage, PromptAttachment, ToolStatus, UiMessage, UiState } from "../types";
import { Message, asText } from "./Message";

import { collectQuestionAttachments } from "../question-attachments";
import { questionNavLayout } from "../question-nav";
import { useHideQuestionNav } from "../chat-width-settings";
import { useLiveMessages, useLiveStreamingMessage } from "../messages-store";

import { parseSkillBlock } from "../skill-block";
import { computeEarlierCount } from "../history-window";
import { CollapsedMessage } from "./CollapsedMessage";
import { reviewFoldKind } from "../goal-review-fold";
import { useFlowStreamMode } from "../flow-mode";
import { foldQuietItems, summarizeQuietFold } from "../quiet-fold";
import { useQuietMode } from "../quiet-mode";
import { LazyMount } from "./LazyMount";
import { useLiveOutputs, useToolStatuses } from "../live-tool-store";
import {
	computeInitialHiddenSet,
	contentFingerprint,
	estimateMessageHeight,
	getPlaceholderHeight,
	pickAlways,
	type HeightEntry,
} from "../lazy-window";
import { useLazyWindowSweep } from "../hooks/useLazyWindowSweep";
import { usePrependAnchor } from "../hooks/usePrependAnchor";
import { SearchBar } from "./SearchBar";
import { useChatScroll } from "./use-chat-scroll";
import {
	canAutoPinToBottom,
	canRunLazySweep,
	canTriggerPreload,
	createScrollViewportState,
	deriveMessageWindowConfig,
	reduceScrollViewport,
	jumpToMessageElement,
	type ScrollViewportState,
} from "./scroll-viewport-controller";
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
import { isEchoMessageId } from "../optimistic-queue";
import { TurnDiffSummaryCard } from "./TurnDiffSummaryCard";

const EMPTY_LIVE = new Map<string, { toolName: string; text: string }>();
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_FP: ReadonlyMap<string, number> = new Map();

const ALWAYS_BUDGET = 1600;

function hasToolCall(m: UiMessage): boolean {
	return m.content.some((b) => b.type === "toolCall");
}

// 消息聚类 / 流式 key 同步 / 回合拆分纯逻辑已拆到 ./message-cluster，此处仅 re-export 保持既有导入路径
export {
	clusterMessages,
	estimateClusterHeight,
	isPureToolMessage,
	splitTurnWork,
	syncStreamRenderKeys,
} from "./message-cluster";
export type { ClusterOptions, MessageClusterItem, StreamKeyTracker } from "./message-cluster";
import {
	clusterMessages,
	estimateClusterHeight,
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
	fallbackModel,
	toolImages,
	keepRecent,
	reversePagination = false,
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
	const liveMessages = useLiveMessages(state.conversationId, state.messages, !preview);
	const liveStreamingMessage = useLiveStreamingMessage(state.conversationId, state.streamingMessage ?? null, !preview);
	const t = useT();
	const exportImage = useExportImage();
	const isMobileViewport = useIsMobileViewport();
	const flowStream = useFlowStreamMode();
	const windowConfig = useMemo(
		() => deriveMessageWindowConfig({ keepRecent, flowStream, isMobile: isMobileViewport }),
		[keepRecent, flowStream, isMobileViewport],
	);
	const virtualMin = windowConfig.virtualMin;
	const scrollRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	const escapedRef = useRef(false);
	// useChatScroll / usePrependAnchor / useLazyWindowSweep 共用的程序化滚动宽限截止时间
	const progUntilRef = useRef(0);
	const contentRef = useRef<HTMLDivElement | null>(null);

	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	const [searchOpen, setSearchOpen] = useState(false);
	// 首包未到达前，部分引擎（如 universal-session）会提前下发 content 为空的 assistant 占位消息；
	// 统一将其视为尚未开始输出内容，交由 StreamingWaitLine 渲染 `Working Xs`，保证全引擎等待体验一致。
	const visibleStreamingMessage =
		liveStreamingMessage &&
		(liveStreamingMessage.role !== "assistant" ||
			liveStreamingMessage.content.length > 0 ||
			!!liveStreamingMessage.errorMessage)
			? liveStreamingMessage
			: null;
	const messages = useMemo(
		() => (visibleStreamingMessage ? [...liveMessages, visibleStreamingMessage] : liveMessages),
		[liveMessages, visibleStreamingMessage],
	);
	const lastMessage = messages[messages.length - 1];
	// 空闲态刚发送普通消息时，前端会立即插入 echo- 乐观用户气泡；
	// 此时同步提前渲染 StreamingWaitLine，避免服务端 isStreaming 到达后突然插入工作块导致消息列表向上跳动。
	const hasOptimisticPendingTurn =
		!state.isStreaming &&
		!state.compaction &&
		!visibleStreamingMessage &&
		lastMessage?.role === "user" &&
		isEchoMessageId(lastMessage.id);
	const fallbackModelDisplay = fallbackModel ?? state.model?.id ?? null;
	const showStreamingWaitLine =
		hasOptimisticPendingTurn ||
		(state.isStreaming &&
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
		for (const message of messages) {
			if (message.role === "user" && typeof message.timestamp === "number") {
				lastUserTs = message.timestamp;
			}
			if (lastUserTs !== undefined) map.set(message.id, lastUserTs);
		}
		return map;
	}, [messages]);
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
	const [hidden, setHidden] = useState<Set<string>>(() => {
		if (reversePagination || liveMessages.length <= virtualMin) return new Set();
		const always = pickAlways(liveMessages, new Map(), Math.max(ALWAYS_BUDGET, keepRecentCount * 120));
		const init = new Set<string>();
		for (const m of liveMessages) {
			if (!always.has(m.id)) init.add(m.id);
		}
		for (const it of clusterMessages(liveMessages, clusterOptions)) {
			if (it.type === "tool_cluster" && it.messages.every((m) => !always.has(m.id))) {
				init.add(it.id);
			}
		}
		return init;
	});
	const [pinned, setPinned] = useState<Set<string>>(() => new Set());
	const heightsRef = useRef(new Map<string, number>());
	const heightMetaRef = useRef(new Map<string, HeightEntry>());
	const elsRef = useRef(new Map<string, HTMLDivElement>());

	const defaultPageSize = windowConfig.initialWindow;
	const earlierPageSize = windowConfig.preloadStep;
	const [visibleCount, setVisibleCount] = useState<number>(() => defaultPageSize);
	const convKey = `${state.conversationId ?? ""}:${state.sessionFile ?? ""}`;
	const viewportRef = useRef<ScrollViewportState>(createScrollViewportState(convKey));
	const [lastPreview, setLastPreview] = useState(preview);
	const previewHandoff = lastPreview && !preview;
	// 预览回落瞬间（lastPreview=true → preview=false）已挂载的 id，避免已见内容首帧闪成占位
	const mountedNowRef = useRef<ReadonlySet<string> | null>(null);
	if (lastPreview !== preview) {
		setLastPreview(preview);
		mountedNowRef.current = previewHandoff ? new Set(elsRef.current.keys()) : null;
	}
	const prevPagingConvKeyRef = useRef(convKey);
	const prevMsgLenRef = useRef(messages.length);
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
	const isPagingActive = !!reversePagination && !exportImage.open && !searchOpen;
	const effectiveVisibleCount = isPagingActive ? Math.min(messages.length, visibleCount) : messages.length;
	// 脱离底部查看历史时锁定当前已渲染的首条消息 ID，避免流式尾部新增消息把顶部历史裁掉导致画面跳动
	const pinnedWindowStartRef = useRef<{ convKey: string; id: string | null }>({ convKey: "", id: null });
	const defaultStartIdx =
		isPagingActive && effectiveVisibleCount < messages.length ? messages.length - effectiveVisibleCount : 0;
	let windowStartIdx = defaultStartIdx;
	if (!isPagingActive || !escapedRef.current || pinnedWindowStartRef.current.convKey !== convKey) {
		pinnedWindowStartRef.current = { convKey, id: null };
	} else {
		const lockedId = pinnedWindowStartRef.current.id;
		const lockedIdx = lockedId ? messages.findIndex((m) => m.id === lockedId) : -1;
		if (lockedIdx >= 0 && lockedIdx < defaultStartIdx) {
			windowStartIdx = lockedIdx;
		} else {
			pinnedWindowStartRef.current.id = messages[defaultStartIdx]?.id ?? null;
		}
	}
	const visibleMessages = windowStartIdx > 0 ? messages.slice(windowStartIdx) : messages;
	// 保存 useChatScroll 返回的 isTouchingRef 引用，供 usePrependAnchor 在 rAF 中实时读取触摸态
	const userTouchingRefHolder = useRef<React.MutableRefObject<boolean> | null>(null);
	const {
		pendingAnchorRef,
		anchorLock,
		anchorLockRef,
		setAnchorLockBoth,
		cancelSettle,
		cancelSettleByUser,
		capturePrependAnchor,
		releaseStalePrependAnchor,
	} = usePrependAnchor({
		scrollRef,
		messages,
		visibleMessages,
		convResetKey: `${convKey}:${preview ? "1" : "0"}`,
		viewportRef,
		progUntilRef,
		isUserInteracting: () => Boolean(userTouchingRefHolder.current?.current),
	});

	if (prevPagingConvKeyRef.current !== convKey || previewHandoff) {
		prevPagingConvKeyRef.current = convKey;
		viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "CONV_SWITCH", convKey });
		setVisibleCount(
			previewHandoff ? Math.max(defaultPageSize, Math.min(visibleCount, prevMsgLenRef.current)) : defaultPageSize,
		);
		prevMsgLenRef.current = messages.length;
		prevFirstMsgIdRef.current = messages[0]?.id;
		pendingAnchorRef.current = null;
		cancelSettle();
		if (anchorLockRef.current) setAnchorLockBoth(false);
		setPagePending(false);
	}

	useLayoutEffect(() => {
		const prevLen = prevMsgLenRef.current;
		const delta = messages.length - prevLen;
		prevMsgLenRef.current = messages.length;
		const firstId = messages[0]?.id;
		const isPrepend = firstId !== prevFirstMsgIdRef.current;
		prevFirstMsgIdRef.current = firstId;

		if (delta <= 0) return;
		if (prevLen === 0) {
			// 首次载入 snapshot：保持在 defaultPageSize 与当前消息数之间，避免 visibleCount 虚高导致后续前插提前泄漏到首帧
			setVisibleCount((cur) => Math.min(messages.length, Math.max(cur, defaultPageSize)));
			return;
		}
		setVisibleCount((cur) => Math.min(messages.length, cur + delta));
		if (!isPrepend) return;
		setPagePending(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [messages.length]);

	useEffect(() => {
		setPagePending(false);
		releaseStalePrependAnchor();
	}, [state.historyStart, state.historyTotal, setPagePending, releaseStalePrependAnchor]);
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
	const earlierCount = computeEarlierCount({
		isPagingActive,
		totalMessages: messages.length,
		visibleCount,
		historyStart,
	});
	const hasEarlier = !preview && !exportImage.open && !searchOpen && earlierCount > 0;

	const requestServerPage = useCallback(
		(opts: { count?: number; all?: boolean }) => {
			if (preview || readOnly) return;
			if (pagePendingRef.current) return;
			setPagePending(true);
			cancelSettle();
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
		},
		[
			preview,
			readOnly,
			messages,
			earlierPageSize,
			cancelSettle,
			capturePrependAnchor,
			state.conversationId,
			setPagePending,
		],
	);

	const loadEarlier = useCallback(
		(count?: number) => {
			if (preview) return;
			const page = count ?? earlierPageSize;
			cancelSettle();
			if (isPagingActive && windowStartIdx >= page) {
				capturePrependAnchor();
				setVisibleCount((cur) => Math.min(messages.length, Math.max(cur, visibleMessages.length) + page));
				return;
			}
			if (isPagingActive && windowStartIdx > 0) {
				capturePrependAnchor();
				setVisibleCount(messages.length);
			}
			if (historyStartRef.current > 0) requestServerPage({ count: page });
		},
		[
			isPagingActive,
			messages.length,
			windowStartIdx,
			visibleMessages.length,
			requestServerPage,
			earlierPageSize,
			cancelSettle,
			capturePrependAnchor,
		],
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
	const clusteredItems = useMemo(() => {
		const items = clusterMessages(visibleMessages, clusterOptions);
		if (!quietActive) return items;
		// 流式输出中的那条消息永不折叠：有的引擎只给 isStreaming 不给 streamingMessage。
		return foldQuietItems(items, {
			streamingId: quietStreamingId,
			keepIds: quietStreaming && lastId ? new Set([lastId]) : undefined,
		});
	}, [visibleMessages, clusterOptions, quietActive, quietStreamingId, quietStreaming, lastId]);

	// 安静视图本身极小（用户消息 + 每轮一条最终回复 + 几条折叠行），关掉窗口化：
	// 让 hidden / pinned / 测量 / 锚定那一整套机制整体绕过，而不是去和它协调。
	const virtualOn = !reversePagination && liveMessages.length > virtualMin && !searchOpen && !quietActive;
	const virtualOnRef = useRef(virtualOn);
	virtualOnRef.current = virtualOn;

	const baseAlways = useMemo(
		() =>
			virtualOn
				? pickAlways(messages, heightsRef.current, Math.max(ALWAYS_BUDGET, keepRecentCount * 120))
				: EMPTY_ID_SET,
		[virtualOn, messages, keepRecentCount],
	);
	const alwaysSet = useMemo(() => {
		const set = new Set(baseAlways);
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster" && it.messages.some((m) => baseAlways.has(m.id))) {
				set.add(it.id);
			}
		}
		return set;
	}, [baseAlways, clusteredItems]);
	const alwaysRef = useRef(alwaysSet);
	alwaysRef.current = alwaysSet;

	const fingerprints = useMemo(() => {
		if (!virtualOn) return EMPTY_FP;
		const m = new Map<string, number>();
		for (const msg of liveMessages) m.set(msg.id, contentFingerprint(msg));
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") {
				let sum = 0;
				for (const msg of it.messages) sum += m.get(msg.id) ?? 0;
				m.set(it.id, sum);
			}
		}
		return m;
	}, [virtualOn, liveMessages, clusteredItems]);
	// 渲染期只做纯计算；隐藏集合的提交与失效节点清理在下方 useLayoutEffect 中同步执行
	const prevLazyConvKeyRef = useRef(convKey);
	const lazyReset = prevLazyConvKeyRef.current !== convKey || previewHandoff;
	if (lazyReset) prevLazyConvKeyRef.current = convKey;
	const lazyWindowOn = !reversePagination && liveMessages.length > virtualMin;
	const initHidden = useMemo(
		() =>
			computeInitialHiddenSet(
				[
					...liveMessages.map((m) => ({ id: m.id, always: baseAlways.has(m.id) })),
					...clusterMessages(liveMessages, clusterOptions).flatMap((it) =>
						it.type === "tool_cluster" && it.messages.every((m) => !baseAlways.has(m.id))
							? [{ id: it.id, always: false }]
							: [],
					),
				],
				mountedNowRef.current,
			),
		[liveMessages, baseAlways, clusterOptions, previewHandoff],
	);
	if (lazyReset) mountedNowRef.current = null;
	const effectiveHidden = lazyReset ? (lazyWindowOn ? initHidden : new Set<string>()) : hidden;
	// 供 sweep 在非渲染阶段读取最新隐藏集合
	const hiddenRef = useRef(effectiveHidden);

	useLayoutEffect(() => {
		if (!lazyReset) return;
		// 与 setHidden 同一提交周期清理已不属于当前会话的节点/高度缓存
		const keep = new Set(liveMessages.map((m) => m.id));
		for (const it of clusterMessages(liveMessages, clusterOptions)) if (it.type === "tool_cluster") keep.add(it.id);
		for (const id of elsRef.current.keys()) {
			if (keep.has(id)) continue;
			elsRef.current.delete(id);
			heightsRef.current.delete(id);
		}
		hiddenRef.current = lazyWindowOn ? initHidden : new Set();
		setHidden(hiddenRef.current);
	}, [lazyReset, lazyWindowOn, initHidden, liveMessages, clusterOptions]);
	// 渲染期以纯计算结果覆盖读值（仅写 ref，不触发重渲染）
	hiddenRef.current = effectiveHidden;

	const fpRef = useRef(fingerprints);
	fpRef.current = fingerprints;

	const streamKeyTrackerRef = useRef<StreamKeyTracker>({
		convKey,
		pending: null,
		finalizedMap: new Map(),
	});
	const stableKeyMap = syncStreamRenderKeys(
		streamKeyTrackerRef.current,
		convKey,
		liveMessages,
		liveStreamingMessage,
		(fromStreamKey, toMessageId) => {
			const h = heightsRef.current.get(fromStreamKey);
			if (h !== undefined && !heightsRef.current.has(toMessageId)) {
				heightsRef.current.set(toMessageId, h);
			}
		},
	);

	const recordMeasured = useCallback((id: string, h: number, fp?: number) => {
		if (fp === undefined) return;
		heightMetaRef.current.set(id, { h, len: fp });
		heightsRef.current.set(id, h);
	}, []);

	const storeHeight = useCallback(
		(id: string, h: number) => {
			recordMeasured(id, h, fpRef.current.get(id));
		},
		[recordMeasured],
	);

	const { scheduleSweep: rawScheduleSweep } = useLazyWindowSweep({
		scrollRef,
		elsRef,
		virtualOnRef,
		hidden: effectiveHidden,
		hiddenRef,
		alwaysRef,
		fpRef,
		stickRef,
		anchorLockRef,
		progUntilRef,
		setHidden,
		recordMeasured,
		liveMessagesLength: liveMessages.length,
		visibleMessagesLength: visibleMessages.length,
		conversationId: state.conversationId,
		sessionFile: state.sessionFile,
		quietActive,
		searchOpen,
		cancelSettle,
	});
	const scheduleSweep = useCallback(() => {
		if (!canRunLazySweep(viewportRef.current)) return;
		rawScheduleSweep();
	}, [rawScheduleSweep]);

	const attachEl = useCallback((el: HTMLDivElement | null) => {
		if (el) elsRef.current.set(el.dataset.lazyId ?? "", el);
	}, []);

	useEffect(() => {
		const ids = new Set(liveMessages.map((m) => m.id));
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") ids.add(it.id);
		}
		for (const id of elsRef.current.keys()) {
			if (ids.has(id)) continue;
			elsRef.current.delete(id);
			heightsRef.current.delete(id);
			heightMetaRef.current.delete(id);
		}
		setHidden((prev) => {
			let changed = false;
			const next = new Set<string>();
			for (const id of prev)
				if (ids.has(id)) next.add(id);
				else changed = true;
			return changed ? next : prev;
		});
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
	// 分页展开判断在事件回调里读取，用 ref 跟踪以保持 jumpTo 引用稳定
	const pagingJumpRef = useRef({ isPagingActive, messages, visibleCount });
	pagingJumpRef.current = { isPagingActive, messages, visibleCount };
	const jumpTo = useCallback(
		(id: string) => {
			pendingJumpIdRef.current = id;
			const { isPagingActive: paging, messages: msgs, visibleCount: vc } = pagingJumpRef.current;
			if (paging) {
				const targetIdx = msgs.findIndex((m) => m.id === id);
				if (targetIdx !== -1 && targetIdx < msgs.length - vc) setVisibleCount(msgs.length - targetIdx + 5);
			}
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
		if (jumpToMessageElement(scrollRef.current, contentRef.current, id, progUntilRef)) escapedRef.current = true;
	}, [jumpNonce, visibleCount, pinned, expanded, scrollRef]);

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

	useEffect(() => {
		if (freshCompactionId && jumpedCompactionRef.current !== freshCompactionId) {
			jumpedCompactionRef.current = freshCompactionId;
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "JUMP_TO_MESSAGE" });
			jumpTo(freshCompactionId);
		}
		if (jumpTarget) {
			if (jumpMsgId) {
				viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "JUMP_TO_MESSAGE" });
				jumpTo(jumpMsgId);
				onJumpDone?.();
			} else if (state.sessionFile === jumpTarget.path && liveMessages.length > 0) {
				onJumpDone?.();
			}
		}
		if (urlJumpMessageId) {
			const resolved = resolveMessageIdForJump(liveMessages, urlJumpMessageId);
			if (resolved) {
				viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "JUMP_TO_MESSAGE" });
				jumpTo(resolved);
				onUrlJumpDone?.();
			} else if (liveMessages.length > 0) {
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
	]);

	const {
		railRef,
		stickBottom,
		scrollToBottom: rawScrollToBottom,
		pinToBottom,
		pauseForSelection,
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handlePointerDown,
		onScroll: rawOnScroll,
		isRecentUserScroll,
		isTouchingRef,
	} = useChatScroll({
		scrollRef,
		contentRef,
		stickRef,
		escapedRef,
		progUntilRef,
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
		loadEarlier: () => {
			if (canTriggerPreload(viewportRef.current)) loadEarlier();
		},
		canAutoPin: () => canAutoPinToBottom(viewportRef.current),
		onScrollToBottom: () => {
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PIN_TO_BOTTOM" });
		},
		onUserScroll: cancelSettleByUser,
		scheduleActiveFromScroll,
		scheduleSweep,
		userPromptNonce,
	});
	userTouchingRefHolder.current = isTouchingRef;
	const [scrollBottomNonce, setScrollBottomNonce] = useState(0);
	// 工作小窗内部滚动脱离底部的聚类 ID 集合：任一存在时都要显示外层「回到底部」浮标
	const [workAwayClusterIds, setWorkAwayClusterIds] = useState<ReadonlySet<string>>(() => new Set());
	const handleWorkAwayChange = useCallback((clusterId: string, away: boolean) => {
		setWorkAwayClusterIds((prev) => {
			const has = prev.has(clusterId);
			if (away === has) return prev;
			const next = new Set(prev);
			if (away) next.add(clusterId);
			else next.delete(clusterId);
			return next;
		});
	}, []);
	const scrollToBottom = useCallback(() => {
		viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "PIN_TO_BOTTOM" });
		setWorkAwayClusterIds((prev) => (prev.size > 0 ? new Set() : prev));
		setScrollBottomNonce((n) => n + 1);
		rawScrollToBottom();
	}, [rawScrollToBottom]);
	const onScroll = useCallback(() => {
		rawOnScroll();
		if (viewportRef.current.mode === "SWITCHING") return;
		if (!stickRef.current || escapedRef.current) {
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "USER_SCROLL_UP" });
		} else if (!anchorLockRef.current) {
			viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "REACHED_BOTTOM" });
		}
	}, [rawOnScroll]);
	useLayoutEffect(() => {
		if (viewportRef.current.mode !== "SWITCHING" || (messages.length === 0 && !state.sessionFile)) return;
		const jumpToMessage = Boolean(jumpTarget || urlJumpMessageId);
		viewportRef.current = reduceScrollViewport(viewportRef.current, { type: "SWITCH_SETTLED", jumpToMessage });
		if (!jumpToMessage && stickRef.current && !escapedRef.current) {
			pinToBottom();
			const rafId = requestAnimationFrame(() => pinToBottom());
			return () => cancelAnimationFrame(rafId);
		}
	}, [convKey, messages.length, state.sessionFile, jumpTarget, urlJumpMessageId, pinToBottom]);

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

	const stableMessageRenderKey = (m: UiMessage): string => {
		if (m.clientTurnId) {
			if (m.role === "user") return `ct:${m.clientTurnId}:user`;
			if (m.role === "custom" && typeof m.clientAttachmentIndex === "number") {
				return `ct:${m.clientTurnId}:att:${m.clientAttachmentIndex}`;
			}
		}
		// 剥离 splitTurnWork 追加的 :work 后缀，避免末尾出现正文时工作区卡片换 key 重挂导致内部展开状态丢失
		const baseId = m.id.endsWith(":work") ? m.id.slice(0, -5) : m.id;
		return stableKeyMap.get(baseId) ?? baseId;
	};

	const renderMessageCard = (m: UiMessage, isDenseCluster = false) => {
		const isStreamingThis =
			Boolean(liveStreamingMessage && m.id === liveStreamingMessage.id) && (m.role === "assistant" || !m.role);
		const renderKey = stableMessageRenderKey(m);
		const effectiveToolsWrap = isDenseCluster ? (isStreamingThis ? toolsWrap : false) : toolsWrap;
		return (
			<Message
				uiMessageActions={uiMessageActions}
				uiContextMessage={uiContextMessage}
				uiContextToolCall={uiContextToolCall}
				uiToolCardFooter={uiToolCardFooter}
				onUiAction={readOnly ? undefined : onUiAction}
				key={renderKey}
				message={m}
				beforeCompaction={beforeCompactionIds.has(m.id)}
				toolResults={toolResults}
				liveOutputs={hasToolCall(m) ? liveOutputs : EMPTY_LIVE}
				toolStatuses={toolStatuses}
				streaming={isStreamingThis}
				onKillBash={readOnly ? undefined : onKillBash}
				onRetry={!readOnly && m.id === lastId ? onRetry : undefined}
				toolsWrap={effectiveToolsWrap}
				streamFoldTools={streamFoldTools}
				toolImages={toolImages}
				thinkingWrap={thinkingWrap}
				thinkingTranslateModel={thinkingTranslateModel}
				fallbackModel={fallbackModelDisplay}
				isLast={m.id === lastId}
				onEdit={readOnly ? undefined : onEdit}
				readOnly={readOnly}
				messageLabel={messageLabels?.get(m.id)}
				onRollbackEdit={rollbackEdit}
				canRollbackEdit={!readOnly && !!onEdit && precedingQuestions.has(m.id)}
				questionAttachments={questionAttachments.get(m.id)}
				editRequest={
					editRequest && editRequest.session === state.sessionFile && editRequest.id === m.id ? editRequest : undefined
				}
				onEditRequestConsumed={clearEditRequest}
				searchActive={searchOpen}
			/>
		);
	};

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
			<div
				className={`messages${searchOpen || anchorLock || state.isStreaming || !escapedRef.current ? "" : " anchor-live"}`}
				ref={scrollRef}
				onScroll={onScroll}
				onWheel={handleWheel}
				onTouchStart={handleTouchStart}
				onTouchMove={handleTouchMove}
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
									<span>正在加载更早消息…</span>
								</span>
							) : hasEarlier ? (
								<button type="button" className="messages-top-btn" onClick={() => loadEarlier()}>
									加载更早消息（还有 {earlierCount} 条）
								</button>
							) : (
								<span className="messages-top-reached">已到顶部</span>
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
										{open && <div className="turn-tools-trail">{item.messages.map((m) => renderMessageCard(m))}</div>}
									</Fragment>
								);
							}
							if (item.type === "tool_cluster") {
								const streamingId = liveStreamingMessage?.id;
								const isStreamingCluster =
									(streamingId ? item.messages.some((m) => m.id === streamingId) : false) ||
									(state.isStreaming && item.messages.some((m) => m.id === lastId));
								const isClusterPinned = item.messages.some((m) => pinned.has(m.id));
								const isClusterAlways = item.messages.some((m) => alwaysSet.has(m.id));
								const isClusterHidden = effectiveHidden.has(item.id);
								const transparent = !flowStream && !item.messages.every(isPureToolMessage);
								const showCluster =
									!virtualOn || isStreamingCluster || isClusterPinned || isClusterAlways || !isClusterHidden;
								const isDenseCluster = item.messages.filter(isPureToolMessage).length >= 4;

								const isLatestTurn = lastId !== null && item.messages.some((m) => m.id === lastId);
								const firstMsgId = item.messages[0]?.id;
								const prevUserTs = firstMsgId ? prevUserTsMap.get(firstMsgId) : undefined;
								const useWorkCluster = mergeWorkCluster && !flowStream;

								return (
									<LazyToolCluster
										key={`cluster-${stableKeyMap.get(item.messages[0].id) ?? item.messages[0].id}`}
										id={item.id}
										show={showCluster}
										placeholderHeight={getPlaceholderHeight(
											item.id,
											fingerprints.get(item.id) ?? -1,
											heightMetaRef.current,
											estimateClusterHeight(item.messages, flowStream),
										)}
										attachEl={attachEl}
										onMeasured={storeHeight}
										variant={flowStream ? "flow" : useWorkCluster || transparent ? "contents" : "trail"}
									>
										{useWorkCluster ? (
											<TurnWorkCluster
												clusterId={item.id}
												msgs={item.messages}
												isWorking={isStreamingCluster}
												isLatestTurn={isLatestTurn}
												turnTiming={state.turnTiming}
												prevUserTs={prevUserTs}
												fallbackModel={fallbackModelDisplay}
												forceOpen={isClusterPinned}
												searchActive={searchOpen}
												scrollBottomNonce={scrollBottomNonce}
												onWorkAwayChange={handleWorkAwayChange}
												renderCard={renderMessageCard}
											/>
										) : (
											item.messages.map((m) => renderMessageCard(m, isDenseCluster))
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
							const show = !virtualOn || alwaysSet.has(m.id) || pinned.has(m.id) || !effectiveHidden.has(m.id);
							const isStreamingThis =
								Boolean(liveStreamingMessage && m.id === liveStreamingMessage.id) &&
								(m.role === "assistant" || !m.role);
							const renderKey = stableMessageRenderKey(m);
							return (
								<LazyMount
									key={renderKey}
									id={m.id}
									show={show}
									height={getPlaceholderHeight(
										m.id,
										fingerprints.get(m.id) ?? -1,
										heightMetaRef.current,
										estimateMessageHeight(m.role, m.customType),
									)}
									containerRef={scrollRef}
									onMeasured={storeHeight}
									lazyRef={attachEl}
								>
									<Message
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
										liveOutputs={hasToolCall(m) ? liveOutputs : EMPTY_LIVE}
										toolStatuses={toolStatuses}
										streaming={isStreamingThis}
										onKillBash={readOnly ? undefined : onKillBash}
										onRetry={!readOnly && m.id === lastId ? onRetry : undefined}
										toolsWrap={toolsWrap}
										streamFoldTools={streamFoldTools}
										toolImages={toolImages}
										thinkingWrap={thinkingWrap}
										thinkingTranslateModel={thinkingTranslateModel}
										fallbackModel={fallbackModelDisplay}
										isLast={m.id === lastId}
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
										searchActive={searchOpen}
										autoExpand={false}
									/>
								</LazyMount>
							);
						};
						if (!afterDiff) return renderItemNode();
						return (
							<Fragment key={`turn-wrap-${itemIdx}`}>
								{renderItemNode()}
								<TurnDiffSummaryCard key={afterDiff.turnId} diff={afterDiff} isStreaming={state.isStreaming} />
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
