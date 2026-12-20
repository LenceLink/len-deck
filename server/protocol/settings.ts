/** 设置协议域：模型/目标/向导、Provider、对话摘要、预设分享、UI 设置与引擎快照。 */
import type { NativeCliInheritModel } from "../engine-catalog.js";
import type { ModelErrorReport } from "../model-error.js";
import type {
	ConversationOrigin,
	EngineId,
	NativeCliConversation,
	QueueMode,
	RoomAttachMode,
	ThinkingLevel,
} from "./base.js";
import type {
	QuickAskTranslateStyle,
	QuickAskTranslateTarget,
	UiExtensionInfo,
	UiMarkerInfo,
	UiMcpServer,
	UiSkillInfo,
	UiSubagentTemplate,
	UiToolPromptOverride,
	UiVisionBridgeModel,
} from "./extensions.js";
import type { UiApprovalPolicyState, UiApprovalRule } from "./interaction.js";
import type { UiLayoutPrefs } from "./plugins.js";

export interface ModelInfo {
	id: string;
	name: string;
	provider: string;
	reasoning: boolean;
	vision: boolean;
	enabled?: boolean;
	/** 模型 credits 倍率（如 "0.29x"），无数据时省略 */
	credits?: string;
}

export interface GoalRoleRef {
	convId: string;
	spawned: boolean;
	streaming?: boolean;
	activity?: string;
	activityEn?: string;
}

export interface GoalHistoryEntry {
	goal: string;
	verdict: "pass" | "fail" | "blocked";
	rounds: number;
	feedback: string;
	finishedAt: number;
}

export interface GoalStatus {
	conversationId: string | null;
	goal: string | null;
	reviewModel: string | null;
	maxRounds: number;
	locked: boolean;
	reviewing: boolean;
	round: number;
	status: string;
	statusEn?: string;
	verdict: "pending" | "pass" | "fail" | "blocked";
	feedback?: string;
	wizard: WizardStatus;
	phase?: "idle" | "executing" | "reviewing" | "blocked";
	usage?: { inputTokens: number; outputTokens: number };
	history?: GoalHistoryEntry[];
	execModel?: string | null;
	roles?: { executor?: GoalRoleRef };
}

export interface WizardStatus {
	active: boolean;
	draft: string;
	model: string | null;
	step: number;
	maxSteps: number;
	status: string;
	statusEn?: string;
}

export interface UiEnrichResult {
	id: string;
	status: "matched" | "suggested" | "unmatched";
	contextWindow?: number;
	maxTokens?: number;
	input?: string[];
	reasoning?: boolean;
	thinkingLevelMap?: UiThinkingLevelMap;
	reasoningType?: "budget" | "effort" | "fixed";
	name?: string;
	source?: string;
	matchType?: "exact" | "normalized" | "family" | "hint" | "hint-url";
	suggestions?: string[];
	note?: string;
}

export type UiThinkingLevelMap = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | number | null>
>;

export interface UiModelConfigEntry {
	id: string;
	name?: string;
	reasoning?: boolean;
	input?: string[];
	contextWindow?: number;
	maxTokens?: number;
	thinkingLevelMap?: UiThinkingLevelMap;
	compat?: Record<string, unknown>;
	samplingParams?: Record<string, unknown>;
	customExtraBody?: string;
	api?: string;
	baseUrl?: string;
	/** 模型 credits 倍率（如 "0.29x"），无数据时省略 */
	credits?: string;
}

export interface UiProviderConfig {
	providerId: string;
	enabled?: boolean;
	name?: string;
	api?: string;
	baseUrl?: string;
	apiKey?: string;
	hasApiKey?: boolean;
	authHeader?: boolean;
	models: UiModelConfigEntry[];
}

export interface ProviderStatus {
	id: string;
	name: string;
	configured: boolean;
	source?: string;
	supportsApiKey: boolean;
	supportsOAuth: boolean;
	oauthName?: string;
	usingOAuth: boolean;
}

