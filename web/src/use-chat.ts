import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { randomUuid } from "./uuid";
import { updateApprovalQueue } from "./pending-queue";
import { CANVAS_LIST_EVENT } from "./canvas-mentions";
import {
	isClientTerminalStream,
	makeTerminalBridge,
	type TerminalWriter,
	type TerminalOwnerKind,
} from "./terminal-bridge";
import { withToken } from "./auth-token";
import { appUrl, appWsUrl } from "./base-url";
import { isMobileRuntime } from "./mobile-runtime";
import { handleNativeCliEvent, resolveNativeCliControlResult } from "./native-cli-events";
import { notifySessionSwitch } from "./composer-bridge";
import { openFilePreview, openFolderInBrowser } from "./file-preview-bridge";
import { useT } from "./i18n";
import type { MessageKey } from "./i18n/catalog";
import { phoneHost } from "./phone-control";
import { syncKnownInlineMarkers } from "./components/Message";
import { syncUnreadFromServer } from "./unread-conversations";
import { pruneLiveTools, pushToolDelta, pushToolStatus } from "./live-tool-store";
import { syncMessagesFromState } from "./messages-store";
import type {
	ClientMessage,
	BgServer,
	CommandDef,
	ConversationSummary,
	ElsewhereRunning,
	FileContent,
	FileListing,
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	PlanState,
	ProjectSummary,
	PromptAttachment,
	SandboxDiffView,
	ProviderKeyInfo,
	ProviderOAuthFlowState,
	ProviderStatus,
	ServerMessage,
	SessionSearchResult,
	SessionSummary,
	SlashCommandInfo,
	ToolStatus,
	TerminalInfo,
	DshPermissionOption,
	UiAgentPreset,
	UiHostMetrics,
	UiModelConfigEntry,
	UiEnrichResult,
	UiPendingQuestion,
	UiQueuedQuestion,
	UiPluginCatalogEntry,
	UiExtensionInventoryEntry,
	UiPluginInfo,
	UiPluginUpdateInfo,
	UiPresetCatalogEntry,
	UiPresetImportPreview,
	UiProviderConfig,
	UiQuestion,
	UiServiceInfo,
	UiSettingsState,
	UiLayoutPrefs,
	UiState,
	UiMessage,
	UiToolApproval,
	UiMcpServer,
	RemoteMcpServer,
	RemoteSkillSummary,
	DshPatchFileInfo,
	DshMarketPlugin,
	EngineStatus,
	UpdateItemKind,
} from "./types";

import { applyMessageDelta, type MessageDeltaMsg } from "./message-delta";
import {
	createOptimisticQueueTracker,
	markOptimisticPromptEchoQueued,
	reconcileOptimisticPromptEchoes,
	reconcileOptimisticQueue,
	recordOptimisticPromptEcho,
	recordOptimisticQueueAdd,
	recordOptimisticQueueRemove,
	rollbackUnconfirmedOptimisticAdds,
	type OptimisticQueueTracker,
} from "./optimistic-queue";
import { resolvePendingQuestion, type QuestionSource } from "./pending-question";
import {
	confirmQuestionAnswer,
	hasUnconfirmedAnswer,
	resendUnconfirmedAnswers,
	resetUnconfirmedAnswers,
} from "./question-answer-relay";
import { emitTuiOverlayRender, resetTuiOverlayRender } from "./tui-overlay-bridge";
import { setAppGlobals, setAppSend, type AppSendContext } from "./app-globals";
import { currentUiLocale, UI_LOCALE_EVENT } from "./ui-locale.js";

