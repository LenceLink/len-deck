/**
 * Universal 设置与扩展资源协作者（从 universal-session.ts 拆出）。
 *
 * 负责设置态推送、预设导入导出/分享、子代理模板、技能/市场与引擎规则；
 * 复用现有 preset-share / engine-skill-config / engine-rules-config / subagent-templates / market-service，
 * 不重复实现构建与校验逻辑。
 */
import { defaultHiddenEngines } from "../../shared/hidden-engines.js";
import {
	normalizeAgySteerDelaySec,
	normalizeUiLayout,
	settingsPresetToUi,
	type ClientStateStore,
} from "../client-state.js";
import { normalizeBotDraftSettings } from "../bot-draft-settings.js";
import { WORKSPACE_UPLOAD_DEFAULT_MB } from "../payload-limits.js";
import { normalizeQuickAskSettings } from "../quick-ask-settings.js";
import { listAllEnginesMcpServers } from "../domains/engine-mcp-config.js";
import {
	buildUniversalUiSkills,
	getAgySkillsDir,
	installEngineSkill,
	readLocalSkillInstruction,
	uninstallEngineSkill,
} from "../domains/engine-skill-config.js";
import { executeEngineRulesMutation, listEngineRules, readEngineRule } from "../domains/engine-rules-config.js";
import type { ServerLang } from "../i18n.js";
import { fetchRemoteMcpMarket, fetchRemoteSkillMarket, fetchRemoteSkillContent } from "../market-service.js";
import type { MarkerService } from "../marker-service.js";
import { getDisabledProviderIds } from "../model-resolver.js";
import { getAppVersion } from "../pkg-info.js";
import {
	exportPresetVia,
	importPresetFromUrlVia,
	importPresetVia,
	pushPresetCatalogVia,
	sharePresetVia,
	type PresetSharePort,
} from "../preset-share.js";
import type { SettingsPluginPort } from "../contracts/session-slices.js";
import type { ClientMessage, EngineRuleScope, ServerMessage, SkillEngineId, UiSettingsState } from "../protocol.js";
import { resolveEngineRuleEngineId } from "./agy/agy-session-adapter.js";
import type { DiscoveredSkill } from "../skill-discovery.js";
import { discoverDiskSkills } from "../skill-discovery.js";
import { DEFAULT_TEMPLATES, type SubagentTemplatesStore } from "../subagent-templates.js";
import type { UniversalModelInfo } from "./universal-model-stats.js";

/** 设置与资源协作者所需的最小宿主视图（可变字段均为实时 getter/活引用） */
export interface UniversalSettingsOpsHost {
	readonly clientId: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly dataDir: string;
	readonly engine: string;
	readonly driver: { id: string };
	readonly stateStore?: ClientStateStore;
	readonly markerSvc: Pick<MarkerService, "current" | "listForUi">;
	readonly subagentTemplates: SubagentTemplatesStore;
	readonly skillsCache: DiscoveredSkill[];
	readonly skillsCacheLoaded: boolean;
	readonly modelsMap: Map<string, UniversalModelInfo>;
	readonly disposed: boolean;
	getLang(): string;
	send(msg: ServerMessage): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	collectUniversalSkills(): Promise<DiscoveredSkill[]>;
	reloadSessionResources(): Promise<void>;
	readonly settings: Pick<SettingsPluginPort, "applyPreset">;
	pushSettings(): void;
}

/**
 * 从当前会话已加载的 modelsMap 提取去重后的 { provider, id, label } 列表，供随手问与思考翻译模型兜底展示
 */
function getKnownSubagentModels(
	host: Pick<UniversalSettingsOpsHost, "agentDir" | "modelsMap">,
): Array<{ provider: string; id: string; label: string }> {
	const disabled = getDisabledProviderIds(host.agentDir);
	const seen = new Map<string, { provider: string; id: string; label: string }>();
	for (const entry of host.modelsMap.values()) {
		if (!entry?.id || !entry?.provider || disabled.has(entry.provider)) continue;
		const key = `${entry.provider}/${entry.id}`;
		if (!seen.has(key)) {
			seen.set(key, {
				provider: entry.provider,
				id: entry.id,
				label: entry.name || entry.id,
			});
		}
	}
	return [...seen.values()];
}

