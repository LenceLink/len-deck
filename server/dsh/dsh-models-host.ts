import {
	filterEnabledModels,
	isModelProtocolSupportedByEngine,
	isProviderDisabled,
	listCustomModelsFromConfig,
	resolveProviderCredential,
} from "../model-resolver.js";
import type { ServerMessage, UiMessage } from "../protocol.js";

export const DEFAULT_MODEL = "deepseek-v4-flash";

export const DSH_MODELS = [
	{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", provider: "deepseek", vision: false },
	{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", provider: "deepseek", vision: false },
	{
		id: "deepseek-v4-flash-vision-exp",
		name: "DeepSeek V4 Flash Vision (exp)",
		provider: "deepseek",
		vision: true,
	},
];

export interface DshModelCatalogEntry {
	id: string;
	bareId: string;
	name: string;
	provider: string;
	reasoning: boolean;
	vision: boolean;
}

export interface DshModelMeta {
	id: string;
	bareId: string;
	name: string;
	provider: string;
	reasoning?: boolean;
	vision?: boolean;
}

export interface DshModelMetaResult {
	meta?: DshModelMeta;
	targetProvider: string;
	bareModelId: string;
	known: boolean;
}

/** 模型列表 / 切换切片所需的最小宿主面（由 DshClientSession 传入 this） */
export interface DshModelsHost {
	readonly clientId: string;
	readonly cwd: string;
	readonly agentDir: string;
	runtime: {
		alive?: boolean;
		listModels(): Promise<{ models?: { id: string; name?: string; inputModalities?: string[] }[] }>;
		restart(newModel?: string, newProvider?: string, cwd?: string): Promise<void>;
	};
	/** 运行态重启门相标记（由 DshClientSession 持有；重启期间拦截新投递）。 */
	runtimeRestarting?: boolean;
	convs: Map<string, { isStreaming: boolean }>;
	conv: { messages: UiMessage[] };
	model: string;
	modelProvider: string;
	modelDisplayName: string;
	modelVision: boolean;
	thinkingLevel: string;
	dynamicModels: Set<string>;
	customModelsMap: Map<string, DshModelCatalogEntry>;
	stateStore?: {
		saveProjectModel(clientId: string, cwd: string, modelId: string, engine?: string): void;
		saveNewChatModel(modelId: string, engine?: string): void;
		saveDefaultModel(modelId: string, engine?: string): void;
		getDefaultModel(engine?: string): string | undefined;
	};
	emit(msg: ServerMessage): void;
	flushSnapshot(forceFull?: boolean): void;
	resolveModelMeta(modelId: string): DshModelMetaResult;
	pushDefaultModel(): void;
}

/** 拉取运行时与本地配置模型清单并推送给前端 */
export async function listModelsHost(host: DshModelsHost): Promise<void> {
	const known = new Map(DSH_MODELS.map((m) => [m.id, m]));
	let dynamic: { id: string; name?: string; inputModalities?: string[] }[] = [];
	try {
		const res = await host.runtime.listModels();
		dynamic = res.models ?? [];
	} catch {}
	const seen = new Set<string>();
	const models: { id: string; name: string; provider: string; reasoning: boolean; vision: boolean }[] = [];
	host.dynamicModels.clear();
	host.customModelsMap.clear();

	for (const m of DSH_MODELS) {
		const canonicalId = `deepseek/${m.id}`;
		seen.add(m.id);
		seen.add(canonicalId);
		host.dynamicModels.add(m.id);
		host.dynamicModels.add(canonicalId);
		const meta = {
			id: canonicalId,
			bareId: m.id,
			name: m.name,
			provider: m.provider,
			reasoning: true,
			vision: m.vision,
		};
		host.customModelsMap.set(canonicalId, meta);
		host.customModelsMap.set(m.id, meta);
		models.push({
			id: canonicalId,
			name: m.name,
			provider: m.provider,
			reasoning: true,
			vision: m.vision,
		});
	}

	for (const m of dynamic) {
		const canonicalId = m.id.includes("/") ? m.id : `deepseek/${m.id}`;
		const bareId = m.id.includes("/") ? m.id.slice(m.id.indexOf("/") + 1) : m.id;
		if (seen.has(m.id) || seen.has(canonicalId)) continue;
		seen.add(m.id);
		seen.add(canonicalId);
		host.dynamicModels.add(m.id);
		host.dynamicModels.add(canonicalId);
		const local = known.get(bareId) ?? known.get(m.id);
		const vision = local?.vision ?? m.inputModalities?.includes("image") ?? false;
		const name = local?.name ?? m.name ?? bareId;
		const meta = {
			id: canonicalId,
			bareId,
			name,
			provider: "deepseek",
			reasoning: true,
			vision,
		};
		host.customModelsMap.set(canonicalId, meta);
		host.customModelsMap.set(bareId, meta);
		models.push({
			id: canonicalId,
			name,
			provider: "deepseek",
			reasoning: true,
			vision,
		});
	}

	try {
		const custom = listCustomModelsFromConfig(host.agentDir, (entry) => isModelProtocolSupportedByEngine("dsh", entry));
		for (const c of custom) {
			const canonicalId = `${c.providerId}/${c.modelId}`;
			if (seen.has(canonicalId)) continue;
			seen.add(canonicalId);
			seen.add(c.modelId);
			host.dynamicModels.add(canonicalId);
			host.dynamicModels.add(c.modelId);
			const meta = {
				id: canonicalId,
				bareId: c.modelId,
				name: c.name,
				provider: c.providerId,
				reasoning: c.reasoning ?? true,
				vision: c.vision ?? false,
			};
			host.customModelsMap.set(canonicalId, meta);
			host.customModelsMap.set(c.modelId, meta);
			models.push({
				id: canonicalId,
				name: c.name,
				provider: c.providerId,
				reasoning: c.reasoning ?? true,
				vision: c.vision ?? false,
				...(c.credits ? { credits: c.credits } : {}),
			});
		}
	} catch {}

	host.emit({ type: "models", models: filterEnabledModels(models, host.agentDir) });
}

/** 解析模型 ID 对应的元数据、目标服务商与裸模型 ID */
export function resolveModelMetaHost(host: DshModelsHost, modelId: string): DshModelMetaResult {
	const normId = modelId.trim();
	const hasSlash = normId.includes("/");
	let targetProvider = hasSlash ? normId.slice(0, normId.indexOf("/")) : "";
	let bareModelId = hasSlash ? normId.slice(normId.indexOf("/") + 1) : normId;

	let meta = host.customModelsMap.get(normId) ?? host.customModelsMap.get(bareModelId);
	if (!meta) {
		const localDsh = DSH_MODELS.find((m) => m.id === normId || m.id === bareModelId || `deepseek/${m.id}` === normId);
		if (localDsh) {
			meta = {
				id: `deepseek/${localDsh.id}`,
				bareId: localDsh.id,
				name: localDsh.name,
				provider: "deepseek",
				reasoning: true,
				vision: localDsh.vision,
			};
		} else {
			try {
				const customList = listCustomModelsFromConfig(host.agentDir, (entry) =>
					isModelProtocolSupportedByEngine("dsh", entry),
				);
				const hit = customList.find(
					(c) => `${c.providerId}/${c.modelId}` === normId || c.modelId === normId || c.modelId === bareModelId,
				);
				if (hit) {
					meta = {
						id: `${hit.providerId}/${hit.modelId}`,
						bareId: hit.modelId,
						name: hit.name,
						provider: hit.providerId,
						reasoning: hit.reasoning ?? true,
						vision: hit.vision ?? false,
					};
				}
			} catch {}
		}
	}

	if (meta) {
		targetProvider = meta.provider;
		bareModelId = meta.bareId;
	} else if (!targetProvider) {
		targetProvider = "deepseek";
	}

	const known =
		!!meta ||
		DSH_MODELS.some((m) => m.id === normId || m.id === bareModelId) ||
		host.dynamicModels.has(normId) ||
		host.dynamicModels.has(bareModelId);

	return { meta, targetProvider, bareModelId, known };
}

/** 按已保存的模型 ID 恢复当前会话模型状态 */
export function applySavedModelHost(host: DshModelsHost, modelId: string): void {
	const res = host.resolveModelMeta(modelId);
	if (res.known || res.meta) {
		host.model = res.bareModelId;
		host.modelProvider = res.targetProvider;
		host.modelDisplayName = res.meta?.name ?? res.bareModelId;
		host.modelVision = res.meta?.vision ?? false;
	}
}

/** 切换当前模型并重启 DSH 运行时 */
export async function setModelHost(host: DshModelsHost, modelId: string): Promise<void> {
	const { meta, targetProvider, bareModelId, known } = host.resolveModelMeta(modelId);
	if (!known) {
		host.emit({
			type: "notice",
			level: "warning",
			text: `未知模型：${modelId}`,
			textEn: `Unknown model: ${modelId}`,
		});
		return;
	}

	if (bareModelId === host.model && targetProvider === host.modelProvider) return;

	// 已关闭服务商不许切过去：这里提前报错，不等启动运行时才炸。
	if (isProviderDisabled(targetProvider, host.agentDir)) {
		host.emit({
			type: "notice",
			level: "error",
			text: `服务商「${targetProvider}」已在模型设置中关闭，无法切换到它的模型。请先重新启用该服务商。`,
			textEn: `Provider "${targetProvider}" is disabled in Model Settings, so its models cannot be selected. Re-enable it first.`,
		});
		return;
	}

	const cred = resolveProviderCredential(host.agentDir, targetProvider);
	if (targetProvider !== "deepseek" && !cred.apiKey && !process.env.DEEPSEEK_API_KEY) {
		host.emit({
			type: "notice",
			level: "warning",
			text: `服务商「${targetProvider}」未配置 API Key，请在模型与服务商设置中填写`,
			textEn: `Provider "${targetProvider}" has no API Key configured. Please configure it in Model Settings.`,
		});
	}

	if ([...host.convs.values()].some((c) => c.isStreaming)) {
		host.emit({
			type: "notice",
			level: "warning",
			text: "有对话正在运行，切换模型将中止当前所有运行（DSH 换模型 = 重启运行时）",
			textEn: "Conversations are running; switching models aborts all of them (DSH model switch restarts the runtime)",
		});
	}

	host.model = bareModelId;
	host.modelProvider = targetProvider;
	host.modelDisplayName = meta?.name ?? bareModelId;
	host.modelVision = meta?.vision ?? false;
	host.stateStore?.saveProjectModel(host.clientId, host.cwd, modelId, "dsh");
	if (host.conv.messages.length === 0) {
		host.stateStore?.saveNewChatModel(modelId, "dsh");
	}

	host.runtimeRestarting = true;
	try {
		await host.runtime.restart(bareModelId, targetProvider);
		if (host.runtime.alive === false) host.runtimeRestarting = false;
		host.emit({
			type: "notice",
			level: "info",
			text: `已切换到 ${host.modelDisplayName}`,
			textEn: `Switched to ${host.modelDisplayName}`,
		});
	} catch (err) {
		host.runtimeRestarting = false;
		host.emit({
			type: "notice",
			level: "error",
			text: `切换模型失败：${(err as Error).message}`,
			textEn: `Failed to switch model: ${(err as Error).message}`,
		});
	}
	host.flushSnapshot(true);
}

/** 保存全局默认模型并推送 */
export async function setDefaultModelHost(host: DshModelsHost, modelId: string): Promise<void> {
	try {
		const res = host.resolveModelMeta(modelId);
		if (!res.known && !res.meta) {
			throw new Error(`未知模型：${modelId}`);
		}
		host.stateStore?.saveDefaultModel(modelId, "dsh");
		host.pushDefaultModel();
		host.emit({
			type: "notice",
			level: "info",
			text: `🌍 已设全局默认模型 ${modelId}（新项目自动使用，项目记忆优先）`,
			textEn: `🌍 Global default model set to ${modelId} (new projects follow it; project memory wins)`,
		});
	} catch (err) {
		host.emit({
			type: "notice",
			level: "error",
			text: `设置全局默认模型失败：${(err as Error).message}`,
			textEn: `Failed to set global default model: ${(err as Error).message}`,
		});
	}
	host.flushSnapshot();
}

/** 清除全局默认模型并推送 */
export function clearDefaultModelHost(host: DshModelsHost): void {
	host.stateStore?.saveDefaultModel("", "dsh");
	host.pushDefaultModel();
	host.emit({
		type: "notice",
		level: "info",
		text: "🌍 已清除全局默认模型（新项目回到系统默认）",
		textEn: "🌍 Global default model cleared (new projects use the system default)",
	});
	host.flushSnapshot();
}

/** 推送全局默认模型状态 */
export function pushDefaultModelHost(host: DshModelsHost): void {
	const def = host.stateStore?.getDefaultModel("dsh");
	host.emit({ type: "default_model", modelId: def ? def : null });
}

/** 设置思考强度（DeepSeek V4 仅支持 high） */
export function setThinkingHost(host: DshModelsHost, level: string): void {
	if (level !== "high") {
		host.emit({
			type: "notice",
			level: "info",
			text: "DeepSeek V4 仅支持高思考强度",
			textEn: "DeepSeek V4 only supports high thinking intensity",
		});
		return;
	}
	host.thinkingLevel = level;
	host.flushSnapshot();
}
