import { useEffect, useRef } from "react";
import { ENGINE_CATALOG } from "../../../shared/engine-catalog-meta";
import { getClientId } from "../chat/chat-storage";
import { dismissBanner, dismissBannersWhere, showBanner } from "../banner-notice";
import {
	createEngineModelNoticeTracker,
	formatEngineModelChangeNotice,
	stepEngineModelNotice,
} from "../engine-model-notice";
import type { Translate } from "../i18n";
import { getLiveMessagesSnapshot } from "../messages-store";
import { currentPresence, notify, shouldSuppressNotify } from "../notify";
import { playSound, saveSoundSettings, type SoundSettings } from "../sounds";
import { diffStreamingCues } from "../streaming-cues";
import { assistantPlainText, saveTtsSettings, speak, type TtsSettings } from "../tts";
import type { ClientMessage, ConversationSummary, TerminalInfo, UiState } from "../types";
import { clearConversationUnread, markConversationsUnread } from "../unread-conversations";

/** 引擎安装命令（只收可执行命令形态，排除官网文档链接），终端跑完后需要强制刷新引擎状态。 */
const ENGINE_INSTALL_COMMANDS = new Set(
	Object.values(ENGINE_CATALOG)
		.map((engine) => engine.installCommand.trim())
		.filter((command) => /^(?:curl|wget|npm|pnpm|yarn|bash|sh)\s/.test(command)),
);

/** 是否为引擎安装/更新/卸载命令（含非 npm 的 curl 安装与 agent/agy update）。 */
export function isEngineLifecycleCommand(command: string): boolean {
	const cmd = command.trim();
	if (!cmd) return false;
	if (ENGINE_INSTALL_COMMANDS.has(cmd)) return true;
	if (
		cmd.startsWith("npm i -g ") ||
		cmd.startsWith("npm install -g ") ||
		cmd.startsWith("npm uninstall -g ") ||
		cmd.startsWith("npm remove -g ")
	) {
		return true;
	}
	return (
		cmd === "agent update" || cmd.startsWith("agent update ") || cmd === "agy update" || cmd.startsWith("agy update ")
	);
}

export interface UseAppNotificationEffectsOptions {
	/** 当前引擎标识，用于识别引擎切换并重置流式提示基准 */
	engine: string | undefined;
	/** 当前会话 UI 状态（含流式、队列、会话标识等） */
	state: UiState | null;
	/** 会话列表（含子代理、待回答问题等） */
	conversations: ConversationSummary[];
	/** 终端列表，用于监听安装/卸载命令结束后自动重载 */
	terminals: TerminalInfo[];
	/** 当前活跃会话 ID（通知携带的目标会话） */
	activeSessionId: string;
	/** 当前活跃会话键（横幅据此判断是否抑制提示） */
	activeConvId: string;
	sound: SoundSettings;
	tts: TtsSettings;
	/** 底层消息发送通道（终端命令结束后触发重载等） */
	send: (msg: ClientMessage) => void;
	/** 面板发送通道（横幅点击切换会话时使用） */
	panelSend: (msg: ClientMessage) => void;
	/** 顶部轻提示通道（用于切引擎导致模型变更等提示） */
	pushNotice?: (level: "info" | "warning" | "error", text: string) => void;
	t: Translate;
}

/**
 * 承接 App 顶层的通知/音效/TTS/未读/终端重载副作用：
 * 1. 持久化音效、TTS 设置；
 * 2. 终端安装/卸载命令结束后自动触发扩展/插件重载与更新检查；
 * 3. 流式状态变化时播放提示音、系统通知、TTS 朗读、标记/清除未读；
 * 4. 活跃会话变更 / 窗口聚焦时清除未读；
 * 5. 后台会话待回答问题横幅的展示与关闭。
 * 抽离后 App.tsx 仅需注入最小状态与回调，保持行为完全等价。
 */
