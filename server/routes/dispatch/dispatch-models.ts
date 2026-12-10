/** 模型与 Provider 配置域消息处理。 */
import type { ClientMessage } from "../../protocol.js";
import type { DispatchSession } from "../../engine-service.js";

export function handleModelAndProviderMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	switch (msg.type) {
		case "list_models":
			void cs.listModels();
			return true;
		case "set_model":
			void cs.setModel(msg.modelId);
			return true;
		case "set_default_model":
			void cs.setDefaultModel?.(msg.modelId);
			return true;
		case "clear_default_model":
			cs.clearDefaultModel?.();
			return true;
		case "set_thinking":
			cs.setThinking(msg.level);
			return true;
		case "install_pi_agent":
			void cs.installPiAgent();
			return true;
		case "set_provider_api_key":
			void cs.setProviderApiKey(msg.provider, msg.apiKey);
			return true;
		case "clear_provider_api_key":
			void cs.clearProviderApiKey(msg.provider);
			return true;
		case "provider_oauth_start":
			cs.startProviderOAuth(msg.provider);
			return true;
		case "provider_oauth_reply":
			cs.replyProviderOAuth(msg.flowId, msg.promptId, msg.value);
			return true;
		case "provider_oauth_cancel":
			cs.cancelProviderOAuth(msg.flowId);
			return true;
		case "list_provider_oauth_flows":
			cs.listProviderOAuthFlows();
			return true;
		case "provider_oauth_logout":
			void cs.logoutProviderOAuth(msg.provider);
			return true;
		case "list_models_config":
			void cs.listModelsConfig();
			return true;
		case "reload_models_config":
			void cs.reloadModelsConfig();
			return true;
		case "save_model_config":
			void cs.saveModelConfig(msg.providerId, msg.config);
			return true;
		case "set_model_provider_enabled":
			void cs.setModelProviderEnabled(msg.providerId, msg.enabled);
			return true;
		case "delete_model_config":
			void cs.deleteModelConfig(msg.providerId);
			return true;
		case "list_providers":
			void cs.listProviders();
			return true;
		case "fetch_models":
			void cs.fetchModelsList(msg.reqId, msg.baseUrl, msg.apiKey, msg.authHeader, msg.api, msg.providerId);
			return true;
		case "test_model_connection":
			void cs.testModelConnection?.(msg.reqId, msg.baseUrl, msg.apiKey, msg.authHeader, msg.api, msg.providerId);
			return true;
		case "refresh_provider_models":
			void cs.refreshProviderModels(msg.providerId, msg.reqId);
			return true;
		case "refresh_builtin_models":
			void cs.refreshBuiltinModels(msg.reqId);
			return true;
		case "append_builtin_model":
			void cs.appendBuiltinModel(msg.providerId, msg.model, msg.reqId);
			return true;
		case "clone_provider":
			void cs.cloneProvider(msg.provider, msg.reqId);
			return true;
		case "enrich_models":
			void cs.enrichModels(msg.reqId, msg.ids, msg.hints);
			return true;
		case "abort_enrich_models":
			cs.abortEnrichModels(msg.reqId);
			return true;
		case "list_provider_keys":
			cs.listProviderKeys();
			return true;
		case "add_provider_key":
			void cs.addProviderKey(msg.provider, msg.apiKey, msg.name);
			return true;
		case "activate_provider_key":
			void cs.activateProviderKey(msg.provider, msg.keyName);
			return true;
		case "remove_provider_key":
			void cs.removeProviderKey(msg.provider, msg.keyName);
			return true;
		default:
			return false;
	}
}