/** 组装并推送完整设置态（技能缓存、标记、子代理模板、MCP 与预设） */
export function pushSettings(host: UniversalSettingsOpsHost): void {
	const s = host.stateStore?.getSettings(host.clientId);
	const piDiskSkills = host.skillsCacheLoaded
		? host.skillsCache.filter((sk) => !sk.filePath?.includes("/.gemini/"))
		: discoverDiskSkills({ cwd: host.cwd, agentDir: host.agentDir });
	if (!host.skillsCacheLoaded) {
		void host.collectUniversalSkills().then(() => {
			if (!host.disposed) host.pushSettings();
		});
	}
	const settings: UiSettingsState = {
		...normalizeQuickAskSettings(s ?? {}),
		...normalizeBotDraftSettings(s ?? {}),
		steeringMode: s?.steeringMode ?? "all",
		followUpMode: s?.followUpMode ?? "all",
		promptMode: s?.promptMode ?? "append",
		customSystemPrompt: s?.customSystemPrompt ?? "",
		disabledSkills: s?.disabledSkills ?? [],
		disabledExtensions: s?.disabledExtensions ?? [],
		disabledAgentTools: [],
		toolOnDemandTools: [],
		disabledPluginTools: [],
		nativeCliInheritModel: { ...s?.nativeCliInheritModel },
		terminalToolsEnabled: s?.terminalToolsEnabled ?? true,
		terminalBash: s?.terminalBash ?? true,
		terminalBashIdleMs: s?.terminalBashIdleMs ?? 3000,
		terminalBashMaxForegroundMs: s?.terminalBashMaxForegroundMs ?? 15000,
		toolWatchdogTimeoutMs: s?.toolWatchdogTimeoutMs ?? 1200000,
		readDirEnabled: true,
		bgAutoCleanupMin: s?.bgAutoCleanupMin ?? 0,
		engineIdleTimeoutMin: s?.engineIdleTimeoutMin ?? 120,
		engineKeepCount: s?.engineKeepCount ?? 0,
		agyMagpieDualRoute: s?.agyMagpieDualRoute === true,
		agyMagpieGatewayUrl: s?.agyMagpieGatewayUrl ?? "http://127.0.0.1:3425",
		toolLazyLoading: false,
		codemodeMode: "on",
		codemodeInlineBudget: 3000,
		retryMaxAttempts: 0,
		softCapTokens: 0,
		softCapByModel: {},
		autoCompactionInstructions: "",
		questionnaireEnabled: false,
		toolApprovalEnabled: true,
		approvalPolicy: { allowAll: false, categories: [] },
		approvalRules: [],
		goalModeEnabled: false,
		parallelReminderEnabled: false,
		autoResumeOnRestart: s?.autoResumeOnRestart ?? true,
		thinkingWrap: s?.thinkingWrap ?? false,
		toolAutoCollapse: s?.toolAutoCollapse ?? true,
		toolsWrap: s?.toolsWrap ?? false,
		mergeWorkCluster: s?.mergeWorkCluster ?? true,
		billionContextEnabled: Boolean(s?.billionContextEnabled),
		agyNativeRollback: true,
		agySteerOnSend: s?.agySteerOnSend ?? true,
		agySteerDelaySec: normalizeAgySteerDelaySec(s?.agySteerDelaySec),
		toolImagesEnabled: s?.toolImagesEnabled ?? true,
		keepRecentMessages: s?.keepRecentMessages ?? 0,
		showForkedParentSessions: true,
		retainFinishedConversations: false,
		archivedSessions: Array.isArray(s?.archivedSessions) ? [...s.archivedSessions] : [],
		hiddenEngines: Array.isArray(s?.hiddenEngines) ? [...s.hiddenEngines] : defaultHiddenEngines(),
		defaultEngine: s?.defaultEngine,
		openRecentSessionOnProjectSwitch: true,
		skillsFullText: [],
		skillsCatalogMaxDesc: 250,
		skillsCatalogShowLocation: false,
		skillsCatalogBudget: 20000,
		skillsMaxFileBytes: 8192,
		skillsFullTextMaxBytes: 32768,
		chatUploadMaxMb: s?.chatUploadMaxMb ?? 20,
		workspaceUploadMaxMb: s?.workspaceUploadMaxMb ?? WORKSPACE_UPLOAD_DEFAULT_MB,
		folderUploadMaxMb: s?.folderUploadMaxMb ?? 32,
		visionBridgeEnabled: false,
		visionBridgeModel: null,
		visionBridgePromptMode: "append",
		visionBridgePrompt: "",
		scmCommitMsgPromptMode: "append",
		scmCommitMsgPrompt: "",
		planModePromptMode: "append",
		planModePrompt: "",
		planModeDefaultPrompt: "",
		reviewPrompt: "",
		reviewDisabledSkills: [],
		disabledPlugins: s?.disabledPlugins ?? [],
		uiLayout: normalizeUiLayout(s?.uiLayout),
		promptTemplate: s?.promptTemplate ?? "",
		promptOverrides: s?.promptOverrides ?? {},
		promptDisabled: [...(s?.promptDisabled ?? [])],
		toolPromptOverrides: {},
		effectiveSystemPrompt: "",
		promptSourceDefaults: {},
		toolsSchema: "",
		visionBridgeDefaultPrompt: "",
		scmCommitMsgDefaultPrompt: "",
		visionModels: [],
		skills: buildUniversalUiSkills({
			piSkills: piDiskSkills,
			disabledSkills: s?.disabledSkills,
			cwd: host.cwd,
		}),
		agySkillsPath: getAgySkillsDir(),
		reviewSkills: [],
		extensions: [],
		presets: (host.stateStore?.getPresets(host.clientId) ?? []).map(settingsPresetToUi),
		disabledMarkers: [...host.markerSvc.current.disabledMarkers],
		markers: host.markerSvc.listForUi(),
		subagentTemplates: host.subagentTemplates.list(),
		subagentDefaultTemplates: DEFAULT_TEMPLATES.map((t) => t.name),
		subagentDefaultModel: null,
		subagentModels: getKnownSubagentModels(host),
		quickPhrases: s?.quickPhrases ?? [],
		quickPhrasesEnabled: s?.quickPhrasesEnabled ?? true,
		minimalNewChat: s?.minimalNewChat ?? false,
		preserveDraftAcrossConversations: s?.preserveDraftAcrossConversations ?? true,
		quickPhrasesSeeded: host.stateStore?.getQuickPhrasesSeeded() ?? true,
		...(() => {
			const mcp = listAllEnginesMcpServers({
				agentDir: host.agentDir,
				cwd: host.cwd,
				dataDir: host.stateStore?.dataDir,
			});
			return {
				mcpServers: mcp.servers,
				mcpGlobalConfigPath: mcp.globalPath,
				mcpProjectConfigPath: mcp.projectPath,
				agyMcpConfigPath: mcp.agyConfigPath,
			};
		})(),
	};
	host.send({ type: "settings_state", settings });
}

