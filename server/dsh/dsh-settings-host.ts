import { normalizeBotDraftSettings } from "../bot-draft-settings.js";
import { defaultHiddenEngines } from "../../shared/hidden-engines.js";
import {
	DEFAULT_AGY_STEER_DELAY_SEC,
	DEFAULT_KEEP_RECENT_MESSAGES,
	DEFAULT_RETRY_MAX_ATTEMPTS,
	normalizeAgySteerDelaySec,
	normalizeBgCleanupMinutes,
	normalizeKeepRecentMessages,
	normalizeStoredEngineId,
	normalizeToolWatchdogTimeoutMs,
	normalizeUiLayout,
	settingsPresetToUi,
	type ClientStateStore,
} from "../client-state.js";
import type { MarkerService } from "../marker-service.js";
import { PLAN_MODE_SYSTEM_PROMPT } from "../plan-mode.js";
import { buildToolsSchemaText, type ToolSchemaEntry } from "../prompt-composer.js";
import type { EngineId, ServerMessage, UiLayoutPrefs, UiSettingsState, UiSkillInfo } from "../protocol.js";
import { mergeQuickAskSettings, normalizeQuickAskSettings, type QuickAskSettings } from "../quick-ask-settings.js";
import {
	buildDshFallbackPromptSections,
	buildDshFallbackPromptSourceDefaults,
	buildDshFallbackSystemPrompt,
	type DshFallbackPromptInput,
} from "./dsh-fallback-prompt.js";
import { PRESET_DEFAULT_ID } from "./preset-clones.js";

export interface DshSettings {
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	disabledSkills: string[];
	disabledExtensions: string[];
	terminalToolsEnabled: boolean;
	terminalBash: boolean;
	terminalBashIdleMs: number;
	terminalBashMaxForegroundMs: number;
	toolWatchdogTimeoutMs: number;
	bgAutoCleanupMin: number;
	engineIdleTimeoutMin?: number;
	engineKeepCount?: number;
	agyMagpieDualRoute?: boolean;
	agyMagpieGatewayUrl?: string;
	questionnaireEnabled: boolean;
	toolApprovalEnabled: boolean;
	parallelReminderEnabled: boolean;
	autoResumeOnRestart?: boolean;
	goalModeEnabled: boolean;
	thinkingWrap: boolean;
	toolAutoCollapse?: boolean;
	toolsWrap: boolean;
	mergeWorkCluster?: boolean;
	billionContextEnabled?: boolean;
	agyNativeRollback?: boolean;
	agySteerOnSend?: boolean;
	agySteerDelaySec?: number;
	toolImagesEnabled: boolean;
	keepRecentMessages: number;
	showForkedParentSessions: boolean;
	retainFinishedConversations: boolean;
	archivedSessions?: string[];
	hiddenEngines?: string[];
	defaultEngine?: EngineId;
	openRecentSessionOnProjectSwitch: boolean;
	disabledPlugins: string[];
	uiLayout: UiLayoutPrefs;
	reviewPrompt: string;
	defaultAgentPreset: string;
	defaultPermissionPreset: string;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	minimalNewChat: boolean;
	preserveDraftAcrossConversations: boolean;
	promptTemplate?: string;
	promptOverrides?: Record<string, string>;
	promptDisabled?: string[];
}