import { receiveToolInfo } from "./tool-info-state";
import { receiveToolPrompt } from "./tool-prompt-state";
import { receiveCompactedMessages } from "./compacted-history-state";
import { emitPluginData } from "./plugin-loader";
import { ingestPluginLogsData } from "./plugin-logs";
import { resolveCatalogSyncResult } from "./plugin-host";
import { resolveNewChatResult } from "./new-chat-request";
import { attachIntentCwd, noteSent, settleIntent, type PendingCwd } from "./pending-workspace";
import { recordUserPrompt } from "./conversation-order";
import { PROTOCOL_VERSION } from "./protocol-version";
import { earlierPageNeedsResync, mergeEarlierPage } from "./history-window";
import { enqueueNotice } from "./notice-policy";
import { dispatchRemoteSshMessage } from "./remote-ssh-client";
import {
	initialProviderOAuthState,
	reduceProviderOAuthState,
	type ProviderOAuthResultState,
	type ProviderOAuthServerMessage,
} from "./provider-oauth-state";
import type { ConnStatus, PluginPanelGroup, SchedulerTaskView } from "./types";

function readUiLocale(): string {
	return currentUiLocale();
}

const WS_OPEN = typeof WebSocket !== "undefined" && WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
const WS_CLOSING = typeof WebSocket !== "undefined" && WebSocket.CLOSING !== undefined ? WebSocket.CLOSING : 2;
const WS_CLOSED = typeof WebSocket !== "undefined" && WebSocket.CLOSED !== undefined ? WebSocket.CLOSED : 3;

const isWsOpen = (ws?: WebSocket | null): ws is WebSocket => Boolean(ws && ws.readyState === WS_OPEN);


export type {
	Action,
	CatalogSyncState,
	ChatState,
	ConnStatus,
	DshEngineState,
	Notice,
	PluginInstallInspectState,
	PluginJobState,
	PresetCatalogState,
	PresetExportState,
	PresetImportState,
	PresetShareState,
	TerminalMeta,
	UpdateAllItem,
	WorkspaceTransitionState,
} from "./chat/chat-types";
export { reducer } from "./chat/chat-reducer";
export {
	_resetClientIdCacheForTest,
	adoptClientId,
	clearCachedProject,
	clearCachedSession,
	clearLastCwdIfMatches,
	getClientId,
	isSessionMatchingProject,
	logUnknownServerMessage,
	normalizeSessionPathKey,
	readCachedProjects,
	readCachedSessions,
	readLastCwd,
	sessionsStorageKey,
	writeCachedProjects,
	writeCachedSessions,
	writeLastCwd,
	wsUrl,
} from "./chat/chat-storage";
import { DEFAULT_GOAL, reducer, writeLocalUiLayout } from "./chat/chat-reducer";
import {
	adoptClientId,
	clearCachedProject,
	clearCachedSession,
	clearLastCwdIfMatches,
	getClientId,
	getResumeClientId,
	logUnknownServerMessage,
	normalizeSessionPathKey,
	readCachedProjects,
	readCachedSessions,
	readLastCwd,
	sessionsStorageKey,
	writeCachedProjects,
	writeCachedSessions,
	writeLastCwd,
	wsUrl,
} from "./chat/chat-storage";
import type { ChatState, Notice, PresetImportState, TerminalMeta } from "./chat/chat-types";
import { dispatchServerMessage } from "./chat/ws-dispatch";

