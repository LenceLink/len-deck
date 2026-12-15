import type { ServerMessage, UiProviderConfig } from "../types";
import type { WsMessageHandler } from "./ws-dispatch-types";

type MsgOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const handleProviderOAuth: WsMessageHandler = (raw, ctx) => {
	ctx.dispatch({
		type: "provider_oauth",
		message: raw as Extract<
			ServerMessage,
			{
				type:
					| "provider_oauth_started"
					| "provider_oauth_flows"
					| "provider_oauth_prompt"
					| "provider_oauth_event"
					| "provider_oauth_result"
					| "provider_oauth_logout_result";
			}
		>,
	});
};

export const modelWsHandlers: Record<string, WsMessageHandler> = {
	models: (raw, ctx) => {
		const msg = raw as MsgOf<"models">;
		ctx.dispatch({ type: "models", models: msg.models, loading: false });
	},

	models_config: (raw, ctx) => {
		const msg = raw as MsgOf<"models_config">;
		ctx.dispatch({ type: "models_config", providers: msg.providers });
	},

	providers_status: (raw, ctx) => {
		const msg = raw as MsgOf<"providers_status">;
		ctx.dispatch({ type: "providers_status", providers: msg.providers });
	},

	provider_keys: (raw, ctx) => {
		const msg = raw as MsgOf<"provider_keys">;
		ctx.dispatch({ type: "provider_keys", keys: msg.keys });
	},

	default_model: (raw, ctx) => {
		const msg = raw as MsgOf<"default_model">;
		ctx.dispatch({ type: "default_model", modelId: msg.modelId });
	},

	provider_oauth_started: handleProviderOAuth,
	provider_oauth_flows: handleProviderOAuth,
	provider_oauth_prompt: handleProviderOAuth,
	provider_oauth_event: handleProviderOAuth,
	provider_oauth_result: handleProviderOAuth,
	provider_oauth_logout_result: handleProviderOAuth,

	fetch_models_result: (raw, ctx) => {
		const msg = raw as MsgOf<"fetch_models_result">;
		ctx.dispatch({
			type: "fetch_models_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				models: msg.models,
				error: msg.error,
			},
		});
	},

	test_model_connection_result: (raw, ctx) => {
		const msg = raw as MsgOf<"test_model_connection_result">;
		ctx.dispatch({
			type: "test_model_connection_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				latencyMs: msg.latencyMs,
				error: msg.error,
			},
		});
	},

	enrich_models_progress: (raw, ctx) => {
		const msg = raw as MsgOf<"enrich_models_progress">;
		ctx.dispatch({
			type: "enrich_models_progress",
			progress: {
				reqId: msg.reqId,
				phase: msg.phase,
				current: msg.current,
				total: msg.total,
				message: msg.message,
			},
		});
	},

	enrich_models_result: (raw, ctx) => {
		const msg = raw as MsgOf<"enrich_models_result">;
		ctx.dispatch({
			type: "enrich_models_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				results: msg.results,
				error: msg.error,
			},
		});
	},

	refresh_provider_result: (raw, ctx) => {
		const msg = raw as MsgOf<"refresh_provider_result">;
		ctx.dispatch({
			type: "refresh_provider_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				added: msg.added,
				total: msg.total,
				error: msg.error,
			},
		});
	},

	refresh_builtin_result: (raw, ctx) => {
		const msg = raw as MsgOf<"refresh_builtin_result">;
		ctx.dispatch({
			type: "refresh_builtin_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				error: msg.error,
			},
		});
	},

	append_builtin_result: (raw, ctx) => {
		const msg = raw as MsgOf<"append_builtin_result">;
		ctx.dispatch({
			type: "append_builtin_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				error: msg.error,
			},
		});
	},

	clone_provider_result: (raw, ctx) => {
		const msg = raw as MsgOf<"clone_provider_result">;
		ctx.dispatch({
			type: "clone_provider_result",
			result: {
				reqId: msg.reqId,
				ok: msg.ok,
				config: msg.config,
				configs: (msg as { configs?: UiProviderConfig[] }).configs,
				error: msg.error,
			},
		});
	},

	install_result: (raw, ctx) => {
		ctx.dispatch({ type: "install_result", result: raw as MsgOf<"install_result"> });
	},
};