/** DSH 默认设置单源（从 dsh-agent-service.ts 外迁以控制主文件行数基线）。 */
export const DEFAULT_DSH_SETTINGS: DshSettings = {
	promptMode: "append",
	customSystemPrompt: "",
	disabledSkills: [],
	disabledExtensions: [],
	terminalToolsEnabled: false,
	terminalBash: false,
	terminalBashIdleMs: 15_000,
	terminalBashMaxForegroundMs: 60_000,
	toolWatchdogTimeoutMs: 20 * 60_000,
	bgAutoCleanupMin: 0,
	questionnaireEnabled: true,
	toolApprovalEnabled: true,
	goalModeEnabled: true,
	parallelReminderEnabled: true,
	thinkingWrap: false,
	toolAutoCollapse: true,
	toolsWrap: true,
	mergeWorkCluster: true,
	billionContextEnabled: false,
	agyNativeRollback: true,
	agySteerOnSend: true,
	agySteerDelaySec: DEFAULT_AGY_STEER_DELAY_SEC,
	toolImagesEnabled: true,
	keepRecentMessages: DEFAULT_KEEP_RECENT_MESSAGES,
	showForkedParentSessions: true,
	retainFinishedConversations: false,
	archivedSessions: [],
	hiddenEngines: defaultHiddenEngines(),
	openRecentSessionOnProjectSwitch: true,
	disabledPlugins: [],
	uiLayout: {},
	reviewPrompt: "",
	defaultAgentPreset: PRESET_DEFAULT_ID,
	defaultPermissionPreset: "workspace-write-never",
	quickPhrases: [],
	quickPhrasesEnabled: true,
	minimalNewChat: false,
	preserveDraftAcrossConversations: true,
	promptTemplate: "",
	promptOverrides: {},
	promptDisabled: [],
};

export interface DshSettingsPatch {
	nativeCliInheritModel?: UiSettingsState["nativeCliInheritModel"];
	quickAskEnabled?: QuickAskSettings["quickAskEnabled"];
	quickAskModel?: QuickAskSettings["quickAskModel"];
	quickAskThinking?: QuickAskSettings["quickAskThinking"];
	quickAskSystemPrompt?: QuickAskSettings["quickAskSystemPrompt"];
	quickAskExplainPrompt?: QuickAskSettings["quickAskExplainPrompt"];
	quickAskTranslateModel?: QuickAskSettings["quickAskTranslateModel"];
	quickAskTranslateThinking?: QuickAskSettings["quickAskTranslateThinking"];
	quickAskTranslateEnabled?: QuickAskSettings["quickAskTranslateEnabled"];
	quickAskTranslateTarget?: QuickAskSettings["quickAskTranslateTarget"];
	quickAskTranslateStyle?: QuickAskSettings["quickAskTranslateStyle"];
	quickAskTranslatePrompt?: QuickAskSettings["quickAskTranslatePrompt"];
	quickAskReferenceMenus?: QuickAskSettings["quickAskReferenceMenus"];
	quickAskConversationScope?: QuickAskSettings["quickAskConversationScope"];
	quickAskFolderScope?: QuickAskSettings["quickAskFolderScope"];
	promptMode?: "append" | "replace";
	customSystemPrompt?: string;
	promptTemplate?: string;
	promptOverrides?: Record<string, string>;
	promptDisabled?: string[];
	disabledSkills?: string[];
	disabledExtensions?: string[];
	disabledPlugins?: string[];
	uiLayout?: UiLayoutPrefs;
	terminalToolsEnabled?: boolean;
	terminalBash?: boolean;
	terminalBashIdleMs?: number;
	terminalBashMaxForegroundMs?: number;
	toolWatchdogTimeoutMs?: number;
	bgAutoCleanupMin?: number;
	engineIdleTimeoutMin?: number;
	engineKeepCount?: number;
	agyMagpieDualRoute?: boolean;
	agyMagpieGatewayUrl?: string;
	questionnaireEnabled?: boolean;
	toolApprovalEnabled?: boolean;
	goalModeEnabled?: boolean;
	parallelReminderEnabled?: boolean;
	autoResumeOnRestart?: boolean;
	thinkingWrap?: boolean;
	toolAutoCollapse?: boolean;
	toolsWrap?: boolean;
	mergeWorkCluster?: boolean;
	billionContextEnabled?: boolean;
	agyNativeRollback?: boolean;
	agySteerOnSend?: boolean;
	agySteerDelaySec?: number;
	toolImagesEnabled?: boolean;
	keepRecentMessages?: number;
	showForkedParentSessions?: boolean;
	retainFinishedConversations?: boolean;
	archivedSessions?: string[];
	hiddenEngines?: string[];
	defaultEngine?: EngineId | "" | null;
	openRecentSessionOnProjectSwitch?: boolean;
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
	visionBridgeEnabled?: boolean;
	visionBridgeModel?: string | null;
	visionBridgePromptMode?: "append" | "replace";
	visionBridgePrompt?: string;
	reviewPrompt?: string;
	reviewDisabledSkills?: string[];
	disabledMarkers?: string[];
	quickPhrases?: string[];
	quickPhrasesEnabled?: boolean;
	minimalNewChat?: boolean;
	preserveDraftAcrossConversations?: boolean;
	quickPhrasesSeeded?: boolean;
}

