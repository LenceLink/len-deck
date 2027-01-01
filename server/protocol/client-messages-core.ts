/** 客户端消息联合（一）：核心会话与画布类消息。 */
import type { CommandDef, EngineId, MaterialBlob, NativeCliConfig, PromptAttachment, RoomAttachMode } from "./base.js";
import type { CanvasGraph, SamplingOverrides } from "./canvas.js";
import type { UiModelConfigEntry, UiProviderConfig } from "./settings.js";

export type ClientCoreMessage =
	| {
			type: "hello";
			clientId: string;
			protocolVersion?: number;
			locale?: string;
			viewportWidth?: number;
			/** 仅非交互委托客户端声明：WS 异常断连后超过该宽限（ms）仍未重连时自动 abort 服务端会话 */
			abortOnDisconnectMs?: number;
			/** 客户端角色：delegate 表示非 UI 自动化委托端，跳过插件/项目/定时任务等全局 UI 广播 */
			role?: "ui" | "delegate";
			/** 是否订阅全局 sessions 列表广播（默认 UI 为 true，delegate 为 false） */
			subscribeSessions?: boolean;
	  }
	| { type: "canvas_list" }
	| { type: "canvas_load"; id: string; requestId?: string }
	| { type: "canvas_save"; graph: CanvasGraph; baseRev?: number; requestId?: string }
	| { type: "canvas_delete"; id: string }
	| { type: "canvas_run_all"; graphId: string; initialPrompt?: string; cwd?: string; materials?: string[] }
	| { type: "canvas_run_node"; graphId: string; nodeId: string; prompt?: string; materials?: string[] }
	| { type: "canvas_stop_node"; graphId: string; nodeId: string }
	| { type: "canvas_stop_all"; graphId: string }
	| { type: "canvas_steer_node"; graphId: string; nodeId: string; message: string }
	| { type: "canvas_review_node"; graphId: string; nodeId: string; decision: "approve" | "reject"; comment?: string }
	| { type: "canvas_reset_status"; graphId: string }
	| { type: "canvas_cards" }
	| { type: "canvas_card_delete"; id: string }
	| { type: "canvas_get_log"; graphId: string; nodeId: string }
	| { type: "canvas_clear_log"; graphId: string; nodeId: string }
	| { type: "set_locale"; locale: string }
	| { type: "get_commands" }
	| {
			type: "prompt";
			text: string;
			samplingOverrides?: SamplingOverrides;
			targetConversationId?: string;
			queue?: boolean;
			steer?: boolean;
			attachments?: PromptAttachment[];
			/** 客户端生成的本轮发送追踪 ID，服务端原样透传到落账的 user 与同批附件消息 */
			clientTurnId?: string;
	  }
	| {
			type: "queue_remove";
			kind: "steer" | "followUp";
			text: string;
			index?: number;
			id?: string;
			reqId?: string;
	  }
	| {
			type: "queue_send_now";
			kind: "steer" | "followUp";
			text: string;
			index?: number;
			id?: string;
	  }
	| {
			type: "draft_update";
			sessionId: string;
			text: string;
			ts: number;
	  }
	| {
			type: "terminal_create";
			terminalId: string;
			ownerKind?: "client" | "conversation";
			nativeCli?: NativeCliConfig;
			title?: string;
			locale?: string;
			cwd: string;
			cols: number;
			rows: number;
			conversationId?: string;
			agentBash?: boolean;
	  }
	| {
			type: "terminal_cli_paste";
			requestId: string;
			terminalId: string;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
			data: string;
			attachments?: PromptAttachment[];
	  }
	| {
			type: "terminal_cli_control";
			requestId: string;
			terminalId: string;
			conversationId: string;
			ownerKind: "conversation";
			action: "detach" | "reconnect" | "stop";
	  }
	| {
			type: "terminal_attach";
			terminalId: string;
			cols: number;
			rows: number;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| {
			type: "terminal_input";
			terminalId: string;
			data: string;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| {
			type: "terminal_resize";
			terminalId: string;
			cols: number;
			rows: number;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| { type: "terminal_kill"; terminalId: string; conversationId?: string; ownerKind?: "client" | "conversation" }
	| {
			type: "rename_terminal";
			terminalId: string;
			title: string;
			conversationId?: string;
			ownerKind?: "client" | "conversation";
	  }
	| {
			type: "run_command";
			terminalId: string;
			command: CommandDef;
			cols: number;
			rows: number;
			conversationId?: string;
	  }
	| { type: "extensions_reload" }
	| { type: "extension_inventory"; reqId: number }
	| { type: "list_commands" }
	| { type: "save_commands"; commands: CommandDef[] }
	| { type: "abort" }
	| { type: "abort_bash"; conversationId?: string }
	| { type: "retry_last" }
	| { type: "kill_background_server"; port?: number; taskId?: string }
	| { type: "kill_background_servers" }
	| { type: "list_bg_servers" }
	| { type: "project_scripts"; cwd?: string }
	| { type: "start_bg_script"; script: string; cwd?: string }
	| { type: "restart_bg_job"; taskId: string }
	| { type: "set_bg_keep"; port: number; keep: boolean }
	| { type: "clean_bg_leftovers"; minutes?: number }
	| { type: "search_files"; reqId: number; query: string; scope?: string }
	| { type: "search_sessions"; reqId: number; query: string }
	| {
			type: "load_earlier_messages";
			count?: number;
			all?: boolean;
			conversationId?: string;
			beforeId?: string;
			before?: number;
			historyGeneration?: string;
	  }
	| { type: "scm_status"; reqId: number }
	| { type: "scm_history"; reqId: number }
	| { type: "scm_filediff"; reqId: number; path: string }
	| { type: "scm_commit"; reqId: number; hash: string }
	| { type: "scm_commitmsg"; reqId: number }
	| {
			type: "new_chat";
			preset?: string;
			ephemeral?: boolean;
			requestId?: string;
			independent?: boolean;
			/** 指定新建对话使用的引擎；缺省优先使用全局默认引擎，未设置时沿用当前活动引擎。 */
			engine?: EngineId;
			/** 目标工作目录：服务端先切到该目录并核验，再建会话；切不过去就不建（`ok:false`）。 */
			cwd?: string;
			/** 私聊：把会话绑定到本机这个 Bot（普通对话 + Bot 身份；群聊仍走房间与 @ 路由）。 */
			botId?: string;
			/** 会话级工具白名单（仅对本次会话生效，只收紧不提权，不写入全局设置）。 */
			allowedTools?: string[];
	  }
	| {
			type: "new_cli_chat";
			config: NativeCliConfig;
			cwd?: string;
			requestId?: string;
	  }
	| {
			/**
			 * 私聊入口（左栏「智能体」点一行）：默认回到这个 Bot 的**同一个**对话。
			 * 默认依次找到内存里开着的私聊 → 磁盘上它最近一次的转录 → 都没有才新建；
			 * `fresh: true` = 开一条新的（用户按住想要「清空对话」），旧转录保留。
			 */
			type: "open_bot_chat";
			botId: string;
			fresh?: boolean;
	  }
	| { type: "open_shared_conversation"; owner: string; id: string; readOnly?: boolean; viewSeq?: number }
	/** 全局会话模型的统一附着指令：按 roomId / sessionFile / sessionId 附着到目标 Room（旧协议保留兼容）。 */
	| {
			type: "attach_conversation";
			conversationId?: string;
			sessionFile?: string;
			sessionId?: string;
			engine?: EngineId;
			/** 本次附着的权限模式；缺省取 Room 的 defaultAttachMode。 */
			mode?: RoomAttachMode;
			/** 单调递增的视图附着序号，服务端在快照/增量帧中原样回传以淘汰旧视图在途帧。 */
			viewSeq?: number;
	  }
	/** 切换当前客户端对指定 Room 的附着权限（rw ↔ ro）；属 attach 类操作，ro 下不被写门禁拦截。 */
	| { type: "set_room_mode"; roomId: string; mode: RoomAttachMode }
	/**
	 * 打开某次定时任务运行的对话：先按「活会话」只读共享打开（持有方还在、能看实时状态），
	 * 否则按 sessionFile 打开历史会话（服务重启后仍然可看）。
	 */
	| {
			type: "open_scheduled_conversation";
			taskId: string;
			conversationId?: string;
			sessionFile?: string;
	  }
	| { type: "delete_message"; messageId: string; conversationId?: string }
	| {
			type: "edit_message";
			messageId: string;
			text: string;
			attachments?: PromptAttachment[];
			/** 客户端本轮发送追踪 ID：服务端把它落到重问的 user 消息与同批附件上，供前端精确对账。 */
			clientTurnId?: string;
	  }
	| {
			type: "fork_session";
			messageId: string;
			position?: "before" | "at";
			conversationId?: string;
	  }
	| {
			type: "rollback_session";
			messageId: string;
			conversationId?: string;
			restoreWorkspace?: boolean;
	  }
	| {
			type: "revert_turn_files";
			turnId: string;
			paths?: string[];
			conversationId?: string;
	  }
	| { type: "get_state" }
	| { type: "get_tool_info"; name: string }
	| { type: "get_tool_prompt"; name: string }
	| { type: "list_sessions"; path: string; limit?: number; force?: boolean }
	| {
			type: "switch_session";
			path: string;
			sessionId?: string;
			independent?: boolean;
			engine?: EngineId;
			/** 会话级工具白名单（仅对当前切换后的内存会话生效，未传则清除先前白名单）。 */
			allowedTools?: string[];
			/** 视图附着序号（可选）：服务端在快照/增量中原样回传，供前端淘汰旧视图在途帧。 */
			viewSeq?: number;
	  }
	| { type: "switch_conversation"; id: string; engine?: EngineId; viewSeq?: number }
	| { type: "take_over_conversation"; owner: string; id: string }
	| { type: "peek_elsewhere_question"; owner: string; id: string }
	| { type: "navigate_question"; id: string }
	| { type: "list_projects" }
	| { type: "list_files"; path?: string }
	| { type: "read_file"; path: string }
	| { type: "open_path"; path: string }
	| { type: "write_file"; path: string; text: string }
	| { type: "upload_file"; dirPath: string; name: string; data: string; uploadId?: string }
	| { type: "file_create"; dir: string; name: string; kind: "file" | "dir" }
	| { type: "file_rename"; path: string; newName: string }
	| { type: "file_delete"; path: string }
	| { type: "file_copy"; src: string; destDir: string; move?: boolean }
	| { type: "file_reveal"; path: string }
	| { type: "file_open_default"; path: string }
	| { type: "list_models" }
	| { type: "set_model"; modelId: string }
	| { type: "set_default_model"; modelId: string }
	| { type: "clear_default_model" }
	| { type: "set_thinking"; level: string }
	| { type: "set_cwd"; path: string }
	| { type: "complete_path"; path: string }
	| { type: "make_dir"; path: string; setAsCwd?: boolean }
	| { type: "dialog_response"; id: number; value: string | boolean | null }
	| { type: "tui_overlay_input"; id: number; data: string }
	| { type: "tui_overlay_resize"; id: number; cols: number; rows: number }
	| { type: "tui_overlay_cancel"; id: number }
	| { type: "check_update" }
	| { type: "check_updates_all"; force?: true }
	| { type: "check_plugin_updates" }
	| { type: "restart_service" }
	| { type: "switch_engine"; engine: EngineId; handoff?: boolean; fromNewChat?: boolean }
	| { type: "check_engines"; force?: boolean }
	| { type: "update_engine"; engineId: string }
	| { type: "uninstall_engine"; engineId: string }
	| { type: "install_pi_agent" }
	| { type: "set_provider_api_key"; provider: string; apiKey: string }
	| { type: "provider_oauth_start"; provider: string }
	| { type: "provider_oauth_reply"; flowId: string; promptId: string; value: string }
	| { type: "provider_oauth_cancel"; flowId: string }
	| { type: "list_provider_oauth_flows" }
	| { type: "provider_oauth_logout"; provider: string }
	| { type: "clear_provider_api_key"; provider: string }
	| { type: "list_provider_keys" }
	| { type: "add_provider_key"; provider: string; apiKey: string; name?: string }
	| { type: "activate_provider_key"; provider: string; keyName: string }
	| { type: "remove_provider_key"; provider: string; keyName: string }
	| { type: "list_models_config" }
	| { type: "reload_models_config" }
	| { type: "save_model_config"; providerId: string; config: UiProviderConfig }
	| { type: "set_model_provider_enabled"; providerId: string; enabled: boolean }
	| { type: "delete_model_config"; providerId: string }
	| { type: "list_providers" }
	| {
			type: "fetch_models";
			reqId: number;
			baseUrl: string;
			apiKey?: string;
			authHeader?: boolean;
			api?: string;
			providerId?: string;
	  }
	| {
			type: "test_model_connection";
			reqId: number;
			baseUrl: string;
			apiKey?: string;
			authHeader?: boolean;
			api?: string;
			providerId?: string;
	  }
	| { type: "refresh_provider_models"; providerId: string; reqId: number }
	| { type: "refresh_builtin_models"; reqId: number }
	| { type: "append_builtin_model"; providerId: string; model: UiModelConfigEntry; reqId: number }
	| { type: "clone_provider"; provider: string; reqId: number }
	| {
			type: "enrich_models";
			reqId: number;
			ids: string[];
			hints?: Record<string, string>;
	  }
	| {
			type: "abort_enrich_models";
			reqId?: number;
	  }
	| {
			type: "set_goal";
			goal: string;
			reviewModel?: string;
			maxRounds: number;
			locked: boolean;
			execModel?: string;
			/** 材料指针（工作区相对路径 / 绝对路径 / URI）；见 docs/proposals/material-spec-contract.md */
			materials?: string[];
			/** 粘贴图等无路径材料：服务端落盘后再并入 materials（契约 R1 的唯一出口） */
			materialBlobs?: MaterialBlob[];
	  }
	| { type: "clear_goal" }
	| {
			type: "start_goal_wizard";
			text: string;
			wizardModel?: string;
			maxRounds?: number;
			locked?: boolean;
			materials?: string[];
			materialBlobs?: MaterialBlob[];
	  }
	| {
			type: "set_goal_prefs";
			reviewModel?: string;
			maxRounds?: number;
			locked?: boolean;
			execModel?: string;
	  }
	| { type: "get_settings" };
