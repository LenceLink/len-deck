import { reduceProviderOAuthState } from "../provider-oauth-state";
import type { UiLayoutPrefs, UiPluginUpdateInfo, UiSettingsState, UiState } from "../types";
import type { Action, ChatState, PluginJobState, TerminalMeta } from "./chat-types";

const LOCAL_UI_LAYOUT_KEY = "pi-web-ui:ui-layout";

function readLocalUiLayout(): UiLayoutPrefs | null {
	try {
		const raw = localStorage.getItem(LOCAL_UI_LAYOUT_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as UiLayoutPrefs) : null;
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

export function reduceDomainAction(state: ChatState, action: Action): ChatState | null {
	switch (action.type) {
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
			return { ...state, updatesAll: action.items, updatesSdk: action.piSdk ?? null, checkingUpdatesAll: false };
		case "updates_check_started":
			return { ...state, updatesAll: null, checkingUpdatesAll: true };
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
		case "settings": {
			const next = applyLocalUiLayout(action.settings);
			// 切引擎过渡期保留旧 goalModeEnabled，等待目标引擎 snapshot.engineChrome 同帧原子切换
			const settings =
				state.transition?.kind === "engine" && state.settings
					? { ...next, goalModeEnabled: state.settings.goalModeEnabled }
					: next;
			return { ...state, settings };
		}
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
					agyMcpConfigPath: action.agyConfigPath ?? state.settings.agyMcpConfigPath,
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
		case "engine_rules_result":
			return { ...state, engineRules: action.state };
		case "engine_rule_content_result":
			return { ...state, engineRuleContent: action.result };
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
			if (state.transition?.kind === "engine") return state;
			const presets = { presets: action.presets, defaultPreset: action.defaultPreset };
			return {
				...state,
				dsh: { ...(state.dsh ?? { patches: null, market: null, presets: null, permission: null }), presets },
				dshPresets: presets,
			};
		}
		case "claude_permission":
			if (state.transition?.kind === "engine") return state;
			return { ...state, claudePermission: { modes: action.modes, current: action.current } };
		case "dsh_permission": {
			if (state.transition?.kind === "engine") return state;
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
		default:
			return null;
	}
}
