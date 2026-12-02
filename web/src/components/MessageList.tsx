import {
	Fragment,
	memo,
	startTransition,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { flushSync, createPortal } from "react-dom";

import type { CSSProperties } from "react";
import { FiArrowDown, FiChevronDown, FiChevronRight, FiCornerUpLeft, FiSend, FiX } from "react-icons/fi";
import type { ClientMessage, PromptAttachment, ToolStatus, UiMessage, UiState } from "../types";
import { Message, asText, formatTime, roleLabel } from "./Message";
import { Markdown } from "./Markdown";
import { appResourceUrl } from "../base-url";
import { openImageLightbox } from "../image-lightbox-bridge";
import { openFilePreview } from "../file-preview-bridge";

import { collectQuestionAttachments } from "../question-attachments";
import { questionNavLayout } from "../question-nav";
import { useHideQuestionNav } from "../chat-width-settings";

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
	applyPlan,
	contentFingerprint,
	estimateMessageHeight,
	getPlaceholderHeight,
	pickAlways,
	planWindow,
	type HeightEntry,
	type WinRect,
} from "../lazy-window";
import { SearchBar } from "./SearchBar";
import { useChatScroll } from "./use-chat-scroll";
import { EmptyTemplateCards } from "./PromptTemplates";
import { renderSlotToolbar } from "../slot-toolbar";
import { useT } from "../i18n";
import { cacheMetrics } from "../cache-stats";
import { formatTokens } from "../format-tokens";
import { useFloatingPanel } from "../use-floating-panel";
import { isExportableMessage, setExportMessageCatalog, useExportImage } from "../export-image-state";
import { SaveImageDialog } from "./SaveImageDialog";
import { SelectionQuoteButton } from "./SelectionQuoteButton";
import { TextQuoteCard } from "./TextQuoteCard";
import { splitQuotedPrompt } from "../../../server/text-quote.js";
import { appSend } from "../app-globals";
import { resolveMessageIdForJump } from "../session-url";
import { TurnDiffSummaryCard } from "./TurnReviewDrawer";

const EMPTY_LIVE = new Map<string, { toolName: string; text: string }>();
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_FP: ReadonlyMap<string, number> = new Map();

const KEEP_RECENT_DEFAULT = 15;
const KEEP_RECENT_MIN = 5;
const KEEP_RECENT_MAX = 100;
const VIRTUAL_MIN = 30;
const LAZY_MOUNT_MARGIN = 1200;
const LAZY_UNMOUNT_MARGIN = 2400;
const ALWAYS_BUDGET = 1600;

function QueuedMessage({
	kind,
	text,
	index,
	id,
	committed,
	attachments,
	onRemoveQueued,
	onRecallQueued,
	onSendQueuedNow,
}: {
	kind: "steer" | "followUp";
	text: string;
	index: number;
	id?: string;
	committed?: boolean;
	attachments?: PromptAttachment[];
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
	onRecallQueued?: (
		kind: "steer" | "followUp",
		text: string,
		index: number,
		id?: string,
		attachments?: PromptAttachment[],
	) => void;
	onSendQueuedNow?: (kind: "steer" | "followUp", text: string, index: number, id?: string) => void;
}) {
	const t = useT();
	const parsed = splitQuotedPrompt(text);
	const structuredAtts = Array.isArray(attachments) ? attachments : [];
	const canSendNow = !committed && Boolean(onSendQueuedNow);
	const sendNowTip = kind === "steer" ? t("queueSendNowTip") : t("queueFollowSendNowTip");
	const canEdit = !committed && (canSendNow || Boolean(onRecallQueued) || Boolean(onRemoveQueued));
	const imageThumbs = structuredAtts
		.map((att, i) => {
			const name = att.name || att.path?.split(/[\\/]/).pop() || `image-${i + 1}`;
			const isImg = Boolean(
				att.imageData ||
					att.mimeType?.startsWith("image/") ||
					/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name || att.path || ""),
			);
			if (!isImg) return null;
			const src = att.uploadPath
				? appResourceUrl(att.uploadPath)
				: att.imageData
					? att.imageData.startsWith("data:")
						? att.imageData
						: `data:${att.mimeType || "image/png"};base64,${att.imageData}`
					: att.path?.startsWith("/")
						? appResourceUrl(att.path)
						: undefined;
			return src ? { key: `qimg-${i}`, src, name } : null;
		})
		.filter((item): item is { key: string; src: string; name: string } => item !== null);
	const nonImageAtts = structuredAtts.filter((att) => {
		const name = att.name || att.path?.split(/[\\/]/).pop() || "";
		return !(
			att.imageData ||
			att.mimeType?.startsWith("image/") ||
			/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name || att.path || "")
		);
	});
	return (
		<div className="msg msg-user msg-queued" data-role="user">
			<div className="msg-meta">
				<span className="msg-role">{t("role.user")}</span>
				<span className={`queued-tag ${kind === "steer" ? "steer" : "follow"}`}>
					{kind === "steer" ? t("queueSteerTag") : t("queueFollowTag")}
				</span>
				{canEdit && (
					<div className="msg-queued-actions">
						{canSendNow && onSendQueuedNow && (
							<button
								type="button"
								className="msg-queued-send-now"
								title={sendNowTip}
								aria-label={sendNowTip}
								onClick={() => onSendQueuedNow(kind, text, index, id)}
							>
								<FiSend aria-hidden="true" />
							</button>
						)}
						{onRecallQueued && (
							<button
								type="button"
								className="msg-queued-recall"
								title={t("queueRecallTip")}
								aria-label={t("queueRecallTip")}
								onClick={() => onRecallQueued(kind, text, index, id, structuredAtts)}
							>
								<FiCornerUpLeft aria-hidden="true" />
							</button>
						)}
						{onRemoveQueued && (
							<button
								type="button"
								className="msg-queued-remove"
								title={t("queueRemoveTip")}
								aria-label={t("queueRemoveTip")}
								onClick={() => onRemoveQueued(kind, text, index, id)}
							>
								<FiX aria-hidden="true" />
							</button>
						)}
					</div>
				)}
			</div>
			<div className="msg-body">
				<div className="msg-text">
					{parsed.quotes.map((quote, i) => (
						<TextQuoteCard key={`quote-${i}`} quote={quote} />
					))}
					{((parsed.attachments && parsed.attachments.length > 0) || nonImageAtts.length > 0) && (
						<div className="queued-attachments">
							{parsed.attachments?.map((att, i) => {
								const hasPath = Boolean(
									att.path && att.type !== "page" && att.type !== "conversation" && att.type !== "canvas",
								);
								const canPreview = Boolean(att.url || hasPath);
								const handleClick = () => {
									if (att.url) {
										openImageLightbox({
											src: att.url.startsWith("/") ? appResourceUrl(att.url) : att.url,
											alt: att.name,
										});
									} else if (hasPath && att.path) {
										openFilePreview({ path: att.path, name: att.name });
									}
								};
								return (
									<span
										key={`att-${i}`}
										className={`queued-att-chip${canPreview ? " previewable" : ""}`}
										title={
											canPreview ? `${att.name} (${att.url ? t("toolImageZoom") : t("fileOpenPreview")})` : att.name
										}
										onClick={canPreview ? handleClick : undefined}
										role={canPreview ? "button" : undefined}
										tabIndex={canPreview ? 0 : undefined}
										onKeyDown={
											canPreview
												? (e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															handleClick();
														}
													}
												: undefined
										}
									>
										<span className="queued-att-icon">
											{att.type === "image" || att.type === "vision-bridge"
												? "🖼️"
												: att.type === "folder"
													? "📁"
													: att.type === "page"
														? "🌐"
														: att.type === "conversation"
															? "💬"
															: "📎"}
										</span>
										<span className="queued-att-name">{att.name}</span>
									</span>
								);
							})}
							{nonImageAtts.map((att, i) => {
								const name = att.name || att.path?.split(/[\\/]/).pop() || `attachment-${i + 1}`;
								const hasPath = Boolean(
									att.path &&
										att.mode !== "page" &&
										att.mode !== "conversation" &&
										att.mode !== "canvas" &&
										att.mode !== "terminal",
								);
								const handleClick = () => {
									if (hasPath && att.path) openFilePreview({ path: att.path, name });
								};
								return (
									<span
										key={`satt-${i}`}
										className={`queued-att-chip${hasPath ? " previewable" : ""}`}
										title={hasPath ? `${name} (${t("fileOpenPreview")})` : name}
										onClick={hasPath ? handleClick : undefined}
										role={hasPath ? "button" : undefined}
										tabIndex={hasPath ? 0 : undefined}
										onKeyDown={
											hasPath
												? (e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															handleClick();
														}
													}
												: undefined
										}
									>
										<span className="queued-att-icon">
											{att.mode === "page"
												? "🌐"
												: att.mode === "conversation"
													? "💬"
													: att.mode === "terminal"
														? "💻"
														: "📎"}
										</span>
										<span className="queued-att-name">{name}</span>
									</span>
								);
							})}
						</div>
					)}
					{imageThumbs.length > 0 && (
						<div className="msg-images" style={{ marginTop: 6, marginBottom: parsed.text ? 6 : 0 }}>
							{imageThumbs.map((img) => (
								<img
									key={img.key}
									src={img.src}
									alt={img.name}
									title={`${img.name} (${t("toolImageZoom")})`}
									className="msg-image-thumb"
									style={{ maxHeight: 120, maxWidth: 180, borderRadius: 8, cursor: "zoom-in", objectFit: "cover" }}
									onClick={() => openImageLightbox({ src: img.src, alt: img.name })}
								/>
							))}
						</div>
					)}
					{parsed.text ? <Markdown text={parsed.text} hardBreaks /> : null}
				</div>
			</div>
		</div>
	);
}