/** 设置与人格/提示词推送切片所需的最小宿主面（由 DshClientSession 传入 this） */
export interface DshSettingsHost {
	readonly clientId: string;
	cwd: string;
	settings: DshSettings;
	readonly markerSvc: MarkerService;
	runtime: {
		env: Record<string, string | undefined>;
		alive: boolean;
		restart(newModel?: string, newProvider?: string, cwd?: string): Promise<void>;
		inspectPrompt(): Promise<{
			prompt: string;
			sections: { name: string; text: string; chars: number }[];
			contexts: { name: string; text: string; chars: number }[];
			tools: { name: string; description?: string; parameters?: unknown }[];
			error?: string;
		}>;
	};
	readonly stateStore: ClientStateStore;
	/** 运行态重启门相标记（由 DshClientSession 持有；重启期间拦截新投递）。 */
	runtimeRestarting?: boolean;
	model: string;
	skillsCache: UiSkillInfo[];
	cachedEffectiveSystemPrompt: string;
	cachedToolsSchema: string;
	cachedPromptSections: { name: string; text: string; chars: number }[];
	cachedPromptSourceDefaults: Record<string, string>;
	emit(msg: ServerMessage): void;
	flushSnapshot(forceFull?: boolean): void;
	refreshPromptInfo(): Promise<void>;
	pushSettings(): void;
	applyPersona(): Promise<void>;
	refreshSkillsFromRuntime(): Promise<void>;
	pushDisabledSkillsToRuntime(): Promise<void>;
}

/** 兜底提示词分段构造已抽到 ./dsh-fallback-prompt，这里只把实例状态喂给纯函数 */
function fallbackPromptInput(host: DshSettingsHost): DshFallbackPromptInput {
	return {
		cwd: host.cwd,
		promptMode: host.settings.promptMode,
		customSystemPrompt: host.settings.customSystemPrompt,
		markerGuidance: host.markerSvc.buildGuidance(),
	};
}

function buildFallbackPromptSections(host: DshSettingsHost): { name: string; text: string; chars: number }[] {
	return buildDshFallbackPromptSections(fallbackPromptInput(host));
}

function buildFallbackSystemPrompt(host: DshSettingsHost): string {
	return buildDshFallbackSystemPrompt(fallbackPromptInput(host));
}

function buildFallbackPromptSourceDefaults(host: DshSettingsHost): Record<string, string> {
	return buildDshFallbackPromptSourceDefaults(fallbackPromptInput(host));
}

/** 重新推送设置状态 */
export function refreshSettingsHost(host: DshSettingsHost): void {
	host.pushSettings();
}

