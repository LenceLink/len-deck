import type {
	BgServer,
	CommandDef,
	ConnStatus,
	ConversationSummary,
	DshMarketPlugin,
	DshPatchFileInfo,
	DshPermissionOption,
	ElsewhereRunning,
	EngineChromeSnapshot,
	EngineStatus,
	FileContent,
	FileListing,
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	PlanState,
	PluginPanelGroup,
	ProjectSummary,
	PromptAttachment,
	ProviderKeyInfo,
	ProviderStatus,
	RemoteMcpServer,
	RemoteSkillSummary,
	SandboxDiffView,
	SchedulerTaskView,
	ServerMessage,
	SessionSearchResult,
	SessionSummary,
	SlashCommandInfo,
	TerminalInfo,
	ToolStatus,
	UiAgentPreset,
	UiEnrichResult,
	UiExtensionInventoryEntry,
	UiHostMetrics,
	UiLayoutPrefs,
	UiMcpServer,
	UiModelConfigEntry,
	UiPendingQuestion,
	UiPluginCatalogEntry,
	UiPluginInfo,
	UiPluginUpdateInfo,
	UiProviderConfig,
	UiQuestion,
	UiQueuedQuestion,
	UiServiceInfo,
	UiSettingsState,
	UiState,
	UiToolApproval,
} from "../types";
import type { TerminalOwnerKind } from "../terminal-bridge";
import type { MessageDeltaMsg } from "../message-delta";
import type { ProviderOAuthServerMessage } from "../provider-oauth-state";
import type { MessageKey } from "../i18n/catalog";
import type {
	CatalogSyncState,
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
} from "./chat-state-types";

