/** 服务端消息联合（一）：核心状态与画布类回包。 */
import type {
	AgentEngineCapabilities,
	CommandDef,
	EngineStatus,
	SlashCommandInfo,
	TerminalInfo,
	UiHostMetrics,
	UiMessage,
	UiServiceInfo,
	UiState,
} from "./base.js";
import type { CanvasCustomCard, CanvasGraph, CanvasGraphSummary, CanvasMessage, CanvasNodeLogEntry } from "./canvas.js";
import type { RemoteMcpServer, RemoteSkillSummary, UiMcpServer, UiToolPromptOverride } from "./extensions.js";
import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineChromeSnapshot,
	ModelInfo,
	ProviderKeyInfo,
	ProviderOAuthEventPayload,
	ProviderOAuthFlowState,
	ProviderOAuthPromptPayload,
	ProviderStatus,
	UiEnrichResult,
	UiModelConfigEntry,
	UiProviderConfig,
} from "./settings.js";
import type {
	FileEntry,
	FileSearchResult,
	PptxSlidePayload,
	ProjectSummary,
	SessionSearchResult,
	SessionSummary,
} from "./workspace.js";

export type ServerCoreMessage =
	| { type: "new_chat_result"; requestId: string; conversationId?: string; ok: boolean }
	| {
			type: "canvas_list_result";
			graphs: CanvasGraphSummary[];
	  }
	| {
			type: "canvas_graph_state";
			graph: CanvasGraph;
			requestId?: string;
	  }
	| {
			type: "canvas_cards_state";
			cards: CanvasCustomCard[];
	  }
	| {
			type: "canvas_error";
			code: "rev_conflict" | "not_found" | "invalid_graph" | "execution_error" | "save_failed";
			message: string;
			messageI18n?: CanvasMessage;
			graphId?: string;
			graph?: CanvasGraph;
			requestId?: string;
	  }
	| {
			type: "canvas_node_event";
			graphId: string;
			nodeId: string;
			event: "started" | "progress" | "action" | "done" | "error" | "paused";
			currentAction?: string;
			currentActionMessage?: CanvasMessage;
			summary?: string;
			error?: string;
			errorMessage?: CanvasMessage;
	  }
	| {
			type: "canvas_node_log";
			graphId: string;
			nodeId: string;
			entry: CanvasNodeLogEntry;
	  }
	| {
			type: "canvas_node_log_state";
			graphId: string;
			nodeId: string;
			entries: CanvasNodeLogEntry[];
			messages: UiMessage[];
	  }
	| {
			type: "canvas_node_messages";
			graphId: string;
			nodeId: string;
			messages?: UiMessage[];
			replaceTail?: number;
			appended?: UiMessage[];
			streaming?: boolean;
			error?: string;
	  }
	| {
			type: "subagent_handoff";
			fromRunId: string;
			toRunId: string;
			payload: string;
			timestamp: number;
	  }
	| {
			type: "mcp_servers";
			servers: UiMcpServer[];
			globalConfigPath?: string;
			projectConfigPath?: string;
			agyConfigPath?: string;
	  }
	| {
			type: "mcp_oauth_result";
			reqId: string;
			status: "pending" | "complete" | "error" | "cancelled";
			id?: string;
			authorizationUrl?: string;
			redirectUrl?: string;
			error?: string;
	  }
	| {
			type: "mcp_market_result";
			ok: boolean;
			servers: RemoteMcpServer[];
			total?: number;
			source: string;
			error?: string;
	  }
	| {
			type: "skill_market_result";
			ok: boolean;
			skills: RemoteSkillSummary[];
			repo: string;
			error?: string;
	  }
	| {
			type: "skill_content_result";
			ok: boolean;
			skillId: string;
			content: string;
			error?: string;
	  }
	| {
			type: "engine_rules_result";
			state: import("./extensions.js").UiEngineRulesState;
	  }
	| {
			type: "engine_rule_content_result";
			ok: boolean;
			engine: import("./extensions.js").RuleEngineId;
			scope: import("./extensions.js").EngineRuleScope;
			name: string;
			filePath: string;
			resolvedPath?: string;
			content: string;
			trigger: import("./extensions.js").AgyRuleTrigger;
			description: string;
			globs: string;
			body: string;
			error?: string;
	  }
	| {
			type: "ready";
			clientId: string;
			serverVersion: string;
			engine?: string;
			engineCapabilities?: AgentEngineCapabilities;
			protocolVersion?: number;
			appVersion?: string;
			buildId?: string;
			runId?: string;
			managed?: boolean;
			tabs?: string[];
			service?: UiServiceInfo;
			engines?: EngineStatus[];
			/** 服务端发出 ready 时的毫秒时间戳，供前端校准时钟偏移 */
			serverNow?: number;
	  }
	| {
			type: "engines_status";
			engines: EngineStatus[];
	  }
	| { type: "snapshot"; state: UiState; engineChrome?: EngineChromeSnapshot }
	| {
			type: "snapshot_delta";
			conversationId: string;
			rev: number;
			baseRev: number;
			/** 截去当前消息列表末尾的条数后再拼接 appended（缺省或 0 表示纯末尾追加） */
			replaceTail?: number;
			appended: UiMessage[];
			state: Omit<UiState, "messages" | "rev"> & { rev: number };
	  }
	| {
			// Global running-conversation list (see ConversationSummary): all
			type: "conversations";
			conversations: ConversationSummary[];
			activeId: string;
			elsewhere?: ElsewhereRunning[];
	  }
	| {
			type: "tool_delta";
			conversationId: string;
			seq: number;
			toolCallId: string;
			toolName: string;
			delta: string;
			mode?: "append" | "replace";
	  }
	| {
			type: "message_delta";
			conversationId: string;
			seq: number;
			messageId: string;
			usage: { input: number; output: number; total: number } | null;
			assistantMessageEvent: { type: string; contentIndex?: number; delta?: string };
	  }
	| {
			type: "tool_status";
			conversationId?: string;
			toolCallId: string;
			toolName: string;
			isError: boolean;
			running?: boolean;
			exitCode?: number;
			durationMs?: number;
	  }
	| {
			type: "terminal_output";
			conversationId?: string;
			ownerKind?: "client" | "conversation";
			terminalId: string;
			data: string;
			reset?: boolean;
	  }
	| {
			type: "terminal_exit";
			conversationId?: string;
			terminalId: string;
			exitCode: number | null;
			ownerKind?: "client" | "conversation";
	  }
	| { type: "terminal_list"; conversationId?: string; terminals: TerminalInfo[] }
	| { type: "terminal_cli_paste_result"; requestId: string; terminalId: string; ok: boolean; error?: string }
	| {
			type: "native_cli_prompt_submitted";
			eventId: string;
			conversationId: string;
			sessionId: string;
			occurredAt: number;
	  }
	| {
			type: "terminal_cli_control_result";
			requestId: string;
			terminalId: string;
			conversationId: string;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "native_cli_event";
			eventId: string;
			kind: "done" | "error" | "question" | "approval";
			conversationId: string;
			sessionId: string;
			occurredAt: number;
	  }
	| { type: "commands"; commands: CommandDef[]; path: string }
	| { type: "slash_commands"; commands: SlashCommandInfo[] }
	| { type: "notice"; level: "info" | "warning" | "error"; text: string; textEn?: string }
	/** 压缩期间用户发的文本已进投递队列（issues/929）：客户端据此让乐观回显气泡不再
	 *  按 TTL 过期，而是等真正的 user 消息进快照时才对账收掉。 */
	| { type: "prompt_queued"; conversationId: string; text: string }
	/** 交互式 prompt 被服务端拒绝（压缩、退役、被占用、门禁等）：客户端据此立即收回对应的乐观气泡，
	 *  不再依赖「error notice + 排队项计数」的宽泛回滚，也不依赖下一条快照。 */
	| { type: "prompt_rejected"; conversationId: string; clientTurnId: string; text: string }
	/** `queue_remove` 的服务端确认回执：前端撤回（↩︎）仅在 ok=true 时才回填输入框，避免消息已发出却误以为撤回。 */
	| { type: "queue_remove_result"; reqId: string; ok: boolean; kind: "steer" | "followUp" }
	| { type: "scm_changed" }
	| { type: "extension_inventory_changed" }
	| { type: "heartbeat"; hostMetrics?: UiHostMetrics; latencyMs?: number; serverNow?: number }
	| {
			type: "sessions";
			sessions: SessionSummary[];
			cwd?: string;
			hasMore?: boolean;
			/** 该项目的历史会话总数（含已归档与运行中占用的会话）；仅在全量枚举+解析成功时下发，
			 * 截断（服务端只扫了一部分文件）时缺省，客户端据此决定是否显示具体条数。 */
			total?: number;
	  }
	/** Filename matches for the global search panel (reqId echo). Always sent
	 *  in reply to a search_files request — ok:false means the walk failed. */
	| {
			type: "search_files_result";
			reqId: number;
			ok: boolean;
			results: FileSearchResult[];
			truncated?: boolean;
	  }
	/** Conversation-content matches for the global search panel (reqId echo).
	 *  ok:false means the transcript scan failed — treat as no results. */
	| {
			type: "session_search_results";
			reqId: number;
			query: string;
			ok: boolean;
			results: SessionSearchResult[];
	  }
	| { type: "projects"; projects: ProjectSummary[] }
	| { type: "unread_state"; unreadKeys: string[] }
	| {
			type: "files";
			path: string;
			parent: string | null;
			entries: FileEntry[];
			truncated: boolean;
			absolute?: boolean;
	  }
	| { type: "file_changed"; path: string }
	| { type: "open_path_result"; kind: "file" | "dir"; path: string; name: string }
	| { type: "file_upload_result"; uploadId: string; ok: boolean; error?: string }
	| {
			type: "file_content";
			path: string;
			name: string;
			kind: "image" | "video" | "audio" | "text" | "none";
			text: string;
			truncated: boolean;
			binary: boolean;
			lines: number;
			size: number;
			slides?: PptxSlidePayload[];
	  }
	| {
			type: "tool_info";
			name: string;
			found: boolean;
			unsupported?: boolean;
			label?: string;
			description?: string;
			promptSnippet?: string;
			promptGuidelines?: string[];
			parameters?: unknown;
			parametersDropped?: boolean;
			active?: boolean;
			source?: string;
			scope?: string;
	  }
	| {
			type: "tool_prompt";
			name: string;
			found: boolean;
			unsupported?: boolean;
			defaultDescription?: string;
			defaultPromptSnippet?: string;
			defaultPromptGuidelines?: string[];
			override?: UiToolPromptOverride;
	  }
	| { type: "models"; models: ModelInfo[] }
	| { type: "models_config"; providers: UiProviderConfig[] }
	| { type: "providers_status"; providers: ProviderStatus[] }
	| { type: "provider_oauth_started"; flowId: string; provider: string }
	| { type: "provider_oauth_flows"; flows: ProviderOAuthFlowState[] }
	| {
			type: "provider_oauth_prompt";
			flowId: string;
			provider: string;
			promptId: string;
			prompt: ProviderOAuthPromptPayload;
	  }
	| {
			type: "provider_oauth_event";
			flowId: string;
			provider: string;
			event: ProviderOAuthEventPayload;
	  }
	| {
			type: "provider_oauth_result";
			flowId: string;
			provider: string;
			ok: boolean;
			cancelled?: boolean;
			error?: string;
	  }
	| { type: "provider_oauth_logout_result"; provider: string; ok: boolean; error?: string }
	| { type: "provider_keys"; keys: Record<string, ProviderKeyInfo[]> }
	| { type: "default_model"; modelId: string | null }
	| {
			type: "fetch_models_result";
			reqId: number;
			ok: boolean;
			models?: UiModelConfigEntry[];
			error?: string;
	  }
	| {
			type: "test_model_connection_result";
			reqId: number;
			ok: boolean;
			latencyMs?: number;
			error?: string;
	  }
	| {
			type: "enrich_models_progress";
			reqId: number;
			phase: "catalog" | "page" | "matching" | "aborted";
			current?: number;
			total?: number;
			message?: string;
	  }
	| {
			type: "enrich_models_result";
			reqId: number;
			ok: boolean;
			results?: UiEnrichResult[];
			error?: string;
	  }
	| {
			type: "refresh_provider_result";
			reqId: number;
			ok: boolean;
			added?: number;
			total?: number;
			error?: string;
	  }
	| {
			type: "refresh_builtin_result";
			reqId: number;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "append_builtin_result";
			reqId: number;
			ok: boolean;
			error?: string;
	  };
