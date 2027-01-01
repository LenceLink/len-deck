import { useEffect, useRef } from "react";
import { appUrl } from "../base-url";
import { useT } from "../i18n";
import { getLiveMessagesSnapshot, subscribeLiveMessages } from "../messages-store";
import { currentPresence, notify, shouldSuppressNotify } from "../notify";
import { playSound, type SoundSettings } from "../sounds";
import {
	speak,
	startStreamSpeech,
	stopSpeaking,
	StreamSentenceExtractor,
	type StreamSpeechQueue,
	type TtsSettings,
} from "../tts";
import type { UiTextBlock } from "../types";
import type { ChatState, Notice } from "../chat/chat-types";

export interface UseChatSideEffectsOptions {
	isStreaming: boolean | undefined;
	conversationId: string | undefined;
	activeSessionId: string | undefined;
	dialogId: number | null;
	questionId: string | null;
	remoteQuestion: { owner: string; id: string } | null | undefined;
	conversations: ChatState["conversations"];
	approval: { id: string; toolName?: string } | null | undefined;
	notices: Notice[];
	pushNotice: (level: Notice["level"], text: string) => void;
	sound: SoundSettings;
	tts: TtsSettings;
}

/**
 * 承接聊天消息流式 TTS 朗读、交互弹窗提示音/系统通知、以及 live_preview 自动打开等副作用，
 * 避免这些副作用监听逻辑堆积在 App 顶层组件中。
 */