/** 组装并向客户端推送完整设置状态 */
export function pushSettingsHost(host: DshSettingsHost): void {
	if (host.runtime?.alive && !host.cachedEffectiveSystemPrompt) {
		void host.refreshPromptInfo().catch(() => {});
	}
	const effectiveSystemPrompt = host.cachedEffectiveSystemPrompt || buildFallbackSystemPrompt(host);
	const promptSourceDefaults =
		Object.keys(host.cachedPromptSourceDefaults).length > 0
			? host.cachedPromptSourceDefaults
			: buildFallbackPromptSourceDefaults(host);
	const promptSections =
		host.cachedPromptSections.length > 0 ? host.cachedPromptSections : buildFallbackPromptSections(host);
	const settings: UiSettingsState = {
		nativeCliInheritModel: { ...host.stateStore.getSettingsSnapshot(host.clientId).nativeCliInheritModel },
		...normalizeBotDraftSettings(host.stateStore.getSettingsSnapshot(host.clientId)),
		...normalizeQuickAskSettings(host.stateStore.getSettingsSnapshot(host.clientId)),
		steeringMode: "all",
		followUpMode: "all",
		promptMode: host.settings.promptMode,
		customSystemPrompt: host.settings.customSystemPrompt,
		disabledSkills: host.settings.disabledSkills,
		disabledExtensions: host.settings.disabledExtensions,
		disabledAgentTools: [],
		toolOnDemandTools: [],
		disabledPluginTools: [],
		terminalToolsEnabled: host.settings.terminalToolsEnabled,
		terminalBash: host.settings.terminalBash,
		terminalBashIdleMs: host.settings.terminalBashIdleMs,
		terminalBashMaxForegroundMs: host.settings.terminalBashMaxForegroundMs,
		toolWatchdogTimeoutMs: host.settings.toolWatchdogTimeoutMs,
		readDirEnabled: true,
		bgAutoCleanupMin: Number(host.settings.bgAutoCleanupMin ?? 0),
		engineIdleTimeoutMin: Number(host.settings.engineIdleTimeoutMin ?? 120),
		engineKeepCount: Number(host.settings.engineKeepCount ?? 0),
		agyMagpieDualRoute: host.settings.agyMagpieDualRoute === true,
		agyMagpieGatewayUrl: host.settings.agyMagpieGatewayUrl ?? "http://127.0.0.1:3425",
		toolLazyLoading: false,
		codemodeMode: "on",
		codemodeInlineBudget: 3000,
		retryMaxAttempts: DEFAULT_RETRY_MAX_ATTEMPTS,
		softCapTokens: 0,
		softCapByModel: {},
		autoCompactionInstructions: "",
		questionnaireEnabled: host.settings.questionnaireEnabled,
		toolApprovalEnabled: host.settings.toolApprovalEnabled !== false,
		approvalPolicy: { allowAll: false, categories: [] },
		approvalRules: [],
		goalModeEnabled: host.settings.goalModeEnabled,
		parallelReminderEnabled: host.settings.parallelReminderEnabled,
		autoResumeOnRestart: host.stateStore.getSettingsSnapshot(host.clientId).autoResumeOnRestart ?? true,
		thinkingWrap: host.settings.thinkingWrap,
		toolAutoCollapse: host.settings.toolAutoCollapse ?? true,
		toolsWrap: host.settings.toolsWrap,
		mergeWorkCluster: host.settings.mergeWorkCluster ?? true,
		billionContextEnabled: Boolean(host.settings.billionContextEnabled),
		agyNativeRollback: Boolean(host.settings.agyNativeRollback),
		agySteerOnSend: Boolean(host.settings.agySteerOnSend),
		agySteerDelaySec: normalizeAgySteerDelaySec(host.settings.agySteerDelaySec),
		toolImagesEnabled: host.settings.toolImagesEnabled,
		keepRecentMessages: normalizeKeepRecentMessages(host.settings.keepRecentMessages),
		showForkedParentSessions: host.settings.showForkedParentSessions ?? true,
		retainFinishedConversations: host.settings.retainFinishedConversations ?? false,
		archivedSessions: Array.isArray(host.settings.archivedSessions) ? [...host.settings.archivedSessions] : [],
		hiddenEngines: Array.isArray(host.settings.hiddenEngines)
			? [...host.settings.hiddenEngines]
			: defaultHiddenEngines(),
		defaultEngine: host.settings.defaultEngine,
		openRecentSessionOnProjectSwitch: host.settings.openRecentSessionOnProjectSwitch ?? true,
		skillsFullText: [],
		skillsCatalogMaxDesc: 250,
		skillsCatalogShowLocation: false,
		skillsCatalogBudget: 20000,
		skillsMaxFileBytes: 8192,
		skillsFullTextMaxBytes: 32768,
		chatUploadMaxMb: host.stateStore.getSettingsSnapshot(host.clientId).chatUploadMaxMb ?? 20,
		workspaceUploadMaxMb: host.stateStore.getSettingsSnapshot(host.clientId).workspaceUploadMaxMb ?? 2048,
		folderUploadMaxMb: host.stateStore.getSettingsSnapshot(host.clientId).folderUploadMaxMb ?? 32,
		visionBridgeEnabled: false,
		visionBridgeModel: null,
		visionBridgePromptMode: "append",
		visionBridgePrompt: "",
		scmCommitMsgPromptMode: "append",
		scmCommitMsgPrompt: "",
		planModePromptMode: "append",
		planModePrompt: "",
		planModeDefaultPrompt: PLAN_MODE_SYSTEM_PROMPT,
		reviewPrompt: host.settings.reviewPrompt,
		reviewDisabledSkills: [],
		disabledPlugins: host.settings.disabledPlugins,
		uiLayout: normalizeUiLayout(host.settings.uiLayout),
		promptTemplate: host.settings.promptTemplate ?? "",
		promptOverrides: host.settings.promptOverrides ?? {},
		promptDisabled: [...(host.settings.promptDisabled ?? [])],
		toolPromptOverrides: {},
		effectiveSystemPrompt,
		promptSourceDefaults,
		promptSections,
		toolsSchema: host.cachedToolsSchema,
		visionBridgeDefaultPrompt: "",
		scmCommitMsgDefaultPrompt: "",
		visionModels: [],
		skills: host.skillsCache,
		reviewSkills: [],
		extensions: [],
		presets: host.stateStore.getPresets(host.clientId).map(settingsPresetToUi),
		disabledMarkers: [...host.markerSvc.current.disabledMarkers],
		markers: host.markerSvc.listForUi(),
		subagentTemplates: [],
		subagentDefaultTemplates: [],
		subagentDefaultModel: null,
		subagentModels: [],
		quickPhrases: [...host.settings.quickPhrases],
		quickPhrasesEnabled: host.settings.quickPhrasesEnabled,
		minimalNewChat: host.settings.minimalNewChat,
		preserveDraftAcrossConversations: host.settings.preserveDraftAcrossConversations ?? true,
		quickPhrasesSeeded: host.stateStore.getQuickPhrasesSeeded(),
	};
	host.emit({ type: "settings_state", settings });
}

