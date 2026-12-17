import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
	FiAlignLeft,
	FiCheckCircle,
	FiChevronDown,
	FiChevronUp,
	FiCode,
	FiCopy,
	FiEdit3,
	FiFileText,
	FiImage,
	FiRefreshCw,
	FiSquare,
	FiVolume2,
	FiX,
} from "react-icons/fi";
import type {
	TextQuote,
	PromptAttachment,
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	ThinkingLevel,
	ToolStatus,
	UiMessage,
} from "../types";
import { readTextQuote } from "../../../server/text-quote.js";
import { TextQuoteCard } from "./TextQuoteCard";
import { Markdown, PluginWidgetBlock } from "./Markdown";
import { appResourceCrossOrigin, appResourceUrl } from "../base-url";
import type { EditPromptAttachment } from "../question-attachments";
import { useT, type Translate } from "../i18n";
import { buildSessionDeepLink, parseSessionHash } from "../session-url";
import { parseSkillBlock } from "../skill-block";
import { isRasterImage, fileToProcessedImage } from "../image-paste";
import { contextMenuItems, openContextMenu } from "../context-menu-state";
import { openImageLightbox } from "../image-lightbox-bridge";
import { openFilePreview } from "../file-preview-bridge";
import { messageMarkdown, messagePlainText } from "../copy-text";
import { copyTextToClipboard } from "../use-copy-feedback";
import {
	isSpeaking,
	isTtsAvailable,
	loadTtsSettings,
	onSpeakingChange,
	speak,
	speakingSourceId,
	stopSpeaking,
	stripMarkdownForSpeech,
} from "../tts";
import { openExportImage, toggleExportImageSelect, useExportImage } from "../export-image-state";
import { appConfirm } from "./AppDialog";
import { hasMessageWidget } from "../plugin-fence";
import { MessageActionButton } from "./MessageActionTooltip";
import { createPortal } from "react-dom";
import { useFloatingPanel } from "../use-floating-panel";
import { BUILTIN_UI_ITEMS, type UiSlotEntry } from "../ui-slots";
import { appSend, useAppField } from "../app-globals";
import { resolveEnterAction, useEffectiveSendKey } from "../composer-keys";
import { isAbortedTurn } from "../aborted-turn";
import {
	asText,
	parseCollabMessage,
	formatTime,
	MessageTime,
	MessageModel,
	Block,
	SkillCard,
	type CompactedHistoryMessageRenderer,
} from "./MessageContentBlock";
import { BackgroundJobCard, AttachmentCard, AgyUsageCard, CompactionCard } from "./MessageAuxCards";
import { slotIcon } from "./slot-icon";

// 兼容既有从 Message 导入 slotIcon 的调用方；实现已迁到叶子模块，避免下层组件反向依赖本文件。
export { slotIcon };

/**
 * 模型错误分类 → 文案 key（issue #978）。分类判据只在 `server/model-error.ts`，
 * 这里只负责挑词；认不出的 kind 一律走 unknown。
 */
const MODEL_ERROR_KIND_KEYS: Readonly<Record<string, Parameters<Translate>[0]>> = {
	gateway: "modelError.gateway",
	auth: "modelError.auth",
	quota: "modelError.quota",
	model: "modelError.model",
	unknown: "modelError.unknown",
};

type EditAttKind = "image" | "upload" | "file" | "path";
function editAttKind(att: PromptAttachment): EditAttKind {
	if (att.imageData || (att as EditPromptAttachment).imageUrl) return "image";
	if (att.uploadPath) return "upload";
	if (att.fileData) return "file";
	return "path";
}

function editAttLabel(att: PromptAttachment, t: Translate): string {
	if (att.mode === "quote" && att.quote) return att.quote.text;
	if (att.imageData || (att as EditPromptAttachment).imageUrl) return t("attachImage", { name: att.name ?? "image" });
	if (att.uploadPath) return t("attachFile", { name: att.name ?? att.uploadPath });
	if (att.fileData) return t("attachFile", { name: att.name ?? "file" });
	const base = att.path.split("/").pop() ?? att.path;
	if (att.mode === "lines" && att.lines)
		return t("attachLines", {
			path: base,
			start: att.lines.start,
			end: att.lines.end,
		});
	if (att.mode === "page") return t("attachPage", { name: att.name ?? att.path });
	if (att.mode === "conversation") return t("attachConversation", { name: att.name ?? att.path });
	if (att.mode === "reference") return t("refOnly", { path: base });
	return t("attachContent", { path: base });
}

function truncateText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

interface MessageProps {
	/** 当前消息所属会话 ID（复制消息深链时的事实源，避免受地址栏 hash 延迟或残留影响） */
	sessionId?: string;
	message: UiMessage;
	toolResults: ReadonlyMap<string, UiMessage>;
	liveOutputs: ReadonlyMap<string, { toolName: string; text: string }>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	streaming: boolean;
	isLast: boolean;
	/** 会话最新一轮的回复结束时间戳（毫秒），仅末尾消息传入，用于操作栏左侧优先展示结束时间 */
	turnFinishedAt?: number;
	onEdit?: (messageId: string, text: string, attachments?: PromptAttachment[]) => void;
	questionAttachments?: PromptAttachment[];
	messageLabel?: string;
	onRollbackEdit?: (messageId: string) => void;
	canRollbackEdit?: boolean;
	beforeCompaction?: boolean;
	editRequest?: object;
	onEditRequestConsumed?: () => void;
	onKillBash?: () => void;
	onRetry?: () => void;
	onCollapse?: (messageId: string) => void;

	qnIndex?: number;
	qnActive?: boolean;
	onJump?: (messageId: string) => void;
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
	autoExpand?: boolean;

	uiMessageActions?: UiSlotEntry[];
	uiContextMessage?: UiSlotEntry[];
	uiContextToolCall?: UiSlotEntry[];
	uiToolCardFooter?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	readOnly?: boolean;
}

