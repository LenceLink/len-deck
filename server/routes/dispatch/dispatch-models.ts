/** 模型与 Provider 配置域消息处理（架构重构 10.2b：宿主命令总线）。 */
import type {
	HostCommandContext,
	HostCommandHandler,
	HostCommandSession,
} from "../../contracts/host-command-context.js";
import type { ModelProviderSession } from "../../contracts/session-slices.js";
import type { DispatchSession } from "../../engine-service.js";
import type { ClientMessage } from "../../protocol.js";
import { buildHostCommandContext, dispatchHostCommand } from "./host-command-bus.js";

/** 模型与 Provider 域会话切片：只声明本域真正用到的能力。 */
export type ModelProviderCommandSession = ModelProviderSession & HostCommandSession;

/** 模型与 Provider 域宿主命令上下文。 */
export type ModelProviderCommandContext = HostCommandContext<ModelProviderCommandSession>;

/** 处理模型与 Provider 域命令：认领返回 `true`，与本域无关返回 `false`。 */
export function handleModelProviderCommand(msg: ClientMessage, ctx: ModelProviderCommandContext): boolean {
	const m = ctx.session.models;
	switch (msg.type) {
		case "list_models":
			void m.listModels();
			return true;
		case "set_model":
			void m.setModel(msg.modelId);
			return true;
		case "set_default_model":
			void m.setDefaultModel?.(msg.modelId);
			return true;
		case "clear_default_model":
			m.clearDefaultModel?.();
			return true;
		case "set_thinking":
			m.setThinking(msg.level);
			return true;
		case "install_pi_agent":
			void m.installPiAgent();
			return true;
		case "set_provider_api_key":
			void m.setProviderApiKey(msg.provider, msg.apiKey);
			return true;
		case "clear_provider_api_key":
			void m.clearProviderApiKey(msg.provider);
			return true;
		case "provider_oauth_start":
			m.startProviderOAuth(msg.provider);
			return true;
		case "provider_oauth_reply":
			m.replyProviderOAuth(msg.flowId, msg.promptId, msg.value);
			return true;
		case "provider_oauth_cancel":
			m.cancelProviderOAuth(msg.flowId);
			return true;
		case "list_provider_oauth_flows":
			m.listProviderOAuthFlows();
			return true;
		case "provider_oauth_logout":
			void m.logoutProviderOAuth(msg.provider);
			return true;
		case "list_models_config":
			void m.listModelsConfig();
			return true;
		case "reload_models_config":
			void m.reloadModelsConfig();
			return true;
		case "save_model_config":
			void m.saveModelConfig(msg.providerId, msg.config);
			return true;
		case "set_model_provider_enabled":
			void m.setModelProviderEnabled(msg.providerId, msg.enabled);
			return true;
		case "delete_model_config":
			void m.deleteModelConfig(msg.providerId);
			return true;
		case "list_providers":
			void m.listProviders();
			return true;
		case "fetch_models":
			void m.fetchModelsList(msg.reqId, msg.baseUrl, msg.apiKey, msg.authHeader, msg.api, msg.providerId);
			return true;
		case "test_model_connection":
			void m.testModelConnection?.(msg.reqId, msg.baseUrl, msg.apiKey, msg.authHeader, msg.api, msg.providerId);
			return true;
		case "refresh_provider_models":
			void m.refreshProviderModels(msg.providerId, msg.reqId);
			return true;
		case "refresh_builtin_models":
			void m.refreshBuiltinModels(msg.reqId);
			return true;
		case "append_builtin_model":
			void m.appendBuiltinModel(msg.providerId, msg.model, msg.reqId);
			return true;
		case "clone_provider":
			void m.cloneProvider(msg.provider, msg.reqId);
			return true;
		case "enrich_models":
			void m.enrichModels(msg.reqId, msg.ids, msg.hints);
			return true;
		case "abort_enrich_models":
			m.abortEnrichModels(msg.reqId);
			return true;
		case "list_provider_keys":
			m.listProviderKeys();
			return true;
		case "add_provider_key":
			void m.addProviderKey(msg.provider, msg.apiKey, msg.name);
			return true;
		case "activate_provider_key":
			void m.activateProviderKey(msg.provider, msg.keyName);
			return true;
		case "remove_provider_key":
			void m.removeProviderKey(msg.provider, msg.keyName);
			return true;
		default:
			return false;
	}
}

/** 模型与 Provider 域处理器注册表（宿主命令总线按序尝试）。 */
export const MODEL_PROVIDER_HOST_COMMAND_HANDLERS: readonly HostCommandHandler<ModelProviderCommandSession>[] = [
	handleModelProviderCommand,
];

/** 兼容包装：保留原签名，内部统一走宿主命令总线派发。 */
export function handleModelAndProviderMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	return dispatchHostCommand(msg, buildHostCommandContext(cs), MODEL_PROVIDER_HOST_COMMAND_HANDLERS);
}