/** 合并设置补丁、落盘并在需要时重建 persona 与提示词缓存 */
export async function setSettingsHost(host: DshSettingsHost, partial: DshSettingsPatch): Promise<void> {
	if (partial.quickPhrasesSeeded) host.stateStore.markQuickPhrasesSeeded();
	if (partial.promptMode !== undefined) host.settings.promptMode = partial.promptMode;
	if (partial.customSystemPrompt !== undefined) host.settings.customSystemPrompt = partial.customSystemPrompt;
	if (partial.promptTemplate !== undefined) host.settings.promptTemplate = partial.promptTemplate;
	if (partial.promptOverrides !== undefined) host.settings.promptOverrides = partial.promptOverrides;
	if (partial.promptDisabled !== undefined) host.settings.promptDisabled = [...partial.promptDisabled];
	if (partial.disabledSkills !== undefined) host.settings.disabledSkills = partial.disabledSkills;
	if (partial.disabledExtensions !== undefined) host.settings.disabledExtensions = partial.disabledExtensions;
	if (partial.terminalToolsEnabled !== undefined) host.settings.terminalToolsEnabled = partial.terminalToolsEnabled;
	if (partial.terminalBash !== undefined) host.settings.terminalBash = partial.terminalBash;
	if (partial.terminalBashIdleMs !== undefined) host.settings.terminalBashIdleMs = partial.terminalBashIdleMs;
	if (partial.terminalBashMaxForegroundMs !== undefined)
		host.settings.terminalBashMaxForegroundMs = partial.terminalBashMaxForegroundMs;
	if (partial.toolWatchdogTimeoutMs !== undefined)
		host.settings.toolWatchdogTimeoutMs = normalizeToolWatchdogTimeoutMs(partial.toolWatchdogTimeoutMs);
	if (partial.bgAutoCleanupMin !== undefined)
		host.settings.bgAutoCleanupMin = normalizeBgCleanupMinutes(partial.bgAutoCleanupMin);
	if (partial.engineIdleTimeoutMin !== undefined)
		host.settings.engineIdleTimeoutMin = Number(partial.engineIdleTimeoutMin);
	if (partial.engineKeepCount !== undefined) host.settings.engineKeepCount = Number(partial.engineKeepCount);
	if (partial.agyMagpieGatewayUrl !== undefined) host.settings.agyMagpieGatewayUrl = partial.agyMagpieGatewayUrl;
	if (partial.agyMagpieDualRoute !== undefined) host.settings.agyMagpieDualRoute = partial.agyMagpieDualRoute;
	if (partial.questionnaireEnabled !== undefined) host.settings.questionnaireEnabled = partial.questionnaireEnabled;
	if (partial.toolApprovalEnabled !== undefined) host.settings.toolApprovalEnabled = partial.toolApprovalEnabled;
	if (partial.goalModeEnabled !== undefined) host.settings.goalModeEnabled = partial.goalModeEnabled;
	if (partial.parallelReminderEnabled !== undefined)
		host.settings.parallelReminderEnabled = partial.parallelReminderEnabled;
	if (partial.thinkingWrap !== undefined) host.settings.thinkingWrap = partial.thinkingWrap;
	if (partial.toolAutoCollapse !== undefined) host.settings.toolAutoCollapse = Boolean(partial.toolAutoCollapse);
	if (partial.toolsWrap !== undefined) host.settings.toolsWrap = partial.toolsWrap;
	if (partial.mergeWorkCluster !== undefined) host.settings.mergeWorkCluster = Boolean(partial.mergeWorkCluster);
	if (partial.billionContextEnabled !== undefined)
		host.settings.billionContextEnabled = Boolean(partial.billionContextEnabled);
	if (partial.agyNativeRollback !== undefined) host.settings.agyNativeRollback = Boolean(partial.agyNativeRollback);
	if (partial.agySteerOnSend !== undefined) host.settings.agySteerOnSend = Boolean(partial.agySteerOnSend);
	if (partial.agySteerDelaySec !== undefined)
		host.settings.agySteerDelaySec = normalizeAgySteerDelaySec(partial.agySteerDelaySec);
	if (partial.toolImagesEnabled !== undefined) host.settings.toolImagesEnabled = partial.toolImagesEnabled;
	if (partial.keepRecentMessages !== undefined)
		host.settings.keepRecentMessages = normalizeKeepRecentMessages(partial.keepRecentMessages);
	if (partial.showForkedParentSessions !== undefined)
		host.settings.showForkedParentSessions = Boolean(partial.showForkedParentSessions);
	if (partial.retainFinishedConversations !== undefined)
		host.settings.retainFinishedConversations = Boolean(partial.retainFinishedConversations);
	if (Array.isArray(partial.archivedSessions))
		host.settings.archivedSessions = [
			...new Set(partial.archivedSessions.filter((x) => typeof x === "string" && x.trim())),
		];
	if (Array.isArray(partial.hiddenEngines))
		host.settings.hiddenEngines = [...new Set(partial.hiddenEngines.filter((x) => typeof x === "string" && x.trim()))];
	if ("defaultEngine" in partial) {
		if (partial.defaultEngine === null || partial.defaultEngine === "") {
			host.settings.defaultEngine = undefined;
		} else {
			const parsed = normalizeStoredEngineId(partial.defaultEngine);
			if (parsed) host.settings.defaultEngine = parsed;
		}
	}
	if (partial.openRecentSessionOnProjectSwitch !== undefined)
		host.settings.openRecentSessionOnProjectSwitch = Boolean(partial.openRecentSessionOnProjectSwitch);
	if (partial.disabledPlugins !== undefined) host.settings.disabledPlugins = partial.disabledPlugins;
	if (partial.uiLayout !== undefined) host.settings.uiLayout = normalizeUiLayout(partial.uiLayout);
	if (partial.reviewPrompt !== undefined) host.settings.reviewPrompt = partial.reviewPrompt;
	if (partial.quickPhrases !== undefined) {
		const seen = new Set<string>();
		host.settings.quickPhrases = (Array.isArray(partial.quickPhrases) ? partial.quickPhrases : [])
			.map((p) => String(p).trim().slice(0, 200))
			.filter((p) => p && !seen.has(p) && (seen.add(p), true))
			.slice(0, 30);
	}
	if (partial.quickPhrasesEnabled !== undefined) host.settings.quickPhrasesEnabled = partial.quickPhrasesEnabled;
	if (partial.minimalNewChat !== undefined) host.settings.minimalNewChat = partial.minimalNewChat;
	if (partial.preserveDraftAcrossConversations !== undefined)
		host.settings.preserveDraftAcrossConversations = partial.preserveDraftAcrossConversations;
	const prevMarkerGuidance = host.markerSvc.buildGuidance();
	if (partial.disabledMarkers !== undefined) host.markerSvc.setDisabledMarkers(partial.disabledMarkers);
	const markerGuidanceChanged = host.markerSvc.buildGuidance() !== prevMarkerGuidance;
	host.stateStore.saveSettings(host.clientId, {
		nativeCliInheritModel: partial.nativeCliInheritModel,
		...mergeQuickAskSettings(host.stateStore.getSettingsSnapshot(host.clientId), partial),
		chatUploadMaxMb: partial.chatUploadMaxMb,
		workspaceUploadMaxMb: partial.workspaceUploadMaxMb,
		folderUploadMaxMb: partial.folderUploadMaxMb,
		promptMode: host.settings.promptMode,
		customSystemPrompt: host.settings.customSystemPrompt,
		disabledSkills: host.settings.disabledSkills,
		disabledExtensions: host.settings.disabledExtensions,
		terminalToolsEnabled: host.settings.terminalToolsEnabled,
		terminalBash: host.settings.terminalBash,
		terminalBashIdleMs: host.settings.terminalBashIdleMs,
		terminalBashMaxForegroundMs: host.settings.terminalBashMaxForegroundMs,
		toolWatchdogTimeoutMs: host.settings.toolWatchdogTimeoutMs,
		bgAutoCleanupMin: host.settings.bgAutoCleanupMin,
		engineIdleTimeoutMin: host.settings.engineIdleTimeoutMin,
		engineKeepCount: host.settings.engineKeepCount,
		agyMagpieDualRoute: host.settings.agyMagpieDualRoute,
		agyMagpieGatewayUrl: host.settings.agyMagpieGatewayUrl,
		retryMaxAttempts: DEFAULT_RETRY_MAX_ATTEMPTS,
		softCapTokens: 0,
		softCapByModel: {},
		autoCompactionInstructions: "",
		questionnaireEnabled: host.settings.questionnaireEnabled,
		toolApprovalEnabled: host.settings.toolApprovalEnabled !== false,
		goalModeEnabled: host.settings.goalModeEnabled,
		parallelReminderEnabled: host.settings.parallelReminderEnabled,
		...(partial.autoResumeOnRestart !== undefined ? { autoResumeOnRestart: partial.autoResumeOnRestart } : {}),
		thinkingWrap: host.settings.thinkingWrap,
		toolAutoCollapse: host.settings.toolAutoCollapse ?? true,
		toolsWrap: host.settings.toolsWrap,
		mergeWorkCluster: host.settings.mergeWorkCluster ?? true,
		billionContextEnabled: Boolean(host.settings.billionContextEnabled),
		agyNativeRollback: Boolean(host.settings.agyNativeRollback),
		agySteerOnSend: Boolean(host.settings.agySteerOnSend),
		agySteerDelaySec: normalizeAgySteerDelaySec(host.settings.agySteerDelaySec),
		toolImagesEnabled: host.settings.toolImagesEnabled,
		keepRecentMessages: normalizeKeepRecentMessages(host.settings.keepRecentMessages),
		showForkedParentSessions: host.settings.showForkedParentSessions ?? true,
		retainFinishedConversations: host.settings.retainFinishedConversations ?? false,
		archivedSessions: Array.isArray(host.settings.archivedSessions) ? [...host.settings.archivedSessions] : [],
		hiddenEngines: Array.isArray(host.settings.hiddenEngines)
			? [...host.settings.hiddenEngines]
			: defaultHiddenEngines(),
		defaultEngine: host.settings.defaultEngine,
		openRecentSessionOnProjectSwitch: host.settings.openRecentSessionOnProjectSwitch ?? true,
		disabledPlugins: host.settings.disabledPlugins,
		uiLayout: normalizeUiLayout(host.settings.uiLayout),
		reviewPrompt: host.settings.reviewPrompt,
		quickPhrases: host.settings.quickPhrases,
		quickPhrasesEnabled: host.settings.quickPhrasesEnabled,
		minimalNewChat: host.settings.minimalNewChat,
		preserveDraftAcrossConversations: host.settings.preserveDraftAcrossConversations,
		defaultAgentPreset: host.settings.defaultAgentPreset,
		promptTemplate: host.settings.promptTemplate ?? "",
		promptOverrides: host.settings.promptOverrides ?? {},
		promptDisabled: [...(host.settings.promptDisabled ?? [])],
	});
	const personaChanged =
		partial.promptMode !== undefined || partial.customSystemPrompt !== undefined || markerGuidanceChanged;
	if (personaChanged) {
		await host.applyPersona();
		void host.refreshPromptInfo().catch(() => {});
	}
	if (partial.disabledSkills !== undefined) {
		void host.pushDisabledSkillsToRuntime();
		void host.refreshSkillsFromRuntime();
	}
	host.pushSettings();
	host.flushSnapshot();
}