export function useChatSideEffects({
	isStreaming,
	conversationId,
	activeSessionId,
	dialogId,
	questionId,
	remoteQuestion,
	conversations,
	approval,
	notices,
	pushNotice,
	sound,
	tts,
}: UseChatSideEffectsOptions) {
	const t = useT();
	const notifiedDialogIds = useRef<Set<number>>(new Set());
	const notifiedQuestionIds = useRef<Set<string>>(new Set());
	const notifiedApprovalIds = useRef<Set<string>>(new Set());
	const lastErrorNotice = useRef(0);
	const streamSpeechQueueRef = useRef<StreamSpeechQueue | null>(null);
	const streamExtractorRef = useRef<StreamSentenceExtractor | null>(null);
	const streamConvIdRef = useRef<string | null>(null);
	const streamLastScanTimeRef = useRef(0);
	const openedPreviewIds = useRef<Set<string>>(new Set());

	const ttsRef = useRef(tts);
	ttsRef.current = tts;
	const canStreamTts = Boolean(tts.enabled && tts.readReplies && tts.streamReplies);

	useEffect(() => {
		const flushAndClose = (flushTail: boolean) => {
			if (!streamSpeechQueueRef.current) return;
			if (flushTail) {
				const snap = getLiveMessagesSnapshot();
				// 仅当全局快照仍属于当前朗读队列对应的会话时才 flush 尾部文本，防止切会话串话
				if (streamConvIdRef.current && snap.conversationId === streamConvIdRef.current) {
					const msgs = snap.messages;
					const lastMsg = snap.streamingMessage ?? (msgs.length > 0 ? msgs[msgs.length - 1] : null);
					if (lastMsg && lastMsg.role === "assistant" && streamExtractorRef.current) {
						const text = (lastMsg.content ?? [])
							.filter((b): b is UiTextBlock => b.type === "text")
							.map((b) => b.text ?? "")
							.join("\n");
						streamExtractorRef.current.flush(text);
					}
				}
			}
			streamSpeechQueueRef.current.finish();
			if (!flushTail) stopSpeaking();
			streamSpeechQueueRef.current = null;
			streamExtractorRef.current = null;
			streamConvIdRef.current = null;
			streamLastScanTimeRef.current = 0;
		};

		// 切会话时立即停止旧会话的流式朗读与排队语音，避免跨会话串话
		if (streamConvIdRef.current && streamConvIdRef.current !== conversationId) {
			flushAndClose(false);
		}

		if (!canStreamTts) {
			flushAndClose(false);
			return;
		}
		if (!isStreaming) {
			flushAndClose(true);
			return;
		}

		const processStreamTts = () => {
			const snap = getLiveMessagesSnapshot();
			if (snap.conversationId !== conversationId) return;
			const lastMsg =
				snap.streamingMessage ?? (snap.messages.length > 0 ? snap.messages[snap.messages.length - 1] : null);
			if (!lastMsg || lastMsg.role !== "assistant") return;

			const now = Date.now();
			if (now - streamLastScanTimeRef.current < 150) {
				return;
			}
			streamLastScanTimeRef.current = now;

			if (!streamSpeechQueueRef.current) {
				const queue = startStreamSpeech(ttsRef.current, conversationId);
				streamSpeechQueueRef.current = queue;
				streamConvIdRef.current = conversationId;
				streamExtractorRef.current = new StreamSentenceExtractor((cleanSentence) => {
					queue.push(cleanSentence);
				});
			}

			const rawText = (lastMsg.content ?? [])
				.filter((b): b is UiTextBlock => b.type === "text")
				.map((b) => b.text ?? "")
				.join("\n");

			streamExtractorRef.current?.feed(rawText);
		};

		processStreamTts();
		const unsubscribe = subscribeLiveMessages(processStreamTts);
		return () => {
			unsubscribe();
			const latest = ttsRef.current;
			const snap = getLiveMessagesSnapshot();
			const sameConv = Boolean(streamConvIdRef.current && snap.conversationId === streamConvIdRef.current);
			// 仅当仍在同一会话且 TTS 流式开关保持开启时才 flush 尾句，切会话或关闭开关时立即停止朗读
			flushAndClose(Boolean(sameConv && latest.enabled && latest.readReplies && latest.streamReplies));
		};
	}, [isStreaming, conversationId, canStreamTts]);

	useEffect(() => {
		if (dialogId !== null && !notifiedDialogIds.current.has(dialogId)) {
			notifiedDialogIds.current.add(dialogId);
			if (notifiedDialogIds.current.size > 64) {
				const oldest = notifiedDialogIds.current.values().next().value;
				if (oldest !== undefined) notifiedDialogIds.current.delete(oldest);
			}
			playSound("question", sound);
			void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"), "question");
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceQuestion"), tts);
		}
	}, [dialogId, sound, tts, t]);

	useEffect(() => {
		const rid = remoteQuestion ? `${remoteQuestion.owner}:${remoteQuestion.id}` : null;
		const notificationSessions = new Set<string | undefined>();

		if (questionId !== null && !notifiedQuestionIds.current.has(questionId)) {
			notifiedQuestionIds.current.add(questionId);
			notificationSessions.add(activeSessionId);
		}
		if (rid !== null && !notifiedQuestionIds.current.has(rid)) {
			notifiedQuestionIds.current.add(rid);
			notificationSessions.add(undefined);
		}

		for (const c of conversations) {
			if (!c.hasQuestion) continue;
			const qKey = c.questionId ? `q:${c.questionId}` : `conv-q:${c.id}`;
			if (!notifiedQuestionIds.current.has(qKey)) {
				notifiedQuestionIds.current.add(qKey);
				if (c.questionId) notifiedQuestionIds.current.add(c.questionId);
				if (questionId !== c.questionId) {
					notificationSessions.add(c.sessionId);
				}
			}
		}

		if (notifiedQuestionIds.current.size > 64) {
			const oldest = notifiedQuestionIds.current.values().next().value;
			if (oldest !== undefined) notifiedQuestionIds.current.delete(oldest);
		}

		if (notificationSessions.size > 0) {
			playSound("question", sound);
			for (const sessionId of notificationSessions) {
				void notify(t("notifyQuestionTitle"), t("notifyQuestionBody"), "question", sessionId);
			}
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceQuestion"), tts);
		}
	}, [questionId, remoteQuestion, conversations, activeSessionId, sound, tts, t]);

	useEffect(() => {
		const id = approval?.id ?? null;
		if (id !== null && !notifiedApprovalIds.current.has(id)) {
			notifiedApprovalIds.current.add(id);
			if (notifiedApprovalIds.current.size > 64) {
				const oldest = notifiedApprovalIds.current.values().next().value;
				if (oldest !== undefined) notifiedApprovalIds.current.delete(oldest);
			}
			playSound("approval", sound);
			const tool = typeof approval?.toolName === "string" ? approval.toolName : "";
			void notify(
				t("notifyApprovalTitle"),
				tool ? t("notifyApprovalBodyTool", { tool }) : t("notifyApprovalBody"),
				"approval",
			);
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceApproval"), tts);
		}
	}, [approval, sound, tts, t]);

	useEffect(() => {
		const err = [...notices].reverse().find((n) => n.level === "error");
		if (err && err.id !== lastErrorNotice.current) {
			lastErrorNotice.current = err.id;
			playSound("error", sound);
			void notify(t("notifyErrorTitle"), t("notifyErrorBody"), "error");
			if (tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceError"), tts);
		}
	}, [notices, sound, tts, t]);

	useEffect(() => {
		const scanPreviews = () => {
			const snap = getLiveMessagesSnapshot();
			if (snap.conversationId !== conversationId) return;
			const msgs = snap.messages;
			for (const m of msgs) {
				const previewKey = `${conversationId}:${m.id}`;
				if (m.toolName !== "live_preview" || openedPreviewIds.current.has(previewKey)) continue;
				openedPreviewIds.current.add(previewKey);
				if (openedPreviewIds.current.size > 256) {
					const oldest = openedPreviewIds.current.values().next().value;
					if (oldest !== undefined) openedPreviewIds.current.delete(oldest);
				}
				let url = "";
				for (const b of m.content ?? []) {
					if ((b as { type?: string }).type !== "text") continue;
					const hit = /🔗 已自动在浏览器打开\]\((\/(?!\/)[^)\s]+)\)/.exec((b as { text?: string }).text ?? "");
					if (hit?.[1]) {
						url = hit[1];
						break;
					}
				}
				if (!url) continue;
				let opened: Window | null = null;
				try {
					const finalUrl = new URL(appUrl(url), window.location.href);
					if (finalUrl.origin === window.location.origin && document.hasFocus()) {
						opened = window.open(finalUrl.href, "_blank", "noopener");
					}
				} catch {
					opened = null;
				}
				if (!opened) pushNotice("info", url);
			}
		};
		scanPreviews();
		return subscribeLiveMessages(scanPreviews);
	}, [conversationId, pushNotice]);
}
