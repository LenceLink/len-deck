/**
 * 模型与供应商标准端口（DF-A7）。
 *
 * 背景：Pi / DSH / Universal 三套引擎此前各自在会话类上重复实现 20+ 个仅转发到
 * `modelAdmin` 的薄壳方法，并各自保留少量引擎差异（Pi 的项目 provider key 记忆、
 * DSH 的 deepseek runtime 重启与快照刷出、Universal 的纯透传）。
 *
 * 本域把共性收成 `createStandardModelProviderPort`：
 * - 默认方法统一转发到 `getModelAdmin()`，差异点通过可选钩子覆写；
 * - 三引擎通过 `get models(): ModelProviderPort` 暴露完整端口，路由层只经 `session.models` 调用；
 * - `getLang` 透传给 fetchModelsList / testConnection / refreshProviderModels，
 *   `enrichUseLang` 仅 Pi 打开（保留 Pi 在 enrichModels 传语言、DSH/Universal 不传的原差异）。
 */
import type { ModelProviderPort } from "../../contracts/session-slices.js";
import type { ServerLang } from "../../i18n.js";
import type { ModelAdminService } from "../../model-admin.js";

/** 标准模型端口工厂配置：三引擎差异仅通过可选钩子注入。 */
export interface StandardModelProviderPortOptions {
	/** 惰性获取模型管理服务（兼容测试假体按需覆盖 modelAdmin）。 */
	getModelAdmin: () => ModelAdminService;
	/** 语言回调：传给 fetchModelsList / testConnection / refreshProviderModels。 */
	getLang?: () => ServerLang;
	/** 是否在 enrichModels 时也传 getLang（仅 Pi 传 true，保持 DSH/Universal 原行为）。 */
	enrichUseLang?: boolean;
	listModels: () => Promise<void>;
	setModel: (modelId: string) => Promise<void>;
	/** 仅传入时挂载 `setDefaultModel`。 */
	setDefaultModel?: (modelId: string) => Promise<void>;
	/** 仅传入时挂载 `clearDefaultModel`。 */
	clearDefaultModel?: () => void;
	setThinking: (level: string) => void;
	installPiAgent: () => Promise<void>;
	setProviderApiKey?: (provider: string, apiKey: string) => Promise<void>;
	clearProviderApiKey?: (provider: string) => Promise<void>;
	saveModelConfig?: (providerId: string, config: unknown) => Promise<void>;
	setModelProviderEnabled?: (providerId: string, enabled: boolean) => Promise<void>;
	deleteModelConfig?: (providerId: string) => Promise<void>;
	addProviderKey?: (provider: string, apiKey: string, name?: string) => Promise<void>;
	activateProviderKey?: (provider: string, keyName: string) => Promise<void>;
	removeProviderKey?: (provider: string, keyName: string) => Promise<void>;
}

/** 创建标准 ModelProviderPort：默认透传 modelAdmin，差异方法由可选钩子覆写。 */
export function createStandardModelProviderPort(options: StandardModelProviderPortOptions): ModelProviderPort {
	const {
		getModelAdmin,
		getLang,
		enrichUseLang,
		listModels,
		setModel,
		setDefaultModel,
		clearDefaultModel,
		setThinking,
		installPiAgent,
		setProviderApiKey,
		clearProviderApiKey,
		saveModelConfig,
		setModelProviderEnabled,
		deleteModelConfig,
		addProviderKey,
		activateProviderKey,
		removeProviderKey,
	} = options;

	const port: ModelProviderPort = {
		listModels,
		setModel,
		setThinking,
		installPiAgent,
		setProviderApiKey:
			setProviderApiKey ?? ((provider: string, apiKey: string) => getModelAdmin().setProviderApiKey(provider, apiKey)),
		clearProviderApiKey: clearProviderApiKey ?? ((provider: string) => getModelAdmin().clearProviderApiKey(provider)),
		startProviderOAuth: (provider) => {
			getModelAdmin().startProviderOAuth(provider);
		},
		replyProviderOAuth: (flowId, promptId, value) => {
			getModelAdmin().replyProviderOAuth(flowId, promptId, value);
		},
		cancelProviderOAuth: (flowId) => {
			getModelAdmin().cancelProviderOAuth(flowId);
		},
		listProviderOAuthFlows: () => {
			getModelAdmin().listProviderOAuthFlows();
		},
		logoutProviderOAuth: (provider) => getModelAdmin().logoutProviderOAuth(provider),
		listModelsConfig: () => getModelAdmin().listModelsConfig(),
		reloadModelsConfig: () => getModelAdmin().reloadModelsConfig(),
		saveModelConfig:
			saveModelConfig ??
			((providerId: string, config: unknown) =>
				getModelAdmin().saveModelConfig(providerId, config as Parameters<ModelAdminService["saveModelConfig"]>[1])),
		setModelProviderEnabled:
			setModelProviderEnabled ??
			((providerId: string, enabled: boolean) => getModelAdmin().setProviderEnabled(providerId, enabled)),
		deleteModelConfig: deleteModelConfig ?? ((providerId: string) => getModelAdmin().deleteModelConfig(providerId)),
		listProviders: () => getModelAdmin().listProviders(),
		listProviderKeys: () => {
			getModelAdmin().listProviderKeys();
		},
		addProviderKey:
			addProviderKey ??
			((provider: string, apiKey: string, name?: string) => getModelAdmin().addProviderKey(provider, apiKey, name)),
		activateProviderKey:
			activateProviderKey ??
			(async (provider: string, keyName: string) => {
				await getModelAdmin().activateProviderKey(provider, keyName);
			}),
		removeProviderKey:
			removeProviderKey ??
			((provider: string, keyName: string) => getModelAdmin().removeProviderKey(provider, keyName)),
		fetchModelsList: (reqId, baseUrl, apiKey, authHeader, api, providerId) =>
			getModelAdmin().fetchModelsList(reqId, baseUrl, apiKey, authHeader, api, getLang, providerId),
		testModelConnection: (reqId, baseUrl, apiKey, authHeader, api, providerId) =>
			getModelAdmin().testConnection(reqId, baseUrl, apiKey, authHeader, api, getLang, providerId),
		refreshProviderModels: (providerId, reqId) => getModelAdmin().refreshProviderModels(providerId, reqId, getLang),
		refreshBuiltinModels: (reqId) => getModelAdmin().refreshBuiltinModels(reqId),
		appendBuiltinModel: (providerId, model, reqId) =>
			getModelAdmin().appendBuiltinModel(
				providerId,
				model as Parameters<ModelAdminService["appendBuiltinModel"]>[1],
				reqId,
			),
		cloneProvider: (provider, reqId) => getModelAdmin().cloneProvider(provider, reqId),
		enrichModels: (reqId, ids, hints) =>
			enrichUseLang && getLang
				? getModelAdmin().enrichModels(reqId, ids, hints, getLang)
				: getModelAdmin().enrichModels(reqId, ids, hints),
		abortEnrichModels: (reqId) => {
			getModelAdmin().abortEnrichModels(reqId);
		},
	};
	// 仅在传入时挂载可选方法，保证 typeof port.setDefaultModel 等判定准确。
	if (setDefaultModel) {
		port.setDefaultModel = setDefaultModel;
	}
	if (clearDefaultModel) {
		port.clearDefaultModel = clearDefaultModel;
	}
	return port;
}
