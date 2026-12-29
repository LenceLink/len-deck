import type {
	BgServer,
	ConnStatus,
	ConversationSummary,
	DshMarketPlugin,
	DshPatchFileInfo,
	DshPermissionOption,
	ElsewhereRunning,
	EngineStatus,
	FileContent,
	FileListing,
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	PluginPanelGroup,
	ProjectSummary,
	ProviderKeyInfo,
	ProviderOAuthFlowState,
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
	UiMessage,
	UiModelConfigEntry,
	UiPendingQuestion,
	UiPluginCatalogEntry,
	UiPluginInfo,
	UiPluginUpdateInfo,
	UiPresetCatalogEntry,
	UiPresetImportPreview,
	UiProviderConfig,
	UiQuestion,
	UiQueuedQuestion,
	UiSettingsState,
	UiState,
	UiToolApproval,
	UpdateItemKind,
	CommandDef,
} from "../types";
import type { ProviderOAuthResultState } from "../provider-oauth-state";
import type { OptimisticQueueTracker } from "../optimistic-queue";
import type { MessageKey } from "../i18n/catalog";

export type { ConnStatus };

export interface UpdateAllItem {
	name: string;
	kind: UpdateItemKind;
	current: string;
	latest: string | null;
	latestPublishedAt?: string | null;
	upToDate: boolean;
	error?: string;
	source?: string;
	pluginId?: string;
	builtin?: boolean;
}

export interface Notice {
	id: number;
	level: "info" | "warning" | "error";
	text: string;
	textEn?: string;
}

export interface TerminalMeta extends TerminalInfo {
	conversationId: string;
}

export interface PluginJobState {
	jobId: string;
	action: "install" | "update" | "uninstall";
	pluginId: string;
	phase: "start" | "log" | "done";
	ok?: boolean;
	error?: string;
	output?: string;
	lines: string[];
	startedAt: number;
}

export interface CatalogSyncState {
	requestId: string;
	ok: boolean;
	error?: string;
	entryCount?: number;
	installed?: { id: string; ok: boolean; error?: string }[];
	receivedAt: number;
}

export interface PresetExportState {
	requestId?: string;
	ok: boolean;
	name?: string;
	fileName?: string;
	json?: string;
	error?: string;
	receivedAt: number;
}

export interface PresetImportState {
	requestId?: string;
	ok: boolean;
	dryRun: boolean;
	preview?: UiPresetImportPreview;
	applied?: boolean;
	applyError?: string;
	applyDeferred?: boolean;
	error?: string;
	source: "paste" | "file" | "url";
	receivedAt: number;
}

export interface PresetCatalogState {
	requestId?: string;
	ok: boolean;
	entries: UiPresetCatalogEntry[];
	source: string;
	cached: boolean;
	fetchedAt: number;
	error?: string;
	receivedAt: number;
}

export interface PresetShareState {
	requestId?: string;
	ok: boolean;
	method?: "gh" | "api" | "browser";
	url?: string;
	name?: string;
	json?: string;
	error?: string;
	receivedAt: number;
}

export interface PluginInstallInspectState {
	requestId: string;
	source: string;
	kind: "npm" | "github" | "url" | "path" | "invalid";
	suggestedId: string;
	installed: boolean;
	problem?:
		"invalid-spec" | "already-installed" | "not-found" | "not-a-package" | "not-a-bundle" | "network" | "unknown";
	detail?: string;
	manifest?: { id?: string; name?: string; version?: string; description?: string; permissions?: string[] };
}

export interface DshEngineState {
	patches: { patchDir: string; files: DshPatchFileInfo[] } | null;
	market: {
		count: number;
		updated?: string;
		categories: Record<string, { en: string; zh: string }>;
		plugins: DshMarketPlugin[];
	} | null;
	presets: { presets: UiAgentPreset[]; defaultPreset: string } | null;
	permission: { options: DshPermissionOption[]; defaultPreset: string } | null;
}

