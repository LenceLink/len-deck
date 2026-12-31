import { useRef, useSyncExternalStore } from "react";
import type { ChatState } from "./chat-types";
import { createInitialChatState } from "./initial-state";

/**
 * DF-10 路 A：把 useChat 的巨型 ChatState 按域投影为 4 个独立的 useSyncExternalStore 外部 store。
 * - 每个域只做「按字段引用浅比较」，仅当本域字段引用实际变化时才替换快照并通知本域订阅者；
 * - 各 store 与 useChat 返回值并存，不改变 reducer 与既有逻辑（100% 向后兼容）；
 * - 注意：selector 需返回稳定引用或原始值（与 useSyncExternalStore 的 Object.is 判定一致）。
 */

/** 连接与引擎运行态域快照。 */
function selectConnection(chat: ChatState) {
	return {
		status: chat.status,
		ready: chat.ready,
		transportSwitching: chat.transportSwitching,
		connectionEpoch: chat.connectionEpoch,
		engine: chat.engine,
		engines: chat.engines,
		serverVersion: chat.serverVersion,
		appVersion: chat.appVersion,
		managed: chat.managed,
		tabs: chat.tabs,
		protocolMismatch: chat.protocolMismatch,
		transition: chat.transition,
		hostMetrics: chat.hostMetrics,
		latencyMs: chat.latencyMs,
	};
}

/** 会话与工作区列表域快照（cwd 从当前 UiState 派生，避免整个 state 引用变化放大通知）。 */
function selectSessions(chat: ChatState) {
	return {
		conversations: chat.conversations,
		activeConversationId: chat.activeConversationId,
		sessions: chat.sessions,
		projects: chat.projects,
		cwd: chat.state?.cwd ?? "",
		projectSessions: chat.projectSessions,
		projectSessionsHasMore: chat.projectSessionsHasMore,
		projectSessionsTotal: chat.projectSessionsTotal,
		elsewhere: chat.elsewhere,
		files: chat.files,
		fileContent: chat.fileContent,
		fileChanged: chat.fileChanged,
		fileSearch: chat.fileSearch,
		sessionSearch: chat.sessionSearch,
		terminals: chat.terminals,
		terminalActiveId: chat.terminalActiveId,
		nativeCliPasteResult: chat.nativeCliPasteResult,
		scmData: chat.scmData,
		scmDirty: chat.scmDirty,
	};
}

/** 弹窗 / 交互 / 通知域快照。 */
function selectOverlays(chat: ChatState) {
	return {
		notices: chat.notices,
		dialog: chat.dialog,
		tuiOverlay: chat.tuiOverlay,
		approval: chat.approval,
		approvals: chat.approvals,
		globalQuestions: chat.globalQuestions,
		globalApprovals: chat.globalApprovals,
		question: chat.question,
		questionQueue: chat.questionQueue,
		remoteQuestion: chat.remoteQuestion,
		sandboxDiff: chat.sandboxDiff,
		widgets: chat.widgets,
		statuses: chat.statuses,
		liveOutputs: chat.liveOutputs,
		toolStatuses: chat.toolStatuses,
		goal: chat.goal,
		optimisticQueue: chat.optimisticQueue,
	};
}

/** 目录与配置列表域快照。 */
function selectCatalog(chat: ChatState) {
	return {
		models: chat.models,
		modelsLoading: chat.modelsLoading,
		modelsConfig: chat.modelsConfig,
		providers: chat.providers,
		providerKeys: chat.providerKeys,
		defaultModel: chat.defaultModel,
		providerOAuthFlows: chat.providerOAuthFlows,
		providerOAuthResults: chat.providerOAuthResults,
		installResult: chat.installResult,
		pathCompletions: chat.pathCompletions,
		update: chat.update,
		updatesAll: chat.updatesAll,
		checkingUpdatesAll: chat.checkingUpdatesAll,
		updatesSdk: chat.updatesSdk,
		commands: chat.commands,
		commandsPath: chat.commandsPath,
		slashCommands: chat.slashCommands,
		bgServers: chat.bgServers,
		projectScripts: chat.projectScripts,
		schedulerTasks: chat.schedulerTasks,
		pluginPanelGroups: chat.pluginPanelGroups,
		settings: chat.settings,
		fetchModelsResult: chat.fetchModelsResult,
		testModelConnectionResult: chat.testModelConnectionResult,
		enrichModelsResult: chat.enrichModelsResult,
		enrichModelsProgress: chat.enrichModelsProgress,
		refreshProviderResult: chat.refreshProviderResult,
		refreshBuiltinResult: chat.refreshBuiltinResult,
		appendBuiltinResult: chat.appendBuiltinResult,
		cloneProviderResult: chat.cloneProviderResult,
		plugins: chat.plugins,
		pluginsEpoch: chat.pluginsEpoch,
		extensionInventory: chat.extensionInventory,
		pluginUpdates: chat.pluginUpdates,
		checkingPluginUpdates: chat.checkingPluginUpdates,
		pluginCatalog: chat.pluginCatalog,
		pluginCatalogEpoch: chat.pluginCatalogEpoch,
		pluginJobs: chat.pluginJobs,
		catalogSync: chat.catalogSync,
		presetExport: chat.presetExport,
		presetImport: chat.presetImport,
		presetCatalog: chat.presetCatalog,
		presetShare: chat.presetShare,
		installInspect: chat.installInspect,
		pluginGrants: chat.pluginGrants,
		pluginPermissions: chat.pluginPermissions,
		pathRequests: chat.pathRequests,
		permRequests: chat.permRequests,
		dsh: chat.dsh,
		dshPatches: chat.dshPatches,
		dshMarket: chat.dshMarket,
		dshPresets: chat.dshPresets,
		dshPermission: chat.dshPermission,
		claudePermission: chat.claudePermission,
		extensionInventoryDirty: chat.extensionInventoryDirty,
		mcpOAuthResult: chat.mcpOAuthResult,
		mcpMarketResult: chat.mcpMarketResult,
		skillMarketResult: chat.skillMarketResult,
		skillContentResult: chat.skillContentResult,
		engineRules: chat.engineRules,
		engineRuleContent: chat.engineRuleContent,
	};
}

