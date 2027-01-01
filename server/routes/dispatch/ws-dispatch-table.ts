/**
 * WS 会话级 O(1) 路由表（DF-A1）。
 *
 * 将原 `ws-hello-dispatch.ts` 中的 15 路线性穿透（8 路宿主命令总线 + 7 路域处理器）
 * 收敛为按 `msg.type` 的 `Map<string, WsTableHandler>` O(1) 查找：
 * - 非终端消息不再构造 `cliPasteContext`；
 * - 未命中返回 `false`，原样交由 `dispatchInlineMessage` 处理与兜底；
 * - 路由键集合与各域 `case` 覆盖一致性由 `tests/unit/df-a1-host-capabilities.test.ts` 守卫。
 */
import type { WebSocketServer } from "ws";
import { handleCanvasMessage } from "../../canvas/canvas-dispatch.js";
import type { CanvasOrchestrator } from "../../canvas/canvas-orchestrator.js";
import type { ClientStateStore } from "../../client-state.js";
import type { HostNativeCliPasteContext } from "../../contracts/host-command-context.js";
import {
	handleInteractiveResponseMessage,
	handlePlanAndGoalMessage,
	handleRemoteSshMessage,
	handleScheduleMessage,
	handleSessionLifecycleMessage,
} from "../../dispatch-domain-handlers.js";
import { handlePluginMessage } from "../../dispatch-plugin-handlers.js";
import type { DispatchSession, EngineService } from "../../engine-service.js";
import { materializeNativeCliReferences } from "../../native-cli-references.js";
import type { PluginInstaller } from "../../plugin-installer.js";
import type { PluginManager } from "../../plugins.js";
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { RemoteSshService } from "../../remote-ssh-service.js";
import type { SchedulerStore } from "../../scheduler-tasks.js";
import type { PluginBridge } from "../plugin-bridge-routes.js";
import {
	BG_SERVER_HOST_COMMAND_HANDLERS,
	FILE_HOST_COMMAND_HANDLERS,
	SCM_HOST_COMMAND_HANDLERS,
} from "./dispatch-files.js";
import { MODEL_PROVIDER_HOST_COMMAND_HANDLERS } from "./dispatch-models.js";
import { SANDBOX_HOST_COMMAND_HANDLERS } from "./dispatch-sandbox.js";
import { PRESET_AND_DSH_HOST_COMMAND_HANDLERS, SETTINGS_HOST_COMMAND_HANDLERS } from "./dispatch-settings.js";
import { TERMINAL_HOST_COMMAND_HANDLERS } from "./dispatch-terminal.js";
import { buildHostCommandContext, dispatchHostCommand } from "./host-command-bus.js";

export interface WsDispatchTableContext {
	msg: ClientMessage;
	cs: DispatchSession;
	targetSvc: EngineService;
	clientId: string;
	send: (msg: ServerMessage) => void;
	sendShared: (msg: ServerMessage) => void;
	dataDir: string;
	cwd: string;
	sharedStateStore: ClientStateStore;
	scheduler: SchedulerStore;
	remoteSshService: RemoteSshService;
	canvasOrchestrator: CanvasOrchestrator;
	pluginMgr: PluginManager;
	pluginInstaller: PluginInstaller;
	pluginBridge: PluginBridge;
	wss: WebSocketServer;
	applyDomConsent: (pluginId: string, granted: boolean) => void;
	checkPluginUpdates?: (manual: boolean) => Promise<void>;
}

type WsTableHandler = (c: WsDispatchTableContext) => boolean;

const runInteractive: WsTableHandler = (c) =>
	handleInteractiveResponseMessage(c.msg, c.cs, c.targetSvc, c.clientId, c.send);

const runSandbox: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs), SANDBOX_HOST_COMMAND_HANDLERS);

const runFile: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs), FILE_HOST_COMMAND_HANDLERS);

const runScm: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs, { send: c.send }), SCM_HOST_COMMAND_HANDLERS);

const runBgServer: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs), BG_SERVER_HOST_COMMAND_HANDLERS);

const runPresetAndDsh: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs), PRESET_AND_DSH_HOST_COMMAND_HANDLERS);

const runModels: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs), MODEL_PROVIDER_HOST_COMMAND_HANDLERS);

const runTerminal: WsTableHandler = (c) => {
	const cliPasteSettings = c.sharedStateStore.getSettingsSnapshot(c.clientId);
	const cliPasteContext: HostNativeCliPasteContext = {
		clientId: c.clientId,
		dataDir: c.dataDir,
		settings: cliPasteSettings,
		send: c.send,
		materializeAttachments: (attachments, conversationId, pasteText) =>
			materializeNativeCliReferences(attachments, {
				clientId: c.clientId,
				settings: cliPasteSettings,
				dataDir: c.dataDir,
				pasteText,
				readPage: async (req, signal) => {
					if (!c.cs.pageCall) throw new Error("This engine cannot read browser references");
					return c.cs.pageCall(req, signal, conversationId);
				},
				readConversation: async (source, signal) => {
					if (!c.cs.readQuickAskConversation) throw new Error("This engine cannot read conversation references");
					return c.cs.readQuickAskConversation(source, signal);
				},
			}),
	};
	return dispatchHostCommand(
		c.msg,
		buildHostCommandContext(c.cs, { send: c.send, nativeCliPaste: cliPasteContext }),
		TERMINAL_HOST_COMMAND_HANDLERS,
	);
};