/** 构造预设分享端口（读取实时状态、复用宿主 applyPreset/pushSettings） */
function sharePort(host: UniversalSettingsOpsHost): PresetSharePort {
	return {
		lang: () => host.getLang() as ServerLang,
		appVersion: () => getAppVersion(),
		presets: () => host.stateStore?.getPresets(host.clientId) ?? [],
		currentSettings: () => (host.stateStore?.getSettings(host.clientId) as unknown as Record<string, unknown>) ?? {},
		upsertPreset: (preset) => {
			const presets = host.stateStore?.getPresets(host.clientId) ?? [];
			const filtered = presets.filter((p) => p.name !== preset.name);
			filtered.push(preset);
			host.stateStore?.savePresets(host.clientId, filtered);
		},
		applyPreset: async (name) => host.settings.applyPreset(name),
		pushSettings: () => host.pushSettings(),
		emit: (msg) => host.send(msg),
	};
}

export async function exportPreset(
	host: UniversalSettingsOpsHost,
	msg: Extract<ClientMessage, { type: "preset_export" }>,
): Promise<void> {
	exportPresetVia(sharePort(host), msg);
}

export async function importPreset(
	host: UniversalSettingsOpsHost,
	msg: Extract<ClientMessage, { type: "preset_import" }>,
): Promise<void> {
	await importPresetVia(sharePort(host), msg);
}