export type Action =
	| { type: "status"; status: ConnStatus; silentSwitch?: boolean }
	| { type: "snapshot"; state: UiState; engineChrome?: EngineChromeSnapshot }
	| { type: "snapshot_delta"; msg: Extract<ServerMessage, { type: "snapshot_delta" }> }
	| { type: "earlier_messages"; msg: Extract<ServerMessage, { type: "earlier_messages" }> }
	| { type: "protocol_mismatch" }
	| { type: "tool_delta"; toolCallId: string; toolName: string; delta: string; mode?: "append" | "replace" }
	| { type: "message_delta"; msg: MessageDeltaMsg }
	| { type: "tool_status"; status: ToolStatus }
	| { type: "notice"; notice: Notice; fromServer?: boolean }
	| { type: "dismiss_notice"; id: number }
	| {
			type: "ready";
			serverVersion: string;
			protocolVersion?: number;
			engine?: string;
			appVersion?: string;
			buildId?: string;
			managed?: boolean;
			tabs?: string[];
			service?: UiServiceInfo;
			latencyMs?: number | null;
			engines?: EngineStatus[];
	  }
	| { type: "engines_status"; engines: EngineStatus[] }
	| { type: "sessions"; sessions: SessionSummary[]; cwd?: string; hasMore?: boolean; total?: number }
	| {
			type: "conversations";
			conversations: ConversationSummary[];
			activeId: string;
			elsewhere?: ElsewhereRunning[];
	  }
	| { type: "projects"; projects: ProjectSummary[] }
	| { type: "files"; files: FileListing }
	| { type: "file_changed"; path: string }
	| { type: "file_content"; content: FileContent }
	| { type: "models"; models: ModelInfo[]; loading: boolean }
	| { type: "models_config"; providers: UiProviderConfig[] }
	| { type: "providers_status"; providers: ProviderStatus[] }
	| { type: "provider_keys"; keys: Record<string, ProviderKeyInfo[]> }
	| { type: "default_model"; modelId: string | null }
	| { type: "provider_oauth"; message: ProviderOAuthServerMessage }
	| {
			type: "fetch_models_result";
			result: { reqId: number; ok: boolean; models?: UiModelConfigEntry[]; error?: string };
	  }
	| {
			type: "test_model_connection_result";
			result: { reqId: number; ok: boolean; latencyMs?: number; error?: string };
	  }
	| {
			type: "enrich_models_result";
			result: { reqId: number; ok: boolean; results?: UiEnrichResult[]; error?: string };
	  }
	| {
			type: "enrich_models_progress";
			progress: {
				reqId: number;
				phase: "catalog" | "page" | "matching" | "aborted";
				current?: number;
				total?: number;
				message?: string;
			};
	  }
	| {
			type: "refresh_provider_result";
			result: { reqId: number; ok: boolean; added?: number; total?: number; error?: string };
	  }
	| {
			type: "refresh_builtin_result";
			result: { reqId: number; ok: boolean; error?: string };
	  }
	| {
			type: "append_builtin_result";
			result: { reqId: number; ok: boolean; error?: string };
	  }
	| {
			type: "clone_provider_result";
			result: { reqId: number; ok: boolean; config?: UiProviderConfig; configs?: UiProviderConfig[]; error?: string };
	  }
	| { type: "scm_data"; data: ServerMessage }
	| {
			type: "file_search_result";
			result: {
				reqId: number;
				ok: boolean;
				results: FileSearchResult[];
				truncated?: boolean;
			};
	  }
	| {
			type: "session_search_result";
			result: {
				reqId: number;
				ok: boolean;
				results: SessionSearchResult[];
			};
	  }
	| { type: "scm_changed" }
	| { type: "extension_inventory_changed" }
	| { type: "install_result"; result: { ok: boolean; detail: string } }
	| {
			type: "path_completions";
			completions: { name: string; path: string; type: "dir" | "file" }[];
	  }
	| {
			type: "update_status";
			status: {
				current: string;
				latest: string | null;
				latestPublishedAt: string | null;
				upToDate: boolean;
				error?: string;
			};
	  }
	| {
			type: "update_status_all";
			items: UpdateAllItem[];
			piSdk?: { running: string; bundledInUse: boolean; newerInstalled: string | null };
	  }
	| { type: "updates_check_started" }
	| { type: "widgets"; widgets: { key: string; lines: string[] }[] }
	| { type: "statuses"; statuses: { key: string; text: string | undefined }[] }
	| {
			type: "dialog";
			dialog: {
				id: number;
				kind: "select" | "confirm" | "input";
				title: string;
				args: unknown[];
				code?: {
					content: string;
					language?: string;
					hasRisk?: boolean;
				};
			} | null;
	  }
	| {
			type: "tui_overlay";
			overlay: {
				id: number;
				title?: string;
				cols: number;
				rows: number;
				initialAnsi?: string;
			} | null;
	  }
	| {
			type: "question";
			question: UiPendingQuestion | null;
	  }
	| {
			type: "tool_approval";
			approval: UiToolApproval | null;
			resolvedId?: string;
	  }
	| {
			type: "remote_question";
			question: {
				owner: string;
				convId: string;
				id: string;
				questions: UiQuestion[];
				conversationTitle?: string;
			} | null;
	  }
	| { type: "global_interactions"; questions: UiPendingQuestion[]; approvals: UiToolApproval[] }
	| { type: "global_question"; question?: UiPendingQuestion; id: string; owner?: string }
	| { type: "global_approval"; approval?: UiToolApproval; id: string; owner?: string }
	| { type: "question_queue"; questions: UiQueuedQuestion[] }
	| { type: "question_queue_answered"; id: string; owner?: string }
	| { type: "commands"; commands: CommandDef[]; path: string }
	| { type: "slash_commands"; commands: SlashCommandInfo[] }
	| { type: "terminal_add"; meta: TerminalMeta }
	| { type: "terminal_remove"; id: string; ownerKind?: TerminalOwnerKind; conversationId?: string }
	| {
			type: "terminal_exit";
			conversationId?: string;
			ownerKind?: TerminalOwnerKind;
			terminalId: string;
			exitCode: number | null;
	  }
	| { type: "terminal_restart"; terminalId: string; ownerKind?: TerminalOwnerKind; conversationId?: string }
	| { type: "terminal_list"; conversationId?: string; terminals: TerminalInfo[] }
	| { type: "terminal_active"; id: string }
	| { type: "terminal_cli_paste_result"; result: Extract<ServerMessage, { type: "terminal_cli_paste_result" }> }
	| {
			type: "transition_start";
			kind: WorkspaceTransitionState["kind"];
			target: string;
			targetOwner?: string;
			expectedViewSeq?: number;
			progress: number;
			textKey: MessageKey;
			textVars?: Record<string, string | number>;
	  }
	| {
			type: "transition_progress";
			msg: Extract<ServerMessage, { type: "transition_progress" }>;
	  }
	| { type: "mcp_oauth_result"; result: Extract<ServerMessage, { type: "mcp_oauth_result" }> }
	| { type: "transition_tick" }
	| { type: "transition_clear" }
	| { type: "goal_status"; status: GoalStatus }
	| { type: "plan_updated"; conversationId?: string; plan: PlanState | null }
	| { type: "settings"; settings: UiSettingsState }
	| { type: "local_ui_layout"; uiLayout: UiLayoutPrefs }
	| {
			type: "mcp_servers";
			servers: UiMcpServer[];
			globalConfigPath?: string;
			projectConfigPath?: string;
			agyConfigPath?: string;
	  }
	| {
			type: "mcp_market_result";
			result: { ok: boolean; servers: RemoteMcpServer[]; total?: number; source: string; error?: string };
	  }
	| {
			type: "skill_market_result";
			result: { ok: boolean; skills: RemoteSkillSummary[]; repo: string; error?: string };
	  }
	| {
			type: "skill_content_result";
			result: { ok: boolean; skillId: string; content: string; error?: string };
	  }
	| { type: "engine_rules_result"; state: import("../types.js").UiEngineRulesState }
	| {
			type: "engine_rule_content_result";
			result: {
				ok: boolean;
				engine: import("../types.js").RuleEngineId;
				scope: import("../types.js").EngineRuleScope;
				name: string;
				filePath: string;
				resolvedPath?: string;
				content: string;
				trigger: import("../types.js").AgyRuleTrigger;
				description: string;
				globs: string;
				body: string;
				error?: string;
			};
	  }
	| { type: "bg_servers"; servers: BgServer[] }
	| { type: "project_scripts"; cwd: string; scripts: Record<string, string> }
	| { type: "scheduler_tasks"; tasks: SchedulerTaskView[] }
	| { type: "plugin_panel_items"; groups: PluginPanelGroup[] }
	| { type: "plugins"; plugins: UiPluginInfo[]; epoch: number }
	| { type: "extension_inventory"; entries: UiExtensionInventoryEntry[] }
	| { type: "plugin_updates"; updates: UiPluginUpdateInfo[] }
	| { type: "plugin_updates_check_started" }
	| { type: "plugin_catalog"; entries: UiPluginCatalogEntry[]; epoch: number }
	| { type: "plugin_job"; job: Omit<PluginJobState, "lines" | "startedAt">; line?: string }
	| { type: "plugin_catalog_sync_result"; result: Omit<CatalogSyncState, "receivedAt"> }
	| { type: "preset_export_result"; result: Omit<PresetExportState, "receivedAt"> }
	| {
			type: "preset_import_result";
			result: Omit<PresetImportState, "receivedAt" | "source">;
			source: PresetImportState["source"];
	  }
	| { type: "preset_catalog_result"; result: Omit<PresetCatalogState, "receivedAt"> }
	| { type: "preset_share_result"; result: Omit<PresetShareState, "receivedAt"> }
	| { type: "plugin_install_inspect_result"; result: PluginInstallInspectState }
	| { type: "plugin_grants"; grants: { pluginId: string; paths: string[] }[] }
	| {
			type: "plugin_permissions";
			grants: {
				pluginId: string;
				family: "net" | "llm";
				hosts?: string[];
				models?: string[];
				reason?: string;
				grantedAt: number;
				session?: boolean;
			}[];
	  }
	| {
			type: "plugin_permission_request";
			req: {
				id: string;
				pluginId: string;
				family: "net" | "llm";
				hosts?: string[];
				models?: string[];
				reason?: string;
			};
	  }
	| { type: "plugin_permission_resolved"; id: string }
	| { type: "plugin_path_request"; req: { id: string; pluginId: string; path: string; reason?: string } }
	| { type: "plugin_path_resolved"; id: string }
	| {
			type: "dsh_patches";
			patchDir: string;
			files: DshPatchFileInfo[];
	  }
	| {
			type: "dsh_market_data";
			count: number;
			updated?: string;
			categories: Record<string, { en: string; zh: string }>;
			plugins: DshMarketPlugin[];
	  }
	| { type: "dsh_presets"; presets: UiAgentPreset[]; defaultPreset: string }
	| { type: "dsh_permission"; options: DshPermissionOption[]; defaultPreset: string }
	| { type: "claude_permission"; modes: string[]; current: string }
	| { type: "sync_cached_sessions"; sessions: SessionSummary[] }
	| { type: "host_metrics"; metrics?: UiHostMetrics; latencyMs?: number | null }
	| { type: "sandbox_diff"; diff: SandboxDiffView | null }
	| {
			type: "optimistic_queue_add";
			text: string;
			attachments?: PromptAttachment[];
			queue?: boolean;
			clientTurnId?: string;
	  }
	| { type: "optimistic_prompt_echo"; text: string; attachments?: PromptAttachment[]; clientTurnId?: string }
	| { type: "optimistic_truncate_from_message"; messageId: string }
	| { type: "prompt_queued"; conversationId: string; text: string }
	/** 服务端明确拒绝这条 prompt：按 clientTurnId 精确收回对应的乐观气泡/排队项。 */
	| { type: "prompt_rejected"; conversationId?: string; clientTurnId: string; text: string }
	| { type: "optimistic_queue_remove"; kind: "steer" | "followUp"; text: string; index?: number }
	| { type: "optimistic_queue_remove_rejected"; kind?: "steer" | "followUp" };
