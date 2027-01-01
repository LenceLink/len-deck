/** 设置 / 预设 / DSH 配置域消息处理（架构重构 10.2b：宿主命令总线）。 */
import type {
	HostCommandContext,
	HostCommandHandler,
	HostCommandSession,
} from "../../contracts/host-command-context.js";
import type { SettingsPluginSession } from "../../contracts/session-slices.js";
import { handleListCommands, handleSaveCommands } from "../../domains/host-capabilities.js";
import type { DispatchSession } from "../../engine-service.js";
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import { buildHostCommandContext, dispatchHostCommand } from "./host-command-bus.js";

/** 预设 / 审批 / DSH 域会话切片。 */
export type PresetAndDshCommandSession = SettingsPluginSession & HostCommandSession;
/** 预设 / 审批 / DSH 域宿主命令上下文。 */
export type PresetAndDshCommandContext = HostCommandContext<PresetAndDshCommandSession>;

/** 设置域会话切片：设置与插件能力（commands 已下沉为纯宿主能力，仅需读取 cwd）。 */
export type SettingsCommandSession = SettingsPluginSession & HostCommandSession & { readonly cwd: string };
/** 设置域宿主命令上下文。 */
export type SettingsCommandContext = HostCommandContext<SettingsCommandSession>;

/** 处理预设 / 审批 / DSH 域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handlePresetAndDshCommand(msg: ClientMessage, ctx: PresetAndDshCommandContext): boolean {
	const cs = ctx.session;
	switch (msg.type) {
		case "dsh_patches_list":
			void cs.settings.listDshPatches?.();
			return true;
		case "dsh_preset_list":
			void cs.settings.refreshAgentPresets?.();
			return true;
		case "dsh_preset_select":
			void cs.settings.selectAgentPreset?.(msg.preset);
			return true;
		case "dsh_preset_default":
			void cs.settings.setDefaultAgentPreset?.(msg.preset);
			return true;
		case "dsh_permission_set":
			void cs.settings.setPermissionPreset?.(msg.preset);
			return true;
		case "dsh_permission_default":
			void cs.settings.setDefaultPermissionPreset?.(msg.preset);
			return true;
		case "claude_permission_mode":
			void cs.settings.setClaudePermissionMode?.(msg.mode);
			return true;
		case "dsh_patches_rescan":
			void cs.settings.rescanDshPatches?.();
			return true;
		case "dsh_patch_install":
			void cs.settings.installDshPatch?.(msg.spec, msg.id);
			return true;
		case "dsh_patch_toggle":
			void cs.settings.toggleDshPatch?.(msg.name, msg.enabled);
			return true;
		case "dsh_patch_delete":
			void cs.settings.deleteDshPatch?.(msg.name);
			return true;
		case "dsh_market_fetch":
			void cs.settings.fetchDshMarket?.(msg.force);
			return true;
		case "save_preset":
			void cs.settings.savePreset(msg.name, msg.groups);
			return true;
		case "preset_export":
			void cs.settings.exportPreset(msg);
			return true;
		case "preset_import":
			void cs.settings.importPreset(msg);
			return true;
		case "preset_import_url":
			void cs.settings.importPresetFromUrl(msg);
			return true;
		case "preset_catalog":
			void cs.settings.pushPresetCatalog(msg);
			return true;
		case "preset_share":
			void cs.settings.sharePreset(msg);
			return true;
		case "save_subagent_template":
			void cs.settings.saveSubagentTemplate(msg.template);
			return true;
		case "delete_subagent_template":
			void cs.settings.deleteSubagentTemplate(msg.name);
			return true;
		case "save_approval_rule":
			void cs.settings.saveApprovalRule?.(msg.rule);
			return true;
		case "save_approval_rules":
			void cs.settings.saveApprovalRules?.(msg.rules);
			return true;
		case "delete_approval_rule":
			void cs.settings.deleteApprovalRule?.(msg.id);
			return true;
		case "reset_builtin_approval_rule":
			void cs.settings.resetBuiltinApprovalRule?.(msg.id);
			return true;
		case "apply_preset":
			void cs.settings.applyPreset(msg.name);
			return true;
		case "delete_preset":
			void cs.settings.deletePreset(msg.name);
			return true;
		default:
			return false;
	}
}

/** 预设 / 审批 / DSH 域处理器注册表（宿主命令总线按序尝试）。 */
export const PRESET_AND_DSH_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<PresetAndDshCommandSession>[] = [
	handlePresetAndDshCommand,
];