export const Message = memo(function Message({
	sessionId,
	message,
	toolResults,
	liveOutputs,
	toolStatuses,
	streaming,
	isLast,
	turnFinishedAt,
	onEdit,
	onKillBash,
	onRetry,
	onCollapse,
	questionAttachments,
	messageLabel,
	onRollbackEdit,
	canRollbackEdit = false,
	beforeCompaction = false,
	editRequest,
	onEditRequestConsumed,

	qnIndex,
	qnActive,
	onJump,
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
	autoExpand,
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	uiToolCardFooter,
	onUiAction,
	readOnly = false,
}: MessageProps) {
	const t = useT();
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [editAttachments, setEditAttachments] = useState<PromptAttachment[]>([]);
	const [editDragOver, setEditDragOver] = useState(false);
	const chatUploadMaxMb = useAppField("chatUploadMaxMb");
	const engine = useAppField("engine");
	// 回滚编辑框复用输入框的发送键设置（默认 Enter 发送、Shift+Enter 换行）
	const effectiveSendKey = useEffectiveSendKey();
	const editReadId = useRef(0);
	const [editReads, setEditReads] = useState<{ id: number; name: string; percent: number | null }[]>([]);
	const finishEditRead = (id: number) => setEditReads((prev) => prev.filter((read) => read.id !== id));
	const [editNotice, setEditNotice] = useState<string | null>(null);
	const editNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (editNoticeTimer.current) clearTimeout(editNoticeTimer.current);
		},
		[],
	);
	const pushEditNotice = (msg: string) => {
		setEditNotice(msg);
		if (editNoticeTimer.current) clearTimeout(editNoticeTimer.current);
		editNoticeTimer.current = setTimeout(() => setEditNotice((cur) => (cur === msg ? null : cur)), 4000);
	};
	if (message.role === "toolResult") return null;
	if (message.role === "system") return null;
	if (message.role === "compactionSummary") {
		return (
			<CompactionCard
				message={message}
				forceOpen={searchActive}
				autoExpand={autoExpand}
				renderHistoryMessage={renderCompactedHistoryMessage}
			/>
		);
	}
	const isBgJobDone = message.role === "custom" && message.customType === "background-job-done";
	const bgJobDetails = (isBgJobDone ? (message.details ?? null) : null) as {
		jobId?: string;
		ok?: boolean;
		exitCode?: number | null;
		reason?: string;
		reasonText?: string;
		reasonEn?: string;
		command?: string;
		logPath?: string;
		tail?: string;
	} | null;
	const isFileAttachment = message.role === "custom" && message.customType === "file";
	const fileQuote =
		isFileAttachment && (message.details as { mode?: string })?.mode === "quote"
			? readTextQuote((message.details as { quote?: unknown }).quote)
			: null;
	const quoteValues = (message.details as { quotes?: unknown[] })?.quotes;
	const messageQuotes: TextQuote[] =
		message.role === "user" && Array.isArray(quoteValues)
			? quoteValues.map(readTextQuote).filter((q): q is TextQuote => q !== null)
			: [];
	const queuedAtts = (
		message.details as
			| {
					attachments?: {
						type: string;
						name: string;
						path?: string;
						url?: string;
						lines?: { start: number; end: number };
					}[];
			  }
			| undefined
	)?.attachments;
	const messageAttachments =
		message.role === "user" && Array.isArray(queuedAtts)
			? queuedAtts.filter((a) => a.type !== "image" || !message.content.some((b) => b.type === "image"))
			: [];
	const userText = message.content
		.map((b) => asText(b)?.text ?? "")
		.filter(Boolean)
		.join("\n");
	const skillBlock = message.role === "user" ? parseSkillBlock(userText) : null;
	const questionText = skillBlock
		? (skillBlock.userMessage ?? `skill:${skillBlock.name}`)
		: userText.split("\n").join(" ").trim();
	const isEmptyStreaming = streaming && isLast && message.role === "assistant" && message.content.length === 0;

	const canEdit = !readOnly && message.role === "user" && !streaming && !isEmptyStreaming && !!onEdit;
	const canDelete =
		!readOnly && engine === "pi" && !streaming && !editing && (message.role === "user" || message.role === "assistant");
	const deleteMessage = () => {
		if (canDelete) appSend({ type: "delete_message", messageId: message.id });
	};
	const addEditImageFiles = async (files: File[]) => {
		const added: PromptAttachment[] = [];
		for (const f of files) {
			if (!isRasterImage(f.type)) continue;
			if (f.size > chatUploadMaxMb * 1024 * 1024) {
				pushEditNotice(t("fileTooLarge", { name: f.name, size: chatUploadMaxMb }));
				continue;
			}
			const id = ++editReadId.current;
			setEditReads((prev) => [...prev, { id, name: f.name, percent: null }]);
			try {
				const img = await fileToProcessedImage(f);
				if (!img) {
					pushEditNotice(t("fileLoadFailed", { name: f.name }));
					continue;
				}
				added.push({
					path: "",
					imageData: img.data,
					mimeType: img.mimeType,
					name: img.name,
				});
			} catch {
				pushEditNotice(t("fileLoadFailed", { name: f.name }));
			} finally {
				finishEditRead(id);
			}
		}
		if (added.length > 0) setEditAttachments((prev) => [...prev, ...added]);
	};
	const addEditFile = async (f: File) => {
		if (f.size > chatUploadMaxMb * 1024 * 1024) {
			pushEditNotice(t("fileTooLarge", { name: f.name, size: chatUploadMaxMb }));
			return;
		}
		const id = ++editReadId.current;
		setEditReads((prev) => [...prev, { id, name: f.name, percent: 0 }]);
		let base64: string;
		try {
			const dataUrl = await new Promise<string>((res, rej) => {
				const r = new FileReader();
				r.onload = () => res(r.result as string);
				r.onerror = () => rej(r.error ?? new Error("read failed"));
				r.onabort = () => rej(new Error("read aborted"));
				r.onprogress = (event) => {
					const percent =
						event.lengthComputable && event.total > 0
							? Math.min(100, Math.round((event.loaded / event.total) * 100))
							: null;
					setEditReads((prev) => prev.map((read) => (read.id === id ? { ...read, percent } : read)));
				};
				r.readAsDataURL(f);
			});
			base64 = dataUrl.replace(/^data:[^;]*;base64,/, "");
		} catch {
			pushEditNotice(t("fileLoadFailed", { name: f.name }));
			return;
		} finally {
			finishEditRead(id);
		}
		setEditAttachments((prev) => [
			...prev,
			{
				path: "",
				fileData: base64,
				name: f.name,
				size: f.size,
				mimeType: f.type || undefined,
			},
		]);
	};
	const addEditDropFiles = async (files: File[]) => {
		const imgs: File[] = [];
		for (const f of files) {
			if (isRasterImage(f.type)) imgs.push(f);
			else void addEditFile(f);
		}
		if (imgs.length > 0) await addEditImageFiles(imgs);
	};
	const [resending, setResending] = useState(false);
	const resendPending = useRef(false);
	const resend = async (text: string, attachments: EditPromptAttachment[]) => {
		if (resendPending.current) return;
		if (!attachments.some((att) => att.imageUrl)) {
			onEdit?.(message.id, text, attachments.length ? attachments : undefined);
			setEditing(false);
			return;
		}
		resendPending.current = true;
		setResending(true);
		try {
			const restored = await Promise.all(
				attachments.map(async ({ imageUrl, ...att }) => {
					if (!imageUrl) return att;
					const response = await fetch(appResourceUrl(imageUrl));
					if (!response.ok) throw new Error(`Image load failed: ${response.status}`);
					const blob = await response.blob();
					const dataUrl = await new Promise<string>((resolve, reject) => {
						const reader = new FileReader();
						reader.onload = () => resolve(String(reader.result));
						reader.onerror = () => reject(reader.error);
						reader.readAsDataURL(blob);
					});
					return { ...att, imageData: dataUrl.slice(dataUrl.indexOf(",") + 1), mimeType: blob.type || att.mimeType };
				}),
			);
			onEdit?.(message.id, text, restored.length ? restored : undefined);
			setEditing(false);
		} catch {
			setEditing(true);
			pushEditNotice(t("fileLoadFailed", { name: attachments.find((att) => att.imageUrl)?.name ?? "image" }));
		} finally {
			resendPending.current = false;
			setResending(false);
		}
	};
	const directReask = () => {
		const text = skillBlock
			? "/skill:" + skillBlock.name + (skillBlock.userMessage ? " " + skillBlock.userMessage : "")
			: message.content
					.map((b) => asText(b)?.text ?? "")
					.filter(Boolean)
					.join("\n");
		const trimmed = text.trim();
		const hasAttachments = Boolean(questionAttachments && questionAttachments.length > 0);
		if (!trimmed && !hasAttachments) return;
		setDraft(trimmed);
		setEditAttachments(questionAttachments ?? []);
		void resend(trimmed, questionAttachments ?? []);
	};
	const startEdit = () => {
		setDraft(
			skillBlock
				? `/skill:${skillBlock.name}${skillBlock.userMessage ? ` ${skillBlock.userMessage}` : ""}`
				: message.content
						.map((b) => asText(b)?.text ?? "")
						.filter(Boolean)
						.join("\n"),
		);
		setEditAttachments(questionAttachments ?? []);
		setEditing(true);
	};
	// 编辑态请求：`startEdit` / `onEditRequestConsumed` 每次渲染都是新引用，直接进依赖会让 effect 每帧重跑
	// （消费回调 → 父级 setState → 新 `startEdit` → 再跑，把已输入的编辑草稿反复重置）。
	// 所以值型依赖只留 `editRequest` / `canEdit`，回调从 ref 读最新引用。
	const editHandlersRef = useRef({ startEdit, onEditRequestConsumed });
	editHandlersRef.current = { startEdit, onEditRequestConsumed };
	useEffect(() => {
		if (!editRequest || !canEdit) return;
		editHandlersRef.current.startEdit();
		// 消费编辑请求，防止取消编辑后虚拟列表重挂时再次自动进入编辑态
		editHandlersRef.current.onEditRequestConsumed?.();
	}, [editRequest, canEdit]);
	const rollbackEdit = () => {
		if (canEdit) startEdit();
		else onRollbackEdit?.(message.id);
	};
	const engineCapabilities = useAppField("engineCapabilities");
	// DSH 未实现 forkSession / rollbackSession；其他引擎（pi / universal）均已支持
	const canFork = !readOnly && !streaming && !editing && (engine !== "dsh" || engineCapabilities.treeFork);
	const forkFromHere = async () => {
		const ok = await appConfirm(t("forkSessionConfirm"), {
			title: t("forkSession"),
			confirmText: t("forkSession"),
		});
		if (!ok) return;
		appSend({ type: "fork_session", messageId: message.id, position: "at" });
	};
	const canRollback = !readOnly && !streaming && !editing && (canEdit || canRollbackEdit) && engine !== "dsh";
	const submitEdit = () => {
		const text = draft.trim();
		if (!text && editAttachments.length === 0) return;
		void resend(text, editAttachments);
	};

	const copyAllowed = uiMessageActions
		? uiMessageActions.some((e) => e?.id === "host:msg-copy" && e.hidden !== true)
		: true;

	const cardRef = useRef<HTMLDivElement>(null);
	const [copyState, setCopyState] = useState<{ id: string; ok: boolean } | null>(null);
	const exportImage = useExportImage();
	const copyTimer = useRef(0);
	const wholeMarkdown = messageMarkdown(message.content);
	const canCopyWhole = (message.role === "assistant" || message.role === "user") && wholeMarkdown.length > 0;
	const doWholeCopy = async (id: string) => {
		if (id === "host:msg-select-text") {
			setSelectTextMode("plain");
			setSelectTextOpen(true);
			return;
		}
		try {
			let ok = false;
			if (id === "host:msg-copy-text") ok = await copyTextToClipboard(messagePlainText(message.content));
			else if (id === "host:msg-copy-markdown") ok = await copyTextToClipboard(wholeMarkdown);
			else {
				openExportImage(message.id);
				return;
			}
			window.clearTimeout(copyTimer.current);
			setCopyState({ id, ok });
			copyTimer.current = window.setTimeout(() => setCopyState(null), 1600);
		} catch {
			window.clearTimeout(copyTimer.current);
			setCopyState({ id, ok: false });
			copyTimer.current = window.setTimeout(() => setCopyState(null), 1600);
		}
	};

	const ctxLabel = truncateText(messagePlainText(message.content), 40) || roleLabel(message.role, t);

	const [_ttsSpeaking, setTtsSpeaking] = useState(isSpeaking());
	useEffect(() => onSpeakingChange(setTtsSpeaking), []);
	const canSpeak =
		message.role === "assistant" &&
		messagePlainText(message.content).trim().length > 0 &&
		!streaming &&
		isTtsAvailable();
	const speakActive = canSpeak && speakingSourceId() === message.id;
	const toggleSpeak = () => {
		if (speakActive) {
			stopSpeaking();
			return;
		}
		speak(
			stripMarkdownForSpeech(messagePlainText(message.content), 5000),
			{ ...loadTtsSettings(), enabled: true },
			message.id,
		);
	};
	const [copyDropdownOpen, setCopyDropdownOpen] = useState(false);
	const [selectTextOpen, setSelectTextOpen] = useState(false);
	const [selectTextMode, setSelectTextMode] = useState<"plain" | "markdown">("plain");
	const [selectTextCopied, setSelectTextCopied] = useState(false);
	const copyGroupRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!selectTextOpen) return;
		// 切换为主文档流滚动，避开 Android Chrome 在 fixed 局部滚动容器内拖选丢失选区的问题
		document.documentElement.classList.add("msg-select-open");
		window.scrollTo(0, 0);
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setSelectTextOpen(false);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			document.documentElement.classList.remove("msg-select-open");
			window.scrollTo(0, 0);
		};
	}, [selectTextOpen]);

	const copyPanel = useFloatingPanel({
		open: copyDropdownOpen,
		anchor: copyGroupRef,
		onClose: () => setCopyDropdownOpen(false),
	});

	const speakNode = (key: string): ReactNode =>
		canSpeak ? (
			<MessageActionButton
				key={key}
				type="button"
				className={`msg-action${speakActive ? " msg-action-speaking" : ""}`}
				title={speakActive ? t("stopSpeakingMsg") : t("speakMsg")}
				aria-label={speakActive ? t("stopSpeakingMsg") : t("speakMsg")}
				onClick={toggleSpeak}
			>
				{speakActive ? <FiSquare /> : <FiVolume2 />}{" "}
				<span className="msg-action-label">{speakActive ? t("stopSpeakingMsg") : t("speakMsg")}</span>
			</MessageActionButton>
		) : null;

	const msgCtxFallback = (): UiSlotEntry[] =>
		BUILTIN_UI_ITEMS.filter((b) => b.slot === "contextmenu.message").map((b) => ({
			id: b.id,
			slot: b.slot,
			source: "host" as const,
			label: t(b.labelKey as Parameters<typeof t>[0]),
			labelKey: b.labelKey,
			icon: b.icon,
			kind: b.kind,
			group: b.group,
			order: b.order ?? 100,
			align: b.align ?? "start",
			hidden: b.hidden ?? false,
			userOverrides: [],
			arrangedBy: [],
		}));

	const onMsgContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
		// React portal（复制下拉、复制文本浮层等）会把事件冒泡回组件树，只处理消息卡片 DOM 内的右键
		if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
		const el = e.target;
		if (el instanceof Element && el.closest("a, input, textarea, [contenteditable='true']")) return;
		const sel = window.getSelection?.();
		if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;

		const rawEntries: UiSlotEntry[] =
			uiContextMessage && uiContextMessage.length > 0 ? uiContextMessage : msgCtxFallback();

		const entries = rawEntries.map((entry) => {
			if (entry.source !== "host") return readOnly ? { ...entry, hidden: true } : entry;
			switch (entry.id) {
				case "host:msg-ctx-copy-markdown":
				case "host:msg-ctx-copy-text":
					return canCopyWhole ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-copy-image":
					return canCopyWhole ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-copy-link": {
					// 优先以消息所属会话的真实 sessionId 为事实源，避免地址栏 hash 未同步或卡死时拼出跨会话错配链接
					const sid = sessionId !== undefined ? sessionId.trim() : parseSessionHash(window.location.hash)?.sessionId;
					return !readOnly && !streaming && Boolean(sid && message.id) ? entry : { ...entry, hidden: true };
				}
				case "host:msg-ctx-copy-id":
					return Boolean(message.id) ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-reask":
				case "host:msg-ctx-edit-reask":
					return canEdit ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-rollback":
					return canRollback ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-fork":
					return canFork ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-delete":
					return canDelete ? entry : { ...entry, hidden: true };
				case "host:msg-ctx-speak":
					if (!canSpeak) return { ...entry, hidden: true };
					return speakActive ? { ...entry, label: t("stopSpeakingMsg"), icon: "square" } : entry;
				default:
					return entry;
			}
		});

		if (contextMenuItems(entries).length === 0) return;

		e.preventDefault();
		openContextMenu({
			x: e.clientX,
			y: e.clientY,
			slot: "contextmenu.message",
			target: { id: message.id, kind: "message", label: ctxLabel },
			entries,
			onHostAction: (entry) => {
				switch (entry.id) {
					case "host:msg-ctx-copy-markdown":
						void doWholeCopy("host:msg-copy-markdown");
						return undefined;
					case "host:msg-ctx-copy-text":
						void doWholeCopy("host:msg-copy-text");
						return undefined;
					case "host:msg-ctx-copy-image":
						void doWholeCopy("host:msg-copy-image");
						return undefined;
					case "host:msg-ctx-copy-link": {
						const sid = sessionId !== undefined ? sessionId.trim() : parseSessionHash(window.location.hash)?.sessionId;
						if (sid && message.id) {
							const url = buildSessionDeepLink(window.location.href, {
								sessionId: sid,
								messageId: message.id,
							});
							void copyTextToClipboard(url);
						}
						return undefined;
					}
					case "host:msg-ctx-copy-id":
						if (message.id) {
							void copyTextToClipboard(message.id);
						}
						return undefined;
					case "host:msg-ctx-reask":
						directReask();
						return undefined;
					case "host:msg-ctx-edit-reask":
						startEdit();
						return undefined;
					case "host:msg-ctx-fork":
						void forkFromHere();
						return undefined;
					case "host:msg-ctx-rollback":
						rollbackEdit();
						return undefined;
					case "host:msg-ctx-delete":
						deleteMessage();
						return undefined;
					case "host:msg-ctx-speak":
						toggleSpeak();
						return undefined;
					default:
						onUiAction?.(entry);
						return undefined;
				}
			},
		});
	};

	const renderCopyDropdown = (key: string, availableEntries?: UiSlotEntry[]): ReactNode => {
		if (!canCopyWhole) return null;
		const defs = [
			{ id: "host:msg-copy-markdown", label: t("copyMarkdown"), icon: <FiCode /> },
			{ id: "host:msg-copy-text", label: t("copyText"), icon: <FiFileText /> },
			{ id: "host:msg-copy-image", label: t("copyImage"), icon: <FiImage /> },
			{ id: "host:msg-select-text", label: t("selectText"), icon: <FiAlignLeft /> },
		] as const;
		const activeItems = defs.filter((d) => {
			if (!availableEntries) return true;
			const entry = availableEntries.find((e) => e.id === d.id);
			return !entry || entry.hidden !== true;
		});
		if (activeItems.length === 0) return null;

		const active = copyState !== null;
		const ok = copyState?.ok;
		const isFailed = active && !ok;

		return (
			<div key={key} ref={copyGroupRef} className={`msg-copy-group${copyDropdownOpen ? " has-open-dropdown" : ""}`}>
				<MessageActionButton
					type="button"
					className={`msg-action msg-copy-main-btn${ok ? " msg-copy-success" : ""}`}
					title={ok ? t("copied") : isFailed ? t("copyFailed") : t("copyMarkdown")}
					aria-label={t("copyMarkdown")}
					onClick={() => void doWholeCopy("host:msg-copy-markdown")}
				>
					{ok ? <FiCheckCircle /> : <FiCopy />}
					<span className="msg-action-label">{ok ? t("copied") : t("copy")}</span>
				</MessageActionButton>
				<MessageActionButton
					type="button"
					className={`msg-action msg-copy-caret-btn${copyDropdownOpen ? " active" : ""}`}
					title={t("moreCopyOptions")}
					aria-label={t("moreCopyOptions")}
					aria-expanded={copyDropdownOpen}
					onClick={(e) => {
						e.stopPropagation();
						setCopyDropdownOpen((prev) => !prev);
					}}
				>
					<FiChevronDown className={`msg-copy-caret-icon${copyDropdownOpen ? " open" : ""}`} />
				</MessageActionButton>
				{copyDropdownOpen &&
					createPortal(
						<div ref={copyPanel.panelRef} style={copyPanel.style} className="msg-copy-dropdown" role="menu">
							{activeItems.map((item) => (
								<MessageActionButton
									key={item.id}
									type="button"
									className="msg-copy-menu-item"
									title={item.label}
									role="menuitem"
									onClick={() => {
										setCopyDropdownOpen(false);
										void doWholeCopy(item.id);
									}}
								>
									{item.icon}
									<span>{item.label}</span>
								</MessageActionButton>
							))}
						</div>,
						document.body,
					)}
				{selectTextOpen &&
					createPortal(
						<div
							className="msg-select-overlay"
							role="dialog"
							aria-modal="true"
							aria-label={t("selectText")}
							// 复制浮层虽挂在 body，但 portal 事件仍会沿 React 树冒泡到 .messages 的滚动手势；
							// 不阻断会把长按拖选误判成聊天列表滚动，导致选区中断。
							onTouchStart={(e) => e.stopPropagation()}
							onTouchMove={(e) => e.stopPropagation()}
							onTouchEnd={(e) => e.stopPropagation()}
							onTouchCancel={(e) => e.stopPropagation()}
							onPointerDown={(e) => e.stopPropagation()}
							onWheel={(e) => e.stopPropagation()}
							onContextMenu={(e) => e.stopPropagation()}
						>
							<div className="msg-select-header">
								<div className="msg-select-tabs" role="tablist">
									<button
										type="button"
										role="tab"
										aria-selected={selectTextMode === "plain"}
										className={`msg-select-tab${selectTextMode === "plain" ? " active" : ""}`}
										onClick={() => setSelectTextMode("plain")}
									>
										{t("selectTextPlain")}
									</button>
									<button
										type="button"
										role="tab"
										aria-selected={selectTextMode === "markdown"}
										className={`msg-select-tab${selectTextMode === "markdown" ? " active" : ""}`}
										onClick={() => setSelectTextMode("markdown")}
									>
										{t("selectTextMarkdown")}
									</button>
								</div>
								<div className="msg-select-actions">
									<button
										type="button"
										className="msg-select-btn"
										onClick={() => {
											const content =
												selectTextMode === "plain" ? messagePlainText(message.content).trim() : wholeMarkdown.trim();
											void copyTextToClipboard(content).then((copied) => {
												if (!copied) return;
												setSelectTextCopied(true);
												window.setTimeout(() => setSelectTextCopied(false), 1500);
											});
										}}
									>
										{selectTextCopied ? <FiCheckCircle /> : <FiCopy />}
										<span>{selectTextCopied ? t("copied") : t("selectTextCopyAll")}</span>
									</button>
									<button
										type="button"
										className="msg-select-close"
										aria-label={t("close")}
										title={t("close")}
										onClick={() => setSelectTextOpen(false)}
									>
										<FiX />
									</button>
								</div>
							</div>
							<div className="msg-select-body">
								{selectTextMode === "markdown" ? (
									<div className="msg-select-content msg-select-content-md">
										<Markdown text={wholeMarkdown.trim()} />
									</div>
								) : (
									<div className="msg-select-content">{messagePlainText(message.content).trim()}</div>
								)}
							</div>
						</div>,
						document.body,
					)}
			</div>
		);
	};

	const renderActionsChildren = (): ReactNode[] | null => {
		if (!uiMessageActions) {
			const fallbackCopy = renderCopyDropdown("fb-copy");
			const speakFallback = speakNode("fb-speak");
			if (!canEdit && !fallbackCopy && !speakFallback) return null;
			const children: ReactNode[] = [];
			if (canEdit) {
				children.push(
					<Fragment key="fb-reask">
						<MessageActionButton
							type="button"
							className="msg-action"
							title={t("reaskDirectlyTip")}
							aria-label={t("reaskDirectly")}
							onClick={directReask}
						>
							<FiRefreshCw /> <span className="msg-action-label">{t("reaskDirectly")}</span>
						</MessageActionButton>
						<MessageActionButton
							type="button"
							className="msg-action"
							title={t("editReaskTip")}
							aria-label={t("editReask")}
							onClick={startEdit}
						>
							<FiEdit3 /> <span className="msg-action-label">{t("editReask")}</span>
						</MessageActionButton>
					</Fragment>,
				);
			}
			if (fallbackCopy) children.push(fallbackCopy);
			if (speakFallback) children.push(speakFallback);
			return children;
		}
		const nodes: ReactNode[] = [];
		let copyDropdownRendered = false;
		uiMessageActions.forEach((entry, i) => {
			if (!entry || entry.hidden === true) return;
			if (entry.id === "host:msg-copy") return;
			const key = `${entry.id}#${i}`;
			const label = entry.label || entry.id;
			if (
				entry.id === "host:msg-copy-text" ||
				entry.id === "host:msg-copy-markdown" ||
				entry.id === "host:msg-copy-image"
			) {
				if (!copyDropdownRendered) {
					copyDropdownRendered = true;
					const node = renderCopyDropdown("copy-dropdown", uiMessageActions);
					if (node) nodes.push(node);
				}
				return;
			}
			if (entry.id === "host:msg-speak") {
				const node = speakNode(key);
				if (node) nodes.push(node);
				return;
			}
			if (entry.id === "host:msg-delete") {
				if (!canDelete) return;
				nodes.push(
					<MessageActionButton
						key={key}
						type="button"
						className="msg-action"
						title={label}
						aria-label={label}
						onClick={deleteMessage}
					>
						{slotIcon(entry.icon)} <span className="msg-action-label">{label}</span>
					</MessageActionButton>,
				);
				return;
			}
			if (entry.id === "host:msg-reask") {
				if (!canEdit) return;
				nodes.push(
					<MessageActionButton
						key={key}
						type="button"
						className="msg-action"
						title={t("reaskDirectlyTip")}
						aria-label={label}
						onClick={directReask}
					>
						{slotIcon(entry.icon)} <span className="msg-action-label">{label}</span>
					</MessageActionButton>,
				);
				return;
			}
			if (entry.id === "host:msg-edit-reask") {
				if (!canEdit) return;
				nodes.push(
					<MessageActionButton
						key={key}
						type="button"
						className="msg-action"
						title={t("editReaskTip")}
						onClick={startEdit}
					>
						{slotIcon(entry.icon)} <span className="msg-action-label">{label}</span>
					</MessageActionButton>,
				);
				return;
			}
			if (entry.id === "host:msg-fork") {
				if (!canFork) return;
				nodes.push(
					<MessageActionButton
						key={key}
						type="button"
						className="msg-action"
						title={t("forkSessionTip")}
						aria-label={label}
						onClick={() => void forkFromHere()}
					>
						{slotIcon(entry.icon)} <span className="msg-action-label">{label}</span>
					</MessageActionButton>,
				);
				return;
			}
			if (entry.id === "host:msg-rollback") {
				if (!canRollback) return;
				nodes.push(
					<MessageActionButton
						key={key}
						type="button"
						className="msg-action"
						title={t("rollbackSessionTip")}
						aria-label={label}
						onClick={() => {
							rollbackEdit();
						}}
					>
						{slotIcon(entry.icon)} <span className="msg-action-label">{label}</span>
					</MessageActionButton>,
				);
				return;
			}
			if (readOnly) return;
			if (entry.kind === "divider") {
				nodes.push(<span key={key} className="msg-action-divider" aria-hidden="true" />);
				return;
			}
			if (entry.kind === "badge") {
				nodes.push(
					<span key={key} className="msg-action-badge" title={label}>
						{entry.badge ?? label}
					</span>,
				);
				return;
			}
			if (entry.kind === "select" && entry.options?.length) {
				nodes.push(
					<select
						key={key}
						className="msg-action msg-action-select"
						title={label}
						aria-label={label}
						value={
							entry.options.some((o) => o.value === entry.value) ? (entry.value as string) : entry.options[0]!.value
						}
						onChange={(e) => onUiAction?.(entry, e.target.value)}
					>
						{entry.options.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>,
				);
				return;
			}
			nodes.push(
				<MessageActionButton
					key={key}
					type="button"
					className="msg-action"
					title={label}
					aria-label={label}
					onClick={() => onUiAction?.(entry)}
				>
					{slotIcon(entry.icon)} <span className="msg-action-label">{label}</span>
					{entry.badge ? <span className="msg-action-count">{entry.badge}</span> : null}
				</MessageActionButton>,
			);
		});
		if (nodes.length === 0) return null;
		return nodes;
	};

	const renderMessageActions = () => {
		const children = renderActionsChildren();
		// 每条 assistant 消息在操作栏左侧展示结束时间：末尾消息优先用 turnTiming.finishedAt，其余用创建时间+耗时兜底
		let footerTimestamp: number | null = null;
		if (message.role === "assistant") {
			const baseTs = typeof message.timestamp === "number" && message.timestamp > 0 ? message.timestamp : null;
			if (
				isLast &&
				typeof turnFinishedAt === "number" &&
				Number.isFinite(turnFinishedAt) &&
				turnFinishedAt > 0 &&
				(baseTs === null || turnFinishedAt >= baseTs)
			) {
				footerTimestamp = turnFinishedAt;
			} else if (baseTs !== null) {
				const dur =
					typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs > 0
						? message.durationMs
						: 0;
				footerTimestamp = baseTs + dur;
			}
		}
		if (!children && footerTimestamp === null) return null;
		return (
			<div className={`msg-actions${copyDropdownOpen ? " has-open-dropdown" : ""}`}>
				{footerTimestamp !== null && (
					<span className="msg-actions-time">
						<MessageTime timestamp={footerTimestamp} />
					</span>
				)}
				{children}
			</div>
		);
	};

	const isGoalReview =
		message.role === "custom" && (message.customType === "goal-review" || message.customType === "goal-wizard");
	const isGoalWizard = message.role === "custom" && message.customType === "goal-wizard";
	const isCustomWidget =
		message.role === "custom" &&
		!!message.customType &&
		message.customType !== "file" &&
		!isGoalReview &&
		hasMessageWidget(message.customType);
	const widgetPayload = isCustomWidget
		? JSON.stringify({ customType: message.customType, details: message.details ?? {} })
		: "";

	const exportSelected = exportImage.open && exportImage.selectedIds.includes(message.id);
	const showExportCheck = exportImage.open && canCopyWhole;
	const exportForceThinking = exportSelected && exportImage.includeThinking;
	const exportForceTools = exportSelected && exportImage.includeTools;

	const showMessageActions = !editing && (message.role === "user" || canCopyWhole);
	const shownModel = message.model || (streaming && message.role === "assistant" ? fallbackModel : null);

	const anchorIndex = useMemo(() => {
		if (message.role !== "assistant") return -1;
		for (let i = message.content.length - 1; i >= 0; i--) if (asText(message.content[i])) return i;
		return -1;
	}, [message.role, message.content]);

	const collabMeta = useMemo(() => {
		if (message.role !== "user") return null;
		for (const b of message.content) {
			const t = asText(b);
			if (t) {
				const parsed = parseCollabMessage(t.text);
				if (parsed) return parsed;
			}
		}
		return null;
	}, [message.role, message.content]);

	return (
		<div
			ref={cardRef}
			className={`msg msg-${message.role}${streaming ? " msg-streaming" : ""}${collabMeta ? (collabMeta.isNotice ? " msg-collab-notice" : " msg-collaboration") : ""}${isGoalReview ? " msg-goal-review" : ""}${
				exportSelected ? " msg-export-selected" : ""
			}${readOnly ? " msg-readonly" : ""}${messageLabel && message.id.startsWith("group-") ? " msg-group" : ""}`}
			data-role={message.role}
			data-msg-id={message.id}
			onContextMenu={onMsgContextMenu}
		>
			{showExportCheck && (
				<input
					type="checkbox"
					className="msg-export-check"
					checked={exportSelected}
					title={t("copyImage")}
					aria-label={t("copyImage")}
					onClick={(e) => e.stopPropagation()}
					onChange={() => toggleExportImageSelect(message.id)}
				/>
			)}
			<div className="msg-meta">
				{onCollapse && (
					<button
						type="button"
						className="msg-collapse-btn"
						title={t("collapseMsg")}
						onClick={() => onCollapse(message.id)}
					>
						<FiChevronUp /> {t("collapseMsg")}
					</button>
				)}
				<span className="msg-role">
					{message.role === "custom"
						? isGoalWizard
							? t("goalWizardCard")
							: isGoalReview
								? t("goalBarTitle")
								: message.customType === "file"
									? t("attachment")
									: message.customType === "background-job-done"
										? t("bgTaskJobKind")
										: message.customType === "agy-usage"
											? t("modelQuota")
											: `${t("plugin")} · ${message.customType ?? t("unknown")}`
						: collabMeta
							? collabMeta.isNotice
								? `${t("subagentBadge")} · ${t("subagentCompletionNotice")}`
								: `${t("subagentBadge")} · ${collabMeta.sourceTitle || collabMeta.sourceRole || t("subagentBadge")}`
							: roleLabel(message.role, t)}
				</span>
				{messageLabel && (
					<span className="msg-sender" data-initial={Array.from(messageLabel)[0]}>
						{messageLabel}
					</span>
				)}
				{shownModel && <MessageModel model={shownModel} />}
				{message.timestamp && <MessageTime timestamp={message.timestamp} />}
				{qnIndex !== undefined && onJump && (
					<button
						type="button"
						className={`qn-tag ${qnActive ? "active" : ""}`}
						title={`${qnIndex + 1}. ${questionText}`}
						aria-label={`${qnIndex + 1}. ${questionText}`}
						onClick={() => onJump(message.id)}
					>
						<span className="qn-tag-bar" />
						<span className="qn-tag-idx">{qnIndex + 1}</span>
					</button>
				)}
			</div>
			<div className="msg-body">
				{editing ? (
					<div
						className={`msg-editor${editDragOver ? " drag-over" : ""}`}
						onDragOver={(e) => {
							e.preventDefault();
							e.stopPropagation();
							setEditDragOver(true);
						}}
						onDragLeave={(e) => {
							if (!e.currentTarget.contains(e.relatedTarget as Node)) setEditDragOver(false);
						}}
						onDrop={(e) => {
							e.preventDefault();
							e.stopPropagation();
							setEditDragOver(false);
							void addEditDropFiles(Array.from(e.dataTransfer?.files ?? []));
						}}
					>
						{editAttachments.length > 0 && (
							<div className="msg-editor-images">
								{editAttachments.map((att, i) => {
									if (att.mode === "quote" && att.quote)
										return (
											<TextQuoteCard
												key={`quote-${i}`}
												quote={att.quote}
												onRemove={() => setEditAttachments((prev) => prev.filter((_, j) => j !== i))}
											/>
										);
									const kind = editAttKind(att);
									const imageUrl = (att as EditPromptAttachment).imageUrl;
									const imageSrc = imageUrl
										? appResourceUrl(imageUrl)
										: `data:${att.mimeType ?? "image/png"};base64,${att.imageData}`;
									return (
										<span
											key={`${att.name ?? att.path ?? "att"}-${i}`}
											className={`msg-editor-img ${kind === "image" ? "" : "file-chip"}`}
											title={editAttLabel(att, t)}
										>
											{kind === "image" ? (
												<img
													crossOrigin={appResourceCrossOrigin(imageSrc)}
													src={imageSrc}
													alt={att.name}
													className="msg-editor-img-clickable"
													title={t("toolImageZoom")}
													onClick={() => openImageLightbox({ src: imageSrc, alt: att.name })}
												/>
											) : (
												<span className="msg-editor-file">
													<span className="msg-editor-file-icon">
														{kind === "path"
															? att.mode === "page"
																? "🌐"
																: att.mode === "reference"
																	? "🔗"
																	: "📎"
															: "📄"}
													</span>
													<span className="msg-editor-file-name">{att.name ?? att.path?.split("/").pop()}</span>
												</span>
											)}
											<button
												type="button"
												className="msg-editor-img-remove"
												title={t("removeAttachment")}
												onClick={() => setEditAttachments((prev) => prev.filter((_, j) => j !== i))}
											>
												<FiX />
											</button>
										</span>
									);
								})}
							</div>
						)}
						{editReads.length > 0 && (
							<div className="msg-editor-notice" role="status" aria-live="polite" aria-atomic="true">
								{editReads.map(({ id, name, percent }) => (
									<div key={id} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
										<progress
											max={100}
											value={percent ?? undefined}
											aria-label={
												percent === null ? t("uploadPreparing", { name }) : t("uploadReading", { name, percent })
											}
											style={{ width: 64, flexShrink: 0 }}
										/>
										<span style={{ overflowWrap: "anywhere", minWidth: 0 }}>
											{percent === null ? t("uploadPreparing", { name }) : t("uploadReading", { name, percent })}
										</span>
									</div>
								))}
							</div>
						)}
						{beforeCompaction && (
							<div className="msg-editor-notice" role="status">
								{t("editBeforeCompactionWarning")}
							</div>
						)}
						{editNotice && <div className="msg-editor-notice">{editNotice}</div>}
						<textarea
							className="msg-editor-input"
							value={draft}
							autoFocus
							placeholder={t("editPlaceholder")}
							rows={Math.max(2, Math.min(10, draft.split("\n").length + 1))}
							onChange={(e) => setDraft(e.target.value)}
							onPaste={(e) => {
								const images: File[] = [];
								for (const item of e.clipboardData?.items ?? []) {
									if (item.kind === "file" && isRasterImage(item.type)) {
										const f = item.getAsFile();
										if (f) images.push(f);
									}
								}
								if (images.length === 0) return;
								e.preventDefault();
								void addEditImageFiles(images);
							}}
							onKeyDown={(e) => {
								if (e.nativeEvent.isComposing || e.keyCode === 229) return;
								if (e.key === "Escape") {
									setEditing(false);
									return;
								}
								const action = resolveEnterAction({
									key: e.key,
									shiftKey: e.shiftKey,
									ctrlKey: e.ctrlKey,
									metaKey: e.metaKey,
									pref: effectiveSendKey,
								});
								if (action === "send") {
									e.preventDefault();
									submitEdit();
								}
							}}
						/>
						<div className="msg-editor-actions">
							<span className="msg-editor-hint">
								<FiImage />{" "}
								{t("editAttachmentHint", {
									key: effectiveSendKey === "enter" ? "Enter" : "⌘/Ctrl+Enter",
								})}
							</span>
							<button type="button" className="btn sm" onClick={() => setEditing(false)}>
								{t("cancel")}
							</button>
							<button
								type="button"
								className="btn primary sm"
								disabled={resending || (!draft.trim() && editAttachments.length === 0)}
								title={t("reaskFromHere")}
								onClick={submitEdit}
							>
								<FiEdit3 /> {t("reaskFromHere")}
							</button>
						</div>
					</div>
				) : (
					<>
						{isAbortedTurn(message) ? (
							<div className="msg-stopped" role="status">
								{t("turnStopped")}
							</div>
						) : (
							message.errorMessage && (
								<div className="msg-error">
									{message.errorInfo ? (
										<>
											<span className="msg-error-text">
												{t(MODEL_ERROR_KIND_KEYS[message.errorInfo.kind] ?? "modelError.unknown")}
												{typeof message.errorInfo.status === "number" ? ` · HTTP ${message.errorInfo.status}` : ""}
											</span>
											{message.errorInfo.summary && (
												<span className="msg-error-text" style={{ marginTop: 4 }}>
													{message.errorInfo.summary}
												</span>
											)}
											{message.errorInfo.retries && message.errorInfo.retries.attempt > 0 && (
												<span className="msg-error-text" style={{ marginTop: 4 }}>
													{t("modelError.retried", {
														attempt: message.errorInfo.retries.attempt,
														max: message.errorInfo.retries.maxAttempts || message.errorInfo.retries.attempt,
													})}
												</span>
											)}
											{message.errorMessage.trim() !== message.errorInfo.summary.trim() && (
												<details style={{ marginTop: 6, minWidth: 0 }}>
													<summary style={{ cursor: "pointer", minWidth: 0, overflowWrap: "anywhere" }}>
														{t("modelError.rawResponse")}
													</summary>
													<pre
														style={{
															margin: "6px 0 0",
															maxHeight: 260,
															overflow: "auto",
															whiteSpace: "pre-wrap",
															overflowWrap: "anywhere",
															wordBreak: "break-word",
															font: "inherit",
															minWidth: 0,
														}}
													>
														{message.errorMessage}
													</pre>
												</details>
											)}
										</>
									) : (
										<span className="msg-error-text">{message.errorMessage}</span>
									)}
									{isLast && !streaming && onRetry && (
										<button type="button" className="msg-retry-btn" title={t("retryLastTip")} onClick={onRetry}>
											<FiRefreshCw /> {t("retryNow")}
										</button>
									)}
								</div>
							)
						)}
						{messageQuotes.map((quote, i) => (
							<TextQuoteCard key={`quote-${i}`} quote={quote} forceOpen={searchActive} />
						))}
						{messageAttachments.length > 0 && (
							<div className="msg-queued-atts-bar">
								{messageAttachments.map((att, i) => {
									let previewImgSrc: string | undefined;
									if (att.url) {
										previewImgSrc = att.url.startsWith("/") ? appResourceUrl(att.url) : att.url;
									} else if (att.type === "image" || att.type === "vision-bridge") {
										const exactMatch = questionAttachments?.find((qa) => qa.name === att.name) as
											EditPromptAttachment | undefined;
										const imageQas = questionAttachments?.filter(
											(qa) => qa.imageData || (qa as EditPromptAttachment).imageUrl,
										) as EditPromptAttachment[] | undefined;
										const match = exactMatch ?? imageQas?.[i] ?? imageQas?.[0];
										if (match?.imageUrl) previewImgSrc = appResourceUrl(match.imageUrl);
										else if (match?.imageData)
											previewImgSrc = `data:${match.mimeType ?? "image/png"};base64,${match.imageData}`;
										else {
											const imgB = message.content.find((b) => b.type === "image") as { dataUrl?: string } | undefined;
											if (imgB?.dataUrl)
												previewImgSrc = imgB.dataUrl.startsWith("/") ? appResourceUrl(imgB.dataUrl) : imgB.dataUrl;
										}
									}
									const hasPath = Boolean(
										att.path && att.type !== "page" && att.type !== "conversation" && att.type !== "canvas",
									);
									const canPreview = Boolean(previewImgSrc || hasPath);
									const handleChipClick = () => {
										if (previewImgSrc) {
											openImageLightbox({ src: previewImgSrc, alt: att.name });
										} else if (hasPath && att.path) {
											openFilePreview({ path: att.path, name: att.name });
										}
									};
									return (
										<span
											key={`qatt-${i}`}
											className={`queued-att-chip${canPreview ? " previewable" : ""}`}
											title={
												canPreview
													? `${att.name} (${previewImgSrc ? t("toolImageZoom") : t("fileOpenPreview")})`
													: att.name
											}
											onClick={canPreview ? handleChipClick : undefined}
											role={canPreview ? "button" : undefined}
											tabIndex={canPreview ? 0 : undefined}
											onKeyDown={
												canPreview
													? (e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																handleChipClick();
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
							</div>
						)}
						{fileQuote ? (
							<TextQuoteCard quote={fileQuote} forceOpen={searchActive} />
						) : isBgJobDone && bgJobDetails?.jobId ? (
							<BackgroundJobCard details={bgJobDetails} />
						) : isFileAttachment ? (
							<AttachmentCard message={message} forceOpen={searchActive} />
						) : message.role === "custom" &&
						  message.customType === "agy-usage" &&
						  Array.isArray((message.details as { usage?: { groups?: unknown[] } } | undefined)?.usage?.groups) ? (
							<AgyUsageCard message={message} />
						) : skillBlock ? (
							<>
								<SkillCard block={skillBlock} forceOpen={searchActive} />
								{skillBlock.userMessage && (
									<div className="msg-text">
										<Markdown text={skillBlock.userMessage} hardBreaks />
									</div>
								)}
								{message.content.map((block, i) =>
									block.type === "text" ? null : (
										<Block
											key={i}
											block={block}
											toolResults={toolResults}
											liveOutputs={liveOutputs}
											toolStatuses={toolStatuses}
											streaming={streaming}
											isLast={isLast}
											isTrailingBlock={i === message.content.length - 1}
											onKillBash={onKillBash}
											toolsWrap={toolsWrap}
											streamFoldTools={streamFoldTools}
											toolImages={toolImages}
											thinkingWrap={thinkingWrap}
											translateEnabled={translateEnabled}
											thinkingTranslateModel={thinkingTranslateModel}
											thinkingTranslatePrompt={thinkingTranslatePrompt}
											thinkingTranslateTarget={thinkingTranslateTarget}
											thinkingTranslateStyle={thinkingTranslateStyle}
											thinkingTranslateThinking={thinkingTranslateThinking}
											fallbackModel={fallbackModel}
											searchActive={searchActive}
											forceThinking={exportForceThinking}
											forceTools={exportForceTools}
											role={message.role}
											showCopy={copyAllowed}
											uiContextToolCall={uiContextToolCall}
											uiToolCardFooter={uiToolCardFooter}
											onUiAction={onUiAction}
											parentTimestamp={message.timestamp}
											parentDurationMs={message.durationMs}
											parentId={message.id}
											blockIndex={i}
										/>
									),
								)}
							</>
						) : isCustomWidget ? (
							<PluginWidgetBlock type={message.customType ?? ""} code={widgetPayload}>
								{message.content.map((block, i) => (
									<Block
										key={i}
										block={block}
										toolResults={toolResults}
										liveOutputs={liveOutputs}
										toolStatuses={toolStatuses}
										streaming={streaming}
										isLast={isLast}
										isTrailingBlock={i === message.content.length - 1}
										onKillBash={onKillBash}
										toolsWrap={toolsWrap}
										streamFoldTools={streamFoldTools}
										toolImages={toolImages}
										thinkingWrap={thinkingWrap}
										translateEnabled={translateEnabled}
										thinkingTranslateModel={thinkingTranslateModel}
										thinkingTranslatePrompt={thinkingTranslatePrompt}
										thinkingTranslateTarget={thinkingTranslateTarget}
										thinkingTranslateStyle={thinkingTranslateStyle}
										thinkingTranslateThinking={thinkingTranslateThinking}
										fallbackModel={fallbackModel}
										searchActive={searchActive}
										forceThinking={exportForceThinking}
										forceTools={exportForceTools}
										role={message.role}
										showCopy={copyAllowed}
										uiContextToolCall={uiContextToolCall}
										uiToolCardFooter={uiToolCardFooter}
										onUiAction={onUiAction}
										parentTimestamp={message.timestamp}
										parentDurationMs={message.durationMs}
										parentId={message.id}
										blockIndex={i}
									/>
								))}
							</PluginWidgetBlock>
						) : (
							message.content.map((block, i) => (
								<Fragment key={i}>
									<Block
										block={block}
										toolResults={toolResults}
										liveOutputs={liveOutputs}
										toolStatuses={toolStatuses}
										streaming={streaming}
										isLast={isLast}
										isTrailingBlock={i === message.content.length - 1}
										onKillBash={onKillBash}
										toolsWrap={toolsWrap}
										streamFoldTools={streamFoldTools}
										toolImages={toolImages}
										thinkingWrap={thinkingWrap}
										translateEnabled={translateEnabled}
										thinkingTranslateModel={thinkingTranslateModel}
										thinkingTranslatePrompt={thinkingTranslatePrompt}
										thinkingTranslateTarget={thinkingTranslateTarget}
										thinkingTranslateStyle={thinkingTranslateStyle}
										thinkingTranslateThinking={thinkingTranslateThinking}
										fallbackModel={fallbackModel}
										searchActive={searchActive}
										forceThinking={exportForceThinking}
										forceTools={exportForceTools}
										role={message.role}
										showCopy={copyAllowed}
										uiContextToolCall={uiContextToolCall}
										uiToolCardFooter={uiToolCardFooter}
										onUiAction={onUiAction}
										parentTimestamp={message.timestamp}
										parentDurationMs={message.durationMs}
										parentId={message.id}
										blockIndex={i}
									/>
									{i === anchorIndex && showMessageActions && renderMessageActions()}
								</Fragment>
							))
						)}
						{isEmptyStreaming && (
							<div
								className="thinking-wait minimal"
								title={t("thinkingWait")}
								aria-label={t("thinkingWait")}
								role="status"
							>
								<span className="dot" />
							</div>
						)}
					</>
				)}
			</div>
			{showMessageActions && anchorIndex < 0 && renderMessageActions()}
		</div>
	);
});

export function roleLabel(role: string, t: Translate): string {
	switch (role) {
		case "user":
			return t("role.user");
		case "assistant":
			return t("role.assistant");
		case "toolResult":
			return t("role.tool");
		case "bashExecution":
			return t("role.bash");
		case "branchSummary":
			return t("role.branch");
		case "compactionSummary":
			return t("role.compaction");
		default:
			return role;
	}
}

// —— 内容块与辅助卡片已拆分到子模块；以下 re-export 保持 Message.tsx 原有导出签名不变 ——
export {
	syncKnownInlineMarkers,
	stripInlineMarkers,
	asText,
	asThinking,
	asToolCall,
	asImage,
	asBash,
	parseCollabMessage,
	formatTime,
	MessageTime,
	MessageModel,
} from "./MessageContentBlock";
export type { CollabMeta } from "./MessageContentBlock";

/** 压缩历史流单条消息渲染入口：注入给子模块，避免子模块反向引用入口组件 */
const renderCompactedHistoryMessage: CompactedHistoryMessageRenderer = (
	message,
	toolResults,
	liveOutputs,
	toolStatuses,
) => (
	<Message
		message={message}
		toolResults={toolResults}
		liveOutputs={liveOutputs}
		toolStatuses={toolStatuses}
		streaming={false}
		isLast={false}
		readOnly={true}
	/>
);
