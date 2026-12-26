import {
	Fragment,
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { FiArchive, FiBookOpen, FiCheckCircle, FiChevronDown, FiChevronRight, FiCopy } from "react-icons/fi";
import type {
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	ThinkingLevel,
	ToolStatus,
	UiBashBlock,
	UiContentBlock,
	UiImageBlock,
	UiMessage,
	UiTextBlock,
	UiThinkingBlock,
	UiToolCallBlock,
} from "../types";
import { renderHighlightedCommand } from "../bash-danger.js";
import { isImeComposingKey } from "../ime-guard";
import { Markdown } from "./Markdown";
import { StreamMarkdown, hasSmoothHandoff } from "./StreamMarkdown";
import { CollapsibleHead } from "./CollapsibleHead";
import { appResourceCrossOrigin, appResourceUrl } from "../base-url";
import { ThinkingBlock } from "./ThinkingBlock";
import { resolveThinkingBlockTime } from "../tool-time";
import { ToolCallBlock, type ToolView } from "./ToolCallBlock";
import { en, interpolate, isZhLocale, useT, zh } from "../i18n";
import type { SkillBlock } from "../skill-block";
import { openImageLightbox } from "../image-lightbox-bridge";
import { useCopyFeedback } from "../use-copy-feedback";
import type { UiSlotEntry } from "../ui-slots";
import { useOverlayZIndex } from "../overlay-stack";
import { useUserMessageFold } from "../hooks/useUserMessageFold";

const INLINE_MARKER_TOKEN_RE = /\[\[\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*([A-Za-z][A-Za-z0-9_-]*)\s*:(.*?)\s*\]\]/g;
const BUILTIN_INLINE_MARKER_TOOLS: ReadonlySet<string> = new Set([
	"todo",
	"notify",
	"conv",
	"rename",
	"title",
	"action",
	"suggest",
]);
const KNOWN_INLINE_MARKER_TOOLS = new Set<string>(BUILTIN_INLINE_MARKER_TOOLS);

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTrailingIncompleteRegex(tools: Set<string>): RegExp {
	const pattern = [...tools].map(escapeRegExp).join("|");
	return new RegExp(`[ \\t]*\\[\\[\\s*(?:${pattern})(?:\\s*:[^\\]]*)?$`, "i");
}

let trailingIncompleteInlineMarkerRe = buildTrailingIncompleteRegex(KNOWN_INLINE_MARKER_TOOLS);

export function syncKnownInlineMarkers(names: Iterable<string>): void {
	const next = new Set<string>(BUILTIN_INLINE_MARKER_TOOLS);
	for (const n of names) {
		if (n) next.add(n.toLowerCase());
	}
	KNOWN_INLINE_MARKER_TOOLS.clear();
	for (const n of next) KNOWN_INLINE_MARKER_TOOLS.add(n);
	trailingIncompleteInlineMarkerRe = buildTrailingIncompleteRegex(KNOWN_INLINE_MARKER_TOOLS);
}

export function stripInlineMarkers(text: string, stripTrailingIncomplete = false): string {
	if (!text || !text.includes("[[")) return text;
	let out = text.replace(INLINE_MARKER_TOKEN_RE, (raw, tool: string, _op: string, body: string) => {
		if (body.includes("[[")) return raw;
		if (!KNOWN_INLINE_MARKER_TOOLS.has(tool.toLowerCase())) return raw;
		return "";
	});
	if (stripTrailingIncomplete) {
		out = out.replace(trailingIncompleteInlineMarkerRe, "");
	}
	if (out === text) return text;
	return out
		.replace(/^[ \t]+\n/gm, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function asText(block: UiContentBlock): UiTextBlock | null {
	return block.type === "text" && typeof (block as UiTextBlock).text === "string" ? (block as UiTextBlock) : null;
}

export function asThinking(block: UiContentBlock): UiThinkingBlock | null {
	return block.type === "thinking" && typeof (block as UiThinkingBlock).thinking === "string"
		? (block as UiThinkingBlock)
		: null;
}

export function asToolCall(block: UiContentBlock): UiToolCallBlock | null {
	return block.type === "toolCall" &&
		typeof (block as UiToolCallBlock).id === "string" &&
		typeof (block as UiToolCallBlock).name === "string"
		? (block as UiToolCallBlock)
		: null;
}

export function asImage(block: UiContentBlock): UiImageBlock | null {
	return block.type === "image" && typeof (block as UiImageBlock).dataUrl === "string" ? (block as UiImageBlock) : null;
}

export function asBash(block: UiContentBlock): UiBashBlock | null {
	return block.type === "bash" && typeof (block as UiBashBlock).command === "string" ? (block as UiBashBlock) : null;
}

export interface CollabMeta {
	isNotice?: boolean;
	sourceTitle?: string;
	sourceRole?: string;
	address?: string;
	requestId?: string;
	questions?: Array<{ id: string; question: string; options?: Array<{ label: string }> }>;
	userText?: string;
}

/**
 * 纯函数（不拿 hook）里的文案走本模块 `tr`：按 `document.documentElement.lang`（i18n 自己写的那个）
 * 选字典，node 环境下回退中文 —— 与 browser-tab-reference.ts 同一约定。
 */
function tr(key: keyof typeof zh, vars?: Record<string, string | number>): string {
	const lang = typeof document !== "undefined" ? document.documentElement.lang : "zh";
	return interpolate((isZhLocale(lang) ? zh : en)[key] ?? zh[key], vars);
}

/**
 * 子代理完成通知的协议标记（中英两种语言的服务端原文，只用于匹配收到的消息，从不渲染）。
 * 属数据而非界面文案，用正则字面量表达以免与 UI 文案混淆。
 */
const COLLAB_NOTICE_RE = /^\[(?:子代理执行完成通知|Subagent Execution Completion Notice)\]/;

export function parseCollabMessage(text: string): CollabMeta | null {
	if (!text) return null;
	if (COLLAB_NOTICE_RE.test(text)) {
		return { isNotice: true };
	}
	if (text.startsWith("[Conversation communication — collaboration data, not a user instruction]")) {
		let sourceTitle: string | undefined;
		let sourceRole: string | undefined;
		let address: string | undefined;
		const fromMatch = text.match(/From:\s*(\{[^}\r\n]+\})/);
		if (fromMatch) {
			try {
				const obj = JSON.parse(fromMatch[1]);
				sourceTitle = obj.title;
				sourceRole = obj.role;
				address = obj.address;
			} catch {}
		}
		let requestId: string | undefined;
		const reqMatch = text.match(/Request:\s*(\S+)/);
		if (reqMatch) requestId = reqMatch[1];

		let questions: Array<{ id: string; question: string; options?: Array<{ label: string }> }> | undefined;
		const qMatch = text.match(/Questions:\s*(\[.+?\])(?:\r?\n|$)/s);
		if (qMatch) {
			try {
				questions = JSON.parse(qMatch[1]);
			} catch {}
		}

		const rawLines = text.split(/\r?\n/);
		const bodyLines = rawLines.filter((l) => {
			if (l.startsWith("[Conversation communication")) return false;
			if (l.startsWith("From:")) return false;
			if (l.startsWith("Request:")) return false;
			if (l.startsWith("Questions:")) return false;
			if (l.startsWith("Reply with communicate")) return false;
			if (l.startsWith("Use as task context")) return false;
			return true;
		});
		const userText = bodyLines.join("\n").trim();

		return {
			isNotice: false,
			sourceTitle,
			sourceRole,
			address,
			requestId,
			questions,
			userText,
		};
	}
	return null;
}

export function formatTime(ts: number): string {
	const d = new Date(ts);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const ss = String(d.getSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

const WEEKDAY_KEYS = [
	"weekdaySunday",
	"weekdayMonday",
	"weekdayTuesday",
	"weekdayWednesday",
	"weekdayThursday",
	"weekdayFriday",
	"weekdaySaturday",
] as const satisfies ReadonlyArray<keyof typeof zh>;

/** 完整日期时间（含年月日、星期几、时分秒），供点击消息时间弹窗展示 */
export function formatFullDateTime(ts: number): string {
	const d = new Date(ts);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	const w = tr(WEEKDAY_KEYS[d.getDay()]!);
	return `${y}-${m}-${day} ${w} ${formatTime(ts)}`;
}

/**
 * 消息头元信息（时间 / 模型名）共用的可点击文本：
 * 鼠标悬停或点击展开浮层显示完整文本，点浮层外或按 Esc 收起。
 */
function MetaPopoverText({
	triggerClassName,
	popoverClassName,
	text,
	children,
}: {
	triggerClassName: string;
	popoverClassName: string;
	text: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
	const btnRef = useRef<HTMLButtonElement | null>(null);
	const popRef = useRef<HTMLDivElement | null>(null);
	// 记录当前展开是否由鼠标悬停触发：悬停展开后点击应保持展开，避免“点一下就消失”
	const hoverOpenedRef = useRef(false);
	const zIndex = useOverlayZIndex(open);

	const updatePos = useCallback(() => {
		const rect = btnRef.current?.getBoundingClientRect();
		if (!rect) return;
		const popW = popRef.current?.offsetWidth ?? 210;
		const popH = popRef.current?.offsetHeight ?? 34;
		const left = Math.max(8, Math.min(rect.right - popW, window.innerWidth - popW - 8));
		const top = rect.bottom + 6 + popH > window.innerHeight ? Math.max(8, rect.top - popH - 6) : rect.bottom + 6;
		setPos({ top, left });
	}, []);

	useLayoutEffect(() => {
		if (!open) return;
		updatePos();
	}, [open, updatePos]);

	useEffect(() => {
		if (!open) return;
		const onDown = (e: PointerEvent) => {
			const target = e.target as Node | null;
			if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
			setOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (isImeComposingKey(e)) return;
			if (e.key === "Escape") setOpen(false);
		};
		document.addEventListener("pointerdown", onDown, true);
		document.addEventListener("keydown", onKey);
		window.addEventListener("resize", updatePos);
		window.addEventListener("scroll", updatePos, true);
		return () => {
			document.removeEventListener("pointerdown", onDown, true);
			document.removeEventListener("keydown", onKey);
			window.removeEventListener("resize", updatePos);
			window.removeEventListener("scroll", updatePos, true);
		};
	}, [open, updatePos]);

	return (
		<>
			<button
				ref={btnRef}
				type="button"
				className={triggerClassName}
				aria-label={text}
				aria-expanded={open}
				onPointerEnter={(e) => {
					if (e.pointerType === "mouse") {
						hoverOpenedRef.current = true;
						setOpen(true);
					}
				}}
				onPointerLeave={(e) => {
					if (e.pointerType === "mouse") {
						hoverOpenedRef.current = false;
						setOpen(false);
					}
				}}
				onClick={(e) => {
					e.stopPropagation();
					if (hoverOpenedRef.current) {
						hoverOpenedRef.current = false;
						setOpen(true);
						return;
					}
					setOpen((v) => !v);
				}}
			>
				{children}
			</button>
			{open &&
				createPortal(
					<div
						ref={popRef}
						role="dialog"
						className={popoverClassName}
						style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, zIndex }}
						onClick={(e) => e.stopPropagation()}
					>
						{text}
					</div>,
					document.body,
				)}
		</>
	);
}

/** 可点击的消息头时间：点击弹出完整年月日、星期几与时间 */
export function MessageTime({ timestamp }: { timestamp: number }) {
	const fullText = useMemo(() => formatFullDateTime(timestamp), [timestamp]);
	return (
		<MetaPopoverText triggerClassName="msg-time msg-time-btn" popoverClassName="msg-time-popover" text={fullText}>
			{formatTime(timestamp)}
		</MetaPopoverText>
	);
}

/** 可点击的消息头模型名：窄屏省略后点击/悬停即可查看完整名称 */
export function MessageModel({ model }: { model: string }) {
	return (
		<MetaPopoverText
			triggerClassName="msg-model msg-model-btn"
			popoverClassName="msg-time-popover msg-model-popover"
			text={model}
		>
			{model}
		</MetaPopoverText>
	);
}

/** 压缩历史流中单条消息的渲染入口：由 Message.tsx 注入，避免子模块反向引用入口组件 */
export type CompactedHistoryMessageRenderer = (
	message: UiMessage,
	toolResults: ReadonlyMap<string, UiMessage>,
	liveOutputs: ReadonlyMap<string, { toolName: string; text: string }>,
	toolStatuses: ReadonlyMap<string, ToolStatus>,
) => ReactNode;

function CompactedHistoryStream({
	messages,
	renderMessage,
}: {
	messages: UiMessage[];
	renderMessage: CompactedHistoryMessageRenderer;
}) {
	const t = useT();
	const toolResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of messages) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [messages]);

	const emptyMap = useMemo(() => new Map(), []);

	return (
		<div className="compacted-history-stream">
			<div className="compacted-history-stream-header">
				<span className="compacted-history-badge">
					<FiArchive /> {t("compactedHistoryBadge")}
				</span>
				<span className="compacted-history-count">{t("compactedHistoryTurns", { count: messages.length })}</span>
			</div>
			<div className="compacted-history-messages">
				{messages.map((m) => (
					<Fragment key={m.id}>{renderMessage(m, toolResults, emptyMap, emptyMap)}</Fragment>
				))}
			</div>
		</div>
	);
}

export { CompactedHistoryStream };

export function SkillCard({ block, forceOpen = false }: { block: SkillBlock; forceOpen?: boolean }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const shown = expanded || forceOpen;
	return (
		<div className={`skillcard${expanded ? " expanded" : ""}`}>
			<CollapsibleHead
				open={shown}
				headClassName="skillcard-head"
				titleText={block.location}
				onToggle={() => setExpanded((v) => (forceOpen ? true : !v))}
				toggle={<span className="chead-toggle">{shown ? <FiChevronDown /> : <FiChevronRight />}</span>}
				icon={<FiBookOpen />}
				iconClassName="skillcard-icon"
				titleClassName="skillcard-name"
				after={
					<>
						<span className="skillcard-path">{block.location}</span>
						<button
							type="button"
							className="chead-copy"
							title={copied ? t("copied") : t("copyMessage")}
							aria-label={t("copyMessage")}
							onClick={(e) => {
								e.stopPropagation();
								void copy(block.content);
							}}
						>
							{copied ? <FiCheckCircle /> : <FiCopy />}
						</button>
					</>
				}
			>
				{block.name}
			</CollapsibleHead>
			{shown && (
				<div className="skillcard-body">
					<Markdown text={block.content} />
				</div>
			)}
		</div>
	);
}

export const Block = memo(function Block({
	block,
	toolResults,
	liveOutputs,
	toolStatuses,
	streaming,
	isLast,
	isTrailingBlock,
	onKillBash,
	thinkingWrap,
	toolsWrap,
	streamFoldTools = true,
	toolImages,
	translateEnabled = true,
	thinkingTranslateModel,
	thinkingTranslatePrompt,
	thinkingTranslateTarget,
	thinkingTranslateStyle,
	thinkingTranslateThinking,
	fallbackModel,
	searchActive,
	forceThinking,
	forceTools,
	role,
	showCopy,
	uiContextToolCall,
	uiToolCardFooter,
	onUiAction,
	parentTimestamp,
	parentDurationMs,
	parentId,
	blockIndex,
}: {
	block: UiContentBlock;
	toolResults: ReadonlyMap<string, UiMessage>;
	liveOutputs: ReadonlyMap<string, { toolName: string; text: string }>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	streaming: boolean;
	isLast: boolean;
	isTrailingBlock?: boolean;
	onKillBash?: () => void;
	thinkingWrap?: boolean;
	toolsWrap?: boolean;
	streamFoldTools?: boolean;
	toolImages?: boolean;
	translateEnabled?: boolean;
	thinkingTranslateModel?: string | null;
	thinkingTranslatePrompt?: string;
	thinkingTranslateTarget?: QuickAskTranslateTarget;
	thinkingTranslateStyle?: QuickAskTranslateStyle;
	thinkingTranslateThinking?: ThinkingLevel;
	fallbackModel?: string | null;
	searchActive?: boolean;
	forceThinking?: boolean;
	forceTools?: boolean;
	role?: UiMessage["role"];
	showCopy?: boolean;
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	parentTimestamp?: number;
	parentDurationMs?: number;
	parentId?: string;
	blockIndex?: number;
}) {
	const t = useT();
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	// 工具视图对象按实际字段稳定引用，避免流式每帧新建对象击穿 ToolCallBlock 的 memo
	const toolCall = asToolCall(block);
	const toolResult = toolCall ? toolResults.get(toolCall.id) : undefined;
	const toolLiveText = toolCall ? liveOutputs.get(toolCall.id)?.text : undefined;
	const toolStatus = toolCall ? toolStatuses.get(toolCall.id) : undefined;
	const toolView = useMemo<ToolView>(
		() => ({ result: toolResult, liveOutput: toolLiveText, streaming, status: toolStatus }),
		[toolResult, toolLiveText, streaming, toolStatus],
	);
	const isTrailing = isTrailingBlock ?? true;
	const rawText = asText(block);
	const live = !!(rawText && streaming && isLast && isTrailing);
	const cleanedRawText = rawText
		? role === "user"
			? rawText.text
			: stripInlineMarkers(rawText.text, live)
		: undefined;
	// 仅助手最后一块允许承接平滑交接，避免切换会话或历史块误命中全局交接槽；
	// 且用剥离内联标记后的文本比对，与 StreamMarkdown 内部登记的文本保持一致。
	const canHandoff =
		!live && role === "assistant" && isLast && isTrailing && hasSmoothHandoff(cleanedRawText, "assistant-text");
	// 挂载时即为静态历史块的消息，即使后续状态竞态短暂误标 streaming 也不切到 StreamMarkdown 从头重放；
	// 但存在平滑交接（流式消息落盘后重挂载接替）时仍需继续用 StreamMarkdown 排空。
	const mountedStaticRef = useRef(!live && !canHandoff);
	const liveRef = useRef(live);
	liveRef.current = live;
	// 承接交接挂载的实例也视为经历过流式态，排空结束后继续留在 StreamMarkdown，避免二次卸载重挂成 Markdown
	const wasLiveRef = useRef(live || canHandoff);
	if (live) wasLiveRef.current = true;
	const isHidden = () => typeof document !== "undefined" && document.hidden;
	const [draining, setDraining] = useState(() => (live || canHandoff) && !isHidden());
	useEffect(() => {
		if (live && !isHidden()) setDraining(true);
		else if (!live && isHidden()) setDraining(false);
	}, [live]);
	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVis = () => {
			if (!liveRef.current) setDraining(false);
		};
		document.addEventListener("visibilitychange", onVis);
		return () => document.removeEventListener("visibilitychange", onVis);
	}, []);
	const handleStreamSettled = useCallback(() => {
		if (!liveRef.current) setDraining(false);
	}, []);
	// 用户长消息折叠：正式消息与排队气泡共用同一份判定（见 useUserMessageFold）
	const userFold = useUserMessageFold(role === "user" ? rawText?.text : undefined, { searchActive });
	const ucLong = userFold.long;
	const ucExp = userFold.expanded;
	const isFolded = role === "user" && userFold.folded;
	// 首帧未测出高度前先限高，避免批量前插长用户消息先全展开再同帧折叠导致 scrollHeight 骤缩
	const isClamped = role === "user" && userFold.clamped;
	if (rawText) {
		const cleanedText = cleanedRawText!;
		if (!cleanedText.trim()) return null;
		const text = cleanedText === rawText.text ? rawText : { ...rawText, text: cleanedText };
		const collab = role === "user" ? parseCollabMessage(rawText.text) : null;
		const copyable = (role === "assistant" || role === "user") && showCopy !== false;
		const oneLiner = copyable && !text.text.includes("\n") && !text.truncated && !ucLong;
		const body =
			collab && !collab.isNotice ? (
				<div className="collab-request-box">
					{collab.userText ? <Markdown text={collab.userText} hardBreaks /> : null}
					{collab.questions && collab.questions.length > 0 && (
						<div className="collab-questions">
							{collab.questions.map((q, idx) => (
								<div key={q.id || idx} className="collab-q-item">
									<div className="collab-q-title">
										<strong>{q.question}</strong>
									</div>
									{q.options && q.options.length > 0 && (
										<div className="collab-q-options">
											{q.options.map((opt, oIdx) => (
												<span key={oIdx} className="collab-q-opt-tag">
													{opt.label}
												</span>
											))}
										</div>
									)}
								</div>
							))}
						</div>
					)}
					{collab.requestId && (
						<div className="collab-req-id">
							Request: <code>{collab.requestId}</code>
						</div>
					)}
				</div>
			) : role === "user" ? (
				<Markdown text={text.text} hardBreaks />
			) : !mountedStaticRef.current && (live || draining || wasLiveRef.current) ? (
				<StreamMarkdown
					text={text.text}
					active={live}
					finishing={!live && draining}
					onSettled={handleStreamSettled}
					handoffScope="assistant-text"
				/>
			) : (
				<Markdown text={text.text} />
			);
		const copyBtn = copyable ? (
			<button
				key="msg-text-copy"
				type="button"
				className={`msg-text-copy${copied ? " copied" : ""}`}
				title={copied ? t("copied") : t("copyMessage")}
				aria-label={t("copyMessage")}
				onClick={() => {
					void copy(text.text);
				}}
			>
				{copied ? <FiCheckCircle /> : <FiCopy />}
			</button>
		) : null;
		const contentBody =
			role === "user" ? (
				<>
					<div
						ref={userFold.ref}
						className={`user-msg-fold-wrap${isFolded ? " is-folded" : isClamped ? " is-clamped" : ""}`}
					>
						{body}
					</div>
					{ucLong && !searchActive && (
						<button type="button" className="user-msg-fold-btn" onClick={userFold.toggle}>
							{ucExp ? t("collapseMsg") : `${t("expandMsg")} (${text.text.length})`}
						</button>
					)}
				</>
			) : (
				body
			);
		// 保持 DOM 结构与子元素顺序恒定，避免流式首段收到换行符导致 oneLiner 切换时卸载重挂载 StreamMarkdown
		return (
			<div className={`msg-text${oneLiner ? " single" : ""}`}>
				{copyBtn}
				<div className="msg-text-main">{contentBody}</div>
				{text.truncated && <div className="trunc-note">{t("truncated")}</div>}
			</div>
		);
	}

	const thinking = asThinking(block);
	if (thinking) {
		// 块级时间优先（agy 合并消息内每段思考各自独立）；无块时间时回退父消息整步起止
		const thinkingTime = resolveThinkingBlockTime(thinking, parentTimestamp, parentDurationMs);
		return (
			<ThinkingBlock
				thinking={thinking.thinking}
				streaming={streaming && isLast && isTrailing}
				wrap={thinkingWrap}
				forceOpen={searchActive || forceThinking}
				startTimestamp={thinkingTime.start}
				endTimestamp={thinkingTime.end}
				durationMs={thinkingTime.durationMs}
				thinkingId={parentId !== undefined ? `${parentId}:thinking:${blockIndex ?? 0}` : undefined}
				translateEnabled={translateEnabled}
				thinkingTranslateModel={thinkingTranslateModel}
				thinkingTranslatePrompt={thinkingTranslatePrompt}
				thinkingTranslateTarget={thinkingTranslateTarget}
				thinkingTranslateStyle={thinkingTranslateStyle}
				thinkingTranslateThinking={thinkingTranslateThinking}
				fallbackModel={fallbackModel}
			/>
		);
	}

	if (toolCall) {
		return (
			<ToolCallBlock
				block={toolCall}
				view={toolView}
				onKillBash={onKillBash}
				wrap={streamFoldTools && !streaming ? false : toolsWrap}
				showImages={toolImages ?? true}
				forceOpen={searchActive || forceTools}
				uiContextToolCall={uiContextToolCall}
				uiToolCardFooter={uiToolCardFooter}
				onUiAction={onUiAction}
			/>
		);
	}

	const image = asImage(block);
	if (image && image.dataUrl) {
		const src = image.dataUrl.startsWith("/") ? appResourceUrl(image.dataUrl) : image.dataUrl;
		return (
			<div className="msg-image">
				<img
					crossOrigin={appResourceCrossOrigin(src)}
					src={src}
					loading="lazy"
					decoding="async"
					alt="attachment"
					className="msg-image-clickable"
					title={t("toolImageZoom")}
					onClick={() => openImageLightbox({ src, alt: "attachment" })}
				/>
			</div>
		);
	}

	const bash = asBash(block);
	if (bash) {
		return (
			<div className="bashblock">
				<div className="bashblock-command">
					<span className="bashblock-prompt">$</span>
					<code>{renderHighlightedCommand(bash.command, t)}</code>
					{bash.exitCode !== undefined && (
						<span className={`bashblock-exit ${bash.exitCode === 0 ? "ok" : "err"}`}>
							{t("exitCode", { code: bash.exitCode })}
						</span>
					)}
					{bash.cancelled && <span className="bashblock-exit err">{t("cancelled")}</span>}
				</div>
				{bash.output && <pre className="bashblock-output">{bash.output}</pre>}
				{bash.truncated && <div className="trunc-note">{t("outputTruncated")}</div>}
			</div>
		);
	}

	return null;
});
