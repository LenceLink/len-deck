/**
 * 会话能力切片（纯类型契约，零运行时服务依赖）。
 *
 * 由 `server/engine-service.ts` 的 `DispatchSession` 组合继承；
 * 依赖 `TerminalManagerLike` 的终端切片仍留在 engine-service.ts，避免类型契约反向依赖服务模块。
 */

import type {
	ClientMessage,
	MaterialBlob,
	PromptAttachment,
	ThinkingLevel,
	UiApprovalRule,
	UiLayoutPrefs,
	UiSubagentTemplate,
} from "../protocol.js";

/** 核心会话能力：身份、提示词/排队、中止重试、快照、工具信息与基础状态。 */
export interface CoreSession {
	cwd: string;
	readonly workspaceRoots?: readonly string[];
	prompt(text: string, attachments?: PromptAttachment[], queue?: boolean, clientTurnId?: string): Promise<void>;
	removeQueued(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
	): boolean | Promise<boolean> | void;
	sendQueuedNow?(kind: "steer" | "followUp", text: string, index?: number, id?: string): void | Promise<void>;
	saveDraft?(sessionId: string, text: string, ts: number): void;
	abort(): Promise<void>;
	abortBash(conversationId?: string): Promise<void>;
	retryLast(): Promise<void>;
	flushSnapshot(forceFull?: boolean): void;
	activeConversationId?(): string;
	getMessagesOfConversation?(convId: string): import("../protocol.js").UiMessage[] | undefined;
	pushSlashCommands(): Promise<void>;
	getToolInfo?(name: string): void | Promise<void>;
	getToolPrompt?(name: string): void | Promise<void>;
	getCompactedMessages?(compactionMessageId: string, targetConvId?: string): void | Promise<void>;
	getTurnDiff?(turnId: string, targetConvId?: string): void | Promise<void>;
	setCwd(path: string, options?: { forNewChat?: boolean }): Promise<void>;
	setWorkspaceRoots(roots?: string[]): Promise<void>;
	pageCall?(
		req: import("../browser-page-tool.js").PageCallRequest,
		signal: { aborted?: boolean },
		conversationId?: string,
	): Promise<import("../browser-page-tool.js").PageCallResult>;
	readQuickAskConversation?(
		source: import("../quick-ask-context.js").QuickAskConversationSource,
		signal: AbortSignal,
	): Promise<import("../quick-ask-context.js").QuickAskConversationSnapshot | undefined>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	activeConversations(): number;
	pendingMessages(): number;
}

/** 工作区文件/SCM 端口（DF-A6）：三引擎统一由标准工厂装配，路由层只经 `session.files` 调用。 */
export interface WorkspaceFilesPort {
	listFiles(path?: string): Promise<void>;
	searchFiles(query: string, reqId: number, scope?: string): Promise<void>;
	readFile(path: string): Promise<void>;
	writeFile(path: string, text: string): Promise<void>;
	uploadFile(dirPath: string, name: string, data: string, uploadId?: string): Promise<void>;
	createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void>;
	renameEntry(path: string, newName: string): Promise<void>;
	deleteEntry(path: string): Promise<void>;
	copyEntry(src: string, destDir: string, move?: boolean): Promise<void>;
	revealEntry(path: string): Promise<void>;
	openDefaultEntry(path: string): Promise<void>;
	openPath(path: string): Promise<void>;
	scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void>;
	completePath(path: string): Promise<void>;
	makeDir(path: string, setAsCwd?: boolean): Promise<void>;
	scmGenCommitMessage?(reqId: number): Promise<void>;
}

/** 文件与项目能力：工作区文件端口、项目管理。 */
export interface FileSession {
	pushProjects(): Promise<void>;
	removeProject(path: string): Promise<void>;
	readonly files: WorkspaceFilesPort;
}

