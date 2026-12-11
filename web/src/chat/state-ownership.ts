import type { ChatState } from "./chat-state-types";

/**
 * 前端三层状态归属声明表（4.3c 零破坏渐进落位）：
 * - `host`：跨引擎、跨会话持久的宿主级状态（连接、设置、项目列表、插件、定时任务、全局审批/提问等）；
 * - `engine`：归属于当前活动引擎的状态（模型列表、权限模式、引擎专有配置），切换引擎时必须统一重置；
 * - `conversation`：归属于当前前台会话的瞬态状态（流式输出、工具状态、对话内提问/审批/弹窗等），切引擎或切会话时按需收口。
 *
 * 使用 `Record<keyof ChatState, StateOwnershipScope>` 保证编译期全量覆盖，新增 ChatState 字段时必须显式声明归属。
 */
export type StateOwnershipScope = "host" | "engine" | "conversation";

export const CHAT_STATE_OWNERSHIP: Record<keyof ChatState, StateOwnershipScope> = {
	// ── Host 级（跨引擎/跨会话持久） ──
	status: "host",
	ready: "host",
	connectionEpoch: "host",
	hostMetrics: "host",
	latencyMs: "host",
	notices: "host",
	serverVersion: "host",
	engines: "host",
	appVersion: "host",
	managed: "host",
	tabs: "host",
	sessions: "host",
	conversations: "host",
	elsewhere: "host",
	projects: "host",
	projectSessions: "host",
	projectSessionsHasMore: "host",
	projectSessionsTotal: "host",
	files: "host",
	fileContent: "host",
	fileChanged: "host",
	modelsConfig: "host",
	providers: "host",
	providerKeys: "host",
	providerOAuthFlows: "host",
	providerOAuthResults: "host",
	installResult: "host",
	pathCompletions: "host",
	update: "host",
	updatesAll: "host",
	checkingUpdatesAll: "host",
	updatesSdk: "host",
	globalQuestions: "host",
	globalApprovals: "host",
	commands: "host",
	commandsPath: "host",
	terminals: "host",
	nativeCliPasteResult: "host",
	terminalActiveId: "host",
	settings: "host",
	bgServers: "host",
	projectScripts: "host",
	schedulerTasks: "host",
	pluginPanelGroups: "host",
	fetchModelsResult: "host",
	testModelConnectionResult: "host",
	enrichModelsResult: "host",
	enrichModelsProgress: "host",
	refreshProviderResult: "host",
	refreshBuiltinResult: "host",
	appendBuiltinResult: "host",
	cloneProviderResult: "host",
	scmData: "host",
	fileSearch: "host",
	sessionSearch: "host",
	plugins: "host",
	pluginsEpoch: "host",
	extensionInventory: "host",
	pluginUpdates: "host",
	checkingPluginUpdates: "host",
	pluginCatalog: "host",
	pluginCatalogEpoch: "host",
	pluginJobs: "host",
	catalogSync: "host",
	presetExport: "host",
	presetImport: "host",
	presetCatalog: "host",
	presetShare: "host",
	installInspect: "host",
	pluginGrants: "host",
	pluginPermissions: "host",
	pathRequests: "host",
	permRequests: "host",
	scmDirty: "host",
	extensionInventoryDirty: "host",
	protocolMismatch: "host",
	mcpOAuthResult: "host",
	mcpMarketResult: "host",
	skillMarketResult: "host",
	skillContentResult: "host",
	engineRules: "engine",
	engineRuleContent: "engine",

	// ── Engine 级（切引擎时统一重置） ──
	engine: "engine",
	models: "engine",
	modelsLoading: "engine",
	defaultModel: "engine",
	slashCommands: "engine",
	dsh: "engine",
	dshPatches: "engine",
	dshMarket: "engine",
	dshPresets: "engine",
	dshPermission: "engine",
	claudePermission: "engine",

	// ── Conversation 级（切引擎/切会话时按表收口） ──
	state: "conversation",
	activeConversationId: "conversation",
	liveOutputs: "conversation",
	toolStatuses: "conversation",
	widgets: "conversation",
	statuses: "conversation",
	dialog: "conversation",
	tuiOverlay: "conversation",
	approval: "conversation",
	approvals: "conversation",
	question: "conversation",
	questionQueue: "conversation",
	remoteQuestion: "conversation",
	goal: "conversation",
	transition: "conversation",
	sandboxDiff: "conversation",
	optimisticQueue: "conversation",
};

/** 切引擎时按归属表统一重置所有 Engine 级字段与前台对话瞬态交互字段，替代零散手写清理。 */
export function resetStateForEngineSwitch(state: ChatState, nextEngine: string | undefined): Partial<ChatState> {
	const engineChanged = Boolean(state.engine && nextEngine && state.engine !== nextEngine);
	if (engineChanged) {
		const preserveChromeForAtomicSnapshot = state.transition?.kind === "engine";
		return {
			models: [],
			modelsLoading: false,
			defaultModel: null,
			slashCommands: [],
			...(preserveChromeForAtomicSnapshot
				? { dshPatches: null, dshMarket: null }
				: {
						dsh: null,
						dshPatches: null,
						dshMarket: null,
						dshPresets: null,
						dshPermission: null,
						claudePermission: null,
					}),
			questionQueue: null,
			question: null,
			remoteQuestion: null,
			dialog: null,
			tuiOverlay: null,
			sandboxDiff: null,
			widgets: [],
			statuses: [],
			liveOutputs: new Map(),
			toolStatuses: new Map(),
		};
	}
	if (nextEngine && nextEngine !== "pi" && state.questionQueue !== null) {
		return { questionQueue: null };
	}
	return {};
}

/** 切会话时按归属表收口对话级瞬态交互字段（保留 Host 级与 Engine 级状态）。 */
export function resetStateForConversationSwitch(): Partial<ChatState> {
	return {
		widgets: [],
		statuses: [],
		question: null,
		questionQueue: null,
		remoteQuestion: null,
		dialog: null,
		tuiOverlay: null,
		sandboxDiff: null,
		liveOutputs: new Map(),
		toolStatuses: new Map(),
	};
}