export function useAppNotificationEffects({
	engine,
	state,
	conversations,
	terminals,
	activeSessionId,
	activeConvId,
	sound,
	tts,
	send,
	panelSend,
	pushNotice,
	t,
}: UseAppNotificationEffectsOptions) {
	const engineModelTrackerRef = useRef(createEngineModelNoticeTracker());

	// 切换引擎（含新建会话页与跨引擎切历史会话）导致模型变更时，弹出顶部轻提示
	useEffect(() => {
		const change = stepEngineModelNotice(engineModelTrackerRef.current, engine, state);
		if (!change || !pushNotice) return;
		const isEnglish = typeof document !== "undefined" && /^en\b/i.test(document.documentElement.lang || "");
		pushNotice("info", formatEngineModelChangeNotice(change, isEnglish));
	}, [engine, state, pushNotice]);
	// 流式提示基准：上一帧各会话的流式状态、上一帧活跃会话、上一帧引擎
	const prevStreamingMapRef = useRef<Map<string, boolean> | null>(null);
	const prevActiveIdRef = useRef<string | null>(null);
	const prevEngineRef = useRef<string | undefined>(engine);
	// 引擎切换时 ready 先于新 snapshot 到达，暂存旧 state 引用，避免把旧引擎的流式状态写进新基准表
	const awaitingEngineSnapshotRef = useRef<UiState | null | undefined>(undefined);
	// 终端列表基准：用于对比命令是否由 running 变为结束
	const prevTerminalsRef = useRef(terminals);
	// 已关闭的待回答问题 ID，避免重复弹出横幅
	const dismissedQuestionIdsRef = useRef<Set<string>>(new Set());

	// 持久化音效设置
	useEffect(() => {
		saveSoundSettings(sound);
	}, [sound]);

	// 持久化 TTS 设置
	useEffect(() => {
		saveTtsSettings(tts);
	}, [tts]);

	// 终端命令（扩展/插件安装卸载、引擎安装/更新）结束后自动触发重载与更新检查
	useEffect(() => {
		const prev = prevTerminalsRef.current;
		prevTerminalsRef.current = terminals;
		for (const tm of terminals) {
			const cmd = (tm.command?.command ?? "").trim();
			const before = prev.find((p) => p.id === tm.id);
			if (!before?.running || tm.running) continue;
			if (cmd.startsWith("pi remove ")) {
				send({ type: "extensions_reload" });
			} else if (cmd.startsWith("pi-web-ui install ") || cmd.startsWith("pi-web-ui uninstall ")) {
				send({ type: "plugins_reload" });
			} else if (cmd.startsWith("npm i -g ")) {
				send({ type: "extensions_reload" });
				send({ type: "plugins_reload" });
				send({ type: "check_updates_all", force: true });
				send({ type: "check_engines", force: true });
			} else if (isEngineLifecycleCommand(cmd)) {
				// 非 npm 引擎（如 cursor 的 curl 安装脚本）或 update/uninstall 命令结束后刷新引擎状态
				send({ type: "check_updates_all", force: true });
				send({ type: "check_engines", force: true });
			}
		}
	}, [terminals, send]);

	// 流式状态变化时的提示音/系统通知/TTS/未读标记
	useEffect(() => {
		const activeId = state?.conversationId ?? null;
		const currentEngine = engine;
		const engineChanged = Boolean(prevEngineRef.current && currentEngine && prevEngineRef.current !== currentEngine);
		prevEngineRef.current = currentEngine;
		if (engineChanged) {
			// 切换引擎时 ready 先于新 snapshot 到达，暂存旧 state 引用，避免把旧引擎的流式状态写进新基准表
			awaitingEngineSnapshotRef.current = state;
			prevStreamingMapRef.current = null;
			prevActiveIdRef.current = null;
			return;
		}
		if (awaitingEngineSnapshotRef.current !== undefined) {
			if (state === awaitingEngineSnapshotRef.current) {
				return;
			}
			awaitingEngineSnapshotRef.current = undefined;
			prevStreamingMapRef.current = null;
			prevActiveIdRef.current = null;
		}
		const cues = diffStreamingCues(
			prevStreamingMapRef.current,
			activeId,
			state?.isStreaming ?? false,
			conversations,
			prevActiveIdRef.current,
			!!state?.completionPending || !!state?.queue?.steering.length || !!state?.queue?.followUp.length,
		);
		prevStreamingMapRef.current = cues.nextMap;
		prevActiveIdRef.current = activeId;

		for (const [id, isStreaming] of cues.nextMap.entries()) {
			if (isStreaming) {
				clearConversationUnread(id);
			}
		}

		// 必须取浏览器本地的 clientId（共享视图下 state.clientId 可能仍是宿主 owner 的 ID）
		const myClientId = getClientId();
		const isLocalOrigin = (originClientId?: string): boolean =>
			Boolean(myClientId && originClientId && originClientId === myClientId);
		const originClientIdOf = (convId: string, isActive: boolean): string | undefined => {
			const conv = conversations.find((c) => c.id === convId);
			return conv?.lastTurnClientId ?? (isActive ? state?.lastTurnClientId : undefined);
		};

		if (cues.startCue && isLocalOrigin(state?.lastTurnClientId)) {
			playSound("start", sound);
			void notify(t("notifyStartTitle"), t("notifyStartBody"), "start", activeSessionId);
		}

		if (cues.finishedConvs.length > 0) {
			const isWindowFocused = typeof document !== "undefined" && document.hasFocus ? document.hasFocus() : true;
			const toMarkUnread: Array<{ id: string; sessionId?: string; sessionFile?: string }> = [];
			for (const finished of cues.finishedConvs) {
				if (!finished.isActive || !isWindowFocused) {
					const conv = conversations.find((c) => c.id === finished.id);
					toMarkUnread.push({
						id: finished.id,
						sessionId: conv?.sessionId,
						sessionFile: conv?.sessionFile,
					});
				}
			}
			if (toMarkUnread.length > 0) {
				markConversationsUnread(toMarkUnread);
			}

			// 仅在发起该轮的客户端触发提示音、系统通知与 TTS；无归属来源（定时任务/CLI 原生等）一律不提醒
			const localFinished = cues.finishedConvs.filter((c) => isLocalOrigin(originClientIdOf(c.id, c.isActive)));
			if (localFinished.length > 0) {
				if (localFinished.some((c) => !c.isSubagent && sound.done)) {
					playSound("done", sound);
				} else if (localFinished.some((c) => c.isSubagent)) {
					playSound("subagentDone", sound);
				}

				const activeFinished = localFinished.find((c) => c.isActive);
				if (activeFinished) {
					void notify(
						t("notifyDoneTitle"),
						t("notifyDoneBody"),
						activeFinished.isSubagent ? "subagentDone" : "done",
						activeSessionId,
					);
					if (tts.enabled) {
						if (tts.readReplies) {
							if (!tts.streamReplies) {
								const body = assistantPlainText(getLiveMessagesSnapshot().messages);
								if (body) speak(body, tts);
								else if (tts.announce && !shouldSuppressNotify(currentPresence())) speak(t("ttsAnnounceDone"), tts);
							}
						} else if (tts.announce && !shouldSuppressNotify(currentPresence())) {
							speak(t("ttsAnnounceDone"), tts);
						}
					}
				}
				for (const bg of localFinished.filter((c) => !c.isActive)) {
					const body = bg.title ? `${bg.title}：${t("notifyDoneBody")}` : t("notifyDoneBody");
					const sessionId = conversations.find((c) => c.id === bg.id)?.sessionId;
					void notify(t("notifyDoneTitle"), body, bg.isSubagent ? "subagentDone" : "done", sessionId);
				}
				if (!activeFinished && tts.enabled && tts.announce && !shouldSuppressNotify(currentPresence())) {
					speak(t("ttsAnnounceDone"), tts);
				}
			}
		}
	}, [
		engine,
		state?.lastTurnClientId,
		state?.conversationId,
		activeSessionId,
		state?.isStreaming,
		state?.completionPending,
		state?.queue,
		conversations,
		sound,
		tts,
		t,
	]);

	// 活跃会话变更时清除未读
	useEffect(() => {
		const activeId = state?.conversationId ?? null;
		if (activeId) {
			clearConversationUnread(activeId);
			if (state?.sessionId) clearConversationUnread(state.sessionId);
			if (state?.sessionFile) clearConversationUnread(state.sessionFile);
		}
	}, [state?.conversationId, state?.sessionId, state?.sessionFile]);

	// 窗口聚焦时清除当前活跃会话未读
	useEffect(() => {
		const onFocus = () => {
			const activeId = state?.conversationId;
			if (activeId) {
				clearConversationUnread(activeId);
				if (state?.sessionId) clearConversationUnread(state.sessionId);
				if (state?.sessionFile) clearConversationUnread(state.sessionFile);
			}
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [state?.conversationId, state?.sessionId, state?.sessionFile]);

	// 后台会话待回答问题横幅：展示、去重、关闭与清理
	useEffect(() => {
		const convsWithQuestion = conversations.filter((c) => c.hasQuestion);
		const currentQuestionConvIds = new Set(convsWithQuestion.map((c) => c.id));
		const currentQuestionIds = new Set(convsWithQuestion.map((c) => c.questionId).filter(Boolean) as string[]);

		for (const qid of dismissedQuestionIdsRef.current) {
			if (!currentQuestionIds.has(qid)) {
				dismissedQuestionIdsRef.current.delete(qid);
			}
		}

		for (const c of convsWithQuestion) {
			const bannerId = `question-${c.id}`;
			if (c.id === activeConvId) {
				dismissBanner(bannerId, { silent: true });
				continue;
			}
			if (c.questionId && dismissedQuestionIdsRef.current.has(c.questionId)) {
				continue;
			}
			showBanner({
				id: bannerId,
				type: "question",
				title: c.title || t("chat"),
				message: c.questionTitle || t("waitingQuestionBadge"),
				persistent: true,
				dismissible: true,
				data: { conversationId: c.id, questionId: c.questionId },
				onClose: () => {
					if (c.questionId) dismissedQuestionIdsRef.current.add(c.questionId);
				},
				onClick: () => {
					panelSend({ type: "switch_conversation", id: c.id });
					dismissBanner(bannerId, { silent: true });
				},
			});
		}

		dismissBannersWhere(
			(b) => {
				const convId = b.data?.conversationId as string | undefined;
				if (!convId) return false;
				return !currentQuestionConvIds.has(convId) || convId === activeConvId;
			},
			{ silent: true },
		);
	}, [conversations, activeConvId, panelSend, t]);
}
