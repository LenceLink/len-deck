/**
 * Layer 2：Pi 引擎会话运行时装配工厂。
 *
 * 承载 `CreateAgentSessionRuntimeFactory` 的完整装配链路：
 * Bot 转录锚点校验 → MCP 桥准备 → ResourceLoader / 内置隐藏扩展 → 模型解析 →
 * 自定义工具集合拼装 → Evidence/Compaction/ToolOverrides 挂载 → Sandbox Seal → ToolGating。
 */

import { resolve } from "node:path";
import {
	type AgentSession,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionServices,
	type SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ApprovalRulesStore } from "../approval-rules.js";
import { makeAskUserQuestionTool } from "../ask-user-question-tool.js";
import { makeBotMemoryTool } from "../bot-memory-tool.js";
import { makeBrowserDesignTool } from "../browser-design-tool.js";
import { makeBrowserPageTool } from "../browser-page-tool.js";
import { makeBrowserScriptTool } from "../browser-script-tool.js";
import { makeCanvasTool } from "../canvas/canvas-agent-tool.js";
import { type ClaimFilesHost, makeClaimFilesTool } from "../claim-files-tool.js";
import {
	type ClientStateStore,
	isExtensionDisabled,
	isExtensionEnabled,
	isInternalExtension,
} from "../client-state.js";
import { makeCommunicateTool } from "../communicate-tool.js";
import { makeCompactContextTool } from "../compact-context-tool.js";
import { installCompactionInstructions } from "../compaction-instructions.js";
import { buildContextEvidenceIndex } from "../context-evidence.js";
import { conversationIdentity } from "../conversation-identity.js";
import { type ConversationReadHost, makeConversationReadTool } from "../conversation-read-tool.js";
import { mergeConversationTools } from "../conversation-tool.js";
import { makeDelegateTaskTool } from "../delegate-task.js";
import { DELEGATION_SYSTEM_PROMPT } from "../delegate-mode.js";
import {
	BOT_CHAT_ENTRY,
	BOT_EXECUTION_ENTRY,
	decideTranscriptBotBinding,
	readBotChatBinding,
	readBotExecutionAnchor,
} from "../device-center/bot-chat.js";
import { agentBotToolAvailable, makeAgentBotTool } from "../device-center/bot-creation-tool.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import type { MemoryWriteQuota } from "../device-center/bot-memory-quota.js";
import { makeDeviceCollabTool } from "../device-center/collab-tool.js";
import { type HookObservationStore, observeExtensionHooks } from "../domains/hook-observer.js";
import { makeEvalTool } from "../eval-tool.js";
import { installEvidenceToolHooks } from "../evidence-tool-hooks.js";
import type { ServerLang } from "../i18n.js";
import { type LoadToolsHost, makeLoadToolsTool } from "../load-tools-tool.js";
import { makeLspTool } from "../lsp-tool.js";
import type { MarkerService } from "../marker-service.js";
import { makeMcpManageTool, type McpManageToolHost } from "../mcp-agent-tool.js";
import { McpBridge } from "../mcp-bridge.js";
import { wrapModelRuntimeWithProviderGuard } from "../model-provider-guard.js";
import { makePatchTool } from "../patch-tool.js";
import { WINDOWS_PERSONA } from "../persona-chain.js";
import { makePhoneFilesTool } from "../phone-files-tool.js";
import { makePhoneTool } from "../phone-tool.js";
import { wrapPiModelRuntimeWithBili } from "../pi-bili-runtime.js";
import { SPAWN_TOOLS_BARRED } from "../pi-session-helpers.js";
import type { PlanManager } from "../plan-manager.js";
import { buildPlanModePrompt } from "../plan-mode.js";
import { makePlanUpdateTool } from "../plan-update-tool.js";
import { createPromptBaseObservers } from "../prompt-base-store.js";
import { makePresentFilesTool } from "../present-files-tool.js";
import {
	buildRemoteWorkspacePersona,
	isRemoteWorkspaceUri,
	restoreWorkspaceUriFromSessionDir,
} from "../remote-ssh-service.js";
import { createSandboxRuntimeGate, sandboxExtensionOptions } from "../sandbox-runtime-gate.js";
import type { SandboxManager } from "../sandbox-service.js";
import { makeSandboxTool } from "../sandbox-tool.js";
import { makeScheduleTool, type ScheduleToolHost } from "../schedule-agent-tool.js";
import { getSdkBuiltinExtensionFactories, SDK_DISABLED_BUILTIN_EXTENSIONS } from "../sdk-builtin-extensions.js";
import type { SettingsService } from "../settings-service.js";
import { discoverDiskSkills, mergeSkillCollections } from "../skill-discovery.js";
import { makeSkillTool, type SkillToolHost } from "../skill-tool.js";
import type { SubagentTemplate } from "../subagent-templates.js";
import { makeSubagentTools, type SubagentToolHost, withSubagentOwner } from "../subagents.js";
import { makePersistentTerminalTools, type TerminalManager } from "../terminals.js";
import { type AskApprovalFn, wrapPatchToolWithPermission } from "../tool-guards.js";
import {
	effectiveDisabledAgentTools,
	isAgentToolEnabled,
	PRESENT_FILES_TOOL_NAME,
	presetShowsSkillCatalog,
} from "../tool-manager.js";
import { installToolOverrides, type OverrideSessionLike, type ToolOverrideSpec } from "../tool-overrides.js";
import { withWorkspaceSnapshotGate } from "../workspace-snapshot.js";
import { makeWorktreeTool } from "../worktree-tool.js";
import { buildPiRuntimeExtensionFactories, type PiRuntimeExtensionsDeps } from "./pi-runtime-extensions.js";
import type { Conversation, ServerMessage } from "./pi-client-state.js";
import type { PiMcpHost } from "./pi-mcp-host.js";
import type { PiPluginToolDef, PiToolRegistry } from "./pi-tool-registry.js";

