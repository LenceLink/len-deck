/**
 * Antigravity (agy) 原生驱动配置与模型目录子模块：
 * - 自定义 Agent（quick-ask / agentPath）解析与 customAgentSpec / cascadeConfig 构造；
 * - 模型别名表、展示 ID 反查、能力元信息与 Magpie 网关模型合并缓存管理；
 * - 本模块只单向依赖模型/连接底层模块，绝不反向 import `agy-native.ts`。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLogger } from "../../logger.js";
import { fetchAgyMagpieModels, getAgyMagpieDualRoute } from "../../domains/agy-magpie-route.js";
import {
	dotSlugifyAgyModelLabel,
	isAgyModelEnumId,
	slugifyAgyModelLabel,
	type AgyConnectClient,
	type AgyCustomAgentSpec,
	type AgyMcpServerSpec,
	type AgyModelConfigData,
	type AgyModelOrAlias,
} from "../agy-connect-client.js";
import { collectEnabledMcpServers, withInternalMcpServer } from "../engine-mcp.js";
import type { DriverModelInfo, InternalMcpEndpoint } from "../driver-base.js";
import { AGY_DEFAULT_MODELS, mergeAgyModels, namespacedAgyModelId, stripAgyEnginePrefix } from "./agy.js";
import type { AgyAttachmentModelCaps } from "./agy-native-media.js";
import {
	buildCascadeConfig as buildNativeCascadeConfig,
	canonicalAgyModelAliasKey,
	lookupAgyModelAlias,
	readRecord,
	resolveExplicitThinkingVariant as matchExplicitThinkingVariant,
	resolveModelOrAliasId,
} from "./agy-native-models.js";
import {
	AGY_QUICK_ASK_AGENT_NAME,
	buildAgyQuickAskPromptParts,
	ensureAgyQuickAskDir,
} from "../agy-quick-ask-prompt.js";

const agyNativeLog = createLogger("agy-native");

export const DEFAULT_MODEL_ID = "default";
export const DEFAULT_MODEL_LABEL = AGY_DEFAULT_MODELS[0]?.name ?? "Default (Antigravity CLI config)";

/** 模型能力元信息（来自 GetCascadeModelConfigData，缺失字段保持 undefined 不伪造） */
export interface AgyModelCapabilityInfo {
	supportsImages?: boolean;
	supportedMimeTypes?: Record<string, boolean>;
	contextWindow?: number;
	label?: string;
}

/** 原生 agy CLI 默认下发的 builtinAgent 规格（对齐原生 CLI 提示词与工具集，保持前缀缓存一致） */
export const CLI_BUILTIN_AGENT_SPEC: NonNullable<AgyCustomAgentSpec["builtinAgent"]> = {
	defaultAgent: { surface: "AGENT_SURFACE_CLI" },
};

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** 解析极简模式或显式配置对应的 agent.md 路径及其所在工作区目录 */
export function resolveAgentSource(options: {
	cwd: string;
	agentPath?: string;
	quickAskMode?: boolean;
	quickAskFallbackDir?: string;
}): { agentPath: string; workspaceDir?: string } | undefined {
	if (options.agentPath) {
		const explicitPath = options.agentPath;
		const match = /^(.*)[\\/]\.agents[\\/]agents[\\/][^\\/]+[\\/]agent\.md$/i.exec(explicitPath);
		return { agentPath: explicitPath, workspaceDir: match?.[1] || undefined };
	}
	if (!options.quickAskMode) return undefined;
	const localAgentMd = join(options.cwd, ".agents", "agents", "quick-ask", "agent.md");
	if (existsSync(localAgentMd)) return { agentPath: localAgentMd, workspaceDir: options.cwd };
	if (options.quickAskFallbackDir) {
		const fallbackAgentMd = join(options.quickAskFallbackDir, ".agents", "agents", "quick-ask", "agent.md");
		if (existsSync(fallbackAgentMd)) return { agentPath: fallbackAgentMd, workspaceDir: options.quickAskFallbackDir };
	}
	const fallbackDir = ensureAgyQuickAskDir();
	return { agentPath: join(fallbackDir, ".agents", "agents", "quick-ask", "agent.md"), workspaceDir: fallbackDir };
}