const runSessionLifecycle: WsTableHandler = (c) =>
	handleSessionLifecycleMessage(c.msg, c.cs, c.send, c.targetSvc, c.clientId, c.sendShared);

const runPlanAndGoal: WsTableHandler = (c) => handlePlanAndGoalMessage(c.msg, c.cs, c.send);

const runSchedule: WsTableHandler = (c) => handleScheduleMessage(c.msg, c.scheduler, c.send);

const runRemoteSsh: WsTableHandler = (c) => handleRemoteSshMessage(c.msg, c.remoteSshService, c.send);

const runSettings: WsTableHandler = (c) =>
	dispatchHostCommand(c.msg, buildHostCommandContext(c.cs, { send: c.send }), SETTINGS_HOST_COMMAND_HANDLERS);

const runCanvas: WsTableHandler = (c) =>
	handleCanvasMessage(c.msg, c.dataDir, c.canvasOrchestrator, c.send, { runBase: c.cs.cwd });

const runPlugin: WsTableHandler = (c) =>
	handlePluginMessage(c.msg, {
		pluginMgr: c.pluginMgr,
		pluginInstaller: c.pluginInstaller,
		cs: c.cs,
		clientId: c.clientId,
		send: c.send,
		dataDir: c.dataDir,
		cwd: c.cwd,
		clients: c.wss.clients,
		pendingPathRequests: c.pluginBridge.pendingPathRequests,
		pendingPermissionRequests: c.pluginBridge.pendingPermissionRequests,
		pendingDomConsents: c.pluginBridge.pendingDomConsents,
		findDomConsentById: c.pluginBridge.findDomConsentById,
		applyDomConsent: c.applyDomConsent,
		pushPluginGrants: c.pluginBridge.pushPluginGrants,
		pushPluginPermissions: c.pluginBridge.pushPluginPermissions,
		reloadPluginsAndPush: c.pluginBridge.reloadPluginsAndPush,
		confirmPluginInstallHelper: c.pluginBridge.confirmPluginInstallHelper,
		checkPluginUpdates: c.checkPluginUpdates,
	});

