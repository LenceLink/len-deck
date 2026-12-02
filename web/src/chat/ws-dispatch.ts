import type { Dispatch, MutableRefObject } from "react";
import { setAppGlobals } from "../app-globals";
import { CANVAS_LIST_EVENT } from "../canvas-mentions";
import { receiveCompactedMessages } from "../compacted-history-state";
import { notifySessionSwitch } from "../composer-bridge";
import { recordUserPrompt } from "../conversation-order";
import { openFilePreview, openFolderInBrowser } from "../file-preview-bridge";
import { earlierPageNeedsResync } from "../history-window";
import type { MessageKey } from "../i18n/catalog";
import { pruneLiveTools, pushToolDelta, pushToolStatus } from "../live-tool-store";
import { handleNativeCliEvent, resolveNativeCliControlResult } from "../native-cli-events";
import { resolvePendingQuestion, type QuestionSource } from "../pending-question";
import { resolveCatalogSyncResult } from "../plugin-host";
import { emitPluginData } from "../plugin-loader";
import { ingestPluginLogsData } from "../plugin-logs";
import { resolveNewChatResult } from "../new-chat-request";
import { attachIntentCwd, settleIntent, type PendingCwd } from "../pending-workspace";
import { phoneHost } from "../phone-control";
import {
	confirmQuestionAnswer,
	hasUnconfirmedAnswer,
	resendUnconfirmedAnswers,
	resetUnconfirmedAnswers,
} from "../question-answer-relay";
import { dispatchRemoteSshMessage } from "../remote-ssh-client";
import { receiveToolInfo } from "../tool-info-state";
import { receiveToolPrompt } from "../tool-prompt-state";
import { syncKnownInlineMarkers } from "../components/Message";
import { isMobileRuntime } from "../mobile-runtime";
import { emitTuiOverlayRender, resetTuiOverlayRender } from "../tui-overlay-bridge";
import { syncUnreadFromServer } from "../unread-conversations";
import type { ClientMessage, ServerMessage, UiPendingQuestion, UiProviderConfig } from "../types";
import type { makeTerminalBridge } from "../terminal-bridge";
import type { Action, ChatState, PresetImportState } from "./chat-types";
import {
	adoptClientId,
	clearCachedProject,
	clearCachedSession,
	clearLastCwdIfMatches,
	getClientId,
	logUnknownServerMessage,
	writeLastCwd,
} from "./chat-storage";
import { writeLocalUiLayout } from "./chat-reducer";

const WS_OPEN = typeof WebSocket !== "undefined" && WebSocket.OPEN !== undefined ? WebSocket.OPEN : 1;
const isWsOpen = (ws?: WebSocket | null): ws is WebSocket => Boolean(ws && ws.readyState === WS_OPEN);