export interface ChatState {
	status: ConnStatus;
	ready: boolean;
	/** 中转↔P2P 静默热切中：保持界面连接状态与终端/遥测缓存不闪烁，超时自动回退常规断线重连。 */
	transportSwitching?: boolean;
	/** 每次成功握手 +1（重连 / 服务重启）：侧栏据此判断需要重新拉取历史会话（#1041）。 */
	connectionEpoch?: number;
	state: UiState | null;
	hostMetrics: UiHostMetrics | null;
	latencyMs?: number | null;
	liveOutputs: Map<string, { toolName: string; text: string }>;
	toolStatuses: Map<string, ToolStatus>;
	notices: Notice[];
	serverVersion?: string;
	engine?: string;
	engines?: EngineStatus[];
	appVersion?: string;
	managed?: boolean;
	tabs?: string[];
	sessions: SessionSummary[];
	conversations: ConversationSummary[];
	elsewhere: ElsewhereRunning[];
	activeConversationId: string;
	projects: ProjectSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	projectSessionsHasMore?: Record<string, boolean>;
	/** 各项目的历史会话总数（服务端全量枚举成功时才下发，缺省表示未知） */
	projectSessionsTotal?: Record<string, number>;
	files: FileListing | null;
	fileContent: FileContent | null;

	fileChanged: { path: string } | null;
	models: ModelInfo[];
	modelsLoading: boolean;
	modelsConfig: UiProviderConfig[];
	providers: ProviderStatus[];
	providerKeys: Record<string, ProviderKeyInfo[]>;
	defaultModel: string | null;
	providerOAuthFlows: ProviderOAuthFlowState[];
	providerOAuthResults: Record<string, ProviderOAuthResultState>;
	installResult: { ok: boolean; detail: string } | null;
	pathCompletions: { name: string; path: string; type: "dir" | "file" }[];
	update: {
		current: string;
		latest: string | null;
		latestPublishedAt: string | null;
		upToDate: boolean;
		error?: string;
	} | null;
	updatesAll: UpdateAllItem[] | null;
	/** 全量更新检查是否正在进行：用于禁用「重新检查全部」并给出「检查中…」回执 */
	checkingUpdatesAll: boolean;
	updatesSdk: { running: string; bundledInUse: boolean; newerInstalled: string | null } | null;
	widgets: { key: string; lines: string[] }[];
	statuses: { key: string; text: string | undefined }[];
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
	tuiOverlay: {
		id: number;
		title?: string;
		cols: number;
		rows: number;
		initialAnsi?: string;
	} | null;
	approval: UiToolApproval | null;
	approvals: UiToolApproval[];
	globalQuestions: UiPendingQuestion[];
	globalApprovals: UiToolApproval[];
	question: UiPendingQuestion | null;
	questionQueue: UiQueuedQuestion[] | null;
	remoteQuestion: {
		owner: string;
		convId: string;
		id: string;
		questions: UiQuestion[];
		conversationTitle?: string;
	} | null;
	commands: CommandDef[];
	commandsPath: string;
	slashCommands: SlashCommandInfo[];
	terminals: TerminalMeta[];
	nativeCliPasteResult?: Extract<ServerMessage, { type: "terminal_cli_paste_result" }> | null;
	terminalActiveId: string | null;
	goal: GoalStatus;
	settings: UiSettingsState | null;
	bgServers: BgServer[];
	projectScripts: { cwd: string; scripts: Record<string, string> } | null;
	/** Built-in scheduled tasks (issue #184, global list, all projects). */
	schedulerTasks: SchedulerTaskView[];
	pluginPanelGroups: PluginPanelGroup[];
	fetchModelsResult: {
		reqId: number;
		ok: boolean;
		models?: UiModelConfigEntry[];
		error?: string;
	} | null;
	testModelConnectionResult: {
		reqId: number;
		ok: boolean;
		latencyMs?: number;
		error?: string;
	} | null;
	enrichModelsResult: {
		reqId: number;
		ok: boolean;
		results?: UiEnrichResult[];
		error?: string;
	} | null;
	enrichModelsProgress: {
		reqId: number;
		phase: "catalog" | "page" | "matching" | "aborted";
		current?: number;
		total?: number;
		message?: string;
	} | null;
	refreshProviderResult: {
		reqId: number;
		ok: boolean;
		added?: number;
		total?: number;
		error?: string;
	} | null;
	refreshBuiltinResult: {
		reqId: number;
		ok: boolean;
		error?: string;
	} | null;
	appendBuiltinResult: {
		reqId: number;
		ok: boolean;
		error?: string;
	} | null;
	cloneProviderResult: {
		reqId: number;
		ok: boolean;
		config?: UiProviderConfig;
		configs?: UiProviderConfig[];
		error?: string;
	} | null;
	scmData: ServerMessage | null;
	/** Last global-search file query result, matched by reqId in the
	 *  global search panel (stale results with older reqIds are ignored). */
	fileSearch: {
		reqId: number;
		ok: boolean;
		results: FileSearchResult[];
		truncated?: boolean;
	} | null;
	sessionSearch: {
		reqId: number;
		ok: boolean;
		results: SessionSearchResult[];
	} | null;
	plugins: UiPluginInfo[];
	pluginsEpoch: number;
	extensionInventory: UiExtensionInventoryEntry[] | null;
	pluginUpdates: Record<string, UiPluginUpdateInfo> | null;
	checkingPluginUpdates: boolean;
	pluginCatalog: UiPluginCatalogEntry[];
	pluginCatalogEpoch: number;
	pluginJobs: Record<string, PluginJobState>;
	catalogSync: CatalogSyncState | null;
	presetExport: PresetExportState | null;
	presetImport: PresetImportState | null;
	presetCatalog: PresetCatalogState | null;
	presetShare: PresetShareState | null;
	installInspect: PluginInstallInspectState | null;
	pluginGrants: { pluginId: string; paths: string[] }[];
	pluginPermissions: {
		pluginId: string;
		family: "net" | "llm";
		hosts?: string[];
		models?: string[];
		reason?: string;
		grantedAt: number;
		session?: boolean;
	}[];
	pathRequests: { id: string; pluginId: string; path: string; reason?: string }[];
	permRequests: {
		id: string;
		pluginId: string;
		family: "net" | "llm";
		hosts?: string[];
		models?: string[];
		reason?: string;
	}[];
	dsh: DshEngineState | null;
	dshPatches: { patchDir: string; files: DshPatchFileInfo[] } | null;
	dshMarket: {
		count: number;
		updated?: string;
		categories: Record<string, { en: string; zh: string }>;
		plugins: DshMarketPlugin[];
	} | null;
	dshPresets: { presets: UiAgentPreset[]; defaultPreset: string } | null;
	dshPermission: { options: DshPermissionOption[]; defaultPreset: string } | null;
	claudePermission: { modes: string[]; current: string } | null;
	scmDirty: number;
	extensionInventoryDirty: number;
	protocolMismatch: boolean;
	mcpOAuthResult: Extract<ServerMessage, { type: "mcp_oauth_result" }> | null;
	mcpMarketResult: {
		ok: boolean;
		servers: RemoteMcpServer[];
		total?: number;
		source: string;
		error?: string;
	} | null;
	skillMarketResult: {
		ok: boolean;
		skills: RemoteSkillSummary[];
		repo: string;
		error?: string;
	} | null;
	skillContentResult: {
		ok: boolean;
		skillId: string;
		content: string;
		error?: string;
	} | null;
	engineRules: import("../types.js").UiEngineRulesState | null;
	engineRuleContent: {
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
	} | null;
	transition: WorkspaceTransitionState | null;
	sandboxDiff: SandboxDiffView | null;
	optimisticQueue: OptimisticQueueTracker;
}

export interface WorkspaceTransitionState {
	kind: "cwd" | "session" | "new_chat" | "conversation" | "engine";
	target: string;
	/** conversation 过渡若来自共享会话，记录所有者客户端 ID，避免不同 owner 同局部 id 误判完成。 */
	targetOwner?: string;
	/** 视图附着序号（全局会话模型）：目标快照带 viewSeq 时按序号硬规则判定，彻底避免首帧误丢。 */
	expectedViewSeq?: number;
	phase: "start" | "fs" | "transcript" | "runtime" | "done" | "error";
	progress: number;
	text: string;
	textEn: string;
	/** Client-originated transitions carry a dictionary key instead of pre-rendered text. */
	textKey?: MessageKey;
	textVars?: Record<string, string | number>;
	totalMessages?: number;
	previewMessages?: UiMessage[];
	previewConversationId?: string;
	previewSessionFile?: string;
	startedAt: number;
}