const ROUTE_GROUPS: ReadonlyArray<readonly [readonly string[], WsTableHandler]> = [
	[
		[
			"dialog_response",
			"tui_overlay_input",
			"tui_overlay_resize",
			"tui_overlay_cancel",
			"question_answer",
			"tool_approval_response",
			"set_approval_policy",
			"page_response",
			"phone_response",
		],
		runInteractive,
	],
	[
		[
			"create_sandbox",
			"reset_sandbox",
			"persist_sandbox",
			"promote_sandbox",
			"diff_sandbox",
			"apply_sandbox_to_source",
			"destroy_sandbox",
		],
		runSandbox,
	],
	[
		[
			"list_files",
			"search_files",
			"read_file",
			"open_path",
			"write_file",
			"upload_file",
			"file_create",
			"file_rename",
			"file_delete",
			"file_copy",
			"file_reveal",
			"file_open_default",
			"complete_path",
			"make_dir",
			"set_cwd",
			"set_workspace_roots",
		],
		runFile,
	],
	[
		[
			"scm_status",
			"scm_history",
			"scm_filediff",
			"scm_commit",
			"scm_commitmsg",
			"refresh_worktrees",
			"switch_worktree",
			"remove_worktree",
		],
		runScm,
	],
	[
		[
			"kill_background_server",
			"kill_background_servers",
			"list_bg_servers",
			"project_scripts",
			"start_bg_script",
			"restart_bg_job",
			"set_bg_keep",
			"clean_bg_leftovers",
		],
		runBgServer,
	],
	[
		[
			"dsh_patches_list",
			"dsh_preset_list",
			"dsh_preset_select",
			"dsh_preset_default",
			"dsh_permission_set",
			"dsh_permission_default",
			"claude_permission_mode",
			"dsh_patches_rescan",
			"dsh_patch_install",
			"dsh_patch_toggle",
			"dsh_patch_delete",
			"dsh_market_fetch",
			"save_preset",
			"preset_export",
			"preset_import",
			"preset_import_url",
			"preset_catalog",
			"preset_share",
			"save_subagent_template",
			"delete_subagent_template",
			"save_approval_rule",
			"save_approval_rules",
			"delete_approval_rule",
			"reset_builtin_approval_rule",
			"apply_preset",
			"delete_preset",
		],
		runPresetAndDsh,
	],
	[
		[
			"list_models",
			"set_model",
			"set_default_model",
			"clear_default_model",
			"set_thinking",
			"install_pi_agent",
			"set_provider_api_key",
			"clear_provider_api_key",
			"provider_oauth_start",
			"provider_oauth_reply",
			"provider_oauth_cancel",
			"list_provider_oauth_flows",
			"provider_oauth_logout",
			"list_models_config",
			"reload_models_config",
			"save_model_config",
			"set_model_provider_enabled",
			"delete_model_config",
			"list_providers",
			"fetch_models",
			"test_model_connection",
			"refresh_provider_models",
			"refresh_builtin_models",
			"append_builtin_model",
			"clone_provider",
			"enrich_models",
			"abort_enrich_models",
			"list_provider_keys",
			"add_provider_key",
			"activate_provider_key",
			"remove_provider_key",
		],
		runModels,
	],
	[
		[
			"terminal_attach",
			"terminal_create",
			"terminal_cli_control",
			"terminal_cli_paste",
			"terminal_input",
			"terminal_resize",
			"terminal_kill",
			"rename_terminal",
			"run_command",
		],
		runTerminal,
	],
	[
		[
			"new_chat",
			"new_cli_chat",
			"open_bot_chat",
			"delete_message",
			"edit_message",
			"fork_session",
			"rollback_session",
			"revert_turn_files",
			"list_sessions",
			"list_projects",
			"remove_project",
			"delete_session",
			"rename_session",
			"rename_conversation",
			"dismiss_conversation",
			"persist_conversation",
			"pin_conversation",
			"pin_session",
			"dismiss_finished_subagents",
			"switch_session",
			"switch_conversation",
			"search_sessions",
			"get_compacted_messages",
			"get_turn_diff",
		],
		runSessionLifecycle,
	],
	[
		[
			"set_goal",
			"clear_goal",
			"start_goal_wizard",
			"set_goal_prefs",
			"plan_update",
			"plan_step_update",
			"plan_step_delete",
			"plan_step_add",
			"plan_clean_handoff",
			"set_plan_mode",
			"set_delegate_mode",
		],
		runPlanAndGoal,
	],
	[["schedule_list", "schedule_save", "schedule_delete", "schedule_toggle", "schedule_run"], runSchedule],
	[
		[
			"remote_ssh_probe",
			"remote_ssh_trust_host",
			"remote_ssh_list_dir",
			"remote_ssh_install_tools",
			"remote_ssh_list_profiles",
			"remote_ssh_delete_profile",
		],
		runRemoteSsh,
	],
	[
		[
			"list_commands",
			"save_commands",
			"get_settings",
			"set_settings",
			"extensions_reload",
			"mcp_oauth_start",
			"mcp_oauth_finish",
			"mcp_oauth_status",
			"mcp_oauth_cancel",
			"save_mcp_server",
			"delete_mcp_server",
			"toggle_mcp_server",
			"reload_mcp",
			"install_skill",
			"uninstall_skill",
			"fetch_mcp_market",
			"fetch_skill_market",
			"fetch_skill_content",
			"engine_rules_list",
			"engine_rule_read",
			"engine_rule_save",
			"engine_rule_delete",
		],
		runSettings,
	],
	[
		[
			"canvas_list",
			"canvas_cards",
			"canvas_card_delete",
			"canvas_load",
			"canvas_save",
			"canvas_delete",
			"canvas_run_all",
			"canvas_run_node",
			"canvas_stop_node",
			"canvas_stop_all",
			"canvas_steer_node",
			"canvas_get_log",
			"canvas_clear_log",
			"canvas_review_node",
			"canvas_reset_status",
		],
		runCanvas,
	],
	[
		[
			"plugin_message",
			"plugin_settings",
			"plugins_reload",
			"plugin_catalog_add",
			"plugin_catalog_remove",
			"plugin_job",
			"plugin_job_cancel",
			"plugin_install_inspect",
			"plugin_path_response",
			"plugin_permission_response",
			"plugin_dom_consent",
			"plugin_dom_consent_response",
			"plugin_path_revoke",
			"plugin_permission_revoke",
			"extension_inventory",
			"plugin_catalog_sync",
		],
		runPlugin,
	],
];

const WS_DISPATCH_TABLE = new Map<string, WsTableHandler>();
for (const [types, handler] of ROUTE_GROUPS) {
	for (const type of types) {
		if (WS_DISPATCH_TABLE.has(type)) {
			throw new Error(`Duplicate WS dispatch route registered for "${type}"`);
		}
		WS_DISPATCH_TABLE.set(type, handler);
	}
}

/** 供架构单测校验 O(1) 路由表与各域 switch case 的全覆盖一致性。 */
export const WS_DISPATCH_ROUTE_KEYS: ReadonlySet<string> = new Set(WS_DISPATCH_TABLE.keys());

/** 按 `msg.type` O(1) 查表派发；未命中或未认领返回 `false`。 */
export function dispatchViaWsTable(ctx: WsDispatchTableContext): boolean {
	const handler = WS_DISPATCH_TABLE.get(ctx.msg.type);
	return handler ? handler(ctx) : false;
}