/** 通过 GetAgentScripts 将 agent.md 解析为服务端可直接激活的 agentConfig： StartCascadeRequest.agentPath 仅写入 customizationConfig.agentPath，必须把解析后的 agentConfig 写入 customAgentSpec.agentConfig 才会加载工具白名单与 excludeDefaultComponents。 */
export async function resolveCustomAgentConfig(params: {
	cwd: string;
	quickAskMode?: boolean;
	agentSource: { agentPath: string; workspaceDir?: string } | undefined;
	baseCustomAgentSpec: AgyCustomAgentSpec | undefined;
	client: AgyConnectClient;
}): Promise<Record<string, unknown> | undefined> {
	const { cwd, quickAskMode, agentSource, baseCustomAgentSpec, client } = params;
	if (!agentSource) return undefined;
	if (baseCustomAgentSpec?.agentConfig && typeof baseCustomAgentSpec.agentConfig === "object") return undefined;
	if (typeof client.getAgentScripts !== "function") return undefined;

	const discoveryUris = new Set<string>([pathToFileURL(cwd).href]);
	if (agentSource.workspaceDir) {
		try {
			discoveryUris.add(pathToFileURL(agentSource.workspaceDir).href);
		} catch {}
	}
	let targetAgentUri = "";
	try {
		targetAgentUri = agentSource.agentPath.startsWith("file://")
			? agentSource.agentPath
			: pathToFileURL(agentSource.agentPath).href;
	} catch {
		targetAgentUri = agentSource.agentPath;
	}
	const normalizeUri = (raw: string | undefined): string => (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
	const targetNorm = normalizeUri(targetAgentUri);
	try {
		const resp = await client.getAgentScripts(Array.from(discoveryUris));
		for (const item of resp.agentCustomizations ?? []) {
			const itemPath = normalizeUri(item?.path);
			const cfg = item?.agent?.config?.agentConfig;
			if (itemPath && itemPath === targetNorm && cfg && typeof cfg === "object") return cfg;
		}
		for (const script of resp.agentScripts ?? []) {
			const cfg = script?.config?.agentConfig;
			if (!cfg || typeof cfg !== "object") continue;
			const discovery = readRecord(cfg.customizationDiscovery);
			const scriptAgentPath = typeof discovery?.agentPath === "string" ? normalizeUri(discovery.agentPath) : "";
			if (scriptAgentPath && scriptAgentPath === targetNorm) return cfg;
		}
		if (quickAskMode) {
			for (const script of resp.agentScripts ?? []) {
				const cfg = script?.config?.agentConfig;
				if (script?.name === AGY_QUICK_ASK_AGENT_NAME && cfg && typeof cfg === "object") return cfg;
			}
		}
	} catch (err) {
		console.warn(
			`[agy-native] GetAgentScripts 解析自定义 Agent 失败（agentPath=${agentSource.agentPath}），回退默认配置: ${messageOf(err)}`,
		);
		agyNativeLog.warn("agy_native.agent_scripts.failed", { agentPath: agentSource.agentPath, error: messageOf(err) });
	}
	return undefined;
}

/** 判断当前会话是否应挂载 CLI 内置 Agent 标识（排除 quick-ask / 自定义 agentPath 或已指定互斥 config oneof） */
export function shouldUseCliBuiltinAgent(
	options: { quickAskMode?: boolean; agentPath?: string },
	spec?: AgyCustomAgentSpec,
): boolean {
	if (options.quickAskMode || options.agentPath) return false;
	const rec = spec as Record<string, unknown> | undefined;
	if (rec?.agentConfig || rec?.customAgent || rec?.codingAgent) return false;
	return true;
}

/** 构造发往 SendUserCascadeMessage 顶层的 customAgentSpec（仅透传 builtinAgent） */
export function buildSendCustomAgentSpec(
	options: { quickAskMode?: boolean; agentPath?: string },
	spec?: AgyCustomAgentSpec,
): AgyCustomAgentSpec | undefined {
	if (spec?.builtinAgent) return { builtinAgent: spec.builtinAgent };
	if (shouldUseCliBuiltinAgent(options, spec)) return { builtinAgent: CLI_BUILTIN_AGENT_SPEC };
	return undefined;
}

/** 构造发往 StartCascade / SendUserCascadeMessage 的 customAgentSpec（无任何内容时返回 undefined） */
export function buildCustomAgentSpec(params: {
	cwd: string;
	agentDir?: string;
	dataDir?: string;
	quickAskMode?: boolean;
	customAgentSpec?: Record<string, unknown>;
	internalMcp: InternalMcpEndpoint | null;
	systemPromptAppendix: string;
}): AgyCustomAgentSpec | undefined {
	const base: Record<string, unknown> = params.customAgentSpec ? { ...params.customAgentSpec } : {};
	const enabledServers = withInternalMcpServer(
		collectEnabledMcpServers({ cwd: params.cwd, agentDir: params.agentDir, dataDir: params.dataDir }),
		params.internalMcp,
	);
	const mcpServers: AgyMcpServerSpec[] = [];
	for (const [name, raw] of Object.entries(enabledServers)) {
		if (!raw) continue;
		const spec: AgyMcpServerSpec = { serverName: name };
		const rawRec = raw as unknown as Record<string, unknown>;
		if (raw.url) {
			spec.serverUrl = raw.url;
			if (raw.headers && Object.keys(raw.headers).length > 0) spec.headers = raw.headers;
		} else if (raw.command) {
			spec.command = raw.command;
			if (raw.args && raw.args.length > 0) spec.args = raw.args;
			if (raw.env && Object.keys(raw.env).length > 0) spec.env = raw.env;
			if (raw.cwd) spec.cwd = raw.cwd;
		}
		if (raw.enabled === false) spec.disabled = true;
		if (Array.isArray(rawRec.enabledTools) && rawRec.enabledTools.length > 0) {
			spec.enabledTools = rawRec.enabledTools.filter((t): t is string => typeof t === "string");
		}
		if (Array.isArray(rawRec.disabledTools) && rawRec.disabledTools.length > 0) {
			spec.disabledTools = rawRec.disabledTools.filter((t): t is string => typeof t === "string");
		}
		mcpServers.push(spec);
	}
	const existingMcp = Array.isArray(base.mcpServers) ? (base.mcpServers as AgyMcpServerSpec[]) : [];
	const mergedMcp = [
		...existingMcp.filter((item) => !mcpServers.some((next) => next.serverName === item?.serverName)),
		...mcpServers,
	];
	if (mergedMcp.length > 0) base.mcpServers = mergedMcp;

	const appendix = params.systemPromptAppendix.trim();
	const quickParts = params.quickAskMode ? buildAgyQuickAskPromptParts(params.cwd) : [];
	const content = [...quickParts, appendix].filter(Boolean).join("\n\n");
	if (content) {
		const existingPrompt = readRecord(base.promptSectionCustomization);
		const existingAppend = Array.isArray(existingPrompt?.appendPromptSections)
			? (existingPrompt?.appendPromptSections as unknown[])
			: [];
		base.promptSectionCustomization = {
			...(existingPrompt ?? {}),
			appendPromptSections: [...existingAppend, { title: "LenDeck Custom Instructions", content }],
		};
	}
	if (Object.keys(base).length === 0) return undefined;
	return base as AgyCustomAgentSpec;
}

/** 构建单会话 cascadeConfig：严格尊重用户所选模型，将提示词与 MCP 映射到 plannerConfig */
export function buildCascadeConfig(params: {
	requestedModel: AgyModelOrAlias | null;
	thinkingLevel: string;
	permissionMode: string;
	registry: AgyNativeModelRegistry;
	customAgentSpec?: AgyCustomAgentSpec;
}): Record<string, unknown> {
	const config = buildNativeCascadeConfig({
		requestedModel: params.requestedModel,
		thinkingLevel: params.thinkingLevel,
		permissionMode: params.permissionMode,
		variantContext: params.registry.thinkingVariantContext(),
	});
	const hasPromptCustom = Boolean(params.customAgentSpec?.promptSectionCustomization);
	const hasMcpServers = Boolean(params.customAgentSpec?.mcpServers && params.customAgentSpec.mcpServers.length > 0);
	if (hasPromptCustom || hasMcpServers) {
		const plannerConfig: Record<string, unknown> =
			config.plannerConfig && typeof config.plannerConfig === "object"
				? { ...(config.plannerConfig as Record<string, unknown>) }
				: {};
		if (hasPromptCustom && params.customAgentSpec?.promptSectionCustomization) {
			plannerConfig.promptSectionCustomizationConfig = params.customAgentSpec.promptSectionCustomization;
		}
		if (hasMcpServers && params.customAgentSpec?.mcpServers) {
			const existingCustomization =
				plannerConfig.customizationConfig && typeof plannerConfig.customizationConfig === "object"
					? (plannerConfig.customizationConfig as Record<string, unknown>)
					: {};
			plannerConfig.customizationConfig = {
				...existingCustomization,
				mcpServers: params.customAgentSpec.mcpServers,
			};
		}
		config.plannerConfig = plannerConfig;
	}
	return config;
}

/** 模型目录缓存管理器宿主接口 */
export interface AgyNativeModelRegistryHost {
	readonly client: AgyConnectClient;
	readonly engineId: string;
	getCurrentModelId(): string;
	getActiveSessionId(): string | null;
	setConnected(connected: boolean): void;
}

/** 模型目录与能力缓存管理器： 维护别名解析表、展示 ID 反查表、能力元信息与最近一次配置快照，提供模型列表与回合模型解析。 */
export class AgyNativeModelRegistry {
	readonly modelAliasMap = new Map<string, AgyModelOrAlias>();
	readonly modelDisplayIdMap = new Map<string, string>();
	readonly modelCapsByRawId = new Map<string, AgyModelCapabilityInfo>();
	cachedModelConfigs: Array<{ label: string; modelOrAlias: AgyModelOrAlias }> = [];
	selectedModelOrAlias: AgyModelOrAlias | null = null;
	defaultModelOrAlias: AgyModelOrAlias | null = null;

	constructor(private readonly host: AgyNativeModelRegistryHost) {}

	/** 清空全部模型缓存与选中状态（dispose 时调用） */
	reset(): void {
		this.modelAliasMap.clear();
		this.modelDisplayIdMap.clear();
		this.modelCapsByRawId.clear();
		this.cachedModelConfigs = [];
		this.selectedModelOrAlias = null;
		this.defaultModelOrAlias = null;
	}

	thinkingVariantContext() {
		return {
			cachedModelConfigs: this.cachedModelConfigs,
			resolveDisplayModelId: (model: AgyModelOrAlias | null | undefined) => this.resolveDisplayModelId(model ?? null),
		};
	}

	resolveExplicitThinkingVariant(target: string | AgyModelOrAlias | null | undefined): string | undefined {
		return matchExplicitThinkingVariant(target, this.thinkingVariantContext());
	}

	hasExplicitThinkingVariant(base: AgyModelOrAlias | null): boolean {
		return Boolean(this.resolveExplicitThinkingVariant(base));
	}

	appendMagpieModels(
		baseModels: DriverModelInfo[],
		magpieModels: ReadonlyArray<{ id: string; name: string }>,
	): DriverModelInfo[] {
		if (!magpieModels.length) return baseModels;
		const seen = new Set(baseModels.map((m) => m.id));
		const merged = [...baseModels];
		for (const item of magpieModels) {
			const id = namespacedAgyModelId(this.host.engineId, item.id);
			if (!id || seen.has(id)) continue;
			seen.add(id);
			merged.push({ id, name: item.name || item.id, discoverySource: "discovered" });
		}
		return merged;
	}

	/** 拉取并缓存模型目录（合并 Magpie 网关模型，失败回退内置清单） */
	async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		const magpiePromise = getAgyMagpieDualRoute() ? fetchAgyMagpieModels().catch(() => []) : Promise.resolve([]);
		try {
			const data = await this.host.client.getModelConfigData({ forceRefresh, autoStart: false });
			const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
			if (configs.length > 0) {
				this.host.setConnected(true);
				this.cacheModelConfigs(data, configs);
				const models: DriverModelInfo[] = [
					{ id: DEFAULT_MODEL_ID, name: DEFAULT_MODEL_LABEL, discoverySource: "discovered" },
				];
				const seen = new Set<string>([DEFAULT_MODEL_ID]);
				for (const cfg of configs) {
					const rawId = resolveModelOrAliasId(cfg?.modelOrAlias);
					if (!rawId) continue;
					const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : rawId;
					const slug = isAgyModelEnumId(rawId) ? slugifyAgyModelLabel(label) : "";
					const preferredRawId = slug && !seen.has(namespacedAgyModelId(this.host.engineId, slug)) ? slug : rawId;
					const id = namespacedAgyModelId(this.host.engineId, preferredRawId);
					if (seen.has(id)) continue;
					seen.add(id);
					models.push({
						id,
						name: label,
						...(typeof cfg.supportsImages === "boolean" ? { vision: cfg.supportsImages } : {}),
						discoverySource: "discovered",
					});
				}
				return this.appendMagpieModels(models, await magpiePromise);
			}
		} catch {
			this.host.setConnected(false);
		}
		return this.appendMagpieModels(this.buildFallbackModels(), await magpiePromise);
	}

	cacheModelConfigs(data: AgyModelConfigData, configs: NonNullable<AgyModelConfigData["clientModelConfigs"]>): void {
		const engineId = this.host.engineId;
		this.modelAliasMap.clear();
		this.modelDisplayIdMap.clear();
		this.modelCapsByRawId.clear();
		this.cachedModelConfigs = [];
		this.defaultModelOrAlias = data.defaultOverrideModelConfig?.modelOrAlias
			? { ...data.defaultOverrideModelConfig.modelOrAlias }
			: null;
		if (this.defaultModelOrAlias) this.modelAliasMap.set(DEFAULT_MODEL_ID, { ...this.defaultModelOrAlias });
		const usedDisplaySlugs = new Set<string>();
		const canonicalAliasCandidates = new Map<string, AgyModelOrAlias | null>();
		for (const cfg of configs) {
			const modelOrAlias = cfg?.modelOrAlias;
			const rawId = resolveModelOrAliasId(modelOrAlias);
			if (!modelOrAlias || !rawId) continue;
			const entry: AgyModelOrAlias = { ...modelOrAlias };
			const label = typeof cfg.label === "string" ? cfg.label.trim() : "";
			const slug = label ? slugifyAgyModelLabel(label) : "";
			const dotSlug = label ? dotSlugifyAgyModelLabel(label) : "";
			const canonicalKey = slug ? canonicalAgyModelAliasKey(slug) : null;
			if (canonicalKey && canonicalKey !== slug) {
				const prev = canonicalAliasCandidates.get(canonicalKey);
				if (prev === undefined) canonicalAliasCandidates.set(canonicalKey, entry);
				else if (prev !== null && resolveModelOrAliasId(prev) !== rawId)
					canonicalAliasCandidates.set(canonicalKey, null);
			}
			this.modelCapsByRawId.set(rawId, {
				...(typeof cfg.supportsImages === "boolean" ? { supportsImages: cfg.supportsImages } : {}),
				...(cfg.supportedMimeTypes ? { supportedMimeTypes: cfg.supportedMimeTypes } : {}),
				...(typeof cfg.contextWindow === "number" && cfg.contextWindow > 0 ? { contextWindow: cfg.contextWindow } : {}),
				...(label ? { label } : {}),
			});
			this.cachedModelConfigs.push({ label, modelOrAlias: { ...modelOrAlias } });
			if (isAgyModelEnumId(rawId) && slug && !usedDisplaySlugs.has(slug)) {
				usedDisplaySlugs.add(slug);
				this.modelDisplayIdMap.set(rawId, slug);
			} else {
				this.modelDisplayIdMap.set(rawId, rawId);
			}
			const keys = [
				rawId,
				namespacedAgyModelId(engineId, rawId),
				stripAgyEnginePrefix(rawId),
				label,
				slug,
				slug ? namespacedAgyModelId(engineId, slug) : "",
				slug ? `${engineId}/${slug}` : "",
				dotSlug,
				dotSlug ? namespacedAgyModelId(engineId, dotSlug) : "",
				dotSlug ? `${engineId}/${dotSlug}` : "",
			];
			for (const key of keys) {
				if (key && !this.modelAliasMap.has(key)) this.modelAliasMap.set(key, entry);
			}
		}
		for (const [aliasKey, entry] of canonicalAliasCandidates) {
			if (!entry) continue;
			for (const key of [aliasKey, namespacedAgyModelId(engineId, aliasKey), `${engineId}/${aliasKey}`]) {
				if (key && !this.modelAliasMap.has(key)) this.modelAliasMap.set(key, entry);
			}
		}
	}

	resolveDisplayModelId(usedModel: AgyModelOrAlias | null): string {
		const engineId = this.host.engineId;
		const format = (id: string): string => (id ? namespacedAgyModelId(engineId, id) : DEFAULT_MODEL_ID);
		const usedRawId = resolveModelOrAliasId(usedModel ?? undefined);
		if (usedRawId) {
			const mapped = this.modelDisplayIdMap.get(usedRawId);
			if (mapped) return format(mapped);
			const fromClient = this.host.client.resolveModelDisplayId?.(usedRawId);
			if (fromClient && fromClient !== usedRawId) return format(fromClient);
		}
		const cur = (this.host.getCurrentModelId() ?? "").trim();
		const bare = stripAgyEnginePrefix(cur);
		if (bare && bare !== DEFAULT_MODEL_ID && !isAgyModelEnumId(bare)) return format(bare);
		return format(usedRawId || bare || DEFAULT_MODEL_ID);
	}

	buildFallbackModels(): DriverModelInfo[] {
		return mergeAgyModels([], []).map((model) => ({
			id: namespacedAgyModelId(this.host.engineId, model.id),
			name: model.name,
			discoverySource: "builtin" as const,
		}));
	}

	async resolveActiveModelCapabilities(): Promise<AgyAttachmentModelCaps> {
		const findCaps = (): { rawId: string; cap?: AgyModelCapabilityInfo } => {
			let rawId = resolveModelOrAliasId(this.selectedModelOrAlias ?? undefined);
			if (!rawId) {
				const raw = (this.host.getCurrentModelId() ?? "").trim();
				const bare = stripAgyEnginePrefix(raw);
				const mapped =
					bare && bare !== DEFAULT_MODEL_ID ? lookupAgyModelAlias(this.modelAliasMap, raw, bare) : undefined;
				rawId = resolveModelOrAliasId(mapped ?? this.defaultModelOrAlias ?? undefined);
			}
			return { rawId, cap: rawId ? this.modelCapsByRawId.get(rawId) : undefined };
		};
		let { cap } = findCaps();
		if (!cap && this.modelAliasMap.size === 0) {
			try {
				const data = await this.host.client.getModelConfigData({ autoStart: false });
				const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
				if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias) {
					this.cacheModelConfigs(data, configs);
					cap = findCaps().cap;
				}
			} catch (error) {
				agyNativeLog.warn("agy_native.model_config.fallback_failed", {
					sessionId: this.host.getActiveSessionId(),
					error: messageOf(error),
				});
			}
		}
		if (!cap) return { known: false };
		return {
			known: true,
			...(typeof cap.supportsImages === "boolean" ? { supportsImages: cap.supportsImages } : {}),
			...(cap.supportedMimeTypes ? { supportedMimeTypes: cap.supportedMimeTypes } : {}),
		};
	}

	/** 解析本轮实际请求的模型别名（未选中时回退默认模型） */
	async resolveRequestedModelForTurn(): Promise<AgyModelOrAlias | null> {
		if (this.selectedModelOrAlias) return { ...this.selectedModelOrAlias };
		if (this.modelAliasMap.size === 0) {
			try {
				const data = await this.host.client.getModelConfigData({ autoStart: true });
				const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
				if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias) this.cacheModelConfigs(data, configs);
			} catch {}
		}
		const raw = (this.host.getCurrentModelId() ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		if (bare && bare !== DEFAULT_MODEL_ID) {
			const mapped = lookupAgyModelAlias(this.modelAliasMap, raw, bare);
			if (mapped) {
				this.selectedModelOrAlias = { ...mapped };
				return { ...mapped };
			}
			if (this.modelAliasMap.size > 0) {
				agyNativeLog.warn("model_alias_fallback", {
					stage: "resolve_turn",
					requested: raw,
					bare,
					fallback: resolveModelOrAliasId(this.defaultModelOrAlias ?? undefined) || undefined,
				});
			}
		}
		if (this.defaultModelOrAlias) return { ...this.defaultModelOrAlias };
		for (const entry of this.modelAliasMap.values()) return { ...entry };
		return null;
	}

	resolveContextWindow(usageContextWindow?: number): number | undefined {
		if (typeof usageContextWindow === "number" && usageContextWindow > 0) return usageContextWindow;
		const raw = (this.host.getCurrentModelId() ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		const mapped = bare && bare !== DEFAULT_MODEL_ID ? lookupAgyModelAlias(this.modelAliasMap, raw, bare) : undefined;
		const rawId = resolveModelOrAliasId(this.selectedModelOrAlias ?? mapped ?? this.defaultModelOrAlias ?? undefined);
		if (rawId) {
			const cap = this.modelCapsByRawId.get(rawId);
			if (cap && typeof cap.contextWindow === "number" && cap.contextWindow > 0) return cap.contextWindow;
		}
		return undefined;
	}

	async resolveEphemeralModel(askedRaw: string): Promise<string | undefined> {
		const asked = stripAgyEnginePrefix(askedRaw);
		if (asked && asked !== DEFAULT_MODEL_ID) {
			if (this.modelAliasMap.size === 0) {
				try {
					const data = await this.host.client.getModelConfigData({ autoStart: true });
					const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
					if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias)
						this.cacheModelConfigs(data, configs);
				} catch {}
			}
			const mapped = lookupAgyModelAlias(this.modelAliasMap, askedRaw, asked);
			if (mapped) return resolveModelOrAliasId(mapped) || undefined;
			if (isAgyModelEnumId(asked) || asked.includes("/") || this.modelAliasMap.size === 0) return asked;
			return resolveModelOrAliasId(this.selectedModelOrAlias ?? this.defaultModelOrAlias ?? undefined) || undefined;
		}
		return resolveModelOrAliasId(this.selectedModelOrAlias ?? this.defaultModelOrAlias ?? undefined) || undefined;
	}
}
