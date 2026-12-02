import { updateApprovalQueue } from "../pending-queue";
import { applyMessageDelta } from "../message-delta";
import { mergeEarlierPage } from "../history-window";
import { enqueueNotice } from "../notice-policy";
import { pruneLiveTools, pushToolDelta, pushToolStatus } from "../live-tool-store";
import {
	initialProviderOAuthState,
	reduceProviderOAuthState,
} from "../provider-oauth-state";
import { PROTOCOL_VERSION } from "../protocol-version";
import {
	markOptimisticPromptEchoQueued,
	reconcileOptimisticPromptEchoes,
	reconcileOptimisticQueue,
	recordOptimisticPromptEcho,
	recordOptimisticQueueAdd,
	recordOptimisticQueueRemove,
	rollbackUnconfirmedOptimisticAdds,
} from "../optimistic-queue";
import {
	normalizeSessionPathKey,
	readCachedSessions,
	writeCachedProjects,
	writeCachedSessions,
} from "./chat-storage";
import type {
	GoalStatus,
	ToolStatus,
	UiLayoutPrefs,
	UiPluginUpdateInfo,
	UiSettingsState,
	UiState,
} from "../types";
import type { Action, ChatState, Notice, PluginJobState, TerminalMeta } from "./chat-types";

const LOCAL_UI_LAYOUT_KEY = "pi-web-ui:ui-layout";

function readLocalUiLayout(): UiLayoutPrefs | null {
	try {
		const raw = localStorage.getItem(LOCAL_UI_LAYOUT_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as UiLayoutPrefs)
			: null;
	} catch {
		return null;
	}
}

export function writeLocalUiLayout(layout: UiLayoutPrefs): void {
	try {
		localStorage.setItem(LOCAL_UI_LAYOUT_KEY, JSON.stringify(layout));
	} catch {}
}

function applyLocalUiLayout(settings: UiSettingsState): UiSettingsState {
	const local = readLocalUiLayout();
	return local ? { ...settings, uiLayout: local } : settings;
}

const MAX_LIVE_OUTPUT = 200_000;
const LIVE_OMIT_MARK = "LIVE_OMIT";

export const DEFAULT_GOAL: GoalStatus = {
	conversationId: null,
	goal: null,
	reviewModel: null,
	maxRounds: 3,
	locked: true,
	reviewing: false,
	round: 0,
	status: "",
	verdict: "pending",
	wizard: {
		active: false,
		draft: "",
		model: null,
		step: 0,
		maxSteps: 6,
		status: "",
	},
};

function pruneLiveOutputs(
	live: Map<string, { toolName: string; text: string }>,
	state: UiState,
): Map<string, { toolName: string; text: string }> {
	const completed = new Set<string>();
	for (const m of state.messages) {
		if (m.role === "toolResult" && m.toolCallId) completed.add(m.toolCallId);
		if (m.role === "bashExecution") completed.add(`bash-${m.id}`);
	}
	let changed = false;
	for (const id of live.keys()) {
		if (completed.has(id)) {
			live.delete(id);
			changed = true;
		}
	}
	return changed ? new Map(live) : live;
}

function pruneToolStatuses(statuses: Map<string, ToolStatus>, state: UiState): Map<string, ToolStatus> {
	if (statuses.size === 0) return statuses;
	const landed = new Set<string>();
	for (const m of state.messages) {
		if (m.role === "toolResult" && m.toolCallId) landed.add(m.toolCallId);
	}
	let changed = false;
	for (const id of statuses.keys()) {
		if (landed.has(id)) {
			statuses.delete(id);
			changed = true;
		}
	}
	return changed ? new Map(statuses) : statuses;
}

function updateGlobalPending<T extends { id: string; owner?: string }>(
	items: T[],
	id: string,
	owner: string | undefined,
	item?: T,
): T[] {
	const next = items.filter((entry) => entry.id !== id || entry.owner !== owner);
	if (item) next.push(item);
	return next;
}