export interface PiRuntimeFactoryDeps extends PiRuntimeExtensionsDeps {
	agentDir: string;
	stateStore: ClientStateStore;
	sandboxes: SandboxManager;
	markerSvc: MarkerService;
	planManager: PlanManager;
	approvalRules: ApprovalRulesStore;
	hookObserver: HookObservationStore;
	appliedPluginToolNames: WeakMap<AgentSession, Set<string>>;
	providedCompactionSummaries: WeakMap<object, string>;
	botMcpByConversation: Map<string, McpBridge>;
	piMcp: PiMcpHost;
	piTools: PiToolRegistry;
	getClientId: () => string;
	getRoots: () => string[];
	getLang: () => ServerLang;
	getSharedModelRuntime: () => Awaited<ReturnType<typeof createAgentSessionServices>>["modelRuntime"] | undefined;
	getClientBotExecution: () => BotExecutionCapability | undefined;
	getClientBotMcpBridge: () => McpBridge | undefined;
	setClientBotMcpBridge: (bridge: McpBridge) => void;
	getUserTerminals: () => TerminalManager | undefined;
	getPluginTools: (cwd?: string) => PiPluginToolDef[];
	botExecutionForConversation: (
		ownerId: string | undefined,
		sessionManager: SessionManager,
		cwd: string,
	) => Promise<BotExecutionCapability | undefined>;
	botFallbackModel: (cwd: string) => string | undefined;
	botModelUnavailableText: (error: unknown) => string;
	restoreKeyForModel: (modelId: string, cwd: string) => Promise<void>;
	planModeOf: (ownerId: string | undefined) => boolean;
	delegateModeOf: (ownerId: string | undefined) => boolean;
	bridgeTarget: (
		anchor: { session?: AgentSession },
		ownerId?: string,
	) => Parameters<typeof makeAskUserQuestionTool>[0] &
		Parameters<typeof makeBrowserPageTool>[0] &
		Parameters<typeof makePhoneTool>[0];
	awaitPendingWorkspaceSnapshot: (ownerId: string | undefined) => Promise<void>;
	communicationBoundSubagentHost: (anchor: { session?: AgentSession }) => SubagentToolHost;
	requireSubagentOwner: (anchor: { session?: AgentSession }, ownerId: string) => string;
	findConversationIdentity: (session: AgentSession) => string | undefined;
	getSubagentHost: () => SubagentToolHost;
	communicateFromSession: (
		anchor: { session?: AgentSession },
		action: Parameters<Parameters<typeof makeCommunicateTool>[0]["communicate"]>[0],
		args: Parameters<Parameters<typeof makeCommunicateTool>[0]["communicate"]>[1],
		signal?: AbortSignal,
	) => ReturnType<Parameters<typeof makeCommunicateTool>[0]["communicate"]>;
	writePlan: (
		conv: Conversation | undefined,
		plan: Parameters<NonNullable<Parameters<typeof makePlanUpdateTool>[4]>>[1],
		convId: string,
	) => void;
	conversationReadHost: () => ConversationReadHost;
	listClaims: (cwd: string) => Array<{ path: string; ownerTitle: string; note?: string }>;
	claimToolHost: (ownerId?: string) => ClaimFilesHost;
	loadToolsHost: (ownerId?: string) => LoadToolsHost;
	skillToolHost: (ownerId?: string) => SkillToolHost;
	compactContextHost: (ownerId?: string) => Parameters<typeof makeCompactContextTool>[0];
	scheduleToolHost: (anchor: { session?: AgentSession }) => ScheduleToolHost;
	mcpManageToolHost: (cwd: string) => McpManageToolHost;
	coordinateSandboxLifecycle: (target: string, op: "reset" | "destroy" | "apply", revision?: string) => Promise<any>;
	setCwd: (newCwd: string) => Promise<void>;
	pushProjects: () => Promise<void>;
	refreshWorktreeInfo: () => Promise<void>;
	memoryQuotaFor: (conversationId: string) => MemoryWriteQuota;
	askApproval: AskApprovalFn;
	toolOverrideSpecs: (
		ownerId: string | undefined,
		cwd: string,
		terminals?: TerminalManager,
		anchor?: { session?: AgentSession },
	) => ToolOverrideSpec[];
	applyToolGating: (session: AgentSession, preset?: string) => void;
	emit: (msg: ServerMessage) => void;
	flushSnapshot: () => void;
}