export function useChat() {
	const t = useT();
	const [chat, dispatch] = useReducer(reducer, {
		status: "connecting",
		ready: false,
		state: null,
		hostMetrics: null,
		latencyMs: null,
		liveOutputs: new Map(),
		toolStatuses: new Map(),
		notices: [],
		sessions: readCachedSessions(),
		projectSessions: {},
		projectSessionsHasMore: {},
		conversations: [],
		elsewhere: [],
		activeConversationId: "",
		projects: readCachedProjects(),
		files: null,

		fileChanged: null,
		fileContent: null,
		models: [],
		modelsLoading: false,
		modelsConfig: [],
		providers: [],
		providerKeys: {},
		defaultModel: null,
		providerOAuthFlows: [],
		providerOAuthResults: initialProviderOAuthState().results,
		installResult: null,
		pathCompletions: [],
		update: null,
		updatesAll: null,
		updatesSdk: null,
		widgets: [],
		statuses: [],
		dialog: null,
		tuiOverlay: null,
		approval: null,
		approvals: [],
		globalQuestions: [],
		globalApprovals: [],
		question: null,
		questionQueue: null,
		remoteQuestion: null,
		commands: [],
		commandsPath: "",
		slashCommands: [],
		terminals: [],
		terminalActiveId: null,
		goal: DEFAULT_GOAL,
		bgServers: [],
		projectScripts: null,
		schedulerTasks: [],
		pluginPanelGroups: [],
		settings: null,
		fetchModelsResult: null,
		testModelConnectionResult: null,
		enrichModelsResult: null,
		enrichModelsProgress: null,
		refreshProviderResult: null,
		refreshBuiltinResult: null,
		appendBuiltinResult: null,
		cloneProviderResult: null,
		scmData: null,
		fileSearch: null,
		sessionSearch: null,
		scmDirty: 0,
		extensionInventoryDirty: 0,
		plugins: [],
		pluginsEpoch: 0,
		extensionInventory: null,
		pluginUpdates: null,
		checkingPluginUpdates: false,
		pluginCatalog: [],
		pluginCatalogEpoch: 0,
		pluginJobs: {},
		catalogSync: null,
		presetExport: null,
		presetImport: null,
		presetCatalog: null,
		presetShare: null,
		installInspect: null,
		pluginGrants: [],
		pluginPermissions: [],
		pathRequests: [],
		permRequests: [],
		dsh: null,
		dshPatches: null,
		dshMarket: null,
		mcpOAuthResult: null,
		mcpMarketResult: null,
		skillMarketResult: null,
		skillContentResult: null,
		dshPresets: null,
		dshPermission: null,
		claudePermission: null,
		protocolMismatch: false,
		transition: null,
		sandboxDiff: null,
		optimisticQueue: createOptimisticQueueTracker(),
	});
	const wsRef = useRef<WebSocket | null>(null);
	const bridgeRef = useRef(makeTerminalBridge());
	const retryRef = useRef(0);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const aliveRef = useRef(true);
	const lastBeatRef = useRef(0);
	const noticeId = useRef(0);
	const lastDeltaSeqRef = useRef<Map<string, number>>(new Map());
	const resyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const restoreRef = useRef(false);
	const lastCwdRef = useRef<string | null>(null);

	const answeredQuestionsRef = useRef<Set<string>>(new Set());
	const questionSourceRef = useRef<QuestionSource>("live");
	const serverRunIdRef = useRef<string | null>(null);

	const scheduleResync = (): void => {
		if (resyncTimerRef.current) return;
		resyncTimerRef.current = setTimeout(() => {
			resyncTimerRef.current = null;
			const ws = wsRef.current;
			if (isWsOpen(ws)) ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
		}, 300);
	};

	const noteDeltaSeq = (conversationId: string, seq: number): void => {
		const map = lastDeltaSeqRef.current;
		const last = map.get(conversationId);
		if (last !== undefined && seq !== last + 1) {
			const c = chatApi.current.chat;
			const active = c.activeConversationId || c.state?.conversationId;
			if (conversationId === active) {
				scheduleResync();
			}
		}
		map.set(conversationId, seq);
	};

	const pushNotice = useCallback((level: Notice["level"], text: string) => {
		const id = ++noticeId.current;
		dispatch({ type: "notice", notice: { id, level, text } });
	}, []);

	useEffect(() => {
		if (!chat.transition) return;
		if (chat.transition.phase === "done" || chat.transition.phase === "error") {
			const timer = setTimeout(() => dispatch({ type: "transition_clear" }), 180);
			return () => clearTimeout(timer);
		}
		const cur = chat.state;
		if (cur && chat.ready) {
			const normTarget = (chat.transition.target ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const normSid = (cur.sessionId ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const normFile = (cur.sessionFile ?? "").trim().replace(/\\/g, "/").toLowerCase();
			const normCid = (cur.conversationId ?? "").trim().replace(/\\/g, "/").toLowerCase();
			if (
				normTarget &&
				(normSid === normTarget ||
					normFile === normTarget ||
					normCid === normTarget ||
					(normSid && (normSid.includes(normTarget) || normTarget.includes(normSid))) ||
					(normFile && (normFile.includes(normTarget) || normTarget.includes(normFile))))
			) {
				dispatch({ type: "transition_clear" });
				return;
			}
		}
		const iv = setInterval(() => {
			if (Date.now() - (chat.transition?.startedAt ?? 0) > 20_000) {
				dispatch({ type: "transition_clear" });
				return;
			}
			dispatch({ type: "transition_tick" });
		}, 160);
		return () => clearInterval(iv);
	}, [chat.transition, chat.state, chat.ready]);

	// 「已声明、还没确认」的目标工作目录：让「先切项目再新建对话」的意图跟着消息走（见 pending-workspace）。
	const pendingCwdRef = useRef<PendingCwd>(null);

	const send = useCallback((msg: ClientMessage, context?: AppSendContext) => {
		if (msg.type === "set_settings" && msg.uiLayout !== undefined) {
			// 图标排列与显隐按浏览器客户端独立持久化，避免桌面端与手机端互相覆盖
			writeLocalUiLayout(msg.uiLayout);
			dispatch({ type: "local_ui_layout", uiLayout: msg.uiLayout });
			const { uiLayout: _ignored, ...rest } = msg;
			const hasOtherFields = Object.entries(rest).some(([k, v]) => k !== "type" && v !== undefined);
			if (!hasOtherFields) {
				return true;
			}
			msg = rest as ClientMessage;
		}
		const ws = wsRef.current;
		if (!isWsOpen(ws)) {
			return false;
		}
		const currentChat = chatApi.current.chat;
		if (
			(msg.type === "terminal_input" ||
				msg.type === "terminal_resize" ||
				msg.type === "terminal_kill" ||
				msg.type === "rename_terminal" ||
				msg.type === "terminal_attach") &&
			!msg.ownerKind
		) {
			msg = { ...msg, ownerKind: "client" };
		}
		const curState = currentChat.state;
		pendingCwdRef.current = noteSent(pendingCwdRef.current, msg);
		msg = attachIntentCwd(msg, pendingCwdRef.current, curState?.cwd);
		if (
			msg.type === "load_earlier_messages" &&
			curState &&
			(!msg.conversationId || msg.conversationId === curState.conversationId)
		) {
			msg = {
				...msg,
				conversationId: curState.conversationId,
				historyGeneration: msg.historyGeneration ?? curState.historyGeneration,
				beforeId: msg.beforeId ?? curState.messages[0]?.id,
				before: msg.before ?? curState.historyStart,
			};
		}
		// 会换掉「当前这条对话」的命令一律算导航：群组视图（activeGroupId）必须跟着退出，
		// 否则点左栏某个智能体只是服务端切了会话，用户还停在群里，看起来「点不开」私聊。
		if (
			msg.type === "new_chat" ||
			msg.type === "new_cli_chat" ||
			(msg.type === "open_bot_chat" && msg.botId) ||
			(msg.type === "switch_session" && (msg.path || msg.sessionId)) ||
			((msg.type === "switch_conversation" ||
				msg.type === "open_shared_conversation" ||
				msg.type === "take_over_conversation") &&
				msg.id) ||
			msg.type === "open_scheduled_conversation"
		) {
			notifySessionSwitch();
		}
		if (msg.type === "set_cwd" && msg.path) {
			const cur = (curState?.cwd ?? "")
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
			const tgt = msg.path
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
			if (tgt && tgt !== cur) {
				dispatch({
					type: "transition_start",
					kind: "cwd",
					target: msg.path,
					progress: 14,
					textKey: "transitionSwitchWorkspace",
					textVars: { path: msg.path },
				});
			}
		} else if (msg.type === "switch_session" && (msg.path || msg.sessionId)) {
			const norm = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			const cur = norm(curState?.sessionFile);
			const curSid = norm(curState?.sessionId);
			const curCid = norm(curState?.conversationId);
			const tgt = norm(msg.path || msg.sessionId);
			const matchesCurrent =
				tgt === cur ||
				tgt === curSid ||
				tgt === curCid ||
				(curSid && (curSid.includes(tgt) || tgt.includes(curSid))) ||
				(cur && (cur.includes(tgt) || tgt.includes(cur)));
			if (tgt && !matchesCurrent) {
				dispatch({
					type: "transition_start",
					kind: "session",
					target: msg.path || msg.sessionId || "",
					progress: 14,
					textKey: "transitionStreamingSession",
				});
			}
		} else if (msg.type === "new_chat" || msg.type === "new_cli_chat") {
			if (
				curState &&
				(msg.type === "new_cli_chat" || curState.nativeCli || curState.messages.length > 0 || curState.isStreaming)
			) {
				dispatch({
					type: "transition_start",
					kind: "new_chat",
					target: curState.cwd,
					progress: 22,
					textKey: "transitionNewChat",
				});
			}
		} else if (msg.type === "switch_conversation" && msg.id) {
			if (curState && msg.id !== curState.conversationId) {
				dispatch({
					type: "transition_start",
					kind: "conversation",
					target: msg.id,
					progress: 35,
					textKey: "transitionSwitchConversation",
				});
			}
		}
		if (isWsOpen(ws)) {
			if (msg.type === "check_updates_all" && msg.force === true) {
				dispatch({ type: "updates_check_started" });
			}
			if (msg.type === "check_plugin_updates") {
				dispatch({ type: "plugin_updates_check_started" });
			}
			ws.send(JSON.stringify(msg));
			if (msg.type === "prompt") {
				if (context?.userInitiated && (msg.text.trim() || msg.attachments?.length)) {
					const targetId = msg.targetConversationId || curState?.conversationId;
					const target = targetId
						? currentChat.conversations.find((c) => c.id === targetId || c.sessionId === targetId)
						: null;
					if (target) {
						recordUserPrompt(
							{ ...target, engine: currentChat.engine, conversationId: target.id },
							currentChat.conversations,
						);
					} else if (curState && targetId === curState.conversationId) {
						recordUserPrompt({ ...curState, engine: currentChat.engine }, currentChat.conversations);
					}
				}
				dispatch({
					type: "optimistic_queue_add",
					text: msg.text,
					attachments: msg.attachments,
					queue: msg.queue,
				});
				dispatch({ type: "optimistic_prompt_echo", text: msg.text, attachments: msg.attachments });
			} else if (msg.type === "terminal_cli_paste") {
				if (msg.data?.trim() || msg.attachments?.length) {
					const targetId = msg.conversationId || curState?.conversationId;
					const target = targetId
						? currentChat.conversations.find((c) => c.id === targetId || c.sessionId === targetId)
						: null;
					if (target) {
						recordUserPrompt(
							{ ...target, engine: currentChat.engine, conversationId: target.id },
							currentChat.conversations,
						);
					} else if (curState && targetId === curState.conversationId) {
						recordUserPrompt({ ...curState, engine: currentChat.engine }, currentChat.conversations);
					}
				}
			} else if (msg.type === "queue_remove") {
				dispatch({
					type: "optimistic_queue_remove",
					kind: msg.kind,
					text: msg.text,
					index: msg.index,
				});
			}
			if (msg.type === "question_answer" && msg.global) {
				dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
			} else if (msg.type === "question_answer") {
				dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
				answeredQuestionsRef.current.add(msg.id);
				if (answeredQuestionsRef.current.size > 64) {
					const oldest = answeredQuestionsRef.current.values().next().value;
					if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
				}
				if (msg.owner) {
					if (chatApi.current.chat.question?.id === msg.id) {
						dispatch({ type: "question", question: null });
					}
					const cur = chatApi.current.chat.remoteQuestion;
					if (cur && cur.id === msg.id && cur.owner === msg.owner)
						dispatch({ type: "remote_question", question: null });
				} else {
					questionSourceRef.current = "live";
					dispatch({ type: "question", question: null });
				}
			}
			return true;
		}
		return false;
	}, []);

	const syncPendingQuestion = useCallback((p: UiPendingQuestion | null | undefined, activeConversationId: string) => {
		const decision = resolvePendingQuestion({
			current: chatApi.current.chat.question,
			source: questionSourceRef.current,
			snapshot: p,
			answered: answeredQuestionsRef.current,
			activeConversationId,
			pendingDelivery: hasUnconfirmedAnswer,
		});
		if (!decision.changed) return;
		questionSourceRef.current = decision.source;
		dispatch({ type: "question", question: decision.question });
	}, []);

	setAppSend(send);

	const connect = useCallback(() => {
		if (!aliveRef.current) return;
		dispatch({ type: "status", status: "connecting" });
		const targetUrl = wsUrl();
		const preWin = window as unknown as {
			__piPreWs?: { url: string; ws: WebSocket; open: boolean; closed: boolean; msgs: MessageEvent[] };
		};
		const pre = preWin.__piPreWs;
		if (pre) delete preWin.__piPreWs;
		let ws: WebSocket;
		let preOpened = false;
		let preMsgs: MessageEvent[] = [];
		if (pre && !pre.closed && pre.url === targetUrl && pre.ws.readyState <= WebSocket.OPEN) {
			ws = pre.ws;
			preOpened = pre.open || pre.ws.readyState === WebSocket.OPEN;
			preMsgs = pre.msgs;
		} else {
			if (pre && pre.ws.readyState <= WebSocket.OPEN) {
				try {
					pre.ws.close();
				} catch {}
			}
			ws = new WebSocket(targetUrl);
		}
		wsRef.current = ws;
		let helloSentAt = 0;

		ws.onopen = () => {
			if (wsRef.current !== ws) return;
			dispatch({ type: "status", status: "open" });
			lastBeatRef.current = Date.now();
			helloSentAt = performance.now();
			const cid = getClientId();
			const resumeCid = getResumeClientId() && getResumeClientId() !== cid ? getResumeClientId() : undefined;
			const viewportWidth = typeof window !== "undefined" ? Math.round(window.innerWidth) : undefined;
			ws.send(
				JSON.stringify({
					type: "hello",
					clientId: cid,
					...(resumeCid ? { resumeClientId: resumeCid } : {}),
					locale: readUiLocale(),
					...(viewportWidth ? { viewportWidth } : {}),
				} satisfies ClientMessage),
			);
		};

		const SESSION_STREAM_MESSAGE_TYPES = new Set([
			"snapshot_delta",
			"message_delta",
			"tool_delta",
			"earlier_messages",
			"terminal_output",
			"terminal_exit",
			"terminal_list",
		]);

		ws.onmessage = (ev) => {
			if (wsRef.current !== ws) return;
			lastBeatRef.current = Date.now();
			let msg: ServerMessage;
			try {
				msg = JSON.parse(ev.data as string) as ServerMessage;
			} catch {
				return;
			}
			if (
				"conversationId" in msg &&
				typeof msg.conversationId === "string" &&
				SESSION_STREAM_MESSAGE_TYPES.has(msg.type) &&
				!isClientTerminalStream(msg)
			) {
				const activeId = chatApi.current.chat.activeConversationId || chatApi.current.chat.state?.conversationId;
				if (activeId && msg.conversationId !== activeId) {
					return;
				}
			}
			dispatchServerMessage(msg, {
				dispatch,
				send,
				chatApi,
				retryRef,
				wsRef,
				ws,
				pendingCwdRef,
				bridgeRef,
				helloSentAt,
				serverRunIdRef,
				answeredQuestionsRef,
				lastDeltaSeqRef,
				questionSourceRef,
				noticeId,
				syncPendingQuestion,
				scheduleResync,
				noteDeltaSeq,
				t,
			});
		};

		ws.onclose = () => {
			if (wsRef.current !== ws) return;
			wsRef.current = null;
			bridgeRef.current.clear();
			if (!aliveRef.current) return;
			dispatch({ type: "status", status: "closed" });
			const delay = Math.min(1000 * 2 ** retryRef.current, 10_000);
			retryRef.current += 1;
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				connect();
			}, delay);
		};

		ws.onerror = () => {};

		if (preOpened && ws.readyState === WebSocket.OPEN) {
			ws.onopen?.(new Event("open"));
			for (const ev of preMsgs) {
				ws.onmessage?.(ev);
			}
		}
	}, []);

	useEffect(() => {
		const onLocale = (ev: Event) => {
			const locale = (ev as CustomEvent<string>).detail ?? readUiLocale();
			if (locale) send({ type: "set_locale", locale });
		};
		window.addEventListener(UI_LOCALE_EVENT, onLocale);
		return () => window.removeEventListener(UI_LOCALE_EVENT, onLocale);
	}, [send]);

	useEffect(() => {
		const onStorage = (e: StorageEvent) => {
			const cwd = chat.state?.cwd;
			if (!cwd || !e.key) return;
			if (e.key === sessionsStorageKey(cwd, chat.engine)) {
				dispatch({ type: "sync_cached_sessions", sessions: readCachedSessions(cwd, chat.engine) });
			}
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [chat.state?.cwd, chat.engine]);

	useEffect(() => {
		aliveRef.current = true;
		connect();
		const watchdog = setInterval(() => {
			if (!aliveRef.current) return;
			const ws = wsRef.current;
			if (isWsOpen(ws) && Date.now() - lastBeatRef.current > 30_000) {
				ws.close();
			}
		}, 5_000);

		const onWake = () => {
			if (!aliveRef.current) return;
			if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
			const ws = wsRef.current;
			if (!ws || ws.readyState === WS_CLOSED || ws.readyState === WS_CLOSING) {
				if (timerRef.current) {
					clearTimeout(timerRef.current);
					timerRef.current = null;
				}
				connect();
				return;
			}
			if (isWsOpen(ws)) {
				if (Date.now() - lastBeatRef.current > 15_000 || !chatApi.current.chat.state) {
					ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
				}
			}
		};
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", onWake);
		}
		if (typeof window !== "undefined") {
			window.addEventListener("pageshow", onWake);
			window.addEventListener("online", onWake);
		}

		return () => {
			aliveRef.current = false;
			clearInterval(watchdog);
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			if (typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", onWake);
			}
			if (typeof window !== "undefined") {
				window.removeEventListener("pageshow", onWake);
				window.removeEventListener("online", onWake);
			}
			wsRef.current?.close();
			wsRef.current = null;
			bridgeRef.current.clear();
		};
	}, [connect]);

	useEffect(() => {
		const cwd = chat.state?.cwd;
		if (!cwd) return;
		if (!restoreRef.current) {
			restoreRef.current = true;
			const remembered = readLastCwd();
			if (remembered && remembered !== cwd) {
				send({ type: "set_cwd", path: remembered });
				return;
			}
		}
		if (lastCwdRef.current !== cwd) {
			lastCwdRef.current = cwd;
			writeLastCwd(cwd);
			if (cwd && cwd !== "@root" && cwd !== "machine-root") {
				const cached = readCachedProjects();
				const normTarget = normalizeSessionPathKey(cwd);
				const next = [
					{ path: cwd, lastUsed: 0 },
					...cached.filter((p) => normalizeSessionPathKey(p.path) !== normTarget),
				];
				writeCachedProjects(next);
			}
		}
	}, [chat.state?.cwd, send]);

	useEffect(() => {
		setAppGlobals({
			ready: chat.ready,
			status: chat.status,
			cwd: chat.state?.cwd ?? "",
			workspaceRoots: chat.state?.workspaceRoots ?? [],
			homeDir: chat.state?.homeDir ?? "",
			desktopDir: chat.state?.desktopDir ?? "",
			chatUploadMaxMb: chat.settings?.chatUploadMaxMb ?? 20,
			workspaceUploadMaxMb: chat.settings?.workspaceUploadMaxMb ?? 100,
			folderUploadMaxMb: chat.settings?.folderUploadMaxMb ?? 32,
			hiddenEngines: chat.settings?.hiddenEngines ?? [],
			...(chat.state?.engineCapabilities ? { engineCapabilities: chat.state.engineCapabilities } : {}),
		});
	}, [
		chat.ready,
		chat.status,
		chat.state?.cwd,
		chat.state?.workspaceRoots,
		chat.state?.homeDir,
		chat.state?.desktopDir,
		chat.settings?.chatUploadMaxMb,
		chat.settings?.workspaceUploadMaxMb,
		chat.settings?.folderUploadMaxMb,
		chat.settings?.hiddenEngines,
		chat.state?.engineCapabilities,
	]);

	const dismissNotice = useCallback((id: number) => dispatch({ type: "dismiss_notice", id }), []);

	const terminalCreate = useCallback(
		(meta: TerminalMeta) => {
			const current = chatApi.current.chat;
			if (
				!current.ready ||
				current.terminals.some(
					(t) =>
						t.id === meta.id &&
						(t.ownerKind ?? "client") === (meta.ownerKind ?? "client") &&
						((meta.ownerKind ?? "client") === "client" || t.conversationId === meta.conversationId),
				)
			)
				return;
			const ownerKind = meta.ownerKind ?? "client";
			const route = {
				terminalId: meta.id,
				conversationId: meta.conversationId,
				ownerKind,
				cols: meta.cols,
				rows: meta.rows,
			};
			const sent = meta.command
				? send({ type: "run_command", ...route, command: meta.command })
				: send({
						type: "terminal_create",
						...route,
						ownerKind: "client",
						title: meta.title,
						cwd: meta.cwd,
						agentBash: meta.agentBash,
						nativeCli: meta.nativeCli,
						locale: readUiLocale(),
					});
			if (sent) dispatch({ type: "terminal_add", meta: { ...meta, ownerKind } });
		},
		[send],
	);
	const terminalClose = useCallback(
		(id: string, ownerKind: TerminalOwnerKind = "client", conversationId?: string) =>
			dispatch({ type: "terminal_remove", id, ownerKind, conversationId }),
		[],
	);
	const terminalRestart = useCallback(
		(id: string, ownerKind: TerminalOwnerKind = "client", conversationId?: string) =>
			dispatch({ type: "terminal_restart", terminalId: id, ownerKind, conversationId }),
		[],
	);

	const terminalSelect = useCallback((id: string) => dispatch({ type: "terminal_active", id }), []);
	const terminalRegister = useCallback(
		(conversationId: string, id: string, writer: TerminalWriter, ownerKind: TerminalOwnerKind = "client") =>
			bridgeRef.current.register(conversationId, id, writer, ownerKind),
		[],
	);

	useLayoutEffect(() => {
		syncMessagesFromState(chat.state);
	}, [chat.state]);

	const chatApi = useRef({
		chat,
		send,
		pushNotice,
		dismissNotice,
		terminal: {
			create: terminalCreate,
			close: terminalClose,
			register: terminalRegister,
			restart: terminalRestart,
			select: terminalSelect,
		},
	});
	chatApi.current = {
		chat,
		send,
		pushNotice,
		dismissNotice,
		terminal: {
			create: terminalCreate,
			close: terminalClose,
			register: terminalRegister,
			restart: terminalRestart,
			select: terminalSelect,
		},
	};
	return chatApi.current;
}

export { reducer as _chatReducerForTest };