export type ChatConnectionSnapshot = ReturnType<typeof selectConnection>;
export type ChatSessionsSnapshot = ReturnType<typeof selectSessions>;
export type ChatOverlaysSnapshot = ReturnType<typeof selectOverlays>;
export type ChatCatalogSnapshot = ReturnType<typeof selectCatalog>;

interface DomainStore<S extends object> {
	getSnapshot: () => S;
	subscribe: (listener: () => void) => () => void;
	sync: (next: S) => void;
	reset: () => void;
}

/** 按自有字段做引用浅比较，判定快照是否需要替换。 */
function shallowEqualRecord<S extends object>(a: S, b: S): boolean {
	if (Object.is(a, b)) return true;
	const keys = Object.keys(a) as (keyof S)[];
	if (keys.length !== Object.keys(b).length) return false;
	for (const key of keys) {
		if (!Object.is(a[key], b[key])) return false;
	}
	return true;
}

/** 创建单域外部 store：仅在浅比较发现字段引用变更时才通知本域订阅者。 */
function createDomainStore<S extends object>(initial: S, select: (chat: ChatState) => S): DomainStore<S> {
	let snapshot = initial;
	const listeners = new Set<() => void>();
	const getSnapshot = (): S => snapshot;
	const subscribe = (listener: () => void): (() => void) => {
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	};
	const sync = (next: S): void => {
		if (shallowEqualRecord(snapshot, next)) return;
		snapshot = next;
		for (const listener of [...listeners]) listener();
	};
	return { getSnapshot, subscribe, sync, reset: () => sync(select(INITIAL_CHAT)) };
}

const INITIAL_CHAT = createInitialChatState() as ChatState;

const connectionCore = createDomainStore(selectConnection(INITIAL_CHAT), selectConnection);
const sessionsCore = createDomainStore(selectSessions(INITIAL_CHAT), selectSessions);
const overlaysCore = createDomainStore(selectOverlays(INITIAL_CHAT), selectOverlays);
const catalogCore = createDomainStore(selectCatalog(INITIAL_CHAT), selectCatalog);

export const chatConnectionStore = {
	getSnapshot: connectionCore.getSnapshot,
	subscribe: connectionCore.subscribe,
};

export const chatSessionsStore = {
	getSnapshot: sessionsCore.getSnapshot,
	subscribe: sessionsCore.subscribe,
};

export const chatOverlaysStore = {
	getSnapshot: overlaysCore.getSnapshot,
	subscribe: overlaysCore.subscribe,
};

export const chatCatalogStore = {
	getSnapshot: catalogCore.getSnapshot,
	subscribe: catalogCore.subscribe,
};

/** 通用选择器 hook：快照未变且选择器未变时复用缓存值，避免渲染期返回新对象导致循环渲染。 */
function useDomainSelection<S extends object, R>(store: DomainStore<S>, selector?: (state: S) => R): R {
	const cacheRef = useRef<{ snapshot: S; selector?: (state: S) => R; value: R } | null>(null);
	const getSelection = (): R => {
		const snapshot = store.getSnapshot();
		const cached = cacheRef.current;
		if (cached && Object.is(cached.snapshot, snapshot) && cached.selector === selector) return cached.value;
		const value = selector ? selector(snapshot) : (snapshot as unknown as R);
		cacheRef.current = { snapshot, selector, value };
		return value;
	};
	return useSyncExternalStore(store.subscribe, getSelection, getSelection);
}

export function useChatConnectionStore<R = ChatConnectionSnapshot>(selector?: (state: ChatConnectionSnapshot) => R): R {
	return useDomainSelection(connectionCore, selector);
}

export function useChatSessionsStore<R = ChatSessionsSnapshot>(selector?: (state: ChatSessionsSnapshot) => R): R {
	return useDomainSelection(sessionsCore, selector);
}

export function useChatOverlaysStore<R = ChatOverlaysSnapshot>(selector?: (state: ChatOverlaysSnapshot) => R): R {
	return useDomainSelection(overlaysCore, selector);
}

export function useChatCatalogStore<R = ChatCatalogSnapshot>(selector?: (state: ChatCatalogSnapshot) => R): R {
	return useDomainSelection(catalogCore, selector);
}

/** 把 useChat 当前 ChatState 按域同步到 4 个外部 store（每域独立浅比较，互不牵连）。 */
export function syncChatDomainStores(chat: ChatState): void {
	connectionCore.sync(selectConnection(chat));
	sessionsCore.sync(selectSessions(chat));
	overlaysCore.sync(selectOverlays(chat));
	catalogCore.sync(selectCatalog(chat));
}

/** 把 4 个域重置回初始快照（卸载/测试隔离用）。 */
export function resetChatDomainStores(): void {
	connectionCore.reset();
	sessionsCore.reset();
	overlaysCore.reset();
	catalogCore.reset();
}