export type ProviderOAuthPromptPayload =
	| { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
	| {
			type: "select";
			message: string;
			options: { id: string; label: string; description?: string }[];
	  };

export type ProviderOAuthEventPayload =
	| { type: "info"; message: string; links?: { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

export interface ProviderOAuthFlowState {
	flowId: string;
	provider: string;
	promptId?: string;
	prompt?: ProviderOAuthPromptPayload;
	event?: ProviderOAuthEventPayload;
}

export interface ProviderKeyInfo {
	name: string;
	active: boolean;
}
/** ONE RUNNING conversation (each runs its own session in parallel). The
 *  list is GLOBAL across projects — a background run from another workspace
 *  stays visible until it is opened and left without continuing — and holds
 *  every conversation displaced to the background while still streaming
 *  (background-finish keeps them listed, opening-and-leaving-without-
 *  continuing removes them), PLUS the ACTIVE conversation once it has content
 *  (issue #140: the chat you are looking at must not be missing from the list;
 *  a blank new chat stays out). cwd lets the client group by project. */

export interface ConversationSummary {
	engine?: EngineId;
	nativeCli?: NativeCliConversation;
	independent?: boolean;
	id: string;
	title: string;
	cwd: string;
	messageCount: number;
	isStreaming: boolean;
	completionPending?: boolean;
	isSubagent: boolean;
	agentPreset?: string;
	presetLocked?: boolean;
	/** 会话来源（user / subagent / delegate / scheduler / bot）；缺省按 user 兼容。 */
	origin?: ConversationOrigin;
	/** 该会话的默认附着权限：delegate / scheduler 默认 "ro"，其余默认 "rw"。 */
	defaultAttachMode?: RoomAttachMode;
	/** 当前同屏订阅该会话的客户端数量（缺省或 0 表示无人在线附着）。 */
	subscriberCount?: number;
	/** 最近一轮发起请求的真实 Web 客户端 ID；缺省表示无归属来源（定时任务 / CLI 原生等）。 */
	lastTurnClientId?: string;
	/** 私聊会话绑定的 Bot（普通对话 + Bot 身份）；普通对话/群任务无此字段。 */
	botId?: string;
	botName?: string;
	error?: string;
	/** 左栏悬停提示用的错误分类摘要（原文仍在 `error`；判据见 `server/model-error.ts`）。 */
	errorInfo?: ModelErrorReport;
	canceled?: boolean;
	/**
	 * 子代理完成证据的裁决：服务端已经用子代理自己的转录核对过它自报的文件/命令。
	 * `unverified`/`partial`/`blocked` 要在左栏显式标出来，别让「没验证」看起来像「已验证」。
	 */
	subagentVerdict?: "pass" | "partial" | "unverified" | "blocked";
	parentId?: string;
	model?: string;
	thinkingLevel?: string;
	sessionId?: string;
	sessionFile?: string;
	hasQuestion?: boolean;
	questionId?: string;
	questionTitle?: string;
	isEphemeral?: boolean;
	pinned?: boolean;
	hasUserTerminals?: boolean;
	forkFrom?: {
		conversationId: string;
		messageId?: string;
		title?: string;
	};
	/**
	 * 该会话是从别的会话分叉出来的（角标用）。
	 * `forkFrom` 只活在内存里，重启/重开后只能靠会话文件头的 `parentSession` 推出来，
	 * 所以客户端判角标要同时看 `forkFrom || forked`。
	 */
	forked?: true;
	createdAt?: number;
	modified?: number;
	/**
	 * 左栏行归属（引擎裁定，客户端不再猜）：
	 * - `open`：这个对话在左栏自己占一行（运行中 / 未落盘 / 子代理 / 临时 / 固定 / 原生 CLI）。
	 * - `history`：已由历史会话行代表，客户端不要再为它出行。
	 * 缺省 = 旧引擎，客户端退回按 sessionFile 推断的启发式。
	 */
	rowKind?: "open" | "history";
}

export interface ElsewhereRunning {
	engine?: EngineId;
	independent?: boolean;
	forked?: boolean;
	title: string;
	cwd: string;
	isStreaming: boolean;
	/** 最近活动时间戳（毫秒），用于左栏与历史会话统一按更新时间倒序排 */
	modified?: number;
	sessionFile?: string;
	owner?: string;
	convId?: string;
	hasQuestion?: boolean;
	questionTitle?: string;
	pseudo?: boolean;
	ownerOffline?: boolean;
	/** 子代理行：挂到同一持有方的父对话行下面（只读查看） */
	isSubagent?: boolean;
	/** 父对话在持有方内部的 id；客户端拼成 `elsewhere:<owner>:<parentId>` 认父行 */
	parentId?: string;
}

export interface UiAgentPreset {
	id: string;
	trust: "system" | "user";
	isDefault: boolean;
	name?: string;
	description?: string;
	nameEn?: string;
	descriptionEn?: string;
	order?: number;
	broken?: string;
}

export interface DshPermissionOption {
	value: string;
	name: string;
	description?: string;
	nameEn?: string;
	descriptionEn?: string;
}

export interface UiSettingsPreset {
	name: string;
	/** 预设字段组范围："prompt" = 只捕获提示词组（设置面板按模板展示）；缺省 = 全量快照 */
	scope?: "prompt";
	plugins?: UiPresetPluginDependency[];
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	disabledSkills: string[];
	disabledExtensions: string[];
	reviewPrompt: string;
	reviewDisabledSkills: string[];
}

export interface UiPresetCatalogEntry {
	id: string;
	name: string;
	description: string;
	author: string;
	tags: string[];
	url: string;
	issueUrl: string;
	updatedAt: string;
	summary?: {
		promptMode: string;
		skills: number;
		agentTools: number;
		hasTemplate: boolean;
		hasReviewPrompt: boolean;
	};
}

export interface UiPresetPluginDependency {
	id: string;
	name?: string;
	source?: string;
	version?: string;
}

export interface UiPresetImportPreview {
	plugins?: UiPresetPluginDependency[];
	name: string;
	description: string;
	author: string;
	tags: string[];
	format: string;
	version: number;
	fields: string[];
	ignored: string[];
	rejected: string[];
	replaces: boolean;
	summary: NonNullable<UiPresetCatalogEntry["summary"]>;
	settings?: Record<string, unknown>;
	customSystemPrompt: string;
	promptTemplate: string;
	reviewPrompt: string;
	disabledSkills: string[];
	disabledExtensions: string[];
	promptDisabled: string[];
}

/**
 * 子代理权限模式（协议单源，服务端闸门与设置页共用）：
 * `normal` 不加限制；`readonly` 只放行只读工具与只读 bash 命令；`verify` 在只读之上再放行测试套件。
 */

export interface UiSettingsState {
	promptMode: "append" | "replace";
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	toolPromptOverrides: Record<string, UiToolPromptOverride>;
	disabledSkills: string[];
	disabledExtensions: string[];
	disabledAgentTools: string[];
	/** 按需列表：列内工具直接关闭（与 `disabledAgentTools` 取并集）。 */
	toolOnDemandTools: string[];
	disabledPluginTools: string[];
	/** @deprecated 遗留别名（由 disabledAgentTools 推导）：全开才算开。Off → terminal_*
	 *  tools are removed from the active set and the guidance prompt is not injected. */
	nativeCliInheritModel: NativeCliInheritModel;
	terminalToolsEnabled: boolean;
	terminalBash: boolean;
	terminalBashIdleMs: number;
	terminalBashMaxForegroundMs: number;
	toolWatchdogTimeoutMs: number;
	readDirEnabled: boolean;
	bgAutoCleanupMin: number;
	engineIdleTimeoutMin?: number;
	engineKeepCount?: number;
	/** 是否启用 Antigravity (ACP) Magpie 双路模型路由（官方直连 + magpie 网关共存） */
	agyMagpieDualRoute?: boolean;
	/** Antigravity (ACP) 双路路由使用的 Magpie 网关地址 */
	agyMagpieGatewayUrl?: string;
	toolLazyLoading: boolean;
	codemodeMode: "on" | "only";
	codemodeInlineBudget: number;
	questionnaireEnabled: boolean;
	questionPresentation?: "queue" | "all" | "manual";
	toolApprovalPresentation?: "queue" | "all" | "manual";
	questionTimeoutSeconds?: number;
	toolApprovalEnabled: boolean;
	approvalPolicy: UiApprovalPolicyState;
	approvalRules: UiApprovalRule[];
	parallelReminderEnabled: boolean;
	/** 服务重启后自动在后台继续之前进行中的会话（默认开启） */
	autoResumeOnRestart?: boolean;
	goalModeEnabled: boolean;
	thinkingWrap: boolean;
	toolAutoCollapse?: boolean;
	devNoCache?: boolean;
	autoReload?: boolean;
	toolsWrap: boolean;
	mergeWorkCluster?: boolean;
	billionContextEnabled?: boolean;
	piElsewhereEnabled?: boolean;
	agyNativeRollback?: boolean;
	agySteerOnSend?: boolean;
	agySteerDelaySec?: number;
	toolImagesEnabled: boolean;
	keepRecentMessages: number;
	reversePagination?: boolean;
	showForkedParentSessions: boolean;
	retainFinishedConversations: boolean;
	archivedSessions?: string[];
	hiddenEngines?: string[];
	defaultEngine?: EngineId;
	openRecentSessionOnProjectSwitch: boolean;
	skillsFullText: string[];
	skillsCatalogMaxDesc: number;
	skillsCatalogShowLocation: boolean;
	skillsCatalogBudget: number;
	skillsMaxFileBytes: number;
	skillsFullTextMaxBytes: number;
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
	visionBridgeEnabled: boolean;
	visionBridgeModel: string | null;
	visionBridgePromptMode: "append" | "replace";
	visionBridgePrompt: string;
	scmCommitMsgPromptMode: "append" | "replace";
	scmCommitMsgPrompt: string;
	quickAskEnabled: boolean;
	quickAskModel: string | null;
	quickAskThinking: ThinkingLevel;
	botDraftModel: string | null;
	botDraftThinking: ThinkingLevel;
	quickAskSystemPrompt: string;
	quickAskExplainPrompt: string;
	quickAskTranslateModel: string | null;
	quickAskTranslateThinking: ThinkingLevel;
	quickAskTranslateEnabled: boolean;
	quickAskTranslateTarget: QuickAskTranslateTarget;
	quickAskTranslateStyle: QuickAskTranslateStyle;
	quickAskTranslatePrompt: string;
	quickAskReferenceMenus: boolean;
	quickAskConversationScope: "recent" | "full";
	quickAskFolderScope: "listing" | "content";
	planModePromptMode: "append" | "replace";
	planModePrompt: string;
	reviewPrompt: string;
	reviewDisabledSkills: string[];
	disabledPlugins: string[];
	uiLayout: UiLayoutPrefs;
	effectiveSystemPrompt: string;
	promptSourceDefaults: Record<string, string>;
	promptSections?: { name: string; text: string; chars: number }[];
	toolsSchema: string;
	visionBridgeDefaultPrompt: string;
	scmCommitMsgDefaultPrompt: string;
	planModeDefaultPrompt: string;
	visionModels: UiVisionBridgeModel[];
	skills: UiSkillInfo[];
	reviewSkills: UiSkillInfo[];
	extensions: UiExtensionInfo[];
	presets: UiSettingsPreset[];
	disabledMarkers: string[];
	markers: UiMarkerInfo[];
	subagentTemplates: UiSubagentTemplate[];
	subagentDefaultModel: string | null;
	subagentMaxDepth?: number;
	subagentAutoWakeMaxTurns?: number;
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	retryMaxAttempts: number;
	softCapTokens: number;
	softCapByModel: Record<string, number>;
	autoCompactionInstructions: string;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	minimalNewChat: boolean;
	preserveDraftAcrossConversations: boolean;
	quickPhrasesSeeded: boolean;
	subagentModels: UiVisionBridgeModel[];
	subagentDefaultTemplates: string[];
	mcpServers?: UiMcpServer[];
	mcpGlobalConfigPath?: string;
	mcpProjectConfigPath?: string;
	agyMcpConfigPath?: string;
	agySkillsPath?: string;
}

export interface DshPatchFileInfo {
	name: string;
	path: string;
	size: number;
	mtimeMs: number;
	disabled?: boolean;
}

export interface DshMarketPlugin {
	name: string;
	owner?: string;
	url?: string;
	category?: string;
	description?: { en?: string; zh?: string };
	npm?: string;
	version?: string;
	stars?: number;
	downloads?: number;
	capabilities?: string[];
	install?: string;
}

export type UpdateItemKind = "webui" | "pi-core" | "package" | "git-extension" | "plugin" | "engine";

export interface EngineChromeSnapshot {
	goalModeEnabled: boolean;
	dshPresets: { presets: UiAgentPreset[]; defaultPreset: string } | null;
	dshPermission: { options: DshPermissionOption[]; defaultPreset: string } | null;
	claudePermission: { modes: string[]; current: string } | null;
}
