/** 客户端消息联合（二）：其余扩展请求类消息。 */
import type { NativeCliInheritModel } from "../engine-catalog.js";
import type { EngineId, QueueMode, ThinkingLevel } from "./base.js";
import type { RemoteSshProbeParams } from "./device-remote.js";
import type {
	McpEngineId,
	McpScope,
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	UiMcpServer,
	UiSubagentTemplate,
	UiToolPromptOverride,
} from "./extensions.js";
import type { PlanStep, QuestionAnswer, UiApprovalRule } from "./interaction.js";
import type { UiLayoutPrefs } from "./plugins.js";
import type { UiPresetPluginDependency } from "./settings.js";
import type { SchedulerTaskInput } from "./workspace.js";

export type ClientExtendedMessage =
	| {
			type: "set_settings";
			promptMode?: "append" | "replace";
			customSystemPrompt?: string;
			promptTemplate?: string;
			promptOverrides?: Record<string, string>;
			promptDisabled?: string[];
			toolPromptOverrides?: Record<string, UiToolPromptOverride>;
			disabledSkills?: string[];
			disabledExtensions?: string[];
			disabledAgentTools?: string[];
			toolOnDemandTools?: string[];
			disabledPluginTools?: string[];
			disabledPlugins?: string[];
			nativeCliInheritModel?: NativeCliInheritModel;
			terminalToolsEnabled?: boolean;
			terminalBash?: boolean;
			terminalBashIdleMs?: number;
			terminalBashMaxForegroundMs?: number;
			toolWatchdogTimeoutMs?: number;
			readDirEnabled?: boolean;
			bgAutoCleanupMin?: number;
			engineIdleTimeoutMin?: number;
			engineKeepCount?: number;
			agyMagpieDualRoute?: boolean;
			agyMagpieGatewayUrl?: string;
			toolLazyLoading?: boolean;
			codemodeMode?: "on" | "only";
			codemodeInlineBudget?: number;
			questionnaireEnabled?: boolean;
			questionPresentation?: "queue" | "all" | "manual";
			toolApprovalPresentation?: "queue" | "all" | "manual";
			questionTimeoutSeconds?: number;
			toolApprovalEnabled?: boolean;
			parallelReminderEnabled?: boolean;
			autoResumeOnRestart?: boolean;
			goalModeEnabled?: boolean;
			thinkingWrap?: boolean;
			toolAutoCollapse?: boolean;
			toolsWrap?: boolean;
			mergeWorkCluster?: boolean;
			toolImagesEnabled?: boolean;
			keepRecentMessages?: number;
			reversePagination?: boolean;
			showForkedParentSessions?: boolean;
			retainFinishedConversations?: boolean;
			archivedSessions?: string[];
			hiddenEngines?: string[];
			defaultEngine?: EngineId | "" | null;
			openRecentSessionOnProjectSwitch?: boolean;
			skillsFullText?: string[];
			skillsCatalogMaxDesc?: number;
			skillsCatalogShowLocation?: boolean;
			skillsCatalogBudget?: number;
			skillsMaxFileBytes?: number;
			skillsFullTextMaxBytes?: number;
			subagentDefaultModel?: string | null;
			subagentMaxDepth?: number;
			subagentAutoWakeMaxTurns?: number;
			chatUploadMaxMb?: number;
			workspaceUploadMaxMb?: number;
			folderUploadMaxMb?: number;
			visionBridgeEnabled?: boolean;
			visionBridgeModel?: string | null;
			visionBridgePromptMode?: "append" | "replace";
			visionBridgePrompt?: string;
			scmCommitMsgPromptMode?: "append" | "replace";
			scmCommitMsgPrompt?: string;
			quickAskEnabled?: boolean;
			quickAskModel?: string | null;
			billionContextEnabled?: boolean;
			piElsewhereEnabled?: boolean;
			agyNativeRollback?: boolean;
			agySteerOnSend?: boolean;
			agySteerDelaySec?: number;
			quickAskTranslateModel?: string | null;
			quickAskTranslateThinking?: ThinkingLevel;
			quickAskThinking?: ThinkingLevel;
			botDraftModel?: string | null;
			botDraftThinking?: ThinkingLevel;
			quickAskSystemPrompt?: string;
			quickAskExplainPrompt?: string;
			quickAskTranslateEnabled?: boolean;
			quickAskTranslateTarget?: QuickAskTranslateTarget;
			quickAskTranslateStyle?: QuickAskTranslateStyle;
			quickAskTranslatePrompt?: string;
			quickAskReferenceMenus?: boolean;
			quickAskConversationScope?: "recent" | "full";
			quickAskFolderScope?: "listing" | "content";
			planModePromptMode?: "append" | "replace";
			planModePrompt?: string;
			reviewPrompt?: string;
			reviewDisabledSkills?: string[];
			steeringMode?: QueueMode;
			followUpMode?: QueueMode;
			retryMaxAttempts?: number;
			softCapTokens?: number;
			softCapByModel?: Record<string, number>;
			autoCompactionInstructions?: string;
			disabledMarkers?: string[];
			uiLayout?: UiLayoutPrefs;
			quickPhrases?: string[];
			quickPhrasesEnabled?: boolean;
			minimalNewChat?: boolean;
			preserveDraftAcrossConversations?: boolean;
			quickPhrasesSeeded?: boolean;
	  }
	| { type: "plugin_message"; pluginId: string; payload: unknown }
	| { type: "plugins_reload" }
	| { type: "plugin_dom_consent"; pluginId: string; granted: boolean }
	| { type: "plugin_dom_consent_response"; id: string; ok: boolean }
	| { type: "save_preset"; name: string; groups?: string[] }
	| { type: "save_subagent_template"; template: UiSubagentTemplate }
	| { type: "delete_subagent_template"; name: string }
	| { type: "save_approval_rule"; rule: UiApprovalRule }
	| { type: "save_approval_rules"; rules: UiApprovalRule[] }
	| { type: "delete_approval_rule"; id: string }
	| { type: "reset_builtin_approval_rule"; id: string }
	| {
			type: "save_mcp_server";
			server: UiMcpServer;
			prevName?: string;
			prevScope?: McpScope;
	  }
	| { type: "delete_mcp_server"; name: string; scope: McpScope; engine?: McpEngineId }
	| { type: "toggle_mcp_server"; name: string; scope: McpScope; enabled: boolean; engine?: McpEngineId }
	| { type: "reload_mcp"; engine?: McpEngineId }
	| { type: "mcp_oauth_start"; reqId: string; name: string; scope: McpScope }
	| { type: "mcp_oauth_finish"; reqId: string; id: string; redirectUrl: string }
	| { type: "mcp_oauth_status"; reqId: string; id: string }
	| { type: "mcp_oauth_cancel"; reqId: string }
	| {
			type: "install_skill";
			name: string;
			scope: "global" | "project";
			content: string;
			engine?: import("./extensions.js").SkillEngineId;
	  }
	| {
			type: "uninstall_skill";
			name: string;
			scope: "global" | "project";
			engine?: import("./extensions.js").SkillEngineId;
	  }
	| {
			type: "fetch_mcp_market";
			source?: string;
			query?: string;
			page?: number;
			refresh?: boolean;
	  }
	| {
			type: "fetch_skill_market";
			repo?: string;
			refresh?: boolean;
	  }
	| {
			type: "fetch_skill_content";
			repo: string;
			skillId: string;
			engine?: import("./extensions.js").SkillEngineId;
	  }
	| { type: "engine_rules_list" }
	| {
			type: "engine_rule_read";
			scope: import("./extensions.js").EngineRuleScope;
			name?: string;
	  }
	| {
			type: "engine_rule_save";
			scope: import("./extensions.js").EngineRuleScope;
			name?: string;
			content: string;
			prevName?: string;
	  }
	| {
			type: "engine_rule_delete";
			scope: "global" | "project";
			name: string;
	  }
	| { type: "plugin_settings"; pluginId: string; values: Record<string, unknown> }
	| {
			type: "plugin_catalog_add";
			entry: { source: string; id?: string; name?: string; description?: string; icon?: string };
	  }
	| { type: "plugin_catalog_remove"; id: string }
	| {
			type: "plugin_job";
			jobId: string;
			action: "install" | "update" | "uninstall";
			id: string;
			source?: string;
			build?: boolean;
			noBuild?: boolean;
	  }
	| { type: "plugin_job_cancel"; jobId: string }
	| { type: "plugin_install_inspect"; requestId: string; source: string; explicitId?: string; force?: boolean }
	| { type: "plugin_path_response"; id: string; ok: boolean; remember?: boolean }
	| { type: "plugin_path_revoke"; pluginId?: string; path?: string }
	| { type: "plugin_permission_response"; id: string; ok: boolean; remember?: boolean }
	| { type: "plugin_permission_revoke"; pluginId?: string; family?: "net" | "llm"; host?: string; model?: string }
	| { type: "set_workspace_roots"; roots?: string[] }
	| {
			type: "plugin_catalog_sync";
			requestId: string;
			source: string;
			install?: boolean;
			replace?: boolean;
	  }
	| { type: "dsh_patches_list" }
	| { type: "dsh_preset_list" }
	| { type: "dsh_preset_select"; preset: string }
	| { type: "dsh_preset_default"; preset: string }
	| { type: "dsh_permission_set"; preset: string }
	| { type: "dsh_permission_default"; preset: string }
	| { type: "claude_permission_mode"; mode: string }
	| { type: "dsh_patches_rescan" }
	| { type: "dsh_patch_install"; spec: string; id?: string }
	| { type: "dsh_patch_toggle"; name: string; enabled: boolean }
	| { type: "dsh_patch_delete"; name: string }
	| { type: "dsh_market_fetch"; force?: boolean }
	| {
			type: "question_answer";
			global?: boolean;
			id: string;
			answers: QuestionAnswer[];
			cancelled?: boolean;
			cancelReason?: string;
			owner?: string;
	  }
	| {
			type: "tool_approval_response";
			owner?: string;
			global?: boolean;
			id: string;
			decision: "approve" | "deny" | "edit";
			editedParams?: Record<string, unknown> | unknown;
			reason?: string;
			scope?: "once" | "category" | "all";
	  }
	| {
			type: "set_approval_policy";
			conversationId?: string;
			allowAll?: boolean;
			categories?: string[];
	  }
	| {
			type: "plan_update";
			conversationId?: string;
			steps: PlanStep[];
			activeStepId?: string | null;
	  }
	| {
			type: "plan_step_update";
			conversationId?: string;
			stepId: string;
			patch: Partial<PlanStep>;
	  }
	| {
			type: "plan_step_delete";
			conversationId?: string;
			stepId: string;
	  }
	| {
			type: "plan_step_add";
			conversationId?: string;
			step: PlanStep;
			afterStepId?: string;
	  }
	| {
			type: "plan_clean_handoff";
			steps: PlanStep[];
			prompt: string;
	  }
	| { type: "set_plan_mode"; enabled: boolean; conversationId?: string }
	| { type: "set_delegate_mode"; enabled: boolean; conversationId?: string }
	| {
			type: "page_response";
			id: string;
			ok: boolean;
			result?: unknown;
			error?: string;
	  }
	| {
			type: "phone_response";
			id: string;
			ok: boolean;
			result?: unknown;
			error?: string;
	  }
	| { type: "apply_preset"; name: string }
	| { type: "delete_preset"; name: string }
	| {
			type: "preset_export";
			plugins?: UiPresetPluginDependency[];
			source?: "preset" | "current";
			name?: string;
			description?: string;
			author?: string;
			tags?: string[];
			requestId?: string;
	  }
	| {
			type: "preset_import";
			json: string;
			dryRun?: boolean;
			name?: string;
			apply?: boolean;
			fields?: string[];
			requestId?: string;
	  }
	| {
			type: "preset_import_url";
			url: string;
			dryRun?: boolean;
			name?: string;
			apply?: boolean;
			fields?: string[];
			requestId?: string;
	  }
	| { type: "preset_catalog"; refresh?: boolean; requestId?: string }
	| {
			type: "preset_share";
			plugins?: UiPresetPluginDependency[];
			source?: "preset" | "current";
			name?: string;
			description?: string;
			author?: string;
			tags?: string[];
			requestId?: string;
	  }
	| { type: "remove_project"; path: string }
	| { type: "create_sandbox"; name?: string; sourcePath?: string; ephemeral?: boolean }
	| { type: "reset_sandbox"; path?: string }
	| { type: "persist_sandbox"; path?: string }
	| { type: "promote_sandbox"; path?: string; targetPath: string; switchToTarget?: boolean }
	| { type: "diff_sandbox"; path?: string; requestId?: string }
	| { type: "apply_sandbox_to_source"; path?: string; expectedRevision: string }
	| { type: "destroy_sandbox"; path: string }
	| { type: "refresh_worktrees" }
	| { type: "switch_worktree"; path: string }
	| { type: "remove_worktree"; path: string; force?: boolean }
	| { type: "delete_session"; path: string; cwd?: string; engine?: EngineId; force?: boolean }
	| { type: "rename_session"; path: string; name: string }
	| { type: "rename_conversation"; id: string; name: string }
	| {
			type: "dismiss_conversation";
			id: string;
			withFinishedSubagents?: boolean;
			force?: boolean;
			owner?: string;
			engine?: EngineId;
	  }
	| { type: "persist_conversation"; id: string }
	| { type: "pin_conversation"; id: string; pinned: boolean }
	| { type: "pin_session"; path: string; pinned: boolean }
	| { type: "mark_session_read"; keys: string[] }
	| { type: "dismiss_finished_subagents"; parentId?: string }
	| { type: "schedule_list" }
	| { type: "schedule_save"; task: SchedulerTaskInput }
	| { type: "schedule_delete"; id: string }
	| { type: "schedule_run"; id: string }
	| { type: "schedule_toggle"; id: string; enabled: boolean }
	| {
			type: "get_compacted_messages";
			compactionMessageId: string;
			conversationId?: string;
	  }
	| {
			type: "get_turn_diff";
			turnId: string;
			conversationId?: string;
	  }
	| {
			type: "remote_ssh_probe";
			reqId?: string;
			params: RemoteSshProbeParams;
	  }
	| {
			type: "remote_ssh_trust_host";
			reqId?: string;
			host: string;
			port: number;
			fingerprint: string;
			replace?: boolean;
	  }
	| {
			type: "remote_ssh_trust_host_result";
			reqId?: string;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "remote_ssh_list_dir";
			reqId?: string;
			connectionId: string;
			path?: string;
	  }
	| {
			type: "remote_ssh_install_tools";
			reqId?: string;
			connectionId: string;
			tools: string[];
	  }
	| {
			type: "remote_ssh_list_profiles";
			reqId?: string;
	  }
	| {
			type: "remote_ssh_delete_profile";
			name: string;
	  };