/** 模型与供应商端口（DF-A7）：三引擎统一由标准工厂装配，路由层只经 `session.models` 调用。 */
export interface ModelProviderPort {
	listModels(): Promise<void>;
	setModel(modelId: string): Promise<void>;
	setDefaultModel?(modelId: string): Promise<void>;
	clearDefaultModel?(): void;
	setThinking(level: string): void;
	installPiAgent(): Promise<void>;
	setProviderApiKey(provider: string, apiKey: string): Promise<void>;
	clearProviderApiKey(provider: string): Promise<void>;
	startProviderOAuth(provider: string): void;
	replyProviderOAuth(flowId: string, promptId: string, value: string): void;
	cancelProviderOAuth(flowId: string): void;
	listProviderOAuthFlows(): void;
	logoutProviderOAuth(provider: string): Promise<void>;
	listModelsConfig(): Promise<void>;
	reloadModelsConfig(): Promise<void>;
	saveModelConfig(providerId: string, config: unknown): Promise<void>;
	setModelProviderEnabled(providerId: string, enabled: boolean): Promise<void>;
	deleteModelConfig(providerId: string): Promise<void>;
	listProviders(): Promise<void>;
	listProviderKeys(): void;
	addProviderKey(provider: string, apiKey: string, name?: string): Promise<void>;
	activateProviderKey(provider: string, keyName: string): Promise<void>;
	removeProviderKey(provider: string, keyName: string): Promise<void>;
	fetchModelsList(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void>;
	testModelConnection?(
		reqId: number,
		baseUrl: string,
		apiKey?: string,
		authHeader?: boolean,
		api?: string,
		providerId?: string,
	): Promise<void>;
	refreshProviderModels(providerId: string, reqId: number): Promise<void>;
	refreshBuiltinModels(reqId: number): Promise<void>;
	appendBuiltinModel(providerId: string, model: unknown, reqId: number): Promise<void>;
	cloneProvider(provider: string, reqId: number): Promise<void>;
	enrichModels(reqId: number, ids: string[], hints?: Record<string, string>): Promise<void>;
	abortEnrichModels(reqId?: number): void;
}

/** 模型与供应商能力：经 `models` 端口暴露（DF-A7）。 */
export interface ModelProviderSession {
	readonly models: ModelProviderPort;
}

/** 沙盒与工作树端口（整域全有或全无；三引擎共享标准实现工厂，工作树方法按引擎支持度可选）。 */
export interface SandboxPort {
	create(opts: { name?: string; sourcePath?: string; ephemeral?: boolean }): Promise<void>;
	reset(path?: string): Promise<void>;
	persist(path?: string): Promise<void>;
	promote(targetPath: string, path?: string, switchToTarget?: boolean): Promise<void>;
	diff(path?: string, requestId?: string): Promise<void>;
	applyToSource(path: string | undefined, expectedRevision: string): Promise<void>;
	destroy(path: string): Promise<void>;
	refreshWorktreeInfo?(): Promise<void>;
	switchWorktree?(path: string): Promise<void>;
	removeWorktree?(path: string, force?: boolean): Promise<void>;
}

/** 沙盒与工作树能力切片：不支持沙盒的引擎只需不挂 `sandbox` 端口。 */
export interface SandboxSession {
	readonly sandbox?: SandboxPort;
}

/** 设置与插件域端口（DF-A8）：设置、预设、子代理模板、审批规则、MCP、技能、引擎规则与 DSH 补丁。 */
export interface SettingsPluginPort {
	refreshSettings(): void;
	setSettings(partial: {
		promptMode?: "append" | "replace";
		customSystemPrompt?: string;
		promptTemplate?: string;
		promptOverrides?: Record<string, string>;
		disabledSkills?: string[];
		disabledExtensions?: string[];
		disabledPlugins?: string[];
		uiLayout?: UiLayoutPrefs;
		terminalToolsEnabled?: boolean;
		terminalBash?: boolean;
		terminalBashIdleMs?: number;
		terminalBashMaxForegroundMs?: number;
		thinkingWrap?: boolean;
		toolsWrap?: boolean;
		toolImagesEnabled?: boolean;
		keepRecentMessages?: number;
		showForkedParentSessions?: boolean;
		visionBridgeEnabled?: boolean;
		visionBridgeModel?: string | null;
		visionBridgePromptMode?: "append" | "replace";
		visionBridgePrompt?: string;
		scmCommitMsgPromptMode?: "append" | "replace";
		scmCommitMsgPrompt?: string;
		quickAskEnabled?: boolean;
		quickAskModel?: string | null;
		quickAskThinking?: ThinkingLevel;
		botDraftModel?: string | null;
		botDraftThinking?: ThinkingLevel;
		quickAskSystemPrompt?: string;
		quickAskExplainPrompt?: string;
		quickAskTranslateModel?: import("../quick-ask-settings.js").QuickAskSettings["quickAskTranslateModel"];
		quickAskTranslateThinking?: import("../quick-ask-settings.js").QuickAskSettings["quickAskTranslateThinking"];
		quickAskTranslateEnabled?: import("../quick-ask-settings.js").QuickAskSettings["quickAskTranslateEnabled"];
		quickAskTranslateTarget?: import("../quick-ask-settings.js").QuickAskSettings["quickAskTranslateTarget"];
		quickAskTranslateStyle?: import("../quick-ask-settings.js").QuickAskSettings["quickAskTranslateStyle"];
		quickAskTranslatePrompt?: import("../quick-ask-settings.js").QuickAskSettings["quickAskTranslatePrompt"];
		quickAskReferenceMenus?: import("../quick-ask-settings.js").QuickAskSettings["quickAskReferenceMenus"];
		quickAskConversationScope?: import("../quick-ask-settings.js").QuickAskSettings["quickAskConversationScope"];
		quickAskFolderScope?: import("../quick-ask-settings.js").QuickAskSettings["quickAskFolderScope"];
		reviewPrompt?: string;
		reviewDisabledSkills?: string[];
	}): Promise<void>;
	reloadExtensions(): Promise<void>;
	listDshPatches?(): Promise<void>;
	rescanDshPatches?(): Promise<void>;
	installDshPatch?(spec: string, id?: string): Promise<void>;
	toggleDshPatch?(name: string, enabled: boolean): Promise<void>;
	deleteDshPatch?(name: string): Promise<void>;
	fetchDshMarket?(force?: boolean): Promise<void>;
	refreshAgentPresets?(): Promise<void>;
	refreshPermission?(): Promise<void>;
	refreshPermissionOptions?(): Promise<void>;
	pushClaudePermission?(): void;
	selectAgentPreset?(preset: string): Promise<void>;
	setDefaultAgentPreset?(preset: string): Promise<void>;
	setPermissionPreset?(preset: string): Promise<void>;
	setDefaultPermissionPreset?(preset: string): Promise<void>;
	setClaudePermissionMode?(mode: string): Promise<void>;
	savePreset(name: string, groups?: readonly string[]): Promise<void>;
	applyPreset(name: string, targetConv?: unknown): Promise<void>;
	deletePreset(name: string): Promise<void>;
	saveMcpServer?(
		server: import("../protocol.js").UiMcpServer,
		prevName?: string,
		prevScope?: import("../protocol.js").McpScope,
	): Promise<void>;
	deleteMcpServer?(
		name: string,
		scope: import("../protocol.js").McpScope,
		engine?: import("../protocol.js").McpEngineId,
	): Promise<void>;
	toggleMcpServer?(
		name: string,
		scope: import("../protocol.js").McpScope,
		enabled: boolean,
		engine?: import("../protocol.js").McpEngineId,
	): Promise<void>;
	reloadMcp?(engine?: import("../protocol.js").McpEngineId): Promise<void>;
	handleMcpOAuth?(
		msg: Extract<
			ClientMessage,
			{ type: "mcp_oauth_start" | "mcp_oauth_finish" | "mcp_oauth_status" | "mcp_oauth_cancel" }
		>,
	): Promise<void>;
	installSkill?(
		name: string,
		scope: "global" | "project",
		content: string,
		engine?: import("../protocol.js").SkillEngineId,
	): Promise<void>;
	uninstallSkill?(
		name: string,
		scope: "global" | "project",
		engine?: import("../protocol.js").SkillEngineId,
	): Promise<void>;
	fetchMcpMarket?(source?: string, query?: string, page?: number, refresh?: boolean): Promise<void>;
	fetchSkillMarket?(repo?: string, refresh?: boolean): Promise<void>;
	fetchSkillContent?(repo: string, skillId: string, engine?: import("../protocol.js").SkillEngineId): Promise<void>;
	listEngineRules?(): Promise<void>;
	readEngineRule?(scope: import("../protocol.js").EngineRuleScope, name?: string): Promise<void>;
	saveEngineRule?(
		scope: import("../protocol.js").EngineRuleScope,
		content: string,
		name?: string,
		prevName?: string,
	): Promise<void>;
	deleteEngineRule?(scope: "global" | "project", name: string): Promise<void>;
	exportPreset(msg: Extract<ClientMessage, { type: "preset_export" }>): Promise<void>;
	importPreset(msg: Extract<ClientMessage, { type: "preset_import" }>): Promise<void>;
	importPresetFromUrl(msg: Extract<ClientMessage, { type: "preset_import_url" }>): Promise<void>;
	pushPresetCatalog(msg: Extract<ClientMessage, { type: "preset_catalog" }>): Promise<void>;
	sharePreset(msg: Extract<ClientMessage, { type: "preset_share" }>): Promise<void>;
	saveSubagentTemplate(template: UiSubagentTemplate): Promise<void>;
	saveApprovalRule?(rule: UiApprovalRule): Promise<void>;
	saveApprovalRules?(rules: UiApprovalRule[]): Promise<void>;
	deleteApprovalRule?(id: string): Promise<void>;
	resetBuiltinApprovalRule?(id: string): Promise<void>;
	deleteSubagentTemplate(name: string): Promise<void>;
}

/** 设置与插件能力：经 `settings` 端口暴露（DF-A8），顶层仅保留跨引擎通用入口。 */
export interface SettingsPluginSession {
	checkUpdate(): Promise<void>;
	/** 安装成功即启用：把插件从 disabledPlugins 摘掉（返回是否真的改了设置）。 */
	enableInstalledPlugin?(pluginId: string): Promise<boolean>;
	pushSettings(): void;
	getLang(): string;
	setLocale(locale: string): Promise<void>;
	readonly settings: SettingsPluginPort;
}

/** UI 交互应答端口（DF-A8）：对话框、TUI 浮层、问答、页面与电话调用回调。 */
export interface InteractionPort {
	resolveDialog(id: number, value: string | boolean | null): void;
	handleTuiOverlayInput?(id: number, data: string): void;
	handleTuiOverlayResize?(id: number, cols: number, rows: number): void;
	handleTuiOverlayCancel?(id: number): void;
	answerQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<void>;
	resolveQuestion?(
		id: string,
		answers: { id: string; selected: string[]; custom?: string }[],
		cancelled?: boolean,
		cancelReason?: string,
	): boolean;
	resolvePageCall?(id: string, ok: boolean, result?: unknown, error?: string, conversationId?: string): void;
	resolvePhoneCall?(id: string, ok: boolean, result?: unknown, error?: string, conversationId?: string): void;
}

/** 目标、计划与审批域端口（DF-A4）：支持引擎按自身能力挂载，不支持子项标 `?` 可选。 */
export interface GoalPlanPort {
	updatePlan?(steps: import("../protocol.js").PlanStep[], activeStepId?: string | null, conversationId?: string): void;
	updatePlanStep?(stepId: string, patch: Partial<import("../protocol.js").PlanStep>, conversationId?: string): void;
	deletePlanStep?(stepId: string, conversationId?: string): void;
	addPlanStep?(step: import("../protocol.js").PlanStep, afterStepId?: string, conversationId?: string): void;
	planCleanHandoff?(steps: import("../protocol.js").PlanStep[], promptText: string): Promise<void>;
	setGoal?(
		goal: string,
		opts?: {
			reviewModel?: string;
			maxRounds?: number;
			locked?: boolean;
			execModel?: string;
			materials?: string[];
			materialBlobs?: MaterialBlob[];
			conversationId?: string;
		},
	): Promise<void>;
	clearGoal?(conversationId?: string): Promise<void>;
	startGoalWizard?(
		text: string,
		opts?: {
			wizardModel?: string;
			maxRounds?: number;
			locked?: boolean;
			materials?: string[];
			materialBlobs?: MaterialBlob[];
			conversationId?: string;
		},
	): Promise<void>;
	setGoalPrefs?(opts?: {
		reviewModel?: string;
		maxRounds?: number;
		locked?: boolean;
		execModel?: string;
		conversationId?: string;
	}): Promise<void>;
	resolveToolApproval?(
		id: string,
		decision: "approve" | "deny" | "edit",
		editedParams?: unknown,
		reason?: string,
		scope?: "once" | "category" | "all",
	): boolean;
	setApprovalPolicy?(partial: { conversationId?: string; allowAll?: boolean; categories?: string[] }): void;
	setPlanMode?(enabled: boolean, conversationId?: string): Promise<void>;
	setDelegateMode?(enabled: boolean, conversationId?: string): Promise<void>;
}

/** 目标与计划能力：通过可选域端口 `goals` 暴露，不支持该域的引擎可不挂载。 */
export interface GoalPlanSession {
	readonly goals?: GoalPlanPort;
}

/** 会话协作能力：会话切换/管理、消息编辑、分叉回滚与交互问答。 */
export interface CollaborationSession {
	newChat(
		preset?: string,
		ephemeral?: boolean,
		onReady?: (id: string) => void,
		independent?: boolean,
		botId?: string,
		allowedTools?: string[],
	): Promise<boolean | void>;
	/** 打开某个 Bot 的私聊：默认回到同一个对话，`fresh` 才新开一条（见 device-center/bot-chat.ts）。 */
	openBotChat?(botId: string, opts?: { fresh?: boolean }): Promise<boolean>;
	deleteMessage?(messageId: string, conversationId?: string): Promise<void>;
	editMessage(messageId: string, text: string, attachments?: PromptAttachment[], clientTurnId?: string): Promise<void>;
	forkSession?(messageId: string, position?: "before" | "at", targetConvId?: string): Promise<void>;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	pushSessionsForCwd?(targetCwd: string, opts?: { force?: boolean }): Promise<void>;
	setSessionListLimit?(cwd: string, limit?: number): number;
	deleteSession(path: string, cwd?: string): Promise<void>;
	renameSession(path: string, name: string): Promise<void>;
	renameConversation(id: string, name: string): Promise<void>;
	dismissConversation(id: string, withFinishedSubagents?: boolean, force?: boolean): Promise<void>;
	dismissFinishedSubagents(parentId?: string): Promise<void>;
	persistConversation?(id: string): Promise<void>;
	setConversationPinned?(id: string, pinned: boolean): Promise<void>;
	pinSession?(path: string, pinned: boolean): Promise<void>;
	switchSession(path: string, sessionId?: string, independent?: boolean, allowedTools?: string[]): Promise<void>;
	switchConversation(id: string): Promise<void>;
	/** 同族引擎热切换时，从上一个引擎继承当前工作目录与激活会话（未落盘空白草稿则保持空白） */
	adoptSiblingEngineContext?(
		targetCwd: string,
		targetConvId?: string,
		opts?: { isEmptyDraft?: boolean },
	): Promise<void>;
	searchSessions(query: string, reqId: number): Promise<void>;
	readonly interaction: InteractionPort;
	rollbackSession?(messageId: string, conversationId?: string, restoreWorkspace?: boolean): Promise<void>;
	revertTurnFiles?(turnId: string, paths?: string[], conversationId?: string): Promise<void>;
}