export function reducer(state: ChatState, action: Action): ChatState {
	switch (action.type) {
		case "status":
			return {
				...state,
				status: action.status,
				ready: action.status === "open" ? state.ready : false,
				terminals: action.status === "closed" ? [] : state.terminals,
				hostMetrics: action.status === "closed" ? null : state.hostMetrics,
				latencyMs: action.status === "open" ? state.latencyMs : null,
			};
		case "sync_cached_sessions":
			return { ...state, sessions: action.sessions };
		case "host_metrics":
			return {
				...state,
				...(action.metrics !== undefined ? { hostMetrics: action.metrics } : {}),
				...(action.latencyMs !== undefined ? { latencyMs: action.latencyMs } : {}),
			};
		case "ready": {
			const engineChanged = Boolean(state.engine && action.engine && state.engine !== action.engine);
			return {
				...state,
				serverVersion: action.serverVersion,
				engine: action.engine,
				appVersion: action.appVersion,
				managed: action.managed === true,
				tabs: action.tabs,
				ready: true,
				...(action.engines ? { engines: action.engines } : {}),
				...(engineChanged
					? ({
							models: [],
							dsh: null,
							dshPatches: null,
							dshMarket: null,
							dshPresets: null,
							dshPermission: null,
							claudePermission: null,
							questionQueue: null,
							question: null,
							remoteQuestion: null,
						} satisfies Partial<ChatState>)
					: action.engine && action.engine !== "pi" && state.questionQueue !== null
						? ({ questionQueue: null } satisfies Partial<ChatState>)
						: {}),
				...(typeof action.latencyMs === "number" && state.latencyMs == null ? { latencyMs: action.latencyMs } : {}),
				protocolMismatch: action.protocolVersion !== undefined && action.protocolVersion !== PROTOCOL_VERSION,
			};
		}
		case "snapshot": {
			const prevCwd = state.state?.cwd;
			const prevConvId = state.state?.conversationId;
			const nextCwd = action.state.cwd;
			let nextSessions = state.sessions;
			if (nextCwd && nextCwd !== prevCwd) {
				nextSessions = readCachedSessions(nextCwd, state.engine);
			}
			const normPath = (s?: string) => (s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			let nextTransition = state.transition;
			if (nextTransition) {
				const normTarget = normPath(nextTransition.target);
				const normSessionFile = normPath(action.state.sessionFile);
				const normConvId = normPath(action.state.conversationId);
				const normSessionId = normPath(action.state.sessionId);

				if (nextTransition.phase === "done" || nextTransition.phase === "error") {
					nextTransition = null;
				} else if (nextTransition.kind === "cwd" && normPath(action.state.cwd) === normTarget) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "session" &&
					(normSessionFile === normTarget ||
						normSessionId === normTarget ||
						normConvId === normTarget ||
						(normSessionId && (normSessionId.includes(normTarget) || normTarget.includes(normSessionId))) ||
						(normSessionFile &&
							(normSessionFile.includes(normTarget) ||
								normSessionFile.endsWith("/" + normTarget) ||
								normTarget.endsWith("/" + normSessionFile))))
				) {
					nextTransition = null;
				} else if (nextTransition.kind === "conversation" && normConvId === normTarget) {
					nextTransition = null;
				} else if (
					nextTransition.kind === "new_chat" &&
					(!prevConvId || action.state.conversationId !== prevConvId || action.state.messages.length === 0)
				) {
					nextTransition = null;
				}
			}
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, action.state);
			const reconciled = reconcileOptimisticQueue(echoReconciled.tracker, echoReconciled.state);
			return {
				...state,
				ready: true,
				state: reconciled.state,
				optimisticQueue: reconciled.tracker,
				transition: nextTransition,
				sessions: nextSessions,
				approval: reconciled.state.pendingApproval ?? null,
				approvals:
					reconciled.state.pendingApprovals ??
					(reconciled.state.pendingApproval ? [reconciled.state.pendingApproval] : []),
				activeConversationId: reconciled.state.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, reconciled.state),
				toolStatuses: pruneToolStatuses(state.toolStatuses, reconciled.state),
			};
		}
		case "earlier_messages": {
			const ui = state.state;
			const d = action.msg;
			if (!ui || ui.conversationId !== d.conversationId) return state;
			const merged = mergeEarlierPage(ui, d);
			return merged ? { ...state, state: merged } : state;
		}
		case "snapshot_delta": {
			const ui = state.state;
			const d = action.msg;
			if (!ui || ui.conversationId !== d.conversationId || ui.rev !== d.baseRev) return state;
			const rawMerged: UiState = {
				...ui,
				...d.state,
				messages: d.appended.length > 0 ? [...ui.messages, ...d.appended] : ui.messages,
			};
			const echoReconciled = reconcileOptimisticPromptEchoes(state.optimisticQueue, rawMerged);
			const reconciled = reconcileOptimisticQueue(echoReconciled.tracker, echoReconciled.state);
			const merged = reconciled.state;
			return {
				...state,
				ready: true,
				state: merged,
				optimisticQueue: reconciled.tracker,
				approval: merged.pendingApproval !== undefined ? (merged.pendingApproval ?? null) : state.approval,
				approvals: merged.pendingApprovals ?? state.approvals,
				activeConversationId: merged.conversationId,
				liveOutputs: pruneLiveOutputs(state.liveOutputs, merged),
				toolStatuses: pruneToolStatuses(state.toolStatuses, merged),
			};
		}
		case "optimistic_queue_add": {
			const goalReviewing =
				state.goal.reviewing &&
				Boolean(state.state?.conversationId && state.goal.conversationId === state.state.conversationId);
			const res = recordOptimisticQueueAdd(state.optimisticQueue, state.state, {
				text: action.text,
				attachments: action.attachments,
				queue: action.queue,
				engine: state.engine,
				agySteerOnSend: state.settings?.agySteerOnSend,
				goalReviewing,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return {
				...state,
				optimisticQueue: res.tracker,
				state: res.state,
			};
		}
		case "optimistic_queue_remove": {
			const res = recordOptimisticQueueRemove(state.optimisticQueue, state.state, {
				kind: action.kind,
				text: action.text,
				index: action.index,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return {
				...state,
				optimisticQueue: res.tracker,
				state: res.state,
			};
		}
		case "optimistic_prompt_echo": {
			const res = recordOptimisticPromptEcho(state.optimisticQueue, state.state, {
				text: action.text,
				attachments: action.attachments,
			});
			if (res.tracker === state.optimisticQueue && res.state === state.state) return state;
			return {
				...state,
				optimisticQueue: res.tracker,
				state: res.state,
			};
		}
		case "prompt_queued": {
			// 服务端确认这条消息已进队列（压缩期间）：回显气泡不再按 TTL 回收。
			const tracker = markOptimisticPromptEchoQueued(state.optimisticQueue, action.conversationId, action.text);
			if (tracker === state.optimisticQueue) return state;
			return { ...state, optimisticQueue: tracker };
		}
		case "tool_approval":
			return {
				...state,
				approval: action.approval,
				approvals: updateApprovalQueue(state.approvals, action.approval, action.resolvedId),
			};
		case "tool_delta": {
			const prev = state.liveOutputs.get(action.toolCallId);
			const prevText = prev?.text ?? "";
			let text: string;
			if (action.mode === "replace") {
				text = action.delta;
			} else if (prevText.length > 0 && action.delta.startsWith(prevText)) {
				text = action.delta;
			} else {
				text = prevText + action.delta;
			}

			const capped =
				text.length > MAX_LIVE_OUTPUT
					? `…[${LIVE_OMIT_MARK}:${text.length - MAX_LIVE_OUTPUT}]…\n` + text.slice(text.length - MAX_LIVE_OUTPUT)
					: text;
			const liveOutputs = new Map(state.liveOutputs);
			liveOutputs.set(action.toolCallId, {
				toolName: action.toolName,
				text: capped,
			});
			return { ...state, liveOutputs };
		}
		case "message_delta": {
			const ui = state.state;
			if (!ui || ui.conversationId !== action.msg.conversationId) return state;
			return { ...state, state: applyMessageDelta(ui, action.msg) };
		}
		case "tool_status":
			return {
				...state,
				toolStatuses: new Map(state.toolStatuses).set(action.status.toolCallId, action.status),
			};
		case "notice": {
			const nextNotices = enqueueNotice(state.notices, action.notice);
			const shouldRollback =
				(action.notice.level === "error" || action.notice.level === "warning") && state.optimisticQueue.adds.length > 0;
			const rolled = shouldRollback
				? rollbackUnconfirmedOptimisticAdds(state.optimisticQueue, state.state)
				: { tracker: state.optimisticQueue, state: state.state };
			if (nextNotices === state.notices && rolled.tracker === state.optimisticQueue) return state;
			return {
				...state,
				notices: nextNotices,
				optimisticQueue: rolled.tracker,
				state: rolled.state,
			};
		}
		case "dismiss_notice":
			return {
				...state,
				notices: state.notices.filter((n) => n.id !== action.id),
			};
		case "engines_status":
			return { ...state, engines: action.engines };
		case "sessions": {
			const targetCwd = action.cwd ?? (action as any).targetCwd;
			const isCurrent = !targetCwd || normalizeSessionPathKey(targetCwd) === normalizeSessionPathKey(state.state?.cwd);
			const withHasMore = (key: string) => {
				const prev = state.projectSessionsHasMore ?? {};
				if (Boolean(prev[key]) === Boolean(action.hasMore)) return state.projectSessionsHasMore;
				const next = { ...prev };
				if (action.hasMore) next[key] = true;
				else delete next[key];
				return next;
			};
			if (isCurrent) {
				writeCachedSessions(state.state?.cwd, action.sessions, state.engine);
				const normCurrent = normalizeSessionPathKey(state.state?.cwd);
				return {
					...state,
					sessions: action.sessions,
					projectSessions: normCurrent
						? {
								...(state.projectSessions ?? {}),
								[normCurrent]: action.sessions,
							}
						: state.projectSessions,
					projectSessionsHasMore: normCurrent ? withHasMore(normCurrent) : state.projectSessionsHasMore,
				};
			}
			writeCachedSessions(targetCwd, action.sessions, state.engine);
			const normTarget = normalizeSessionPathKey(targetCwd);
			return {
				...state,
				projectSessions: {
					...(state.projectSessions ?? {}),
					[normTarget]: action.sessions,
				},
				projectSessionsHasMore: withHasMore(normTarget),
			};
		}
		case "conversations":
			return {
				...state,
				conversations: action.conversations,
				elsewhere: action.elsewhere ?? [],
				activeConversationId: action.activeId,
			};
		case "projects": {
			let nextProjects = action.projects;
			const curCwd = state.state?.cwd;
			if (curCwd && curCwd !== "@root" && curCwd !== "machine-root") {
				const curNorm = normalizeSessionPathKey(curCwd);
				if (!nextProjects.some((p) => normalizeSessionPathKey(p.path) === curNorm)) {
					nextProjects = [{ path: curCwd, lastUsed: 0 }, ...nextProjects];
				}
			}
			writeCachedProjects(nextProjects);
			return { ...state, projects: nextProjects };
		}
		case "sandbox_diff":
			return { ...state, sandboxDiff: action.diff };
		case "files":
			return { ...state, files: action.files };
		case "file_changed":
			return { ...state, fileChanged: { path: action.path } };
		case "file_content":
			return { ...state, fileContent: action.content };
		case "models":
			return { ...state, models: action.models, modelsLoading: action.loading };
		case "models_config":
			return { ...state, modelsConfig: action.providers };
		case "providers_status":
			return { ...state, providers: action.providers };
		case "provider_keys":
			return { ...state, providerKeys: action.keys };
		case "default_model":
			return { ...state, defaultModel: action.modelId };
		case "provider_oauth": {
			const oauth = reduceProviderOAuthState(
				{ flows: state.providerOAuthFlows, results: state.providerOAuthResults },
				action.message,
			);
			return { ...state, providerOAuthFlows: oauth.flows, providerOAuthResults: oauth.results };
		}
		case "fetch_models_result":
			return { ...state, fetchModelsResult: action.result };
		case "test_model_connection_result":
			return { ...state, testModelConnectionResult: action.result };
		case "enrich_models_progress":
			return { ...state, enrichModelsProgress: action.progress };
		case "enrich_models_result":
			return { ...state, enrichModelsResult: action.result, enrichModelsProgress: null };
		case "refresh_provider_result":
			return { ...state, refreshProviderResult: action.result };
		case "refresh_builtin_result":
			return { ...state, refreshBuiltinResult: action.result };
		case "append_builtin_result":
			return { ...state, appendBuiltinResult: action.result };
		case "clone_provider_result":
			return { ...state, cloneProviderResult: action.result };
		case "install_result":
			return { ...state, installResult: action.result };
		case "scm_data":
			return { ...state, scmData: action.data };
		case "file_search_result":
			return { ...state, fileSearch: action.result };
		case "session_search_result":
			return { ...state, sessionSearch: action.result };
		case "scm_changed":
			return { ...state, scmDirty: state.scmDirty + 1 };
		case "extension_inventory_changed":
			return { ...state, extensionInventoryDirty: state.extensionInventoryDirty + 1 };
		case "path_completions":
			return { ...state, pathCompletions: action.completions };
		case "update_status":
			return { ...state, update: action.status };
		case "update_status_all":
			return { ...state, updatesAll: action.items, updatesSdk: action.piSdk ?? null };
		case "updates_check_started":
			return { ...state, updatesAll: null };
		case "widgets":
			return { ...state, widgets: action.widgets };
		case "statuses":
			return { ...state, statuses: action.statuses };
		case "dialog":
			return { ...state, dialog: action.dialog };
		case "tui_overlay":
			return { ...state, tuiOverlay: action.overlay };
		case "global_interactions":
			return { ...state, globalQuestions: action.questions, globalApprovals: action.approvals };
		case "global_question":
			return {
				...state,
				globalQuestions: updateGlobalPending(state.globalQuestions, action.id, action.owner, action.question),
			};
		case "global_approval":
			return {
				...state,
				globalApprovals: updateGlobalPending(state.globalApprovals, action.id, action.owner, action.approval),
			};
		case "question":
			return { ...state, question: action.question };
		case "remote_question":
			return { ...state, remoteQuestion: state.questionQueue === null ? action.question : null };
		case "question_queue":
			return { ...state, questionQueue: action.questions, remoteQuestion: null };
		case "question_queue_answered":
			return {
				...state,
				questionQueue: state.questionQueue?.filter((q) => q.id !== action.id) ?? null,
			};
		case "commands":
			return {
				...state,
				commands: action.commands,
				commandsPath: action.path,
			};
		case "slash_commands":
			return { ...state, slashCommands: action.commands };
		case "goal_status":
			return { ...state, goal: action.status };
		case "plan_updated": {
			const ui = state.state;
			if (!ui) return state;
			const currentConvId = state.activeConversationId || ui.conversationId;
			if (!action.conversationId || action.conversationId !== currentConvId) return state;
			const nextUi: UiState = {
				...ui,
				plan: action.plan,
			};
			return {
				...state,
				state: nextUi,
			};
		}
		case "settings":
			return { ...state, settings: applyLocalUiLayout(action.settings) };
		case "local_ui_layout":
			return state.settings ? { ...state, settings: { ...state.settings, uiLayout: action.uiLayout } } : state;
		case "mcp_servers": {
			if (!state.settings) return state;
			return {
				...state,
				settings: {
					...state.settings,
					mcpServers: action.servers,
					mcpGlobalConfigPath: action.globalConfigPath ?? state.settings.mcpGlobalConfigPath,
					mcpProjectConfigPath: action.projectConfigPath ?? state.settings.mcpProjectConfigPath,
				},
			};
		}
		case "mcp_oauth_result":
			return {
				...state,
				mcpOAuthResult:
					state.mcpOAuthResult?.reqId === action.result.reqId
						? { ...state.mcpOAuthResult, ...action.result, error: action.result.error }
						: action.result,
			};
		case "mcp_market_result":
			return { ...state, mcpMarketResult: action.result };
		case "skill_market_result":
			return { ...state, skillMarketResult: action.result };
		case "skill_content_result":
			return { ...state, skillContentResult: action.result };
		case "bg_servers":
			return { ...state, bgServers: action.servers };
		case "project_scripts":
			return { ...state, projectScripts: { cwd: action.cwd, scripts: action.scripts } };
		case "scheduler_tasks":
			return { ...state, schedulerTasks: action.tasks };
		case "plugin_panel_items":
			return { ...state, pluginPanelGroups: action.groups };
		case "plugins":
			return { ...state, plugins: action.plugins, pluginsEpoch: action.epoch };
		case "extension_inventory":
			return { ...state, extensionInventory: action.entries };
		case "plugin_updates_check_started":
			return { ...state, checkingPluginUpdates: true };
		case "plugin_updates": {
			const map: Record<string, UiPluginUpdateInfo> = {};
			for (const u of action.updates) {
				map[u.id] = u;
			}
			return { ...state, pluginUpdates: map, checkingPluginUpdates: false };
		}
		case "plugin_catalog":
			return { ...state, pluginCatalog: action.entries, pluginCatalogEpoch: action.epoch };
		case "plugin_grants":
			return { ...state, pluginGrants: action.grants };
		case "plugin_permissions":
			return { ...state, pluginPermissions: action.grants };
		case "plugin_path_request":
			return {
				...state,
				pathRequests: [...state.pathRequests.filter((r) => r.id !== action.req.id), action.req],
			};
		case "plugin_path_resolved":
			return { ...state, pathRequests: state.pathRequests.filter((r) => r.id !== action.id) };
		case "plugin_permission_request":
			return {
				...state,
				permRequests: [...state.permRequests.filter((r) => r.id !== action.req.id), action.req],
			};
		case "plugin_permission_resolved":
			return { ...state, permRequests: state.permRequests.filter((r) => r.id !== action.id) };
		case "plugin_job": {
			const { pluginId, phase, ok, action: jobAction } = action.job;
			let nextUpdates = state.pluginUpdates;
			if (jobAction === "update" && phase === "done" && ok && state.pluginUpdates?.[pluginId]) {
				nextUpdates = {
					...state.pluginUpdates,
					[pluginId]: {
						...state.pluginUpdates[pluginId],
						updatable: false,
					},
				};
			}
			const prev = state.pluginJobs[action.job.jobId];
			const lines = action.line ? [...(prev?.lines ?? []), action.line].slice(-40) : (prev?.lines ?? []);
			const next: PluginJobState = {
				...prev,
				...action.job,
				lines,
				startedAt: prev?.startedAt ?? Date.now(),
			};
			return {
				...state,
				pluginUpdates: nextUpdates,
				pluginJobs: { ...state.pluginJobs, [action.job.jobId]: next },
			};
		}
		case "plugin_catalog_sync_result":
			return { ...state, catalogSync: { ...action.result, receivedAt: Date.now() } };
		case "preset_export_result":
			return { ...state, presetExport: { ...action.result, receivedAt: Date.now() } };
		case "preset_import_result":
			return { ...state, presetImport: { ...action.result, source: action.source, receivedAt: Date.now() } };
		case "preset_catalog_result":
			return { ...state, presetCatalog: { ...action.result, receivedAt: Date.now() } };
		case "preset_share_result":
			return { ...state, presetShare: { ...action.result, receivedAt: Date.now() } };
		case "plugin_install_inspect_result":
			return { ...state, installInspect: action.result };
		case "dsh_patches": {
			const patches = { patchDir: action.patchDir, files: action.files };
			return {
				...state,
				dsh: { ...(state.dsh ?? { patches: null, market: null, presets: null, permission: null }), patches },
				dshPatches: patches,
			};
		}
		case "dsh_market_data": {
			const market = {
				count: action.count,
				updated: action.updated,
				categories: action.categories,
				plugins: action.plugins,
			};
			return {
				...state,
				dsh: { ...(state.dsh ?? { patches: null, market: null, presets: null, permission: null }), market },
				dshMarket: market,
			};
		}
		case "dsh_presets": {
			const presets = { presets: action.presets, defaultPreset: action.defaultPreset };
			return {
				...state,
				dsh: { ...(state.dsh ?? { patches: null, market: null, presets: null, permission: null }), presets },
				dshPresets: presets,
			};
		}
		case "claude_permission":
			return { ...state, claudePermission: { modes: action.modes, current: action.current } };
		case "dsh_permission": {
			const permission = { options: action.options, defaultPreset: action.defaultPreset };
			return {
				...state,
				dsh: { ...(state.dsh ?? { patches: null, market: null, presets: null, permission: null }), permission },
				dshPermission: permission,
			};
		}
		case "terminal_cli_paste_result":
			return { ...state, nativeCliPasteResult: action.result };
		case "terminal_add":
			return { ...state, terminals: [...state.terminals, action.meta] };
		case "terminal_remove":
			return {
				...state,
				terminals: state.terminals.filter(
					(t) =>
						!(
							t.id === action.id &&
							(t.ownerKind ?? "client") === (action.ownerKind ?? "client") &&
							((t.ownerKind ?? "client") === "client" || t.conversationId === action.conversationId)
						),
				),
			};
		case "terminal_exit":
			return {
				...state,
				terminals: state.terminals.map((t) =>
					t.id === action.terminalId &&
					(t.ownerKind ?? "client") === (action.ownerKind ?? "client") &&
					((t.ownerKind ?? "client") === "client" || t.conversationId === action.conversationId)
						? { ...t, running: false, exitCode: action.exitCode }
						: t,
				),
			};
		case "terminal_restart":
			return {
				...state,
				terminals: state.terminals.map((t) =>
					t.id === action.terminalId &&
					(t.ownerKind ?? "client") === (action.ownerKind ?? "client") &&
					((t.ownerKind ?? "client") === "client" || t.conversationId === action.conversationId)
						? { ...t, running: true, exitCode: null }
						: t,
				),
			};
		case "terminal_list": {
			const activeId = state.activeConversationId || state.state?.conversationId || "";
			const listConversationId = action.conversationId ?? activeId;
			const terminals: TerminalMeta[] = action.terminals.map((t) => ({
				...t,
				ownerKind: t.ownerKind ?? "client",
				conversationId: listConversationId,
			}));
			if (listConversationId !== activeId) {
				terminals.push(
					...state.terminals.filter((t) => t.ownerKind === "conversation" && t.conversationId === activeId),
				);
			}
			return { ...state, terminals };
		}
		case "terminal_active":
			return { ...state, terminalActiveId: action.id };
		case "transition_start": {
			const cachedTargetSessions = action.kind === "cwd" ? readCachedSessions(action.target, state.engine) : null;
			return {
				...state,
				...(cachedTargetSessions && cachedTargetSessions.length > 0 ? { sessions: cachedTargetSessions } : {}),
				transition: {
					kind: action.kind,
					target: action.target,
					phase: action.kind === "conversation" ? "fs" : "start",
					progress: action.progress,
					text: "",
					textEn: "",
					textKey: action.textKey,
					...(action.textVars ? { textVars: action.textVars } : {}),
					startedAt: Date.now(),
				},
			};
		}
		case "transition_progress": {
			const m = action.msg;
			if (m.phase === "done" || m.phase === "error") {
				return {
					...state,
					transition: state.transition
						? {
								...state.transition,
								phase: m.phase,
								progress: 100,
								text: m.text,
								textEn: m.textEn,
							}
						: null,
				};
			}
			const prev = state.transition;
			return {
				...state,
				transition: {
					kind: m.kind,
					target: m.target,
					phase: m.phase,
					progress: Math.max(prev?.target === m.target ? prev.progress : 0, m.progress),
					text: m.text,
					textEn: m.textEn,
					totalMessages: m.totalMessages ?? prev?.totalMessages,
					previewMessages: m.previewMessages ?? prev?.previewMessages,
					previewConversationId:
						m.conversationId ?? (prev?.target === m.target ? prev.previewConversationId : undefined),
					previewSessionFile: m.sessionFile ?? (prev?.target === m.target ? prev.previewSessionFile : undefined),
					startedAt: prev?.startedAt ?? Date.now(),
				},
			};
		}
		case "transition_tick": {
			const cur = state.transition;
			if (!cur || cur.phase === "done" || cur.phase === "error") return state;
			const cap = cur.phase === "start" ? 26 : cur.phase === "fs" ? 56 : 92;
			if (cur.progress >= cap) return state;
			const step = Math.max(1, Math.round((cap - cur.progress) * 0.16));
			return {
				...state,
				transition: {
					...cur,
					progress: Math.min(cap, cur.progress + step),
				},
			};
		}
		case "transition_clear":
			return state.transition ? { ...state, transition: null } : state;
		default:
			return state;
	}
}