export async function importPresetFromUrl(
	host: UniversalSettingsOpsHost,
	msg: Extract<ClientMessage, { type: "preset_import_url" }>,
): Promise<void> {
	await importPresetFromUrlVia(sharePort(host), msg);
}

export async function pushPresetCatalog(
	host: UniversalSettingsOpsHost,
	msg: Extract<ClientMessage, { type: "preset_catalog" }>,
): Promise<void> {
	await pushPresetCatalogVia(sharePort(host), msg);
}

export async function sharePreset(
	host: UniversalSettingsOpsHost,
	msg: Extract<ClientMessage, { type: "preset_share" }>,
): Promise<void> {
	await sharePresetVia(sharePort(host), msg);
}

/** 保存子代理模板并刷新设置 */
export async function saveSubagentTemplate(
	host: UniversalSettingsOpsHost,
	template: Parameters<SubagentTemplatesStore["upsert"]>[0],
): Promise<void> {
	const err = host.subagentTemplates.upsert(template);
	if (err) {
		host.emitNotice("error", `子代理模板保存失败：${err}`, `Failed to save subagent template: ${err}`);
		return;
	}
	host.pushSettings();
	const n = (template as { name?: string })?.name?.trim() ?? "";
	host.emitNotice("info", `子代理模板已保存：${n}`, `Subagent template saved: ${n}`);
}

/** 删除子代理模板并刷新设置 */
export async function deleteSubagentTemplate(host: UniversalSettingsOpsHost, name: string): Promise<void> {
	host.subagentTemplates.remove(name);
	host.pushSettings();
	host.emitNotice("info", `子代理模板已删除：${name}`, `Subagent template deleted: ${name}`);
}

/** 安装引擎技能并刷新资源与设置 */
export async function installSkill(
	host: UniversalSettingsOpsHost,
	name: string,
	scope: "global" | "project",
	content: string,
	engine?: SkillEngineId,
): Promise<void> {
	const cleanName = name.trim();
	const res = installEngineSkill({
		engine,
		name: cleanName,
		scope,
		content,
		cwd: host.cwd,
		agentDir: host.agentDir,
	});
	if (!res.ok) {
		host.emitNotice("error", res.error ?? "安装技能失败", res.errorEn ?? "Failed to install skill");
		return;
	}
	await host.reloadSessionResources();
	host.pushSettings();
	host.emitNotice(
		"info",
		`技能「${cleanName}」已成功安装至${scope === "global" ? "全局" : "当前项目"}`,
		`Skill "${cleanName}" installed successfully to ${scope === "global" ? "global" : "project"}`,
	);
}

/** 卸载引擎技能并刷新资源与设置 */
export async function uninstallSkill(
	host: UniversalSettingsOpsHost,
	name: string,
	scope: "global" | "project",
	engine?: SkillEngineId,
): Promise<void> {
	const cleanName = name.trim();
	const res = uninstallEngineSkill({
		engine,
		name: cleanName,
		scope,
		cwd: host.cwd,
		agentDir: host.agentDir,
	});
	if (!res.ok) {
		host.emitNotice(
			res.error?.includes("未找到") ? "warning" : "error",
			res.error ?? "卸载技能失败",
			res.errorEn ?? "Failed to uninstall skill",
		);
		return;
	}
	await host.reloadSessionResources();
	host.pushSettings();
	host.emitNotice(
		"info",
		`技能「${cleanName}」已从${scope === "global" ? "全局" : "当前项目"}卸载`,
		`Skill "${cleanName}" uninstalled from ${scope === "global" ? "global" : "project"}`,
	);
}

