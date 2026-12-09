import { syncKnownInlineMarkers } from "../components/Message";
import { resolveCatalogSyncResult } from "../plugin-host";
import { emitPluginData } from "../plugin-loader";
import { ingestPluginLogsData } from "../plugin-logs";
import type { ClientMessage, ServerMessage } from "../types";
import { getClientId } from "./chat-storage";
import type { PresetImportState } from "./chat-types";
import type { WsMessageHandler } from "./ws-dispatch-types";

type MsgOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

export const pluginWsHandlers: Record<string, WsMessageHandler> = {
	extension_inventory_changed: (_raw, ctx) => {
		ctx.dispatch({ type: "extension_inventory_changed" });
	},

	update_status: (raw, ctx) => {
		ctx.dispatch({ type: "update_status", status: raw as MsgOf<"update_status"> });
	},

	update_status_all: (raw, ctx) => {
		const msg = raw as MsgOf<"update_status_all">;
		ctx.dispatch({ type: "update_status_all", items: msg.items, piSdk: msg.piSdk });
	},

	commands: (raw, ctx) => {
		const msg = raw as MsgOf<"commands">;
		ctx.dispatch({ type: "commands", commands: msg.commands, path: msg.path });
	},

	slash_commands: (raw, ctx) => {
		ctx.dispatch({ type: "slash_commands", commands: (raw as MsgOf<"slash_commands">).commands });
	},

	goal_status: (raw, ctx) => {
		ctx.dispatch({ type: "goal_status", status: (raw as MsgOf<"goal_status">).status });
	},

	plan_updated: (raw, ctx) => {
		const msg = raw as MsgOf<"plan_updated">;
		ctx.dispatch({ type: "plan_updated", conversationId: msg.conversationId, plan: msg.plan });
	},

	settings_state: (raw, ctx) => {
		const msg = raw as MsgOf<"settings_state">;
		if (msg.settings?.markers) {
			syncKnownInlineMarkers(msg.settings.markers.map((m) => m.name));
		}
		ctx.dispatch({ type: "settings", settings: msg.settings });
	},

	mcp_servers: (raw, ctx) => {
		const msg = raw as MsgOf<"mcp_servers">;
		ctx.dispatch({
			type: "mcp_servers",
			servers: msg.servers,
			globalConfigPath: msg.globalConfigPath,
			projectConfigPath: msg.projectConfigPath,
			agyConfigPath: msg.agyConfigPath,
		});
	},

	mcp_oauth_result: (raw, ctx) => {
		ctx.dispatch({ type: "mcp_oauth_result", result: raw as MsgOf<"mcp_oauth_result"> });
	},

	mcp_market_result: (raw, ctx) => {
		ctx.dispatch({ type: "mcp_market_result", result: raw as MsgOf<"mcp_market_result"> });
	},

	skill_market_result: (raw, ctx) => {
		ctx.dispatch({ type: "skill_market_result", result: raw as MsgOf<"skill_market_result"> });
	},

	skill_content_result: (raw, ctx) => {
		ctx.dispatch({ type: "skill_content_result", result: raw as MsgOf<"skill_content_result"> });
	},

	engine_rules_result: (raw, ctx) => {
		ctx.dispatch({ type: "engine_rules_result", state: (raw as MsgOf<"engine_rules_result">).state });
	},

	engine_rule_content_result: (raw, ctx) => {
		ctx.dispatch({ type: "engine_rule_content_result", result: raw as MsgOf<"engine_rule_content_result"> });
	},

	bg_servers: (raw, ctx) => {
		ctx.dispatch({ type: "bg_servers", servers: (raw as MsgOf<"bg_servers">).servers });
	},

	project_scripts: (raw, ctx) => {
		const msg = raw as MsgOf<"project_scripts">;
		ctx.dispatch({ type: "project_scripts", cwd: msg.cwd, scripts: msg.scripts });
	},

	scheduler_tasks: (raw, ctx) => {
		ctx.dispatch({ type: "scheduler_tasks", tasks: (raw as MsgOf<"scheduler_tasks">).tasks });
	},

	plugin_panel_items: (raw, ctx) => {
		ctx.dispatch({ type: "plugin_panel_items", groups: (raw as MsgOf<"plugin_panel_items">).groups });
	},

	plugins: (raw, ctx) => {
		const msg = raw as MsgOf<"plugins">;
		ctx.dispatch({ type: "plugins", plugins: msg.plugins, epoch: msg.epoch });
	},

	extension_inventory_data: (raw, ctx) => {
		const msg = raw as MsgOf<"extension_inventory_data">;
		ctx.dispatch({ type: "extension_inventory", entries: msg.entries ?? [] });
	},

	plugin_updates: (raw, ctx) => {
		ctx.dispatch({ type: "plugin_updates", updates: (raw as MsgOf<"plugin_updates">).updates });
	},

	plugin_catalog: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_catalog">;
		ctx.dispatch({ type: "plugin_catalog", entries: msg.entries, epoch: msg.epoch });
	},

	plugin_grants: (raw, ctx) => {
		ctx.dispatch({ type: "plugin_grants", grants: (raw as MsgOf<"plugin_grants">).grants });
	},

	plugin_permissions: (raw, ctx) => {
		ctx.dispatch({ type: "plugin_permissions", grants: (raw as MsgOf<"plugin_permissions">).grants });
	},

	plugin_permission_request: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_permission_request">;
		ctx.dispatch({
			type: "plugin_permission_request",
			req: {
				id: msg.id,
				pluginId: msg.pluginId,
				family: msg.family,
				...(msg.hosts ? { hosts: msg.hosts } : {}),
				...(msg.models ? { models: msg.models } : {}),
				...(msg.reason ? { reason: msg.reason } : {}),
			},
		});
	},

	plugin_permission_resolved: (raw, ctx) => {
		ctx.dispatch({ type: "plugin_permission_resolved", id: (raw as MsgOf<"plugin_permission_resolved">).id });
	},

	plugin_path_request: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_path_request">;
		ctx.dispatch({
			type: "plugin_path_request",
			req: {
				id: msg.id,
				pluginId: msg.pluginId,
				path: msg.path,
				...(msg.reason ? { reason: msg.reason } : {}),
			},
		});
	},

	plugin_dom_consent_request: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_dom_consent_request">;
		if (msg.from === getClientId()) {
			ctx.ws.send(
				JSON.stringify({
					type: "plugin_dom_consent_response",
					id: msg.id,
					ok: true,
				} satisfies ClientMessage),
			);
		}
	},

	plugin_job: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_job">;
		ctx.dispatch({
			type: "plugin_job",
			job: {
				jobId: msg.jobId,
				action: msg.action,
				pluginId: msg.pluginId,
				phase: msg.phase,
				...(msg.ok === undefined ? {} : { ok: msg.ok }),
				...(msg.error ? { error: msg.error } : {}),
				...(msg.output ? { output: msg.output } : {}),
			},
			...(msg.line ? { line: msg.line } : {}),
		});
	},

	plugin_install_inspect_result: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_install_inspect_result">;
		ctx.dispatch({
			type: "plugin_install_inspect_result",
			result: {
				requestId: String(msg.requestId ?? ""),
				source: String(msg.source ?? ""),
				kind: msg.kind,
				suggestedId: String(msg.suggestedId ?? ""),
				installed: msg.installed === true,
				...(msg.problem ? { problem: msg.problem } : {}),
				...(msg.detail ? { detail: msg.detail } : {}),
				...(msg.manifest ? { manifest: msg.manifest } : {}),
			},
		});
	},

	plugin_catalog_sync_result: (raw, ctx) => {
		const msg = raw as MsgOf<"plugin_catalog_sync_result">;
		resolveCatalogSyncResult(msg);
		ctx.dispatch({
			type: "plugin_catalog_sync_result",
			result: {
				requestId: String(msg.requestId ?? ""),
				ok: msg.ok === true,
				...(msg.error ? { error: msg.error } : {}),
				...(msg.entries ? { entryCount: msg.entries.length } : {}),
				...(msg.installed ? { installed: msg.installed } : {}),
			},
		});
	},

	preset_export_result: (raw, ctx) => {
		const msg = raw as MsgOf<"preset_export_result">;
		ctx.dispatch({
			type: "preset_export_result",
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				...(msg.name ? { name: msg.name } : {}),
				...(msg.fileName ? { fileName: msg.fileName } : {}),
				...(msg.json ? { json: msg.json } : {}),
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},

	preset_import_result: (raw, ctx) => {
		const msg = raw as MsgOf<"preset_import_result">;
		const id = String(msg.requestId ?? "");
		const source: PresetImportState["source"] = id.startsWith("url:")
			? "url"
			: id.startsWith("file:")
				? "file"
				: "paste";
		ctx.dispatch({
			type: "preset_import_result",
			source,
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				dryRun: msg.dryRun === true,
				...(msg.preview ? { preview: msg.preview } : {}),
				...(msg.applied !== undefined ? { applied: msg.applied } : {}),
				...(msg.applyError ? { applyError: msg.applyError } : {}),
				...(msg.applyDeferred ? { applyDeferred: true } : {}),
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},

	preset_catalog_result: (raw, ctx) => {
		const msg = raw as MsgOf<"preset_catalog_result">;
		ctx.dispatch({
			type: "preset_catalog_result",
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				entries: msg.entries ?? [],
				source: msg.source ?? "",
				cached: msg.cached === true,
				fetchedAt: msg.fetchedAt ?? 0,
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},

	preset_share_result: (raw, ctx) => {
		const msg = raw as MsgOf<"preset_share_result">;
		ctx.dispatch({
			type: "preset_share_result",
			result: {
				...(msg.requestId ? { requestId: msg.requestId } : {}),
				ok: msg.ok === true,
				...(msg.method ? { method: msg.method } : {}),
				...(msg.url ? { url: msg.url } : {}),
				...(msg.name ? { name: msg.name } : {}),
				...(msg.json ? { json: msg.json } : {}),
				...(msg.error ? { error: msg.error } : {}),
			},
		});
	},

	dsh_patches: (raw, ctx) => {
		const msg = raw as MsgOf<"dsh_patches">;
		ctx.dispatch({ type: "dsh_patches", patchDir: msg.patchDir, files: msg.files });
	},

	dsh_market_data: (raw, ctx) => {
		ctx.dispatch(raw as MsgOf<"dsh_market_data">);
	},

	dsh_presets: (raw, ctx) => {
		const msg = raw as MsgOf<"dsh_presets">;
		ctx.dispatch({ type: "dsh_presets", presets: msg.presets, defaultPreset: msg.defaultPreset });
	},

	dsh_permission: (raw, ctx) => {
		const msg = raw as MsgOf<"dsh_permission">;
		ctx.dispatch({ type: "dsh_permission", options: msg.options, defaultPreset: msg.defaultPreset });
	},

	claude_permission: (raw, ctx) => {
		const msg = raw as MsgOf<"claude_permission">;
		ctx.dispatch({ type: "claude_permission", modes: msg.modes, current: msg.current });
	},

	plugin_data: (raw) => {
		const msg = raw as MsgOf<"plugin_data">;
		if (!ingestPluginLogsData(msg.pluginId, msg.payload)) emitPluginData(msg.pluginId, msg.payload);
	},
};
