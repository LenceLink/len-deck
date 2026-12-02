import { type MutableRefObject, useEffect, useRef } from "react";
import { appUrl } from "../base-url";
import { useT } from "../i18n";
import { currentPresence, notify, shouldSuppressNotify } from "../notify";
import { playSound, type SoundSettings } from "../sounds";
import {
	speak,
	startStreamSpeech,
	StreamSentenceExtractor,
	type StreamSpeechQueue,
	type TtsSettings,
} from "../tts";
import type { UiMessage, UiTextBlock } from "../types";
import type { ChatState, Notice } from "../use-chat";

export interface UseChatSideEffectsOptions {
	messages: UiMessage[] | undefined;
	latestMessagesRef: MutableRefObject<UiMessage[] | undefined>;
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
	messages,
	latestMessagesRef,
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
	const streamLastScanTimeRef = useRef(0);
	const openedPreviewIds = useRef<Set<string>>(new Set());

	useEffect(() => {
		const canStreamTts = tts.enabled && tts.readReplies && tts.streamReplies;

		if (!canStreamTts || !isStreaming) {
			if (streamSpeechQueueRef.current) {
				const msgs = latestMessagesRef.current;
				const lastMsg = Array.isArray(msgs) && msgs.length > 0 ? msgs[msgs.length - 1] : null;
				if (lastMsg && lastMsg.role === "assistant" && streamExtractorRef.current) {
					const text = (lastMsg.content ?? [])
						.filter((b): b is UiTextBlock => b.type === "text")
						.map((b) => b.text ?? "")
						.join("\n");
					streamExtractorRef.current.flush(text);
				}
				streamSpeechQueueRef.current.finish();
				streamSpeechQueueRef.current = null;
				streamExtractorRef.current = null;
				streamLastScanTimeRef.current = 0;
			}
			return;
		}

		const lastMsg = Array.isArray(messages) && messages.length > 0 ? messages[messages.length - 1] : null;
		if (!lastMsg || lastMsg.role !== "assistant") return;

		const now = Date.now();
		if (now - streamLastScanTimeRef.current < 150) {
			return;
		}
		streamLastScanTimeRef.current = now;

		if (!streamSpeechQueueRef.current) {
			const queue = startStreamSpeech(tts, conversationId);
			streamSpeechQueueRef.current = queue;
			streamExtractorRef.current = new StreamSentenceExtractor((cleanSentence) => {
				queue.push(cleanSentence);
			});
		}

		const rawText = (lastMsg.content ?? [])
			.filter((b): b is UiTextBlock => b.type === "text")
			.map((b) => b.text ?? "")
			.join("\n");

		streamExtractorRef.current?.feed(rawText);
	}, [messages, isStreaming, conversationId, tts, latestMessagesRef]);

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
		const msgs = messages ?? [];
		for (const m of msgs) {
			if (m.toolName !== "live_preview" || openedPreviewIds.current.has(m.id)) continue;
			openedPreviewIds.current.add(m.id);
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
	}, [messages, pushNotice]);
}