export interface PiRuntimeFactoryParams {
	terminals: TerminalManager;
	apply?: SubagentTemplate;
	ownerId?: string;
	initialModel?: Parameters<AgentSession["setModel"]>[0];
	targetPreset?: string;
	noSpawnTools?: boolean;
}

export function createPiRuntimeFactory(
	deps: PiRuntimeFactoryDeps,
	params: PiRuntimeFactoryParams,
): CreateAgentSessionRuntimeFactory {
	const { terminals, apply, ownerId, initialModel, targetPreset, noSpawnTools } = params;
	return async ({ cwd: effectiveCwd, sessionManager }) => {
		const botExecution = await deps.botExecutionForConversation(ownerId, sessionManager, effectiveCwd);
		if (botExecution) await botExecution.assertWorkspace(effectiveCwd);
		const botEntries = sessionManager.getEntries();
		const executionAnchor = readBotExecutionAnchor(botEntries);
		const chatAnchor = readBotChatBinding(botEntries);
		const transcriptBinding = decideTranscriptBotBinding({
			execution: executionAnchor,
			chat: chatAnchor,
			current: botExecution ? { id: botExecution.bot.id, revision: botExecution.bot.revision } : undefined,
		});
		if (transcriptBinding.action === "reject")
			throw new Error(
				transcriptBinding.reason === "orphan"
					? "Bot execution transcripts cannot be resumed as ordinary sessions"
					: transcriptBinding.reason === "owner"
						? "Bot execution transcript ownership does not match the active capability"
						: "Bot execution transcript was authorized for a different Bot revision",
			);
		if (botExecution) {
			const revision = botExecution.bot.revision;
			const rebind = transcriptBinding.action === "rebind";
			if (!executionAnchor || rebind)
				sessionManager.appendCustomEntry(BOT_EXECUTION_ENTRY, { botId: botExecution.bot.id, revision });
			if (chatAnchor?.botId !== botExecution.bot.id || rebind)
				sessionManager.appendCustomEntry(BOT_CHAT_ENTRY, {
					botId: botExecution.bot.id,
					revision,
					name: botExecution.bot.name,
				});
		}
		if (transcriptBinding.action === "degrade")
			deps.emit({
				type: "notice",
				level: "warning",
				text: "这个智能体已停用或删除：这条私聊只能查看历史，不能接着对话。",
				textEn:
					"This agent is disabled or deleted: this chat is read-only history and cannot continue the conversation.",
			});
		const expectedBotCwd = botExecution?.executionCwd ?? botExecution?.bot.cwd;
		if (botExecution && expectedBotCwd && resolve(effectiveCwd) !== resolve(expectedBotCwd))
			throw new Error("Bot cwd is fixed");
		const sandboxIdentity = deps.sandboxes.getExecutionIdentity(effectiveCwd);
		const releaseMcp = sandboxIdentity || botExecution ? undefined : deps.piMcp.retain(effectiveCwd);
		try {
			if (botExecution) {
				const clientLevel = deps.getClientBotExecution() === botExecution;
				if (
					!clientLevel &&
					ownerId &&
					botExecution.bot.mcpServers.length > 0 &&
					!deps.botMcpByConversation.has(ownerId)
				) {
					const bridge = new McpBridge(deps.stateStore.dataDir, undefined, {
						agentDir: deps.agentDir,
						cwd: effectiveCwd,
						allowedServers: botExecution.bot.mcpServers,
					});
					await bridge.load();
					deps.botMcpByConversation.set(ownerId, bridge);
				}
				if (clientLevel && !deps.getClientBotMcpBridge()) {
					const bridge = new McpBridge(deps.stateStore.dataDir, undefined, {
						agentDir: deps.agentDir,
						cwd: effectiveCwd,
						allowedServers: botExecution.bot.mcpServers,
					});
					await bridge.load();
					deps.setClientBotMcpBridge(bridge);
				}
				await botExecution.assertWorkspace(effectiveCwd);
			} else if (!sandboxIdentity) await deps.piMcp.prepare(effectiveCwd);

			const sdkBuiltins = sandboxIdentity || botExecution ? [] : await getSdkBuiltinExtensionFactories();
			const sandboxRuntimeGate = createSandboxRuntimeGate(
				() => deps.sandboxes.getExecutionIdentity(effectiveCwd, sandboxIdentity),
				effectiveCwd,
			);
			const promptBase = createPromptBaseObservers({
				system: (base) =>
					base && apply && apply.promptMode === "replace" && deps.templatePrompt(apply).trim()
						? deps.templatePrompt(apply)
						: base,
				append: (base) => {
					const out = [...base];
					if (apply && apply.promptMode === "append" && deps.templatePrompt(apply).trim()) {
						out.push(deps.templatePrompt(apply));
					}
					if (deps.planModeOf(ownerId)) {
						const planPrefs = deps.settingsSvc.current;
						out.push(buildPlanModePrompt(planPrefs.planModePromptMode, planPrefs.planModePrompt));
					}
					if (deps.delegateModeOf(ownerId) && !deps.planModeOf(ownerId)) {
						out.push(DELEGATION_SYSTEM_PROMPT);
					}
					const activeSandbox = deps.sandboxes.getExecutionIdentity(effectiveCwd, sandboxIdentity);
					if (activeSandbox) {
						out.push(
							`[Sandbox Isolation Mode] You are operating inside an isolated sandbox workspace "${activeSandbox.name}" at "${activeSandbox.path}".` +
								(activeSandbox.sourcePath
									? ` This sandbox is an isolated copy of "${activeSandbox.sourcePath}". NEVER read from or modify "${activeSandbox.sourcePath}" directly; make all changes exclusively within the current sandbox directory "${activeSandbox.path}".`
									: ` Keep all file operations strictly inside "${activeSandbox.path}".`) +
								" Only restricted local file editing is supported. Shell commands, scripts, terminals, evaluation, and unknown tools are unavailable without an OS isolation backend.",
						);
					}
					const realCwd = restoreWorkspaceUriFromSessionDir(effectiveCwd);
					if (isRemoteWorkspaceUri(realCwd)) {
						out.push(buildRemoteWorkspacePersona(realCwd));
					} else if (process.platform === "win32") {
						out.push(WINDOWS_PERSONA);
					}
					const markerGuidance = deps.markerSvc.buildGuidance();
					if (markerGuidance) out.push(markerGuidance);
					return out;
				},
			});
			const services = await createAgentSessionServices({
				cwd: effectiveCwd,
				modelRuntime: deps.getSharedModelRuntime(),
				resourceLoaderOptions: {
					...sandboxExtensionOptions(Boolean(sandboxIdentity) || Boolean(botExecution)),
					systemPromptOverride: promptBase.systemPromptOverride,
					appendSystemPromptOverride: promptBase.appendSystemPromptOverride,
					skillsOverride: (res) => {
						const discovered = discoverDiskSkills({
							cwd: effectiveCwd,
							agentDir: deps.agentDir,
							workspaceRoots: deps.getRoots(),
						});
						const allSkills = mergeSkillCollections(res.skills, discovered);
						if (botExecution) return { ...res, skills: botExecution.filterSkills(allSkills) };
						if (apply && apply.enabledSkills.length > 0) {
							const set = new Set(apply.enabledSkills);
							return { ...res, skills: allSkills.filter((s) => set.has(s.name)) };
						}
						const preset =
							deps.getConversation(ownerId ?? "")?.agentPreset ??
							deps.settingsSvc.current.defaultAgentPreset ??
							"standard";
						if (!presetShowsSkillCatalog(preset)) return { ...res, skills: [] };
						return {
							...res,
							skills: allSkills.filter((s) => !deps.settingsSvc.current.disabledSkills.includes(s.name)),
						};
					},
					extensionsOverride: (res) => {
						const keepOwn = (e: { path: string; hidden?: boolean }) => isInternalExtension(e);
						const filtered = res.extensions.filter(
							(e) =>
								keepOwn(e) ||
								(apply && apply.enabledExtensions.length > 0
									? isExtensionEnabled(e, [...new Set(apply.enabledExtensions)])
									: !isExtensionDisabled(e, deps.settingsSvc.current.disabledExtensions)),
						);
						return {
							...res,
							extensions: observeExtensionHooks(filtered, deps.hookObserver.recorderFor(ownerId ?? "")),
						};
					},
					disabledBuiltinExtensions: SDK_DISABLED_BUILTIN_EXTENSIONS,
					extensionFactories: buildPiRuntimeExtensionFactories(deps, {
						sdkBuiltins,
						effectiveCwd,
						ownerId,
						apply,
						targetPreset,
						botExecution,
						sandboxRuntimeGate,
					}),
				},
			});
			promptBase.bind(services.resourceLoader);
			const bridgeAnchor: { session?: AgentSession } = {};
			const bridge = deps.bridgeTarget(bridgeAnchor, ownerId);

			let sessionModel: Parameters<AgentSession["setModel"]>[0] | undefined = initialModel;
			if (botExecution) {
				let fixed: { provider: string; modelId: string };
				try {
					fixed = botExecution.captureModel(deps.botFallbackModel(effectiveCwd));
				} catch (error) {
					throw new Error(deps.botModelUnavailableText(error));
				}
				sessionModel = services.modelRuntime.getModel(fixed.provider, fixed.modelId);
				if (!sessionModel)
					throw new Error(
						`这个智能体配置的模型当前不可用（${fixed.provider}/${fixed.modelId}）：请在设置里重新选择一个模型 / The configured Bot model is unavailable (${fixed.provider}/${fixed.modelId}): pick another model in Settings`,
					);
				await deps.restoreKeyForModel(`${fixed.provider}/${fixed.modelId}`, effectiveCwd);
			}
			if (!sessionModel) {
				const isBlank =
					typeof sessionManager.getEntries === "function"
						? !sessionManager.getEntries().some((e) => e.type === "message")
						: sessionManager.buildSessionContext().messages.length === 0;
				if (isBlank) {
					const savedModelId =
						deps.stateStore.getProjectModel(deps.getClientId(), effectiveCwd, "pi") ??
						deps.stateStore.getDefaultModel("pi");
					if (savedModelId) {
						const slash = savedModelId.indexOf("/");
						if (slash > 0 && slash < savedModelId.length - 1) {
							const p = savedModelId.slice(0, slash);
							const id = savedModelId.slice(slash + 1);
							const found = services.modelRuntime.getModel(p, id);
							if (found) {
								try {
									await deps.restoreKeyForModel(savedModelId, effectiveCwd);
									if (services.modelRuntime.hasConfiguredAuth(p)) sessionModel = found;
								} catch {}
							}
						}
					}
				}
			}

			await botExecution?.assertWorkspace(effectiveCwd);
			wrapPiModelRuntimeWithBili(services.modelRuntime);
			wrapModelRuntimeWithProviderGuard(services.modelRuntime, deps.agentDir);
			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				model: sessionModel,
				customTools: mergeConversationTools([
					...makePersistentTerminalTools(terminals, effectiveCwd, () => deps.getLang(), {
						checkSafety: deps.piTools.buildTerminalSafetyCheck(effectiveCwd, ownerId),
						resolveExternal: (terminalId) => {
							const ut = deps.getUserTerminals();
							return ut?.has(terminalId) ? ut : undefined;
						},
					}).map((tool) => withWorkspaceSnapshotGate(tool, () => deps.awaitPendingWorkspaceSnapshot(ownerId))),
					...(sandboxIdentity || (apply && apply.enabledExtensions.length > 0)
						? []
						: deps.piTools.enabledPluginToolDefs(undefined, effectiveCwd, ownerId)),
					...(noSpawnTools
						? []
						: ownerId
							? makeSubagentTools(
									withSubagentOwner(deps.communicationBoundSubagentHost(bridgeAnchor), ownerId, () =>
										deps.requireSubagentOwner(bridgeAnchor, ownerId),
									),
									undefined,
									() => (bridgeAnchor.session ? deps.findConversationIdentity(bridgeAnchor.session) : undefined),
								)
							: makeSubagentTools(deps.getSubagentHost())),
					makeCommunicateTool({
						communicate: (action, args, signal) => deps.communicateFromSession(bridgeAnchor, action, args, signal),
					}),
					...(noSpawnTools
						? []
						: ownerId
							? [
									makeDelegateTaskTool(
										withSubagentOwner(deps.communicationBoundSubagentHost(bridgeAnchor), ownerId, () =>
											deps.requireSubagentOwner(bridgeAnchor, ownerId),
										),
									),
								]
							: [makeDelegateTaskTool(deps.getSubagentHost())]),
					makePlanUpdateTool(
						deps.planManager,
						() => {
							const id = ownerId ?? deps.getActiveId();
							const c = deps.getConversation(id);
							return { id, sessionId: c?.session?.sessionId, sessionManager: c?.session?.sessionManager };
						},
						(msg) => deps.emit(msg),
						() => deps.flushSnapshot(),
						(convId, plan) => deps.writePlan(deps.getConversation(convId), plan, convId),
					),
					makeAskUserQuestionTool(bridge, ownerId),
					makeBrowserPageTool(bridge, ownerId),
					makePhoneTool(bridge, ownerId),
					makePhoneFilesTool(bridge, ownerId),
					makeBrowserScriptTool(bridge, ownerId),
					makeBrowserDesignTool(bridge, ownerId),
					makeConversationReadTool(deps.conversationReadHost(), () => deps.getLang(), {
						listClaims: (cwd) => deps.listClaims(cwd),
					}),
					makeClaimFilesTool(deps.claimToolHost(ownerId), () => deps.getLang()),
					makePresentFilesTool(effectiveCwd, {
						enabled: () =>
							isAgentToolEnabled(PRESENT_FILES_TOOL_NAME, effectiveDisabledAgentTools(deps.settingsSvc.current)),
						getLang: () => deps.getLang(),
					}),
					makeLoadToolsTool(deps.loadToolsHost(ownerId), () => deps.getLang()),
					makeSkillTool(deps.skillToolHost(ownerId), () => deps.getLang()),
					makeCompactContextTool(deps.compactContextHost(ownerId), () => deps.getLang()),
					makeScheduleTool(deps.scheduleToolHost(bridgeAnchor), ownerId, () => deps.getLang()),
					makeEvalTool({ cwd: effectiveCwd, ownerId, lang: () => deps.getLang() }),
					wrapPatchToolWithPermission(
						makePatchTool({ cwd: effectiveCwd, ownerId, lang: () => deps.getLang() }),
						effectiveCwd,
						() =>
							(ownerId ? deps.getConversation(ownerId)?.permissionPreset : undefined) ??
							deps.settingsSvc.current.defaultPermissionPreset ??
							"workspace-write-never",
						() => deps.getRoots(),
						() => deps.getLang(),
						(toolCallId, toolName, toolParams, reason, reasonEn, convId, category, hits) =>
							deps.askApproval(toolCallId, toolName, toolParams, reason, reasonEn, convId, category, hits),
						() => ownerId,
						() => deps.approvalRules.list(),
					),
					makeLspTool({ cwd: effectiveCwd, ownerId, lang: () => deps.getLang() }),
					makeMcpManageTool(deps.mcpManageToolHost(effectiveCwd), () => deps.getLang()),
					makeSandboxTool(
						{
							sandboxes: deps.sandboxes,
							resetSandbox: (target) => deps.coordinateSandboxLifecycle(target, "reset"),
							destroySandbox: (target) => deps.coordinateSandboxLifecycle(target, "destroy"),
							applySandboxToSource: (target, revision) => deps.coordinateSandboxLifecycle(target, "apply", revision),
							getCwd: () => (ownerId ? deps.getConversation(ownerId)?.cwd : undefined) ?? effectiveCwd,
							setCwd: (newCwd) => deps.setCwd(newCwd),
							onSandboxesChanged: async () => {
								await deps.pushProjects();
								deps.flushSnapshot();
							},
							askApproval: (toolCallId, toolName, toolParams, reason, reasonEn, convId, category) =>
								deps.askApproval(toolCallId, toolName, toolParams, reason, reasonEn, convId, category),
							getConversationId: () => ownerId,
						},
						() => deps.getLang(),
					),
					...(botExecution ? [makeDeviceCollabTool()] : []),
					...(!botExecution && agentBotToolAvailable() ? [makeAgentBotTool()] : []),
					...(botExecution?.memoryRoot
						? [
								makeBotMemoryTool({
									root: botExecution.memoryRoot,
									botId: botExecution.bot.id,
									quota: ownerId ? deps.memoryQuotaFor(ownerId) : undefined,
								}),
							]
						: []),
					makeWorktreeTool(
						{
							getCwd: () => (ownerId ? deps.getConversation(ownerId)?.cwd : undefined) ?? effectiveCwd,
							setCwd: (newCwd) => deps.setCwd(newCwd),
							onWorktreeChanged: async () => {
								await deps.refreshWorktreeInfo();
							},
						},
						() => deps.getLang(),
					),
					makeCanvasTool({
						dataDir: deps.stateStore.dataDir,
						lang: () => deps.getLang(),
						getCwd: () => (ownerId ? deps.getConversation(ownerId)?.cwd : undefined) ?? effectiveCwd,
					}),
				]).map((t) => deps.piTools.wrapGenericTool(t, ownerId, effectiveCwd, bridgeAnchor, true)),
			});
			try {
				await botExecution?.assertWorkspace(effectiveCwd);
			} catch (error) {
				created.session.dispose();
				throw error;
			}
			bridgeAnchor.session = created.session;
			deps.appliedPluginToolNames.set(
				created.session,
				new Set(deps.getPluginTools(effectiveCwd).map((tool) => tool.name)),
			);
			installEvidenceToolHooks(created.session);
			installCompactionInstructions(created.session, {
				getEvidenceIndex: async () => {
					const file = created.session.sessionManager.getSessionFile();
					return file ? buildContextEvidenceIndex(file) : "";
				},
				takeProvidedSummary: () => deps.providedCompactionSummaries.get(created.session),
			});
			if (noSpawnTools) SPAWN_TOOLS_BARRED.add(created.session);
			installToolOverrides(
				created.session as unknown as OverrideSessionLike,
				deps.toolOverrideSpecs(ownerId, effectiveCwd, terminals, bridgeAnchor),
				{
					onComposed: (name) => {
						if (name === "bash") {
							deps.emit({
								type: "notice",
								level: "info",
								text: "已接入第三方扩展注册的 bash 工具（扩展审查/沙箱已生效，内置终端接管已让位）。",
								textEn:
									"Third-party extension bash tool is active (extension review/sandbox enabled; built-in terminal takeover yielded).",
							});
						}
					},
				},
			);
			if (sandboxIdentity) {
				sandboxRuntimeGate.seal(
					created.session,
					(created.session as unknown as { _customTools: ToolDefinition[] })._customTools.filter(
						(tool) => !deps.appliedPluginToolNames.get(created.session)?.has(tool.name),
					),
				);
			}
			deps.applyToolGating(created.session, targetPreset);
			return { ...created, services, diagnostics: services.diagnostics };
		} finally {
			releaseMcp?.();
		}
	};
}