function CompactionBanner({ compaction }: { compaction: NonNullable<UiState["compaction"]> }) {
	const t = useT();
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, []);
	const elapsed = Math.max(0, Math.floor((Date.now() - compaction.startedAt) / 1000));
	const reason =
		compaction.reason === "manual"
			? t("compactingReasonManual")
			: compaction.reason === "overflow"
				? t("compactingReasonOverflow")
				: t("compactingReasonThreshold");
	return (
		<div className="compact-notice" role="status">
			<span className="compact-pulse" />
			<span className="compact-text">
				{t("compactingContext")} · {elapsed}s
			</span>
			<span className="compact-reason">{reason}</span>
		</div>
	);
}

function hasToolCall(m: UiMessage): boolean {
	return m.content.some((b) => b.type === "toolCall");
}

export interface StreamKeyTracker {
	convKey: string;
	pending: { index: number; streamKey: string } | null;
	finalizedMap: Map<string, string>;
}

export function syncStreamRenderKeys(
	tracker: StreamKeyTracker,
	convKey: string,
	persistedMessages: readonly Pick<UiMessage, "id" | "role">[],
	streamingMessage: Pick<UiMessage, "id" | "role"> | null | undefined,
	onTransferred?: (fromStreamKey: string, toMessageId: string) => void,
): ReadonlyMap<string, string> {
	if (tracker.convKey !== convKey) {
		tracker.convKey = convKey;
		tracker.pending = null;
		tracker.finalizedMap.clear();
	}
	if (tracker.pending && streamingMessage?.id !== tracker.pending.streamKey) {
		const { index, streamKey } = tracker.pending;
		for (let i = Math.max(0, index); i < persistedMessages.length; i++) {
			const candidate = persistedMessages[i];
			if (candidate.role === "assistant" && !tracker.finalizedMap.has(candidate.id)) {
				tracker.finalizedMap.set(candidate.id, streamKey);
				onTransferred?.(streamKey, candidate.id);
				break;
			}
		}
		tracker.pending = null;
	}
	if (streamingMessage && tracker.pending?.streamKey !== streamingMessage.id) {
		tracker.pending = { index: persistedMessages.length, streamKey: streamingMessage.id };
	}
	return tracker.finalizedMap;
}

function hasMeaningfulText(m: UiMessage): boolean {
	if (!Array.isArray(m.content)) return false;
	return m.content.some((b) => {
		const t = asText(b);
		return t && t.text.trim().length > 0;
	});
}

export function isPureToolMessage(m: UiMessage): boolean {
	if (m.role && m.role !== "assistant") return false;
	if (m.customType) return false;
	if (!Array.isArray(m.content) || m.content.length === 0) return false;
	if (hasMeaningfulText(m)) return false;
	return m.content.some((b) => b.type === "toolCall" || b.type === "thinking");
}

function isAssistantFlowMessage(m: UiMessage): boolean {
	if (m.customType) return false;
	return m.role === "assistant" || !m.role;
}

export type MessageClusterItem =
	{ type: "single"; message: UiMessage } | { type: "tool_cluster"; id: string; messages: UiMessage[] };

export interface ClusterOptions {
	mergeTurns?: boolean;
}

export function clusterMessages(list: readonly UiMessage[], opts?: ClusterOptions): MessageClusterItem[] {
	const mergeTurns = !!opts?.mergeTurns;
	const out: MessageClusterItem[] = [];
	let currentCluster: { type: "tool_cluster"; id: string; messages: UiMessage[] } | null = null;

	for (let i = 0; i < list.length; i++) {
		const m = list[i];
		if (m.role === "system" || m.role === "toolResult") continue;
		const fold = reviewFoldKind(m);

		const isAssistantCandidate = isAssistantFlowMessage(m);
		const pureTool = isPureToolMessage(m);
		const isTrailingStreamCandidate =
			!pureTool && !!currentCluster && isAssistantCandidate && !fold && i === list.length - 1 && !hasMeaningfulText(m);

		const joinsCluster = fold ? false : mergeTurns ? isAssistantCandidate : pureTool || isTrailingStreamCandidate;

		if (joinsCluster) {
			if (!currentCluster) {
				currentCluster = { type: "tool_cluster", id: `cluster-${m.id}`, messages: [m] };
				out.push(currentCluster);
			} else {
				currentCluster.messages.push(m);
			}
		} else {
			currentCluster = null;
			out.push({ type: "single", message: m });
		}
	}
	return out;
}

export function estimateClusterHeight(messages: readonly UiMessage[], merged = false): number {
	if (merged) return Math.max(48, Math.ceil(messages.length / 4) * 30);
	return Math.max(48, messages.length * 52);
}

interface LazyToolClusterProps {
	id: string;
	show: boolean;
	placeholderHeight: number;
	attachEl: (el: HTMLDivElement | null) => void;
	onMeasured?: (id: string, h: number) => void;
	variant?: "trail" | "flow" | "contents";
	children: ReactNode;
}

const LazyToolCluster = memo(function LazyToolCluster({
	id,
	show,
	placeholderHeight,
	attachEl,
	onMeasured,
	variant = "trail",
	children,
}: LazyToolClusterProps) {
	const trailRef = useRef<HTMLDivElement>(null);

	useLayoutEffect(() => {
		if (!show) return;
		const el = trailRef.current;
		if (!el) return;
		const boxes = Array.from(el.children, (child) => child.getBoundingClientRect());
		const h =
			variant === "contents" && boxes.length
				? Math.max(...boxes.map((box) => box.bottom)) - Math.min(...boxes.map((box) => box.top))
				: el.offsetHeight;
		if (h > 0) onMeasured?.(id, h);
	}, [show, id, onMeasured, variant]);

	if (!show) {
		return (
			<div
				ref={attachEl}
				className="msg-lazy-ph msg-lazy-ph-cluster"
				data-cluster-id={id}
				data-lazy-id={id}
				style={{ height: placeholderHeight }}
				aria-hidden="true"
			/>
		);
	}

	return (
		<div
			ref={(el) => {
				trailRef.current = el;
				attachEl(el);
			}}
			className={variant === "flow" ? "flow-turn" : variant === "trail" ? "turn-tools-trail" : undefined}
			style={variant === "contents" ? { display: "contents" } : undefined}
			data-cluster-id={id}
			data-lazy-id={id}
		>
			{children}
		</div>
	);
});

/** 格式化工作耗时（秒级四舍五入，与底部状态栏口径一致） */
function formatWorkDuration(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return rem ? `${min}m ${rem}s` : `${min}m`;
}

/** 判断消息是否包含实质性的思考、工具调用、图片或非空文本（排除等待首字时的空占位消息） */
function hasSubstantiveContent(m: UiMessage): boolean {
	if (m.role !== "assistant") return true;
	const blocks = Array.isArray(m.content) ? m.content : [];
	for (const b of blocks) {
		const txt = asText(b);
		if (txt) {
			if (txt.text.trim().length > 0) return true;
			continue;
		}
		if (b && typeof b === "object") {
			if (b.type === "thinking") {
				const th = (b as { thinking?: unknown }).thinking;
				if (typeof th === "string" && th.trim().length > 0) return true;
				continue;
			}
			return true;
		}
	}
	return false;
}

/**
 * 将一轮的连续助手消息拆分为“中间过程 (work)”与“最终回答 (fin)”。
 * 若末条消息的最后一个非空块是 text，则将其拆分到最终回答，前置思考/工具调用留在 work 中。
 */
function splitTurnWork(msgs: readonly UiMessage[]): {
	work: UiMessage[];
	fin: UiMessage | null;
	steps: number;
} {
	if (!msgs.length) return { work: [], fin: null, steps: 0 };
	const last = msgs[msgs.length - 1];
	const blocks = Array.isArray(last.content) ? last.content : [];
	let lastNonEmpty = -1;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const b = blocks[i];
		const txt = asText(b);
		if (txt) {
			if (txt.text.trim().length > 0) {
				lastNonEmpty = i;
				break;
			}
			continue;
		}
		lastNonEmpty = i;
		break;
	}
	if (lastNonEmpty >= 0 && blocks[lastNonEmpty].type === "text") {
		const work = msgs.slice(0, -1).filter(hasSubstantiveContent);
		const preBlocks = blocks.slice(0, lastNonEmpty);
		if (preBlocks.length > 0) {
			const preMsg: UiMessage = { ...last, id: `${last.id}:work`, content: preBlocks, errorMessage: undefined, stopReason: undefined };
			if (hasSubstantiveContent(preMsg)) work.push(preMsg);
		}
		const fin: UiMessage = { ...last, content: blocks.slice(lastNonEmpty) };
		return { work, fin, steps: work.length };
	}
	// 若末条消息带有错误信息或中止标记但无结尾文本块，外露为最终气泡以便展示错误与重试按钮
	if (last.errorMessage || last.stopReason === "aborted") {
		const work = msgs.slice(0, -1).filter(hasSubstantiveContent);
		if (lastNonEmpty >= 0) {
			const preMsg: UiMessage = { ...last, id: `${last.id}:work`, errorMessage: undefined, stopReason: undefined };
			if (hasSubstantiveContent(preMsg)) work.push(preMsg);
		}
		const fin: UiMessage = { ...last, content: [] };
		return { work, fin, steps: work.length };
	}
	const work = msgs.filter(hasSubstantiveContent);
	return { work, fin: null, steps: work.length };
}