export interface WsDispatchContext {
	dispatch: Dispatch<Action>;
	send: (msg: ClientMessage) => boolean;
	chatApi: MutableRefObject<{ chat: ChatState; [k: string]: unknown }>;
	retryRef: MutableRefObject<number>;
	wsRef: MutableRefObject<WebSocket | null>;
	ws: WebSocket;
	pendingCwdRef: MutableRefObject<PendingCwd | null>;
	bridgeRef: MutableRefObject<ReturnType<typeof makeTerminalBridge>>;
	helloSentAt: number;
	serverRunIdRef: MutableRefObject<string | null>;
	answeredQuestionsRef: MutableRefObject<Set<string>>;
	lastDeltaSeqRef: MutableRefObject<Map<string, number>>;
	questionSourceRef: MutableRefObject<QuestionSource>;
	noticeId: MutableRefObject<number>;
	syncPendingQuestion: (p: UiPendingQuestion | null | undefined, activeConversationId: string) => void;
	scheduleResync: () => void;
	noteDeltaSeq: (conversationId: string, seq: number) => void;
	t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

export function dispatchServerMessage(msg: ServerMessage, ctx: WsDispatchContext): void {
	const {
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
	} = ctx;

	switch (msg.type) {
		case "ready": {
			retryRef.current = 0;
			adoptClientId((msg as { clientId?: string }).clientId);
			const mine = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "";
			const autoReload = chatApi.current.chat.settings?.autoReload ?? true;
			if (!isMobileRuntime() && autoReload && msg.buildId && mine && msg.buildId !== mine) {
				const key = `pi-web-ui-reloaded-${msg.buildId}`;
				try {
					if (!sessionStorage.getItem(key)) {
						sessionStorage.setItem(key, "1");
						location.reload();
						return;
					}
				} catch {
					// Sandboxed device portals can deny storage. Finish the current handshake.
				}
			}
			const prevEngine = chatApi.current.chat.engine;
			if (prevEngine && msg.engine && prevEngine !== msg.engine) {
				bridgeRef.current.clear();
			}
			setAppGlobals({
				engine: msg.engine ?? "pi",
				managed: !!msg.managed,
				tabs: msg.tabs,
				appVersion: msg.appVersion,
				serverVersion: msg.serverVersion,
				service: msg.service,
				...(msg.engineCapabilities ? { engineCapabilities: msg.engineCapabilities } : {}),
				...(msg.engines ? { engines: msg.engines } : {}),
			});
			const initialLatencyMs = helloSentAt > 0 ? Math.max(0, Math.round(performance.now() - helloSentAt)) : null;
			dispatch({
				type: "ready",
				serverVersion: msg.serverVersion,
				protocolVersion: msg.protocolVersion,
				engine: msg.engine,
				appVersion: msg.appVersion,
				managed: msg.managed,
				tabs: msg.tabs,
				service: msg.service,
				latencyMs: initialLatencyMs,
				engines: msg.engines,
			});
			const runChanged = msg.runId !== undefined && msg.runId !== serverRunIdRef.current;
			if (runChanged || msg.runId === undefined) {
				serverRunIdRef.current = msg.runId ?? null;
				answeredQuestionsRef.current.clear();
				resetUnconfirmedAnswers();
				dispatch({ type: "question", question: null });
			} else {
				dispatch({ type: "question", question: null });
				resendUnconfirmedAnswers();
			}
			ws.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "list_files" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "list_models" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "list_commands" } satisfies ClientMessage));
			ws.send(JSON.stringify({ type: "get_commands" } satisfies ClientMessage));
			if (!msg.managed) {
				ws.send(JSON.stringify({ type: "check_update" } satisfies ClientMessage));
				ws.send(JSON.stringify({ type: "check_updates_all" } satisfies ClientMessage));
			}
			break;
		}
		case "snapshot":
			lastDeltaSeqRef.current = new Map();
			pendingCwdRef.current = settleIntent(pendingCwdRef.current, {
				kind: "snapshot",
				cwd: msg.state.cwd,
			});
			dispatch({ type: "snapshot", state: msg.state });
			pruneLiveTools(msg.state);
			syncPendingQuestion(msg.state.pendingQuestion, msg.state.conversationId);
			break;
		case "snapshot_delta": {
			const cur = chatApi.current.chat.state;
			if (!cur) {
				const activeWs = wsRef.current;
				if (isWsOpen(activeWs)) {
					activeWs.send(JSON.stringify({ type: "get_state" } satisfies ClientMessage));
				}
			} else if (cur.conversationId !== msg.conversationId || cur.rev !== msg.baseRev) {
				scheduleResync();
			}
			const activeId = chatApi.current.chat.activeConversationId || cur?.conversationId;
			if (activeId && msg.conversationId !== activeId) {
				break;
			}
			dispatch({ type: "snapshot_delta", msg });
			syncPendingQuestion(msg.state.pendingQuestion, activeId || msg.conversationId);
			break;
		}
		case "earlier_messages": {
			const ui = chatApi.current.chat.state;
			if (ui?.conversationId !== msg.conversationId) break;
			if (earlierPageNeedsResync(ui, msg)) {
				scheduleResync();
				break;
			}
			dispatch({ type: "earlier_messages", msg });
			break;
		}
		case "tool_delta":
			noteDeltaSeq(msg.conversationId, msg.seq);
			pushToolDelta(msg.toolCallId, msg.toolName, msg.delta, msg.mode);
			break;
		case "tool_status":
			pushToolStatus(msg);
			break;
		case "message_delta": {
			noteDeltaSeq(msg.conversationId, msg.seq);
			dispatch({ type: "message_delta", msg });
			break;
		}
		case "subagent_handoff": {
			break;
		}
		case "notice": {
			const id = ++noticeId.current;
			if (msg.level === "error" || msg.level === "warning") {
				dispatch({ type: "transition_clear" });
			}
			dispatch({
				type: "notice",
				notice: { id, level: msg.level, text: msg.text, textEn: msg.textEn },
			});
			break;
		}
		case "prompt_queued": {
			dispatch({ type: "prompt_queued", conversationId: msg.conversationId, text: msg.text });
			break;
		}
		case "transition_progress":
			pendingCwdRef.current = settleIntent(pendingCwdRef.current, {
				kind: "transition",
				transitionKind: msg.kind,
				phase: msg.phase,
				target: msg.target,
			});
			dispatch({ type: "transition_progress", msg });
			break;
		case "engines_status":
			setAppGlobals({ engines: msg.engines });
			dispatch({ type: "engines_status", engines: msg.engines });
			break;
		case "sessions":
			dispatch({ type: "sessions", sessions: msg.sessions, cwd: msg.cwd, hasMore: msg.hasMore });
			break;
		case "unread_state":
			syncUnreadFromServer(msg.unreadKeys);
			break;
		case "native_cli_prompt_submitted": {
			const current = chatApi.current.chat;
			const conversation = current.conversations.find(
				(c) => c.id === msg.conversationId || c.sessionId === msg.sessionId,
			);
			if (conversation) {
				recordUserPrompt(
					{
						engine: current.engine,
						cwd: conversation.cwd,
						conversationId: conversation.id,
						sessionId: msg.sessionId,
						sessionFile: conversation.sessionFile,
					},
					current.conversations,
					msg.eventId,
				);
			}
			break;
		}
		case "conversations":
			dispatch({
				type: "conversations",
				conversations: msg.conversations,
				activeId: msg.activeId,
				elsewhere: msg.elsewhere,
			});
			break;
		case "projects":
			dispatch({ type: "projects", projects: msg.projects });
			break;
		case "sandbox_diff":
			dispatch({ type: "sandbox_diff", diff: msg.diff });
			break;
		case "files":
			dispatch({ type: "files", files: msg });
			break;
		case "canvas_list_result":
			window.dispatchEvent(new CustomEvent(CANVAS_LIST_EVENT, { detail: msg }));
			break;
		case "file_upload_result":
			window.dispatchEvent(new CustomEvent("pi:file-upload-result", { detail: msg }));
			break;
		case "file_changed":
			dispatch({ type: "file_changed", path: msg.path });
			break;
		case "file_content":
			dispatch({ type: "file_content", content: msg });
			break;
		case "open_path_result":
			// 服务端解析 Markdown 链接目标后，文件打开预览，目录切到右侧文件面板对应路径
			if (msg.kind === "file") {
				const lineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(msg.path);
				const cleanPath = lineMatch ? msg.path.slice(0, lineMatch.index) : msg.path;
				const startLine = lineMatch ? Number(lineMatch[1]) : undefined;
				const endLine = lineMatch?.[2] ? Number(lineMatch[2]) : undefined;
				openFilePreview({ path: cleanPath, name: msg.name, startLine, endLine });
			} else if (msg.kind === "dir") {
				if (!openFolderInBrowser(msg.path)) {
					window.dispatchEvent(new CustomEvent("pi-open-dir", { detail: { path: msg.path } }));
				}
			}
			break;
		case "models":
			dispatch({ type: "models", models: msg.models, loading: false });
			break;
		case "models_config":
			dispatch({ type: "models_config", providers: msg.providers });
			break;
		case "providers_status":
			dispatch({ type: "providers_status", providers: msg.providers });
			break;
		case "provider_keys":
			dispatch({ type: "provider_keys", keys: msg.keys });
			break;
		case "default_model":
			dispatch({ type: "default_model", modelId: msg.modelId });
			break;
		case "provider_oauth_started":
		case "provider_oauth_flows":
		case "provider_oauth_prompt":
		case "provider_oauth_event":
		case "provider_oauth_result":
		case "provider_oauth_logout_result":
			dispatch({ type: "provider_oauth", message: msg });
			break;
		case "fetch_models_result":
			dispatch({
				type: "fetch_models_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					models: msg.models,
					error: msg.error,
				},
			});
			break;
		case "test_model_connection_result":
			dispatch({
				type: "test_model_connection_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					latencyMs: msg.latencyMs,
					error: msg.error,
				},
			});
			break;
		case "enrich_models_progress":
			dispatch({
				type: "enrich_models_progress",
				progress: {
					reqId: msg.reqId,
					phase: msg.phase,
					current: msg.current,
					total: msg.total,
					message: msg.message,
				},
			});
			break;
		case "enrich_models_result":
			dispatch({
				type: "enrich_models_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					results: msg.results,
					error: msg.error,
				},
			});
			break;
		case "refresh_provider_result":
			dispatch({
				type: "refresh_provider_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					added: msg.added,
					total: msg.total,
					error: msg.error,
				},
			});
			break;
		case "refresh_builtin_result":
			dispatch({
				type: "refresh_builtin_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					error: msg.error,
				},
			});
			break;
		case "append_builtin_result":
			dispatch({
				type: "append_builtin_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					error: msg.error,
				},
			});
			break;
		case "clone_provider_result":
			dispatch({
				type: "clone_provider_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					config: msg.config,
					configs: (msg as { configs?: UiProviderConfig[] }).configs,
					error: msg.error,
				},
			});
			break;
		case "scm_data":
			dispatch({ type: "scm_data", data: msg });
			break;
		case "search_files_result":
			dispatch({
				type: "file_search_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					results: msg.results,
					truncated: msg.truncated,
				},
			});
			break;
		case "session_search_results":
			dispatch({
				type: "session_search_result",
				result: {
					reqId: msg.reqId,
					ok: msg.ok,
					results: msg.results,
				},
			});
			break;
		case "scm_changed":
			dispatch({ type: "scm_changed" });
			break;
		case "extension_inventory_changed":
			dispatch({ type: "extension_inventory_changed" });
			break;
		case "tool_info":
			receiveToolInfo(msg);
			break;
		case "tool_prompt":
			receiveToolPrompt(msg);
			break;
		case "compacted_messages_result":
			receiveCompactedMessages(msg);
			break;
		case "heartbeat":
			if (msg.hostMetrics || typeof msg.latencyMs === "number") {
				dispatch({
					type: "host_metrics",
					metrics: msg.hostMetrics,
					latencyMs: typeof msg.latencyMs === "number" ? msg.latencyMs : undefined,
				});
			}
			break;
		case "install_result":
			dispatch({ type: "install_result", result: msg });
			break;
		case "path_completions":
			dispatch({ type: "path_completions", completions: msg.completions });
			break;
		case "update_status":
			dispatch({ type: "update_status", status: msg });
			break;
		case "update_status_all":
			dispatch({ type: "update_status_all", items: msg.items, piSdk: msg.piSdk });
			break;
		case "widgets":
			dispatch({ type: "widgets", widgets: msg.widgets });
			break;
		case "statuses":
			dispatch({ type: "statuses", statuses: msg.statuses });
			break;
		case "dialog":
			dispatch({
				type: "dialog",
				dialog: {
					id: msg.id,
					kind: msg.kind,
					title: msg.title,
					args: msg.args,
					code: msg.code,
				},
			});
			break;
		case "dialog_closed":
			dispatch({ type: "dialog", dialog: null });
			break;
		case "tui_overlay_open":
			resetTuiOverlayRender(msg.id);
			dispatch({
				type: "tui_overlay",
				overlay: {
					id: msg.id,
					title: msg.title,
					cols: msg.cols,
					rows: msg.rows,
					initialAnsi: msg.initialAnsi,
				},
			});
			break;
		case "tui_overlay_render":
			emitTuiOverlayRender(msg.id, msg.ansi);
			break;
		case "tui_overlay_close":
			resetTuiOverlayRender();
			dispatch({ type: "tui_overlay", overlay: null });
			break;
		case "global_interactions":
			dispatch(msg);
			break;
		case "question_pending":
			if (msg.global) {
				dispatch({ type: "global_question", id: msg.id, owner: msg.owner, question: msg });
				break;
			}
			questionSourceRef.current = "live";
			dispatch({
				type: "question",
				question: {
					id: msg.id,
					...(msg.deadline !== undefined ? { deadline: msg.deadline } : {}),
					questions: msg.questions,
					...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
					...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
				},
			});
			break;
		case "tool_approval_pending":
			if (msg.global) {
				dispatch({ type: "global_approval", id: msg.id, owner: msg.owner, approval: msg });
				break;
			}
			dispatch({
				type: "tool_approval",
				approval: {
					id: msg.id,
					toolCallId: msg.toolCallId,
					toolName: msg.toolName,
					params: msg.params,
					reason: msg.reason,
					reasonEn: msg.reasonEn,
					...(msg.category ? { category: msg.category } : {}),
					...(msg.hits ? { hits: msg.hits } : {}),
					...(msg.parentTool ? { parentTool: msg.parentTool } : {}),
					...(msg.conversationId !== undefined ? { conversationId: msg.conversationId } : {}),
					...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
					...(msg.scopeless ? { scopeless: true } : {}),
				},
			});
			break;
		case "tool_approval_resolved":
			if (msg.global) {
				dispatch({ type: "global_approval", id: msg.id, owner: msg.owner });
				break;
			}
			dispatch({ type: "tool_approval", approval: null, resolvedId: msg.id });
			break;
		case "question_retracted": {
			confirmQuestionAnswer(msg.id, msg.owner);
			dispatch({ type: "question_queue_answered", id: msg.id, owner: msg.owner });
			if (msg.global) {
				dispatch({ type: "global_question", id: msg.id, owner: msg.owner });
				break;
			}
			if (chatApi.current.chat.remoteQuestion?.id === msg.id) {
				dispatch({ type: "remote_question", question: null });
			}
			const cur = chatApi.current.chat.question;
			if (cur && cur.id === msg.id) {
				answeredQuestionsRef.current.add(msg.id);
				if (answeredQuestionsRef.current.size > 64) {
					const oldest = answeredQuestionsRef.current.values().next().value;
					if (oldest !== undefined) answeredQuestionsRef.current.delete(oldest);
				}
				questionSourceRef.current = "live";
				dispatch({ type: "question", question: null });
			}
			break;
		}
		case "question_queue":
			dispatch({ type: "question_queue", questions: msg.questions });
			break;
		case "elsewhere_question":
			dispatch({
				type: "remote_question",
				question: {
					owner: msg.owner,
					convId: msg.convId,
					id: msg.id,
					questions: msg.questions,
					...(msg.conversationTitle !== undefined ? { conversationTitle: msg.conversationTitle } : {}),
				},
			});
			break;
		case "page_request": {
			void (async () => {
				const host = (
					window as unknown as {
						__piWebUiHost?: {
							pageCall?: (opts: {
								op: string;
								args?: Record<string, unknown>;
								target?: string;
								timeoutMs?: number;
							}) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
						};
					}
				).__piWebUiHost;
				let res: { ok: boolean; result?: unknown; error?: string };
				if (!host?.pageCall) {
					res = { ok: false, error: t("pageBridgeUnavailable") };
				} else {
					try {
						res = await host.pageCall({
							op: msg.op,
							...(msg.args === undefined ? {} : { args: msg.args }),
							...(msg.target ? { target: msg.target } : {}),
							timeoutMs: msg.timeoutMs,
						});
					} catch (err) {
						res = { ok: false, error: err instanceof Error ? err.message : String(err) };
					}
				}
				send({
					type: "page_response",
					id: msg.id,
					ok: res.ok === true,
					...(res.ok === true
						? res.result === undefined
							? {}
							: { result: res.result }
						: { error: res.error ?? t("pageActionFailed") }),
				});
			})();
			break;
		}
		case "phone_request": {
			void (async () => {
				const call = phoneHost();
				let res: { ok: boolean; result?: unknown; error?: string };
				if (!call) {
					res = { ok: false, error: t("phoneBridgeUnavailable") };
				} else {
					try {
						res = await call({
							op: msg.op,
							...(msg.args === undefined ? {} : { args: msg.args }),
							timeoutMs: msg.timeoutMs,
						});
					} catch (err) {
						res = { ok: false, error: err instanceof Error ? err.message : String(err) };
					}
				}
				send({
					type: "phone_response",
					id: msg.id,
					ok: res.ok === true,
					...(res.ok === true
						? res.result === undefined
							? {}
							: { result: res.result }
						: { error: res.error ?? t("phoneActionFailed") }),
				});
			})();
			break;
		}
		case "native_cli_event":
			handleNativeCliEvent(msg);
			break;
		case "terminal_cli_control_result":
			resolveNativeCliControlResult(msg);
			break;
		case "terminal_cli_paste_result":
			dispatch({ type: "terminal_cli_paste_result", result: msg });
			break;
		case "terminal_output":
			bridgeRef.current.write(
				msg.conversationId ?? "",
				msg.terminalId,
				msg.data,
				msg.reset,
				msg.ownerKind ?? "client",
			);
			break;
		case "terminal_exit":
			dispatch({
				type: "terminal_exit",
				conversationId: msg.conversationId,
				ownerKind: msg.ownerKind,
				terminalId: msg.terminalId,
				exitCode: msg.exitCode,
			});
			break;
		case "terminal_list":
			bridgeRef.current.reconcile(msg.conversationId ?? chatApi.current.chat.activeConversationId, msg.terminals);
			dispatch({
				type: "terminal_list",
				conversationId: msg.conversationId,
				terminals: msg.terminals,
			});
			break;
		case "commands":
			dispatch({
				type: "commands",
				commands: msg.commands,
				path: msg.path,
			});
			break;
		case "slash_commands":
			dispatch({ type: "slash_commands", commands: msg.commands });
			break;
		case "goal_status":
			dispatch({ type: "goal_status", status: msg.status });
			break;
		case "plan_updated":
			dispatch({ type: "plan_updated", conversationId: msg.conversationId, plan: msg.plan });
			break;
		case "settings_state":
			if (msg.settings?.markers) {
				syncKnownInlineMarkers(msg.settings.markers.map((m) => m.name));
			}
			dispatch({ type: "settings", settings: msg.settings });
			break;
		case "mcp_servers":
			dispatch({
				type: "mcp_servers",
				servers: msg.servers,
				globalConfigPath: msg.globalConfigPath,
				projectConfigPath: msg.projectConfigPath,
			});
			break;
		case "mcp_oauth_result":
			dispatch({ type: "mcp_oauth_result", result: msg });
			break;
		case "mcp_market_result":
			dispatch({ type: "mcp_market_result", result: msg });
			break;
		case "skill_market_result":
			dispatch({ type: "skill_market_result", result: msg });
			break;
		case "skill_content_result":
			dispatch({ type: "skill_content_result", result: msg });
			break;
		case "bg_servers":
			dispatch({ type: "bg_servers", servers: msg.servers });
			break;
		case "project_scripts":
			dispatch({ type: "project_scripts", cwd: msg.cwd, scripts: msg.scripts });
			break;
		case "scheduler_tasks":
			dispatch({ type: "scheduler_tasks", tasks: msg.tasks });
			break;
		case "plugin_panel_items":
			dispatch({ type: "plugin_panel_items", groups: msg.groups });
			break;
		case "plugins":
			dispatch({ type: "plugins", plugins: msg.plugins, epoch: msg.epoch });
			break;
		case "extension_inventory_data":
			dispatch({ type: "extension_inventory", entries: msg.entries ?? [] });
			break;
		case "plugin_updates":
			dispatch({ type: "plugin_updates", updates: msg.updates });
			break;
		case "plugin_catalog":
			dispatch({ type: "plugin_catalog", entries: msg.entries, epoch: msg.epoch });
			break;
		case "plugin_grants":
			dispatch({ type: "plugin_grants", grants: msg.grants });
			break;
		case "plugin_permissions":
			dispatch({ type: "plugin_permissions", grants: msg.grants });
			break;
		case "plugin_permission_request":
			dispatch({
				type: "plugin_permission_request",
				req: {
					id: msg.id,
					pluginId: msg.pluginId,
					family: msg.family,
					...(msg.hosts ? { hosts: msg.hosts } : {}),
					...(msg.models ? { models: msg.models } : {}),
					...(msg.reason ? { reason: msg.reason } : {}),
				},
			});
			break;
		case "plugin_permission_resolved":
			dispatch({ type: "plugin_permission_resolved", id: msg.id });
			break;
		case "plugin_path_request":
			dispatch({
				type: "plugin_path_request",
				req: {
					id: msg.id,
					pluginId: msg.pluginId,
					path: msg.path,
					...(msg.reason ? { reason: msg.reason } : {}),
				},
			});
			break;
		case "plugin_dom_consent_request":
			if (msg.from === getClientId()) {
				ws.send(
					JSON.stringify({
						type: "plugin_dom_consent_response",
						id: msg.id,
						ok: true,
					} satisfies ClientMessage),
				);
			}
			break;
		case "plugin_job":
			dispatch({
				type: "plugin_job",
				job: {
					jobId: msg.jobId,
					action: msg.action,
					pluginId: msg.pluginId,
					phase: msg.phase,
					...(msg.ok === undefined ? {} : { ok: msg.ok }),
					...(msg.error ? { error: msg.error } : {}),
					...(msg.output ? { output: msg.output } : {}),
				},
				...(msg.line ? { line: msg.line } : {}),
			});
			break;
		case "plugin_install_inspect_result":
			dispatch({
				type: "plugin_install_inspect_result",
				result: {
					requestId: String(msg.requestId ?? ""),
					source: String(msg.source ?? ""),
					kind: msg.kind,
					suggestedId: String(msg.suggestedId ?? ""),
					installed: msg.installed === true,
					...(msg.problem ? { problem: msg.problem } : {}),
					...(msg.detail ? { detail: msg.detail } : {}),
					...(msg.manifest ? { manifest: msg.manifest } : {}),
				},
			});
			break;
		case "new_chat_result":
			resolveNewChatResult(msg);
			break;
		case "plugin_catalog_sync_result":
			resolveCatalogSyncResult(msg);
			dispatch({
				type: "plugin_catalog_sync_result",
				result: {
					requestId: String(msg.requestId ?? ""),
					ok: msg.ok === true,
					...(msg.error ? { error: msg.error } : {}),
					...(msg.entries ? { entryCount: msg.entries.length } : {}),
					...(msg.installed ? { installed: msg.installed } : {}),
				},
			});
			break;
		case "preset_export_result":
			dispatch({
				type: "preset_export_result",
				result: {
					...(msg.requestId ? { requestId: msg.requestId } : {}),
					ok: msg.ok === true,
					...(msg.name ? { name: msg.name } : {}),
					...(msg.fileName ? { fileName: msg.fileName } : {}),
					...(msg.json ? { json: msg.json } : {}),
					...(msg.error ? { error: msg.error } : {}),
				},
			});
			break;
		case "preset_import_result": {
			const id = String(msg.requestId ?? "");
			const source: PresetImportState["source"] = id.startsWith("url:")
				? "url"
				: id.startsWith("file:")
					? "file"
					: "paste";
			dispatch({
				type: "preset_import_result",
				source,
				result: {
					...(msg.requestId ? { requestId: msg.requestId } : {}),
					ok: msg.ok === true,
					dryRun: msg.dryRun === true,
					...(msg.preview ? { preview: msg.preview } : {}),
					...(msg.applied !== undefined ? { applied: msg.applied } : {}),
					...(msg.applyError ? { applyError: msg.applyError } : {}),
					...(msg.applyDeferred ? { applyDeferred: true } : {}),
					...(msg.error ? { error: msg.error } : {}),
				},
			});
			break;
		}
		case "preset_catalog_result":
			dispatch({
				type: "preset_catalog_result",
				result: {
					...(msg.requestId ? { requestId: msg.requestId } : {}),
					ok: msg.ok === true,
					entries: msg.entries ?? [],
					source: msg.source ?? "",
					cached: msg.cached === true,
					fetchedAt: msg.fetchedAt ?? 0,
					...(msg.error ? { error: msg.error } : {}),
				},
			});
			break;
		case "preset_share_result":
			dispatch({
				type: "preset_share_result",
				result: {
					...(msg.requestId ? { requestId: msg.requestId } : {}),
					ok: msg.ok === true,
					...(msg.method ? { method: msg.method } : {}),
					...(msg.url ? { url: msg.url } : {}),
					...(msg.name ? { name: msg.name } : {}),
					...(msg.json ? { json: msg.json } : {}),
					...(msg.error ? { error: msg.error } : {}),
				},
			});
			break;
		case "dsh_patches":
			dispatch({ type: "dsh_patches", patchDir: msg.patchDir, files: msg.files });
			break;
		case "dsh_market_data":
			dispatch(msg);
			break;
		case "dsh_presets":
			dispatch({ type: "dsh_presets", presets: msg.presets, defaultPreset: msg.defaultPreset });
			break;
		case "dsh_permission":
			dispatch({ type: "dsh_permission", options: msg.options, defaultPreset: msg.defaultPreset });
			break;
		case "claude_permission":
			dispatch({ type: "claude_permission", modes: msg.modes, current: msg.current });
			break;
		case "plugin_data":
			if (!ingestPluginLogsData(msg.pluginId, msg.payload)) emitPluginData(msg.pluginId, msg.payload);
			break;
		case "remote_ssh_probe_result":
		case "remote_ssh_list_dir_result":
		case "remote_ssh_install_result":
		case "remote_ssh_profiles_result":
			dispatchRemoteSshMessage(msg);
			break;
		default:
			// 未处理的服务端消息：去抖 debug 一条，不再静默吞掉（issue #980）。
			logUnknownServerMessage(msg.type);
			break;
	}
}