/** 构造注入运行时环境的人格变量 */
export function buildPersonaEnvHost(host: DshSettingsHost): {
	DSH_PERSONA: string;
	PI_WEB_DSH_CUSTOM_PROMPT: string;
} {
	const custom = host.settings.customSystemPrompt.trim();
	const markerGuidance = host.markerSvc.buildGuidance().trim();
	const effectiveCustom = [custom, markerGuidance].filter(Boolean).join("\n\n");
	const persona =
		host.settings.promptMode === "replace" && custom
			? effectiveCustom
			: effectiveCustom
				? `\n\n${effectiveCustom}`
				: "";
	return { DSH_PERSONA: persona, PI_WEB_DSH_CUSTOM_PROMPT: effectiveCustom };
}

/** 把人格变量写入运行时环境，运行中则重启以生效（失败记录并回报 error notice，不静默吞掉） */
export function applyPersonaHost(host: DshSettingsHost): Promise<void> {
	host.runtime.env = { ...host.runtime.env, ...buildPersonaEnvHost(host) };
	if (!host.runtime.alive) return Promise.resolve();
	host.runtimeRestarting = true;
	return host.runtime.restart(host.model).then(
		() => {
			if (!host.runtime.alive) host.runtimeRestarting = false;
		},
		(err) => {
			host.runtimeRestarting = false;
			const message = err instanceof Error ? err.message : String(err);
			console.error(`[dsh] 应用人格设置重启运行时失败 (client=${host.clientId}): ${message}`);
			host.emit({
				type: "notice",
				level: "error",
				text: `应用人格设置失败：重启运行时出错：${message}`,
				textEn: `Failed to apply persona settings (runtime restart failed): ${message}`,
			});
		},
	);
}

/** 从运行时拉取正式系统提示词 / 分段 / 工具 schema 并刷新设置状态 */
export async function refreshPromptInfoHost(host: DshSettingsHost): Promise<void> {
	try {
		if (!host.runtime.alive) return;
		const res = await host.runtime.inspectPrompt();
		if (res && !res.error) {
			if (typeof res.prompt === "string" && res.prompt) {
				host.cachedEffectiveSystemPrompt = res.prompt;
			}
			if (Array.isArray(res.sections)) {
				host.cachedPromptSections = res.sections;
				const defaults: Record<string, string> = {};
				for (const s of res.sections) {
					if (s.name) defaults[s.name] = s.text ?? "";
				}
				host.cachedPromptSourceDefaults = defaults;
			}
			if (Array.isArray(res.tools) && res.tools.length > 0) {
				host.cachedToolsSchema = buildToolsSchemaText(res.tools as ToolSchemaEntry[]);
			}
			host.pushSettings();
		}
	} catch {}
}