/** 兼容包装：保留原签名，内部统一走宿主命令总线派发。 */
export function handlePresetAndDshMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	return dispatchHostCommand(msg, buildHostCommandContext(cs), PRESET_AND_DSH_HOST_COMMAND_HANDLERS);
}

/** 处理设置域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleSettingsCommand(msg: ClientMessage, ctx: SettingsCommandContext): boolean {
	const cs = ctx.session;
	const send = ctx.send;
	switch (msg.type) {
		case "list_commands":
			if (send) void handleListCommands(cs.cwd, send);
			return true;
		case "save_commands":
			if (send) void handleSaveCommands(cs.cwd, msg.commands, send);
			return true;
		case "get_settings":
			cs.settings.refreshSettings();
			return true;
		case "set_settings": {
			const notifySaveError = (error: unknown) => {
				// 保存失败必须回告前端：否则面板只能靠超时猜，用户永远不知道改没生效
				const message = error instanceof Error ? error.message : String(error ?? "unknown error");
				send?.({
					type: "notice",
					level: "error",
					text: `设置保存失败，修改未生效：${message}`,
					textEn: `Settings were not saved: ${message}`,
				});
			};
			// 同步抛错与 Promise 拒绝都要回告前端；实现可能是同步 mock（返回 undefined）
			let saving: Promise<void> | void;
			try {
				saving = (
					cs.settings as unknown as { setSettings: (p: Record<string, unknown>) => Promise<void> | void }
				).setSettings({
					promptMode: msg.promptMode,
					customSystemPrompt: msg.customSystemPrompt,
					promptTemplate: (msg as { promptTemplate?: string }).promptTemplate,
					promptOverrides: (msg as { promptOverrides?: Record<string, string> }).promptOverrides,
					promptDisabled: (msg as { promptDisabled?: string[] }).promptDisabled,
					toolPromptOverrides: (msg as { toolPromptOverrides?: Record<string, unknown> }).toolPromptOverrides,
					disabledSkills: msg.disabledSkills,
					disabledExtensions: msg.disabledExtensions,
					disabledAgentTools: msg.disabledAgentTools,
					toolOnDemandTools: (msg as { toolOnDemandTools?: string[] }).toolOnDemandTools,
					disabledPluginTools: (msg as { disabledPluginTools?: string[] }).disabledPluginTools,
					disabledPlugins: msg.disabledPlugins,
					terminalToolsEnabled: msg.terminalToolsEnabled,
					nativeCliInheritModel: msg.nativeCliInheritModel,
					terminalBash: msg.terminalBash,
					terminalBashIdleMs: msg.terminalBashIdleMs,
					terminalBashMaxForegroundMs: (msg as { terminalBashMaxForegroundMs?: number }).terminalBashMaxForegroundMs,
					toolWatchdogTimeoutMs: (msg as { toolWatchdogTimeoutMs?: number }).toolWatchdogTimeoutMs,
					readDirEnabled: (msg as { readDirEnabled?: boolean }).readDirEnabled,
					bgAutoCleanupMin: (msg as { bgAutoCleanupMin?: number }).bgAutoCleanupMin,
					engineIdleTimeoutMin: (msg as { engineIdleTimeoutMin?: number }).engineIdleTimeoutMin,
					engineKeepCount: (msg as { engineKeepCount?: number }).engineKeepCount,
					agyMagpieDualRoute: (msg as { agyMagpieDualRoute?: boolean }).agyMagpieDualRoute,
					agyMagpieGatewayUrl: (msg as { agyMagpieGatewayUrl?: string }).agyMagpieGatewayUrl,
					toolLazyLoading: (msg as { toolLazyLoading?: boolean }).toolLazyLoading,
					toolApprovalEnabled: (msg as { toolApprovalEnabled?: boolean }).toolApprovalEnabled,
					questionnaireEnabled: (msg as { questionnaireEnabled?: boolean }).questionnaireEnabled,
					questionPresentation: msg.questionPresentation,
					toolApprovalPresentation: msg.toolApprovalPresentation,
					questionTimeoutSeconds: msg.questionTimeoutSeconds,
					parallelReminderEnabled: (msg as { parallelReminderEnabled?: boolean }).parallelReminderEnabled,
					autoResumeOnRestart: (msg as { autoResumeOnRestart?: boolean }).autoResumeOnRestart,
					goalModeEnabled: (msg as { goalModeEnabled?: boolean }).goalModeEnabled,
					thinkingWrap: msg.thinkingWrap,
					toolAutoCollapse: msg.toolAutoCollapse,
					toolsWrap: msg.toolsWrap,
					mergeWorkCluster: msg.mergeWorkCluster,
					toolImagesEnabled: (msg as { toolImagesEnabled?: boolean }).toolImagesEnabled,
					keepRecentMessages: (msg as { keepRecentMessages?: number }).keepRecentMessages,
					reversePagination: (msg as { reversePagination?: boolean }).reversePagination,
					showForkedParentSessions: (msg as { showForkedParentSessions?: boolean }).showForkedParentSessions,
					retainFinishedConversations: msg.retainFinishedConversations,
					archivedSessions: msg.archivedSessions,
					hiddenEngines: msg.hiddenEngines,
					defaultEngine: msg.defaultEngine,
					openRecentSessionOnProjectSwitch: msg.openRecentSessionOnProjectSwitch,
					devNoCache: (msg as { devNoCache?: boolean }).devNoCache,
					autoReload: (msg as { autoReload?: boolean }).autoReload,
					skillsFullText: (msg as { skillsFullText?: string[] }).skillsFullText,
					skillsCatalogMaxDesc: msg.skillsCatalogMaxDesc,
					skillsCatalogShowLocation: msg.skillsCatalogShowLocation,
					skillsCatalogBudget: msg.skillsCatalogBudget,
					skillsMaxFileBytes: msg.skillsMaxFileBytes,
					skillsFullTextMaxBytes: msg.skillsFullTextMaxBytes,
					chatUploadMaxMb: msg.chatUploadMaxMb,
					workspaceUploadMaxMb: msg.workspaceUploadMaxMb,
					folderUploadMaxMb: msg.folderUploadMaxMb,
					codemodeMode: msg.codemodeMode,
					codemodeInlineBudget: msg.codemodeInlineBudget,
					visionBridgeEnabled: msg.visionBridgeEnabled,
					visionBridgeModel: msg.visionBridgeModel,
					visionBridgePromptMode: msg.visionBridgePromptMode,
					visionBridgePrompt: msg.visionBridgePrompt,
					scmCommitMsgPromptMode: msg.scmCommitMsgPromptMode,
					scmCommitMsgPrompt: msg.scmCommitMsgPrompt,
					quickAskEnabled: msg.quickAskEnabled,
					quickAskModel: msg.quickAskModel,
					billionContextEnabled: msg.billionContextEnabled,
					piElsewhereEnabled: msg.piElsewhereEnabled,
					agyNativeRollback: msg.agyNativeRollback,
					agySteerOnSend: msg.agySteerOnSend,
					agySteerDelaySec: msg.agySteerDelaySec,
					quickAskThinking: msg.quickAskThinking,
					botDraftModel: msg.botDraftModel,
					botDraftThinking: msg.botDraftThinking,
					quickAskSystemPrompt: msg.quickAskSystemPrompt,
					quickAskExplainPrompt: msg.quickAskExplainPrompt,
					quickAskTranslateModel: msg.quickAskTranslateModel,
					quickAskTranslateThinking: msg.quickAskTranslateThinking,
					quickAskTranslateEnabled: msg.quickAskTranslateEnabled,
					quickAskTranslateTarget: msg.quickAskTranslateTarget,
					quickAskTranslateStyle: msg.quickAskTranslateStyle,
					quickAskTranslatePrompt: msg.quickAskTranslatePrompt,
					quickAskReferenceMenus: msg.quickAskReferenceMenus,
					quickAskConversationScope: msg.quickAskConversationScope,
					quickAskFolderScope: msg.quickAskFolderScope,
					planModePromptMode: msg.planModePromptMode,
					planModePrompt: msg.planModePrompt,
					subagentDefaultModel: (msg as { subagentDefaultModel?: string | null }).subagentDefaultModel,
					subagentMaxDepth: (msg as { subagentMaxDepth?: number }).subagentMaxDepth,
					subagentAutoWakeMaxTurns: (msg as { subagentAutoWakeMaxTurns?: number }).subagentAutoWakeMaxTurns,
					steeringMode: msg.steeringMode,
					followUpMode: msg.followUpMode,
					retryMaxAttempts: (msg as { retryMaxAttempts?: number }).retryMaxAttempts,
					softCapTokens: (msg as { softCapTokens?: number }).softCapTokens,
					softCapByModel: (msg as { softCapByModel?: Record<string, number> }).softCapByModel,
					autoCompactionInstructions: (msg as { autoCompactionInstructions?: string }).autoCompactionInstructions,
					reviewPrompt: msg.reviewPrompt,
					reviewDisabledSkills: msg.reviewDisabledSkills,
					disabledMarkers: (msg as { disabledMarkers?: string[] }).disabledMarkers,
					quickPhrases: (msg as { quickPhrases?: string[] }).quickPhrases,
					quickPhrasesEnabled: (msg as { quickPhrasesEnabled?: boolean }).quickPhrasesEnabled,
					minimalNewChat: (msg as { minimalNewChat?: boolean }).minimalNewChat,
					preserveDraftAcrossConversations: (msg as { preserveDraftAcrossConversations?: boolean })
						.preserveDraftAcrossConversations,
					quickPhrasesSeeded: (msg as { quickPhrasesSeeded?: boolean }).quickPhrasesSeeded,
					uiLayout: (msg as { uiLayout?: unknown }).uiLayout,
				});
			} catch (error) {
				notifySaveError(error);
				return true;
			}
			void Promise.resolve(saving).catch(notifySaveError);
			return true;
		}
		case "extensions_reload":
			void cs.settings.reloadExtensions();
			return true;
		case "mcp_oauth_start":
		case "mcp_oauth_finish":
		case "mcp_oauth_status":
		case "mcp_oauth_cancel":
			if (cs.settings.handleMcpOAuth) void cs.settings.handleMcpOAuth(msg);
			else
				send?.({
					type: "mcp_oauth_result",
					reqId: msg.reqId,
					status: "error",
					error: "MCP OAuth is unavailable in this session.",
				});
			return true;
		case "save_mcp_server":
			void cs.settings.saveMcpServer?.(msg.server, msg.prevName, msg.prevScope);
			return true;
		case "delete_mcp_server":
			void cs.settings.deleteMcpServer?.(msg.name, msg.scope, msg.engine);
			return true;
		case "toggle_mcp_server":
			void cs.settings.toggleMcpServer?.(msg.name, msg.scope, msg.enabled, msg.engine);
			return true;
		case "reload_mcp":
			void cs.settings.reloadMcp?.(msg.engine);
			return true;
		case "install_skill":
			void cs.settings.installSkill?.(msg.name, msg.scope, msg.content, msg.engine);
			return true;
		case "uninstall_skill":
			void cs.settings.uninstallSkill?.(msg.name, msg.scope, msg.engine);
			return true;
		case "fetch_mcp_market":
			void cs.settings.fetchMcpMarket?.(msg.source, msg.query, msg.page, msg.refresh);
			return true;
		case "fetch_skill_market":
			void cs.settings.fetchSkillMarket?.(msg.repo, msg.refresh);
			return true;
		case "fetch_skill_content":
			void cs.settings.fetchSkillContent?.(msg.repo, msg.skillId, msg.engine);
			return true;
		case "engine_rules_list":
			void cs.settings.listEngineRules?.();
			return true;
		case "engine_rule_read":
			void cs.settings.readEngineRule?.(msg.scope, msg.name);
			return true;
		case "engine_rule_save":
			void cs.settings.saveEngineRule?.(msg.scope, msg.content, msg.name, msg.prevName);
			return true;
		case "engine_rule_delete":
			void cs.settings.deleteEngineRule?.(msg.scope, msg.name);
			return true;
		default:
			return false;
	}
}

/** 设置域处理器注册表（宿主命令总线按序尝试）。 */
export const SETTINGS_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<SettingsCommandSession>[] = [
	handleSettingsCommand,
];

/** 兼容包装：保留原签名，内部统一走宿主命令总线派发。 */
export function handleSettingsMessage(
	msg: ClientMessage,
	cs: DispatchSession,
	send?: (message: ServerMessage) => void,
): boolean {
	return dispatchHostCommand(msg, buildHostCommandContext(cs, send ? { send } : {}), SETTINGS_HOST_COMMAND_HANDLERS);
}