/** 拉取远端 MCP 市场列表并推送 */
export async function fetchMcpMarket(
	host: UniversalSettingsOpsHost,
	source?: string,
	query?: string,
	page?: number,
	refresh?: boolean,
): Promise<void> {
	const res = await fetchRemoteMcpMarket({
		source,
		query,
		page,
		refresh,
		dataDir: host.dataDir,
	});
	host.send({
		type: "mcp_market_result",
		ok: res.ok,
		servers: res.servers,
		source: res.source,
		total: res.total,
		error: res.error,
	});
}

/** 拉取远端技能市场列表并推送 */
export async function fetchSkillMarket(
	host: UniversalSettingsOpsHost,
	repo?: string,
	refresh?: boolean,
): Promise<void> {
	const res = await fetchRemoteSkillMarket({
		repo,
		refresh,
		dataDir: host.dataDir,
	});
	host.send({
		type: "skill_market_result",
		ok: res.ok,
		skills: res.skills,
		repo: res.repo,
		error: res.error,
	});
}

/** 读取本地或远端技能正文并推送 */
export async function fetchSkillContent(
	host: UniversalSettingsOpsHost,
	repo: string,
	skillId: string,
	engine?: SkillEngineId,
): Promise<void> {
	if (repo === "local" || !repo) {
		const local = readLocalSkillInstruction({
			cwd: host.cwd,
			agentDir: host.agentDir,
			skillId,
			engine,
		});
		if (local.found) {
			host.send({
				type: "skill_content_result",
				ok: true,
				skillId,
				content: local.content,
			});
			return;
		}
	}
	const res = await fetchRemoteSkillContent({
		repo,
		skillId,
		dataDir: host.dataDir,
	});
	host.send({
		type: "skill_content_result",
		ok: res.ok,
		skillId: res.skillId,
		content: res.content,
		error: res.error,
	});
}

/** 列出当前引擎规则清单 */
export async function listEngineRulesForHost(host: UniversalSettingsOpsHost): Promise<void> {
	host.send({
		type: "engine_rules_result",
		state: listEngineRules({
			engine: resolveEngineRuleEngineId(host.driver.id),
			cwd: host.cwd,
			agentDir: host.agentDir,
		}),
	});
}

/** 读取单条引擎规则内容 */
export async function readEngineRuleForHost(
	host: UniversalSettingsOpsHost,
	scope: EngineRuleScope,
	name?: string,
): Promise<void> {
	host.send({
		type: "engine_rule_content_result",
		...readEngineRule({
			engine: resolveEngineRuleEngineId(host.driver.id),
			cwd: host.cwd,
			agentDir: host.agentDir,
			scope,
			name,
		}),
	});
}

/** 保存引擎规则并推送结果 */
export async function saveEngineRuleForHost(
	host: UniversalSettingsOpsHost,
	scope: EngineRuleScope,
	content: string,
	name?: string,
	prevName?: string,
): Promise<void> {
	executeEngineRulesMutation({
		action: "save",
		engine: resolveEngineRuleEngineId(host.driver.id),
		cwd: host.cwd,
		agentDir: host.agentDir,
		scope,
		name,
		content,
		prevName,
		send: (m) => host.send(m),
	});
}

/** 删除引擎规则并推送结果 */
export async function deleteEngineRuleForHost(
	host: UniversalSettingsOpsHost,
	scope: "global" | "project",
	name: string,
): Promise<void> {
	executeEngineRulesMutation({
		action: "delete",
		engine: resolveEngineRuleEngineId(host.driver.id),
		cwd: host.cwd,
		agentDir: host.agentDir,
		scope,
		name,
		send: (m) => host.send(m),
	});
}