interface TurnWorkClusterProps {
	msgs: readonly UiMessage[];
	isWorking: boolean;
	isLatestTurn: boolean;
	turnTiming?: UiState["turnTiming"];
	prevUserTs?: number;
	fallbackModel?: string | null;
	forceOpen?: boolean;
	searchActive?: boolean;
	renderCard: (m: UiMessage, isDenseCluster?: boolean) => ReactNode;
}

/**
 * 首包到达前的等待占位块：复用与 TurnWorkCluster 一致的 `.work-cluster.is-working` 头部样式，
 * 每秒刷新已用时长（如 `Working for 5s`）并提示 `等待首字…`，首包到达后无缝衔接至工作聚类。
 */
const StreamingWaitLine = memo(function StreamingWaitLine({
	startedAt,
	model,
}: {
	startedAt?: number;
	model?: string | null;
}) {
	const t = useT();
	const fallbackStartRef = useRef<number>(Date.now());
	const [nowTick, setNowTick] = useState(() => Date.now());
	useEffect(() => {
		fallbackStartRef.current = Date.now();
		setNowTick(Date.now());
		const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [startedAt]);
	const startTs = typeof startedAt === "number" ? startedAt : fallbackStartRef.current;
	return (
		<div className="work-cluster is-working" role="status">
			<div className="msg-meta work-cluster-meta">
				<span className="msg-role">{roleLabel("assistant", t)}</span>
				{model && <span className="msg-model">{model}</span>}
				<span className="msg-time">{formatTime(startTs)}</span>
			</div>
			<div className="work-cluster-head">
				<div className="work-cluster-toggle is-static">
					<span className="work-cluster-pulse" aria-hidden="true" />
					<span className="work-cluster-label">
						{`Working for ${formatWorkDuration(Math.max(0, nowTick - startTs))}`}
					</span>
				</div>
				<span className="work-cluster-speed">等待首字…</span>
			</div>
		</div>
	);
});

/**
 * 同一轮中间思考/工具调用的折叠聚类组件：
 * 工作进行中展开并自动滚底，完成后自动收起为 `Worked for Xs` 头部，并在右侧展示 OTPS 与 TTFT。
 */
const TurnWorkCluster = memo(function TurnWorkCluster({
	msgs,
	isWorking,
	isLatestTurn,
	turnTiming,
	prevUserTs,
	fallbackModel,
	forceOpen = false,
	searchActive = false,
	renderCard,
}: TurnWorkClusterProps) {
	const t = useT();
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	// 记录用户是否在工作区内部主动展开/翻看过条目，用于保留展开状态与滚动位置
	const userInspectedRef = useRef(false);
	const prevWorkingRef = useRef(isWorking);
	useEffect(() => {
		if (prevWorkingRef.current && !isWorking) {
			if (userInspectedRef.current) {
				setManualOpen((prev) => (prev === null ? true : prev));
			} else {
				setManualOpen(null);
			}
		}
		prevWorkingRef.current = isWorking;
	}, [isWorking]);

	const [nowTick, setNowTick] = useState(() => Date.now());
	useEffect(() => {
		if (!isWorking) return;
		setNowTick(Date.now());
		const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [isWorking]);

	const split = useMemo(() => splitTurnWork(msgs), [msgs]);
	const hasWork = split.work.length > 0;
	const expanded = Boolean(manualOpen !== null ? manualOpen : isWorking || forceOpen || searchActive);

	const workScrollRef = useRef<HTMLDivElement>(null);
	const stickWorkBottomRef = useRef(true);
	useLayoutEffect(() => {
		if (!expanded || !isWorking || !stickWorkBottomRef.current) return;
		const el = workScrollRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [expanded, isWorking, msgs]);

	const handleWorkScroll = () => {
		const el = workScrollRef.current;
		if (!el) return;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
		stickWorkBottomRef.current = nearBottom;
		if (!nearBottom) userInspectedRef.current = true;
	};

	const handleWorkClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
		const target = e.target as HTMLElement | null;
		if (!target) return;
		const disclosure = target.closest("[aria-expanded]");
		const isExpanding =
			disclosure?.getAttribute("aria-expanded") === "false" || Boolean(target.closest(".thinking-tr-btn"));
		if (isExpanding) {
			// 用户主动展开内部思考/工具条目时，暂停自动吸底并保留工作区展开状态
			userInspectedRef.current = true;
			stickWorkBottomRef.current = false;
		}
	};

	const firstMsg = msgs[0];
	const lastMsg = msgs[msgs.length - 1];
	const headModel = useMemo(() => {
		for (let i = msgs.length - 1; i >= 0; i--) {
			if (msgs[i].model) return msgs[i].model;
		}
		return firstMsg?.model || (isWorking ? fallbackModel : null) || undefined;
	}, [msgs, firstMsg?.model, isWorking, fallbackModel]);
	const headTs = firstMsg?.timestamp;

	// 取本轮带有性能指标或耗时的最后一条助手消息
	const metricMsg = useMemo(() => {
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (
				m.role === "assistant" &&
				(typeof m.tokensPerSec === "number" || typeof m.ttftMs === "number" || typeof m.durationMs === "number")
			) {
				return m;
			}
		}
		return null;
	}, [msgs]);

	// 多工具累计耗时兜底（当本轮缺少整轮 turnTiming 时使用）
	const summedDurMs = useMemo(() => {
		let sum = 0;
		for (const m of msgs) {
			if (typeof m.durationMs === "number" && m.durationMs > 0) sum += m.durationMs;
		}
		return sum;
	}, [msgs]);

	// 校验 turnTiming 是否确实属于本轮（避免上一轮未收尾或服务重启后残留更早的 startedAt 错挂到最新一轮）
	const validTurnTiming = useMemo(() => {
		if (!isLatestTurn || !turnTiming) return null;
		if (
			typeof prevUserTs === "number" &&
			typeof turnTiming.startedAt === "number" &&
			turnTiming.startedAt + 2000 < prevUserTs
		) {
			return null;
		}
		if (!isWorking) {
			if (
				typeof firstMsg?.timestamp === "number" &&
				typeof turnTiming.finishedAt === "number" &&
				turnTiming.finishedAt + 2000 < firstMsg.timestamp
			) {
				return null;
			}
		}
		return turnTiming;
	}, [isLatestTurn, turnTiming, isWorking, prevUserTs, firstMsg?.timestamp]);

	const durLabel = useMemo(() => {
		if (isWorking) {
			const startTs = validTurnTiming?.startedAt ?? prevUserTs ?? firstMsg?.timestamp ?? nowTick;
			return `Working for ${formatWorkDuration(Math.max(0, nowTick - startTs))}`;
		}
		let ms: number | null = null;
		if (
			validTurnTiming &&
			typeof validTurnTiming.startedAt === "number" &&
			typeof validTurnTiming.finishedAt === "number" &&
			validTurnTiming.finishedAt >= validTurnTiming.startedAt
		) {
			ms = validTurnTiming.finishedAt - validTurnTiming.startedAt;
		} else if (typeof metricMsg?.durationMs === "number" && metricMsg.durationMs > 0) {
			ms = Math.max(metricMsg.durationMs, summedDurMs);
		} else if (summedDurMs > 0) {
			ms = summedDurMs;
		} else if (typeof lastMsg?.durationMs === "number" && lastMsg.durationMs > 0) {
			ms = lastMsg.durationMs;
		} else if (
			typeof prevUserTs === "number" &&
			typeof lastMsg?.timestamp === "number" &&
			lastMsg.timestamp >= prevUserTs
		) {
			ms = lastMsg.timestamp - prevUserTs;
		} else if (
			typeof firstMsg?.timestamp === "number" &&
			typeof lastMsg?.timestamp === "number" &&
			lastMsg.timestamp >= firstMsg.timestamp
		) {
			ms = lastMsg.timestamp - firstMsg.timestamp;
		}
		if (ms !== null) return `Worked for ${formatWorkDuration(ms)}`;
		return hasWork ? "Worked" : "";
	}, [isWorking, validTurnTiming, prevUserTs, firstMsg, lastMsg, metricMsg, summedDurMs, nowTick, hasWork]);

	// 整理本轮每次上游调用（优先取实时 stepUsages，其次取消息持久化 stepUsages，最后回退到带 usage 的助手消息）
	const stepUsages = useMemo(() => {
		const buildFromSteps = (
			steps: Array<{
				label: string;
				source?: "bili";
				inputTokens?: number;
				outputTokens?: number;
				cacheReadTokens?: number;
				cacheWriteTokens?: number;
			}>,
			prefix: string,
		) => {
			const out: Array<{
				id: string;
				label: string;
				source?: "bili";
				hitRate: number;
				input: number;
				cacheRead: number;
				cacheWrite: number;
				totalInput: number;
				output: number;
			}> = [];
			for (let idx = 0; idx < steps.length; idx++) {
				const st = steps[idx];
				const input = st.inputTokens ?? 0;
				const cacheRead = st.cacheReadTokens ?? 0;
				const cacheWrite = st.cacheWriteTokens ?? 0;
				const output = st.outputTokens ?? 0;
				const metrics = cacheMetrics({ input, cacheRead, cacheWrite });
				if (metrics.totalInput <= 0) continue;
				out.push({
					id: `${prefix}-${idx}`,
					label: st.label || "回复",
					...(st.source ? { source: st.source } : {}),
					hitRate: metrics.hitRate,
					input,
					cacheRead,
					cacheWrite,
					totalInput: metrics.totalInput,
					output,
				});
			}
			return out;
		};
		const liveSteps = validTurnTiming?.stepUsages;
		if (Array.isArray(liveSteps) && liveSteps.length > 0) {
			const list = buildFromSteps(liveSteps, "live-step");
			if (list.length > 0) return list;
		}
		const msgSteps: Array<{
			id: string;
			label: string;
			source?: "bili";
			hitRate: number;
			input: number;
			cacheRead: number;
			cacheWrite: number;
			totalInput: number;
			output: number;
		}> = [];
		for (const m of msgs) {
			if (m.role !== "assistant") continue;
			if (Array.isArray(m.stepUsages) && m.stepUsages.length > 0) {
				msgSteps.push(...buildFromSteps(m.stepUsages, m.id));
				continue;
			}
			if (!m.usage) continue;
			const input = m.usage.inputTokens ?? 0;
			const cacheRead = m.usage.cacheReadTokens ?? 0;
			const cacheWrite = m.usage.cacheWriteTokens ?? 0;
			const output = m.usage.outputTokens ?? 0;
			const metrics = cacheMetrics({ input, cacheRead, cacheWrite });
			if (metrics.totalInput <= 0) continue;
			const toolNames: string[] = [];
			if (Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b && typeof b === "object" && b.type === "toolCall" && "name" in b && typeof b.name === "string") {
						toolNames.push(b.name);
					}
				}
			}
			const label = toolNames.length > 0 ? toolNames.join(" + ") : "回复";
			msgSteps.push({
				id: m.id,
				label,
				hitRate: metrics.hitRate,
				input,
				cacheRead,
				cacheWrite,
				totalInput: metrics.totalInput,
				output,
			});
		}
		return msgSteps;
	}, [validTurnTiming?.stepUsages, msgs]);

	const cacheBtnRef = useRef<HTMLButtonElement>(null);
	const [cachePopOpen, setCachePopOpen] = useState(false);
	const [sheetDragY, setSheetDragY] = useState(0);
	const [sheetDragging, setSheetDragging] = useState(false);
	const sheetDragRef = useRef<{ startY: number; startAt: number; active: boolean }>({
		startY: 0,
		startAt: 0,
		active: false,
	});
	const [isMobileCacheSheet, setIsMobileCacheSheet] = useState(() =>
		typeof window !== "undefined" ? window.matchMedia("(max-width: 640px)").matches : false,
	);
	useEffect(() => {
		if (!cachePopOpen) {
			setSheetDragY(0);
			setSheetDragging(false);
			sheetDragRef.current.active = false;
			cacheBtnRef.current?.blur();
			return;
		}
		if (typeof window === "undefined") return;
		const mq = window.matchMedia("(max-width: 640px)");
		const sync = () => setIsMobileCacheSheet(mq.matches);
		sync();
		mq.addEventListener?.("change", sync);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setCachePopOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => {
			mq.removeEventListener?.("change", sync);
			window.removeEventListener("keydown", onKey);
		};
	}, [cachePopOpen]);
	const {
		panelRef: cachePanelRef,
		style: cachePanelStyle,
		measure: cachePanelMeasure,
	} = useFloatingPanel({
		open: cachePopOpen && !isMobileCacheSheet,
		anchor: cacheBtnRef,
		side: "bottom",
		align: "right",
		onClose: () => setCachePopOpen(false),
	});
	useLayoutEffect(() => {
		if (cachePopOpen && !isMobileCacheSheet) cachePanelMeasure();
	});

	// 缓存命中率：无论进行中还是结束后，统一按本轮全部步骤实时累计汇总（每完成一步调用即刷新总缓存率）
	const cacheHitRate = useMemo(() => {
		const turnUsage = validTurnTiming?.turnUsage;
		if (turnUsage) {
			const turnMetrics = cacheMetrics({
				input: turnUsage.inputTokens ?? 0,
				cacheRead: turnUsage.cacheReadTokens ?? 0,
				cacheWrite: turnUsage.cacheWriteTokens ?? 0,
			});
			if (turnMetrics.totalInput > 0) return turnMetrics.hitRate;
		}

		let totalInput = 0;
		let totalCacheRead = 0;
		let totalCacheWrite = 0;
		for (const m of msgs) {
			if (m.role !== "assistant") continue;
			// 存在 stepUsages 时（含 bili 内部子步与空响应重试步）按分步明细累加，与弹窗「本轮累计」口径保持一致
			if (Array.isArray(m.stepUsages) && m.stepUsages.length > 0) {
				for (const st of m.stepUsages) {
					totalInput += st.inputTokens ?? 0;
					totalCacheRead += st.cacheReadTokens ?? 0;
					totalCacheWrite += st.cacheWriteTokens ?? 0;
				}
				continue;
			}
			if (!m.usage) continue;
			totalInput += m.usage.inputTokens ?? 0;
			totalCacheRead += m.usage.cacheReadTokens ?? 0;
			totalCacheWrite += m.usage.cacheWriteTokens ?? 0;
		}
		const summedMetrics = cacheMetrics({
			input: totalInput,
			cacheRead: totalCacheRead,
			cacheWrite: totalCacheWrite,
		});
		if (summedMetrics.totalInput > 0) return summedMetrics.hitRate;

		// 兜底：部分引擎在流式首步尚未写入 turnUsage / 消息 usage 时回退至最近一次请求用量
		const liveUsage = validTurnTiming?.lastRequestUsage;
		if (liveUsage) {
			const liveMetrics = cacheMetrics({
				input: liveUsage.inputTokens ?? 0,
				cacheRead: liveUsage.cacheReadTokens ?? 0,
				cacheWrite: liveUsage.cacheWriteTokens ?? 0,
			});
			if (liveMetrics.totalInput > 0) return liveMetrics.hitRate;
		}
		return null;
	}, [validTurnTiming?.lastRequestUsage, validTurnTiming?.turnUsage, msgs]);

	// 头部右侧指标：OTPS (tok/s)、首字延迟 (TTFT) 与可点击的缓存率
	const speedMeta = useMemo(() => {
		const useLiveTiming = validTurnTiming;
		const tpsRaw =
			useLiveTiming && typeof validTurnTiming.tokensPerSec === "number" && validTurnTiming.tokensPerSec > 0
				? validTurnTiming.tokensPerSec
				: !isWorking && typeof metricMsg?.tokensPerSec === "number" && metricMsg.tokensPerSec > 0
					? metricMsg.tokensPerSec
					: null;
		const ttftRaw =
			useLiveTiming && typeof validTurnTiming.ttftMs === "number"
				? validTurnTiming.ttftMs
				: typeof metricMsg?.ttftMs === "number"
					? metricMsg.ttftMs
					: null;

		const parts: string[] = [];
		if (tpsRaw !== null) parts.push(`${tpsRaw} t/s`);
		if (ttftRaw !== null) parts.push(`TTFT ${(ttftRaw / 1000).toFixed(1)}s`);
		const cacheText = cacheHitRate !== null ? `c${(cacheHitRate * 100).toFixed(1)}%` : null;
		const waiting = !parts.length && !cacheText && isWorking && useLiveTiming && typeof validTurnTiming.firstTokenAt !== "number";
		return {
			prefix: parts.join(" · "),
			cacheText,
			waiting,
		};
	}, [validTurnTiming, metricMsg, cacheHitRate, isWorking]);

	const isDenseWork = split.work.length >= 4;
	const hasSpeedBar = Boolean(speedMeta.prefix || speedMeta.cacheText || speedMeta.waiting);
	const canShowCachePop = Boolean(
		stepUsages.length > 0 || validTurnTiming?.lastRequestUsage || validTurnTiming?.turnUsage,
	);
	const liveLastMetrics = useMemo(() => {
		const u = validTurnTiming?.lastRequestUsage;
		if (!u) return null;
		const m = cacheMetrics({
			input: u.inputTokens ?? 0,
			cacheRead: u.cacheReadTokens ?? 0,
			cacheWrite: u.cacheWriteTokens ?? 0,
		});
		return m.totalInput > 0 ? { ...m, output: u.outputTokens ?? 0 } : null;
	}, [validTurnTiming?.lastRequestUsage]);
	const liveTurnMetrics = useMemo(() => {
		const u = validTurnTiming?.turnUsage;
		if (!u) return null;
		const m = cacheMetrics({
			input: u.inputTokens ?? 0,
			cacheRead: u.cacheReadTokens ?? 0,
			cacheWrite: u.cacheWriteTokens ?? 0,
		});
		return m.totalInput > 0 ? { ...m, output: u.outputTokens ?? 0 } : null;
	}, [validTurnTiming?.turnUsage]);
	const summedTurnMetrics = useMemo(() => {
		if (liveTurnMetrics) return liveTurnMetrics;
		if (stepUsages.length <= 1) return null;
		let input = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let output = 0;
		for (const st of stepUsages) {
			input += st.input;
			cacheRead += st.cacheRead;
			cacheWrite += st.cacheWrite;
			output += st.output;
		}
		const m = cacheMetrics({ input, cacheRead, cacheWrite });
		return m.totalInput > 0 ? { ...m, output } : null;
	}, [liveTurnMetrics, stepUsages]);

	return (
		<div className={`work-cluster${expanded ? " is-open" : ""}${isWorking ? " is-working" : ""}`}>
			<div className="msg-meta work-cluster-meta">
				<span className="msg-role">{roleLabel(firstMsg?.role ?? "assistant", t)}</span>
				{headModel && <span className="msg-model">{headModel}</span>}
				{typeof headTs === "number" && <span className="msg-time">{formatTime(headTs)}</span>}
			</div>
			{(durLabel || hasSpeedBar) && (
				<div className="work-cluster-head">
					{hasWork ? (
						<button
							type="button"
							className="work-cluster-toggle"
							aria-expanded={expanded}
							onClick={() => setManualOpen(!expanded)}
						>
							{isWorking && <span className="work-cluster-pulse" aria-hidden="true" />}
							<span className="work-cluster-label">{durLabel || "Worked"}</span>
							<span className="work-cluster-chevron" aria-hidden="true">
								{expanded ? <FiChevronDown /> : <FiChevronRight />}
							</span>
						</button>
					) : (
						<div className="work-cluster-toggle is-static">
							{isWorking && <span className="work-cluster-pulse" aria-hidden="true" />}
							<span className="work-cluster-label">{durLabel}</span>
						</div>
					)}
					{hasSpeedBar && (
						<span className="work-cluster-speed">
							{speedMeta.waiting ? (
								"等待首字…"
							) : (
								<>
									{speedMeta.prefix}
									{speedMeta.prefix && speedMeta.cacheText ? " · " : ""}
									{speedMeta.cacheText &&
										(canShowCachePop ? (
											<button
												ref={cacheBtnRef}
												type="button"
												className="work-cluster-cache-btn"
												title="点击查看本轮每次调用缓存明细"
												aria-expanded={cachePopOpen}
												onClick={(e) => {
													e.stopPropagation();
													setCachePopOpen((v) => !v);
												}}
											>
												{speedMeta.cacheText}
											</button>
										) : (
											speedMeta.cacheText
										))}
								</>
							)}
						</span>
					)}
				</div>
			)}
			{cachePopOpen &&
				canShowCachePop &&
				createPortal(
					(() => {
						const hasSummary =
							Boolean(isWorking && liveLastMetrics) ||
							Boolean(summedTurnMetrics && (stepUsages.length > 1 || isWorking));
						const handleSheetTouchStart = (e: React.TouchEvent) => {
							if (!isMobileCacheSheet || e.touches.length !== 1) return;
							sheetDragRef.current = {
								startY: e.touches[0].clientY,
								startAt: Date.now(),
								active: true,
							};
							setSheetDragging(true);
						};
						const handleSheetTouchMove = (e: React.TouchEvent) => {
							if (!sheetDragRef.current.active || e.touches.length !== 1) return;
							const dy = e.touches[0].clientY - sheetDragRef.current.startY;
							if (dy > 0) {
								setSheetDragY(dy);
							} else {
								setSheetDragY(0);
							}
						};
						const handleSheetTouchEnd = (e: React.TouchEvent) => {
							if (!sheetDragRef.current.active) return;
							sheetDragRef.current.active = false;
							const endY = e.changedTouches[0]?.clientY ?? sheetDragRef.current.startY;
							const dy = Math.max(0, endY - sheetDragRef.current.startY);
							const dt = Math.max(1, Date.now() - sheetDragRef.current.startAt);
							const velocity = dy / dt; // px/ms
							setSheetDragging(false);
							if (dy >= 64 || (dy >= 24 && velocity >= 0.45)) {
								e.preventDefault();
								setSheetDragY(0);
								setCachePopOpen(false);
								cacheBtnRef.current?.blur();
							} else {
								setSheetDragY(0);
							}
						};
						const sheetStyle: CSSProperties | undefined = isMobileCacheSheet
							? {
									transform: sheetDragY > 0 ? `translateY(${sheetDragY}px)` : undefined,
									transition: sheetDragging ? "none" : "transform 180ms ease-out",
								}
							: cachePanelStyle;
						const panelNode = (
							<div
								ref={isMobileCacheSheet ? undefined : cachePanelRef}
								style={sheetStyle}
								className={`context-usage-panel work-cluster-cache-panel${isMobileCacheSheet ? " is-sheet" : ""}`}
								role="dialog"
								aria-label="本轮调用缓存明细"
								onClick={(e) => e.stopPropagation()}
							>
								<div
									className="work-cluster-cache-drag-zone"
									onTouchStart={handleSheetTouchStart}
									onTouchMove={handleSheetTouchMove}
									onTouchEnd={handleSheetTouchEnd}
									onTouchCancel={handleSheetTouchEnd}
								>
									{isMobileCacheSheet && <div className="work-cluster-cache-handle" aria-hidden="true" />}
									<header className="context-usage-header work-cluster-cache-header">
										<h3>本轮调用缓存明细</h3>
										<div className="work-cluster-cache-header-right">
											<span>
												{cacheHitRate !== null ? `总计 ${(cacheHitRate * 100).toFixed(1)}%` : "--"}
											</span>
											{isMobileCacheSheet && (
												<button
													type="button"
													className="work-cluster-cache-close"
													aria-label={t("close")}
													onClick={() => setCachePopOpen(false)}
												>
													<FiX />
												</button>
											)}
										</div>
									</header>
								</div>
								<ul className="context-usage-categories work-cluster-cache-list">
									{stepUsages.map((st, idx) => (
										<li
											key={st.id}
											className={`work-cluster-cache-row${st.source === "bili" ? " is-bili" : ""}`}
										>
											<span
												className="context-usage-label work-cluster-cache-step"
												title={st.source === "bili" ? `[bili] ${st.label}` : st.label}
											>
												<span className="work-cluster-cache-idx">{`#${idx + 1}`}</span>
												{st.source === "bili" && <span className="work-cluster-cache-badge">bili</span>}
												<span className="work-cluster-cache-name">{st.label}</span>
											</span>
											<span className="context-usage-value work-cluster-cache-val">
												<span className="work-cluster-cache-pct">{`${(st.hitRate * 100).toFixed(1)}%`}</span>
												<span className="work-cluster-cache-tok">
													{`读 ${formatTokens(st.cacheRead)} / 入 ${formatTokens(st.totalInput)} / 出 ${formatTokens(st.output)}`}
												</span>
											</span>
										</li>
									))}
								</ul>
								{hasSummary && (
									<div className="work-cluster-cache-footer">
										{isWorking && liveLastMetrics && (
											<div className="work-cluster-cache-row is-summary">
												<span className="context-usage-label work-cluster-cache-step">最新一次调用</span>
												<span className="context-usage-value work-cluster-cache-val">
													<span className="work-cluster-cache-pct">{`${(liveLastMetrics.hitRate * 100).toFixed(1)}%`}</span>
													<span className="work-cluster-cache-tok">
														{`读 ${formatTokens(liveLastMetrics.read)} / 入 ${formatTokens(liveLastMetrics.totalInput)} / 出 ${formatTokens(liveLastMetrics.output)}`}
													</span>
												</span>
											</div>
										)}
										{summedTurnMetrics && (stepUsages.length > 1 || isWorking) && (
											<div className="work-cluster-cache-row is-summary">
												<span className="context-usage-label work-cluster-cache-step">本轮累计</span>
												<span className="context-usage-value work-cluster-cache-val">
													<span className="work-cluster-cache-pct">{`${(summedTurnMetrics.hitRate * 100).toFixed(1)}%`}</span>
													<span className="work-cluster-cache-tok">
														{`读 ${formatTokens(summedTurnMetrics.read)} / 入 ${formatTokens(summedTurnMetrics.totalInput)} / 出 ${formatTokens(summedTurnMetrics.output)}`}
													</span>
												</span>
											</div>
										)}
									</div>
								)}
							</div>
						);
						return isMobileCacheSheet ? (
							<div
								className="work-cluster-cache-backdrop"
								onClick={() => setCachePopOpen(false)}
							>
								{panelNode}
							</div>
						) : (
							panelNode
						);
					})(),
					document.body,
				)}
			{hasWork && expanded && (
				<div
					className="work-cluster-scroll"
					ref={workScrollRef}
					onScroll={handleWorkScroll}
					onClickCapture={handleWorkClickCapture}
				>
					{split.work.map((m) => renderCard(m, isDenseWork))}
				</div>
			)}
			{split.fin && <div className="work-cluster-final">{renderCard(split.fin, false)}</div>}
		</div>
	);
});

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
	const t = useT();
	const exportImage = useExportImage();
	const scrollRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	const escapedRef = useRef(false);

	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	const [searchOpen, setSearchOpen] = useState(false);
	// 首包未到达前，部分引擎（如 universal-session）会提前下发 content 为空的 assistant 占位消息；
	// 统一将其视为尚未开始输出内容，交由 StreamingWaitLine 渲染 `Working Xs`，保证全引擎等待体验一致。
	const visibleStreamingMessage =
		state.streamingMessage &&
		(state.streamingMessage.role !== "assistant" ||
			state.streamingMessage.content.length > 0 ||
			!!state.streamingMessage.errorMessage)
			? state.streamingMessage
			: null;
	const messages = useMemo(
		() => (visibleStreamingMessage ? [...state.messages, visibleStreamingMessage] : state.messages),
		[state.messages, visibleStreamingMessage],
	);
	const toolResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of state.messages) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [state.messages]);
	const questionAttachments = useMemo(() => collectQuestionAttachments(state.messages), [state.messages]);
	const precedingQuestions = useMemo(() => {
		const targets = new Map<string, string>();
		let questionId: string | undefined;
		for (const message of state.messages) {
			if (message.role === "user") questionId = message.id;
			if (questionId) targets.set(message.id, questionId);
		}
		return targets;
	}, [state.messages]);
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
	const lastId = useMemo(() => {
		// clusterMessages 会跳过 system 与 toolResult；若工具执行完刚写入 toolResult 且下一轮尚未开始流式输出，
		// lastId 仍须指向最后一条可渲染消息，否则正在工作中的 TurnWorkCluster 会因匹配不到而提前收起。
		for (let i = messages.length - 1; i >= 0; i--) {
			const role = messages[i].role;
			if (role !== "system" && role !== "toolResult") return messages[i].id;
		}
		return null;
	}, [messages]);
	const keepRecentCount = Math.min(
		KEEP_RECENT_MAX,
		Math.max(KEEP_RECENT_MIN, Math.floor(Number(keepRecent) || KEEP_RECENT_DEFAULT)),
	);

	const collapsedIds = useMemo(() => {
		const s = new Set<string>();
		for (const m of state.messages) {
			if (m.role === "toolResult") continue;
			const fold = reviewFoldKind(m);
			if (fold && !expanded.has(m.id)) {
				s.add(m.id);
			}
		}
		return s;
	}, [state.messages, expanded]);

	const flowStream = useFlowStreamMode();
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
		if (reversePagination || state.messages.length <= VIRTUAL_MIN) return new Set();
		const always = pickAlways(state.messages, new Map(), Math.max(ALWAYS_BUDGET, keepRecentCount * 120));
		const init = new Set<string>();
		for (const m of state.messages) {
			if (!always.has(m.id)) init.add(m.id);
		}
		for (const it of clusterMessages(state.messages, clusterOptions)) {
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
	const sweepRafRef = useRef(0);
	const lastSweepStRef = useRef(0);
	const lastSweepCountRef = useRef(0);
	const sweepIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const defaultPageSize = flowStream ? Math.max(240, keepRecentCount * 2) : Math.max(60, keepRecentCount * 2);
	const initialPreloadSize = flowStream ? 120 : 30;
	const earlierPageSize = 500;
	const FIRST_PAINT_COUNT = 10;
	const firstPaintSize = Math.min(defaultPageSize, FIRST_PAINT_COUNT);
	const [visibleCount, setVisibleCount] = useState<number>(() => firstPaintSize);
	const convKey = `${state.conversationId ?? ""}:${state.sessionFile ?? ""}`;
	const [lastPreview, setLastPreview] = useState(preview);
	const previewHandoff = lastPreview && !preview;
	if (lastPreview !== preview) setLastPreview(preview);
	const prevPagingConvKeyRef = useRef(convKey);
	const prevMsgLenRef = useRef(messages.length);
	const prevFirstMsgIdRef = useRef(messages[0]?.id);
	const initialPreloadConvRef = useRef<string | null>(null);
	const pendingAnchorRef = useRef<{
		sh: number;
		st: number;
		id: string | null;
		top: number;
		msgLen: number;
		firstId: string | undefined;
	} | null>(null);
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
	const [anchorLock, setAnchorLock] = useState(false);
	const anchorLockRef = useRef(false);
	const setAnchorLockBoth = useCallback((v: boolean) => {
		anchorLockRef.current = v;
		setAnchorLock(v);
	}, []);
	const settleRafRef = useRef(0);
	const settleBaseRef = useRef<{ id: string | null; top: number; sh: number; st: number } | null>(null);
	const findTopAnchor = useCallback((): { id: string | null; top: number } | null => {
		const el = scrollRef.current;
		if (!el) return null;
		const cTop = el.getBoundingClientRect().top;
		const nodes = el.querySelectorAll<HTMLElement>("[data-lazy-id]");
		for (let i = 0; i < nodes.length; i++) {
			const node = nodes[i];
			const r = node.getBoundingClientRect();
			if (r.bottom > cTop + 2) return { id: node.dataset.lazyId ?? null, top: r.top - cTop };
		}
		return null;
	}, []);
	const cancelSettle = useCallback(() => {
		if (settleRafRef.current) {
			cancelAnimationFrame(settleRafRef.current);
			settleRafRef.current = 0;
		}
		settleBaseRef.current = null;
	}, []);
	const capturePrependAnchor = useCallback(() => {
		const el = scrollRef.current;
		const a = findTopAnchor();
		pendingAnchorRef.current = {
			sh: el ? el.scrollHeight : 0,
			st: el ? el.scrollTop : 0,
			id: a?.id ?? null,
			top: a?.top ?? 0,
			msgLen: messages.length,
			firstId: messages[0]?.id,
		};
	}, [findTopAnchor, messages]);
	const restorePrependAnchor = useCallback((pend: { sh: number; st: number; id: string | null; top: number }) => {
		const el = scrollRef.current;
		if (!el) return;
		if (pend.id) {
			let node: HTMLElement | null = null;
			try {
				node = el.querySelector<HTMLElement>('[data-lazy-id="' + CSS.escape(pend.id) + '"]');
			} catch {
				node = null;
			}
			if (node) {
				const drift = node.getBoundingClientRect().top - el.getBoundingClientRect().top - pend.top;
				if (drift !== 0) el.scrollTop += drift;
				return;
			}
		}
		el.scrollTop = pend.st + (el.scrollHeight - pend.sh);
	}, []);
	const settlePrepend = useCallback(() => {
		const pend = pendingAnchorRef.current;
		const el = scrollRef.current;
		if (!el || !pend) return;
		cancelSettle();
		setAnchorLockBoth(true);
		restorePrependAnchor(pend);
		const cur = findTopAnchor();
		settleBaseRef.current = {
			id: cur?.id ?? null,
			top: cur?.top ?? 0,
			sh: el.scrollHeight,
			st: el.scrollTop,
		};
		let frames = 0;
		let still = 0;
		const step = () => {
			settleRafRef.current = 0;
			const root = scrollRef.current;
			const base = settleBaseRef.current;
			if (!root || !base) {
				setAnchorLockBoth(false);
				return;
			}
			if (Math.abs(root.scrollTop - base.st) > 2) {
				const fresh = findTopAnchor();
				settleBaseRef.current = {
					id: fresh?.id ?? null,
					top: fresh?.top ?? 0,
					sh: root.scrollHeight,
					st: root.scrollTop,
				};
				still = 0;
			} else {
				let drift = 0;
				let found = false;
				if (base.id) {
					let node: HTMLElement | null = null;
					try {
						node = root.querySelector<HTMLElement>('[data-lazy-id="' + CSS.escape(base.id) + '"]');
					} catch {
						node = null;
					}
					if (node) {
						found = true;
						drift = node.getBoundingClientRect().top - root.getBoundingClientRect().top - base.top;
					}
				}
				if (!found) {
					drift = root.scrollHeight - base.sh;
					const fresh = findTopAnchor();
					if (drift !== 0) root.scrollTop += drift;
					settleBaseRef.current = {
						id: fresh?.id ?? null,
						top: fresh?.top ?? 0,
						sh: root.scrollHeight,
						st: root.scrollTop,
					};
				} else {
					if (drift !== 0) root.scrollTop += drift;
					settleBaseRef.current = { ...base, sh: root.scrollHeight, st: root.scrollTop };
				}
				still = drift === 0 ? still + 1 : 0;
			}
			frames++;
			if ((still >= 3 && frames >= 4) || frames >= 30) {
				settleBaseRef.current = null;
				setAnchorLockBoth(false);
				return;
			}
			settleRafRef.current = requestAnimationFrame(step);
		};
		settleRafRef.current = requestAnimationFrame(step);
	}, [cancelSettle, findTopAnchor, restorePrependAnchor, setAnchorLockBoth]);
	if (prevPagingConvKeyRef.current !== convKey || previewHandoff) {
		prevPagingConvKeyRef.current = convKey;
		initialPreloadConvRef.current = null;
		setVisibleCount(
			previewHandoff ? Math.max(firstPaintSize, Math.min(visibleCount, prevMsgLenRef.current)) : firstPaintSize,
		);
		prevMsgLenRef.current = messages.length;
		prevFirstMsgIdRef.current = messages[0]?.id;
		pendingAnchorRef.current = null;
		cancelSettle();
		if (anchorLockRef.current) setAnchorLockBoth(false);
		setPagePending(false);
	}
	useLayoutEffect(() => {
		const delta = messages.length - prevMsgLenRef.current;
		prevMsgLenRef.current = messages.length;
		const firstId = messages[0]?.id;
		const isPrepend = firstId !== prevFirstMsgIdRef.current;
		prevFirstMsgIdRef.current = firstId;

		if (delta <= 0) return;
		setVisibleCount((cur) => cur + delta);
		if (!isPrepend) return;
		setPagePending(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [messages.length]);
	useLayoutEffect(() => {
		const pend = pendingAnchorRef.current;
		if (!pend) return;
		const firstId = messages[0]?.id;
		const serverArrived = firstId !== pend.firstId;
		const pureLocal = messages.length === pend.msgLen && !serverArrived;
		if (!serverArrived && !pureLocal) return;
		if (pagePendingRef.current && pureLocal) {
			settlePrepend();
			capturePrependAnchor();
			return;
		}
		pendingAnchorRef.current = null;
		settlePrepend();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [visibleCount]);

	const isPagingActive = !!reversePagination && !exportImage.open && !searchOpen;
	useEffect(() => {
		if (!isPagingActive || visibleCount >= defaultPageSize) return;
		let raf2 = 0;
		const raf1 = requestAnimationFrame(() => {
			raf2 = requestAnimationFrame(() => {
				startTransition(() => setVisibleCount((cur) => (cur < defaultPageSize ? defaultPageSize : cur)));
			});
		});
		return () => {
			cancelAnimationFrame(raf1);
			cancelAnimationFrame(raf2);
		};
	}, [isPagingActive, visibleCount, defaultPageSize, convKey]);
	const effectiveVisibleCount = isPagingActive ? Math.min(messages.length, visibleCount) : messages.length;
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
	const earlierCount = computeEarlierCount({
		isPagingActive,
		totalMessages: messages.length,
		visibleCount,
		historyStart,
	});
	const hasEarlier = !preview && !exportImage.open && !searchOpen && earlierCount > 0;
	const visibleMessages =
		isPagingActive && effectiveVisibleCount < messages.length ? messages.slice(-effectiveVisibleCount) : messages;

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
			}, 3000);
		},
		[preview, readOnly, messages, earlierPageSize, cancelSettle, capturePrependAnchor, state.conversationId, setPagePending],
	);

	const loadEarlier = useCallback(
		(count?: number) => {
			if (preview) return;
			const page = count ?? earlierPageSize;
			cancelSettle();
			if (isPagingActive && messages.length - visibleCount >= page) {
				capturePrependAnchor();
				setVisibleCount((cur) => Math.min(messages.length, cur + page));
				return;
			}
			if (isPagingActive && messages.length > visibleCount) {
				capturePrependAnchor();
				setVisibleCount(messages.length);
			}
			if (historyStartRef.current > 0) requestServerPage({ count: page });
		},
		[isPagingActive, messages, visibleCount, requestServerPage, earlierPageSize, cancelSettle, capturePrependAnchor],
	);

	const hasEarlierRef = useRef(hasEarlier);
	hasEarlierRef.current = hasEarlier;
	const loadEarlierRef = useRef(loadEarlier);
	loadEarlierRef.current = loadEarlier;

	useEffect(() => {
		const cid = state.conversationId;
		if (!cid || initialPreloadConvRef.current === cid) return;
		if (!hasEarlier || preview) return;
		const timer = setTimeout(() => {
			if (initialPreloadConvRef.current === cid) return;
			initialPreloadConvRef.current = cid;
			if (hasEarlierRef.current) {
				loadEarlier(initialPreloadSize);
			}
		}, 150);
		return () => clearTimeout(timer);
	}, [state.conversationId, hasEarlier, preview, loadEarlier, initialPreloadSize]);

	const needsFullHistory = !preview && (searchOpen || exportImage.open);
	useEffect(() => {
		if (!needsFullHistory) return;
		if (historyStartRef.current > 0) requestServerPage({ all: true });
	}, [needsFullHistory, requestServerPage]);

	const quietStreamingId = state.streamingMessage?.id ?? null;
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
	const virtualOn = !reversePagination && state.messages.length > VIRTUAL_MIN && !searchOpen && !quietActive;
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
		for (const msg of state.messages) m.set(msg.id, contentFingerprint(msg));
		for (const it of clusteredItems) {
			if (it.type === "tool_cluster") {
				let sum = 0;
				for (const msg of it.messages) sum += m.get(msg.id) ?? 0;
				m.set(it.id, sum);
			}
		}
		return m;
	}, [virtualOn, state.messages, clusteredItems]);
	const hiddenRef = useRef(hidden);
	let effectiveHidden = hidden;
	const prevLazyConvKeyRef = useRef(convKey);
	if (prevLazyConvKeyRef.current !== convKey || previewHandoff) {
		prevLazyConvKeyRef.current = convKey;
		{
			const keep = new Set(state.messages.map((m) => m.id));
			for (const it of clusterMessages(state.messages, clusterOptions)) {
				if (it.type === "tool_cluster") keep.add(it.id);
			}
			for (const id of elsRef.current.keys()) if (!keep.has(id)) elsRef.current.delete(id);
		}
		if (!reversePagination && state.messages.length > VIRTUAL_MIN) {
			const newAlways = pickAlways(state.messages, heightsRef.current, Math.max(ALWAYS_BUDGET, keepRecentCount * 120));
			const mountedNow = previewHandoff ? new Set(elsRef.current.keys()) : null;
			const nextHidden = new Set<string>();
			for (const m of state.messages) {
				if (!newAlways.has(m.id) && !mountedNow?.has(m.id)) nextHidden.add(m.id);
			}
			for (const it of clusterMessages(state.messages, clusterOptions)) {
				if (
					it.type === "tool_cluster" &&
					!mountedNow?.has(it.id) &&
					it.messages.every((m) => !newAlways.has(m.id) && !mountedNow?.has(m.id))
				) {
					nextHidden.add(it.id);
				}
			}
			effectiveHidden = nextHidden;
			setHidden(nextHidden);
			hiddenRef.current = nextHidden;
		} else if (hidden.size > 0) {
			const empty = new Set<string>();
			effectiveHidden = empty;
			setHidden(empty);
			hiddenRef.current = empty;
		}
	}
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
		state.messages,
		state.streamingMessage,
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

	const sweep = useCallback(
		(force = false) => {
			const root = scrollRef.current;
			if (!root) return;
			if (!virtualOnRef.current) {
				setHidden((prev) => (prev.size ? new Set<string>() : prev));
				return;
			}

			if (!force) {
				const dSt = Math.abs(root.scrollTop - lastSweepStRef.current);
				if (dSt < 200 && state.messages.length === lastSweepCountRef.current) {
					return;
				}
			}
			lastSweepStRef.current = root.scrollTop;
			lastSweepCountRef.current = state.messages.length;

			const rootRect = root.getBoundingClientRect();
			const mountViewport = {
				top: rootRect.top - LAZY_MOUNT_MARGIN,
				bottom: rootRect.bottom + LAZY_MOUNT_MARGIN,
			};
			const unmountViewport = {
				top: rootRect.top - LAZY_UNMOUNT_MARGIN,
				bottom: rootRect.bottom + LAZY_UNMOUNT_MARGIN,
			};
			const items: WinRect[] = [];
			for (const [id, el] of elsRef.current) {
				const b = el.getBoundingClientRect();
				items.push({ id, top: b.top, bottom: b.bottom });
				if (!hiddenRef.current.has(id)) recordMeasured(id, b.bottom - b.top, fpRef.current.get(id));
			}
			const plan = planWindow(items, mountViewport, alwaysRef.current, hiddenRef.current, unmountViewport);
			for (const id of plan.hide) {
				const el = elsRef.current.get(id);
				if (el) recordMeasured(id, el.offsetHeight, fpRef.current.get(id));
			}
			setHidden((prev) => applyPlan(prev, plan));
		},
		[recordMeasured, state.messages.length],
	);

	const scheduleSweep = useCallback(() => {
		if (sweepIdleTimerRef.current) {
			clearTimeout(sweepIdleTimerRef.current);
		}
		sweepIdleTimerRef.current = setTimeout(() => {
			sweepIdleTimerRef.current = null;
			sweep(true);
		}, 120);

		if (sweepRafRef.current) return;
		sweepRafRef.current = requestAnimationFrame(() => {
			sweepRafRef.current = 0;
			sweep(false);
		});
	}, [sweep]);

	useEffect(() => {
		scheduleSweep();
	}, [scheduleSweep, state.conversationId, state.sessionFile, state.messages.length]);

	const prevSearchRef = useRef(searchOpen);
	useLayoutEffect(() => {
		if (prevSearchRef.current && !searchOpen) sweep(true);
		prevSearchRef.current = searchOpen;
	}, [searchOpen, sweep]);

	const attachEl = useCallback((el: HTMLDivElement | null) => {
		if (el) elsRef.current.set(el.dataset.lazyId ?? "", el);
	}, []);

	useEffect(() => {
		const ids = new Set(state.messages.map((m) => m.id));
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
	}, [state.messages, clusteredItems, expanded]);

	useEffect(
		() => () => {
			cancelAnimationFrame(sweepRafRef.current);
			cancelSettle();
			if (sweepIdleTimerRef.current) clearTimeout(sweepIdleTimerRef.current);
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[],
	);

	const questions = useMemo(() => {
		const qs: { id: string; text: string }[] = [];
		for (const m of state.messages) {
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
	}, [state.messages]);

	const qnIndex = useMemo(() => {
		const m = new Map<string, number>();
		questions.forEach((q, i) => m.set(q.id, i));
		return m;
	}, [questions]);

	const [activeIdx, setActiveIdx] = useState(-1);
	const activeIdxRef = useRef(-1);
	const activeRafRef = useRef(0);
	const questionsRef = useRef(questions);
	useEffect(() => {
		questionsRef.current = questions;
	}, [questions]);

	const updateActiveFromScroll = useCallback(() => {
		const el = scrollRef.current;
		const qs = questionsRef.current;
		if (!el || qs.length === 0) return;
		if (stickRef.current && !escapedRef.current) {
			const lastIdx = qs.length - 1;
			if (lastIdx !== activeIdxRef.current) {
				activeIdxRef.current = lastIdx;
				setActiveIdx(lastIdx);
			}
			return;
		}
		const containerTop = el.getBoundingClientRect().top;
		const margin = 140;
		let best = -1;
		for (let i = 0; i < qs.length; i++) {
			const node = elsRef.current.get(qs[i].id) ?? el.querySelector<HTMLElement>(`[data-msg-id="${qs[i].id}"]`);
			if (!node) continue;
			if (node.getBoundingClientRect().top <= containerTop + margin) best = i;
			else break;
		}
		if (best !== activeIdxRef.current) {
			activeIdxRef.current = best;
			setActiveIdx(best);
		}
	}, []);

	const scheduleActiveFromScroll = useCallback(() => {
		if (activeRafRef.current) return;
		activeRafRef.current = requestAnimationFrame(() => {
			activeRafRef.current = 0;
			updateActiveFromScroll();
		});
	}, [updateActiveFromScroll]);

	useEffect(() => () => cancelAnimationFrame(activeRafRef.current), []);

	useEffect(() => {
		updateActiveFromScroll();
	}, [questions, updateActiveFromScroll]);

	const expand = useCallback((id: string) => {
		setExpanded((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
	}, []);

	useLayoutEffect(() => {
		setExportMessageCatalog(
			state.messages.filter(isExportableMessage).map((m) => ({ id: m.id, role: m.role, content: m.content })),
		);
	}, [state.messages]);

	useEffect(() => {
		if (!exportImage.open) return;
		for (const id of exportImage.selectedIds) expand(id);
		setPinned((prev) => {
			let changed = false;
			const next = new Set(prev);
			for (const id of exportImage.selectedIds) {
				if (!next.has(id)) {
					next.add(id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [exportImage.open, exportImage.selectedIds, expand]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			e.preventDefault();
			setSearchOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
	const collapse = useCallback((id: string) => {
		setExpanded((prev) => {
			if (!prev.has(id)) return prev;
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	}, []);

	const jumpTo = useCallback(
		(id: string) => {
			if (isPagingActive) {
				const targetIdx = messages.findIndex((m) => m.id === id);
				if (targetIdx !== -1 && targetIdx < messages.length - visibleCount) {
					flushSync(() => {
						setVisibleCount(messages.length - targetIdx + 5);
					});
				}
			}
			flushSync(() => {
				expand(id);
				setPinned((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
			});
			const qIdx = questionsRef.current.findIndex((q) => q.id === id);
			activeIdxRef.current = qIdx;
			setActiveIdx(qIdx);
			requestAnimationFrame(() => {
				const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`);
				if (el) {
					scrollRef.current?.querySelectorAll(".msg-flash").forEach((n) => n.classList.remove("msg-flash"));
					el.scrollIntoView({ block: "start" });
					el.classList.remove("msg-flash");
					void el.offsetWidth;
					el.classList.add("msg-flash");
					if (el !== scrollRef.current?.lastElementChild) escapedRef.current = true;
				}
			});
		},
		[expand],
	);

	const rollbackEdit = useCallback(
		(messageId: string) => {
			const id = precedingQuestions.get(messageId);
			if (!id || !onEdit) return;
			jumpTo(id);
			setEditRequest({ id, session: state.sessionFile });
		},
		[precedingQuestions, onEdit, jumpTo, state.sessionFile],
	);

	const [freshCompactionId, setFreshCompactionId] = useState<string | null>(null);
	const compactionSeenRef = useRef<{ convId: string; ids: Set<string> } | null>(null);
	const jumpedCompactionRef = useRef<string | null>(null);
	useEffect(() => {
		const cur = compactionSeenRef.current;
		if (!cur || cur.convId !== state.conversationId) {
			compactionSeenRef.current = {
				convId: state.conversationId,
				ids: new Set(state.messages.filter((m) => m.role === "compactionSummary").map((m) => m.id)),
			};
			jumpedCompactionRef.current = null;
			setFreshCompactionId(null);
			return;
		}
		for (const m of state.messages) {
			if (m.role === "compactionSummary" && !cur.ids.has(m.id)) {
				cur.ids.add(m.id);
				setFreshCompactionId(m.id);
				break;
			}
		}
	}, [state.messages, state.conversationId]);
	useEffect(() => {
		if (!freshCompactionId || jumpedCompactionRef.current === freshCompactionId) return;
		jumpedCompactionRef.current = freshCompactionId;
		jumpTo(freshCompactionId);
	}, [freshCompactionId, jumpTo]);

	const jumpMsgId = useMemo(() => {
		if (!jumpTarget) return null;
		return state.messages.find((m) => m.role === jumpTarget.role && m.timestamp === jumpTarget.timestamp)?.id ?? null;
	}, [state.messages, jumpTarget]);

	useEffect(() => {
		if (!jumpTarget) return;
		if (jumpMsgId) {
			jumpTo(jumpMsgId);
			onJumpDone?.();
			return;
		}
		if (state.sessionFile === jumpTarget.path && state.messages.length > 0) {
			onJumpDone?.();
		}
	}, [jumpMsgId, jumpTo, onJumpDone, jumpTarget, state.sessionFile, state.messages.length]);

	useEffect(() => {
		if (!urlJumpMessageId) return;
		const resolved = resolveMessageIdForJump(state.messages, urlJumpMessageId);
		if (resolved) {
			jumpTo(resolved);
			onUrlJumpDone?.();
			return;
		}
		if (state.messages.length > 0) {
			onUrlJumpDone?.();
		}
	}, [urlJumpMessageId, state.messages, jumpTo, onUrlJumpDone]);

	const {
		railRef,
		stickBottom,
		scrollToBottom,
		pauseForSelection,
		handleWheel,
		handleTouchStart,
		handleTouchMove,
		handlePointerDown,
		onScroll,
	} = useChatScroll({
		scrollRef,
		stickRef,
		escapedRef,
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
		loadEarlier,
		scheduleActiveFromScroll,
		scheduleSweep,
		userPromptNonce,
	});

	const hideQuestionNav = useHideQuestionNav();
	const [railH, setRailH] = useState(0);
	const hasQuestions = questions.length > 0 && !hideQuestionNav;
	useLayoutEffect(() => {
		const rail = railRef.current;
		if (!rail) return;
		const update = () => setRailH(rail.clientHeight);
		update();
		const observer = new ResizeObserver(update);
		observer.observe(rail);
		return () => observer.disconnect();
	}, [hasQuestions, railRef]);
	useEffect(() => {
		window.addEventListener("resize", scheduleSweep);
		return () => window.removeEventListener("resize", scheduleSweep);
	}, [scheduleSweep]);
	const {
		indices: railIndices,
		gap: railGap,
		many,
	} = useMemo(() => questionNavLayout(questions.length, railH, activeIdx), [questions.length, railH, activeIdx]);

	const renderMessageCard = (m: UiMessage, isDenseCluster = false) => {
		const isStreamingThis =
			(state.streamingMessage ? m.id === state.streamingMessage.id : state.isStreaming && m.id === lastId) &&
			(m.role === "assistant" || !m.role);
		// 剥离 splitTurnWork 追加的 :work 后缀，避免末尾出现正文时工作区卡片换 key 重挂导致内部展开状态丢失
		const baseId = m.id.endsWith(":work") ? m.id.slice(0, -5) : m.id;
		const renderKey = stableKeyMap.get(baseId) ?? baseId;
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
				fallbackModel={
					fallbackModel ??
					(state.model
						? state.model.provider && !state.model.id.includes("/")
							? `${state.model.provider}/${state.model.id}`
							: state.model.id
						: null)
				}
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
			if (d.userMessageId && lastIdxByUserMsgId.has(d.userMessageId)) {
				map.set(lastIdxByUserMsgId.get(d.userMessageId)!, d);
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
				className={`messages${searchOpen || anchorLock ? "" : stickBottom && !escapedRef.current ? "" : " anchor-live"}`}
				ref={scrollRef}
				onScroll={onScroll}
				onWheel={handleWheel}
				onTouchStart={handleTouchStart}
				onTouchMove={handleTouchMove}
				onPointerDown={handlePointerDown}
			>
				{state.messages.length === 0 && !state.streamingMessage && !minimalNewChat && (
					<div className="empty-state">
						<EmptyTemplateCards />
						{!readOnly && uiChatEmpty && uiChatEmpty.length > 0 && (
							<div className="chat-empty-slots">{renderSlotToolbar(uiChatEmpty, onUiAction)}</div>
						)}
					</div>
				)}

				{visibleMessages.length > 0 && !preview && !exportImage.open && !searchOpen && (
					<div className={`messages-top-indicator${loadingEarlier ? " is-loading" : hasEarlier ? " is-more" : " is-top"}`} aria-live="polite">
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
						const streamingId = state.streamingMessage?.id;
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
										msgs={item.messages}
										isWorking={isStreamingCluster}
										isLatestTurn={isLatestTurn}
										turnTiming={state.turnTiming}
										prevUserTs={prevUserTs}
										fallbackModel={
											fallbackModel ??
											(state.model ? (state.model.provider ? `${state.model.provider}/${state.model.id}` : state.model.id) : null)
										}
										forceOpen={isClusterPinned}
										searchActive={searchOpen}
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
						(state.streamingMessage ? m.id === state.streamingMessage.id : state.isStreaming && m.id === lastId) &&
						(m.role === "assistant" || !m.role);
					// 剥离 splitTurnWork 追加的 :work 后缀，避免末尾出现正文时工作区卡片换 key 重挂导致内部展开状态丢失
		const baseId = m.id.endsWith(":work") ? m.id.slice(0, -5) : m.id;
		const renderKey = stableKeyMap.get(baseId) ?? baseId;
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
								fallbackModel={
					fallbackModel ??
					(state.model
						? state.model.provider && !state.model.id.includes("/")
							? `${state.model.provider}/${state.model.id}`
							: state.model.id
						: null)
				}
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
							<TurnDiffSummaryCard diff={afterDiff} isStreaming={state.isStreaming} />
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
				{state.isStreaming &&
					(messages.length === 0 ||
						((messages[messages.length - 1]?.role === "user" ||
							messages[messages.length - 1]?.role === "custom") &&
							!visibleStreamingMessage)) && (
						<StreamingWaitLine
							startedAt={
								typeof state.turnTiming?.startedAt === "number"
									? state.turnTiming.startedAt
									: typeof messages[messages.length - 1]?.timestamp === "number"
										? messages[messages.length - 1]?.timestamp
										: undefined
							}
							model={
								fallbackModel ??
								(state.model
									? state.model.provider && !state.model.id.includes("/")
										? `${state.model.provider}/${state.model.id}`
										: state.model.id
									: null)
							}
						/>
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
										action.prompt !== action.label ? t("actionSuggestionsTip", { prompt: action.prompt }) : action.label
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
			{!stickBottom && (
				<button
					type="button"
					className="scroll-bottom"
					title={t("backToBottom")}
					aria-label={t("backToBottom")}
					onClick={scrollToBottom}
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
