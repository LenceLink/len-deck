/**
 * 宿主级纯共享能力服务（DF-A1）。
 *
 * 承载 100% 引擎无关、零反向钩子的宿主能力：
 * 1. 全局快捷命令读写（`commands`：`list_commands` / `save_commands`）
 * 2. 应用、引擎与插件更新检查（`updates`：`check_updates_all` / `check_plugin_updates`）
 *
 * 仅依赖宿主参数（`dataDir`、`agentDir`、`cwd`、`lang`、`appVersion`、`send`），
 * 严禁反向依赖或回调任何引擎会话私有状态。
 */
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { collectInstalledEngineTargets } from "../engine-probe.js";
import type { ServerLang } from "../i18n.js";
import { createLogger } from "../logger.js";
import { checkPluginUpdates as runCheckPluginUpdates } from "../plugin-updater.js";
import type { CommandDef, ServerMessage, UiPluginUpdateInfo } from "../protocol.js";
import { isBundledInUse, sdkCopies } from "../sdk-origin.js";
import { loadCommands, saveCommandsFile } from "../terminals.js";
import {
	checkAll as checkAllUpdates,
	collectTargets,
	detectPiSdkSplit,
	resolveNpmRegistry,
	sortUpdateItems,
	type UpdateItem,
} from "../update-check.js";

export type HostSend = (msg: ServerMessage) => void;

/** 读取并推送快捷命令列表（零引擎依赖）。 */
export async function handleListCommands(cwd: string, send: HostSend): Promise<void> {
	const { commands, path, warning, warningEn } = await loadCommands(cwd);
	if (warning) {
		send({ type: "notice", level: "warning", text: warning, textEn: warningEn });
	}
	send({ type: "commands", commands, path });
}

/** 保存并回推快捷命令列表（零引擎依赖）。 */
export async function handleSaveCommands(cwd: string, commands: CommandDef[], send: HostSend): Promise<void> {
	const { path, error, errorEn } = await saveCommandsFile(cwd, commands);
	if (error) {
		send({ type: "notice", level: "error", text: error, textEn: errorEn });
		return;
	}
	send({ type: "commands", commands, path });
	send({ type: "notice", level: "info", text: `命令已保存：${path}`, textEn: `Command saved: ${path}` });
}

export interface HostUpdatesServiceOptions {
	dataDir: string;
	agentDir?: string;
	appVersion: () => string;
}

export interface HostCheckPluginUpdatesParams {
	getLang: () => ServerLang;
	send: HostSend;
	manual?: boolean;
}

export interface HostCheckUpdatesAllParams {
	cwd: string;
	getLang: () => ServerLang;
	send: HostSend;
	force?: boolean;
}

export interface HostUpdatesService {
	checkPluginUpdates(params: HostCheckPluginUpdatesParams): Promise<void>;
	checkUpdatesAll(params: HostCheckUpdatesAllParams): Promise<void>;
}

const UPDATE_ALL_CACHE_MS = 30 * 60_000;

/** 创建连接/宿主级更新检查服务，隔离缓存与已提示插件集合。 */
export function createHostUpdatesService(options: HostUpdatesServiceOptions): HostUpdatesService {
	const dataDir = options.dataDir;
	const resolveAgentDir = () => options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
	let updatesAllCache: { at: number; items: UpdateItem[] } | null = null;
	const notifiedPluginUpdates = new Set<string>();
	let lastPluginUpdates: UiPluginUpdateInfo[] = [];

	const checkPluginUpdates = async ({ getLang, send, manual = false }: HostCheckPluginUpdatesParams): Promise<void> => {
		updatesAllCache = null;
		try {
			const updates = await runCheckPluginUpdates(dataDir, undefined, getLang);
			const list: UiPluginUpdateInfo[] = updates.map((p) => ({
				id: p.id,
				name: p.name,
				version: p.version,
				latestVersion: p.latestVersion ?? null,
				source: p.source,
				localSha: p.localSha,
				remoteSha: p.remoteSha,
				updatable: p.updatable,
				builtin: p.builtin,
				error: p.error,
			}));
			lastPluginUpdates = list;
			send({ type: "plugin_updates", updates: list });

			const updatableBuiltins = list.filter((p) => p.builtin && p.updatable);
			if (manual) {
				if (updatableBuiltins.length > 0) {
					const names = updatableBuiltins.map((p) => p.name || p.id).join(", ");
					send({
						type: "notice",
						level: "info",
						text: `发现 ${updatableBuiltins.length} 个内置插件有更新：${names}`,
						textEn: `Update available for ${updatableBuiltins.length} built-in plugin(s): ${names}`,
					});
				} else {
					const allUpdatable = list.filter((p) => p.updatable);
					if (allUpdatable.length > 0) {
						const names = allUpdatable.map((p) => p.name || p.id).join(", ");
						send({
							type: "notice",
							level: "info",
							text: `发现 ${allUpdatable.length} 个插件有更新：${names}`,
							textEn: `Update available for ${allUpdatable.length} plugin(s): ${names}`,
						});
					} else {
						send({
							type: "notice",
							level: "info",
							text: "所有插件均为最新版本。",
							textEn: "All plugins are up to date.",
						});
					}
				}
			} else {
				const newUpdatables = updatableBuiltins.filter((p) => {
					const key = `${p.id}@${p.latestVersion || p.remoteSha || "upd"}`;
					if (notifiedPluginUpdates.has(key)) return false;
					notifiedPluginUpdates.add(key);
					return true;
				});
				if (newUpdatables.length > 0) {
					const names = newUpdatables.map((p) => p.name || p.id).join(", ");
					send({
						type: "notice",
						level: "info",
						text: `发现 ${newUpdatables.length} 个内置插件有更新可用：${names}，可前往设置或更新面板中更新。`,
						textEn: `Update available for ${newUpdatables.length} built-in plugin(s): ${names}. You can update in Settings or the Updates panel.`,
					});
				}
			}
		} catch (err) {
			if (manual) {
				send({
					type: "notice",
					level: "error",
					text: `检查插件更新失败：${(err as Error).message}`,
					textEn: `Failed to check plugin updates: ${(err as Error).message}`,
				});
			}
		}
	};

	const checkUpdatesAll = async ({ cwd, getLang, send, force = false }: HostCheckUpdatesAllParams): Promise<void> => {
		const piSdk = {
			running: VERSION,
			bundledInUse: isBundledInUse(sdkCopies(), VERSION),
			newerInstalled: detectPiSdkSplit(VERSION)?.installed ?? null,
		};
		if (!force && updatesAllCache && Date.now() - updatesAllCache.at < UPDATE_ALL_CACHE_MS) {
			send({
				type: "update_status_all",
				items: updatesAllCache.items,
				piSdk,
			});
			if (lastPluginUpdates.length > 0) {
				send({ type: "plugin_updates", updates: lastPluginUpdates });
			}
			return;
		}
		const agentDir = resolveAgentDir();
		try {
			const targets = collectTargets(agentDir, options.appVersion(), undefined, {
				projectCwd: cwd,
				extraTargets: collectInstalledEngineTargets(),
			});
			const items = await checkAllUpdates(targets, undefined, getLang, resolveNpmRegistry(agentDir));

			let pluginItems: UpdateItem[] = [];
			try {
				const pluginUpdates = await runCheckPluginUpdates(dataDir, undefined, getLang);
				const list: UiPluginUpdateInfo[] = pluginUpdates.map((p) => ({
					id: p.id,
					name: p.name,
					version: p.version,
					latestVersion: p.latestVersion ?? null,
					source: p.source,
					localSha: p.localSha,
					remoteSha: p.remoteSha,
					updatable: p.updatable,
					builtin: p.builtin,
					error: p.error,
				}));
				lastPluginUpdates = list;
				send({ type: "plugin_updates", updates: list });

				const fmtVer = (v?: string | null) => (v ? (/^[vV]/.test(v) ? v : `v${v}`) : null);

				pluginItems = pluginUpdates.map((p) => ({
					name: p.name ? `${p.name} (${p.id})` : p.id,
					kind: "plugin" as const,
					current: fmtVer(p.version) ?? p.localSha ?? "unknown",
					latest: fmtVer(p.latestVersion) ?? p.remoteSha ?? null,
					latestPublishedAt: null,
					upToDate: !p.updatable,
					error: p.error,
					source: p.source,
					pluginId: p.id,
					builtin: p.builtin,
				}));

				const newUpdatables = pluginUpdates
					.filter((p) => p.builtin && p.updatable)
					.filter((p) => {
						const key = `${p.id}@${p.latestVersion || p.remoteSha || "upd"}`;
						if (notifiedPluginUpdates.has(key)) return false;
						notifiedPluginUpdates.add(key);
						return true;
					});
				if (newUpdatables.length > 0) {
					const names = newUpdatables.map((p) => p.name || p.id).join(", ");
					send({
						type: "notice",
						level: "info",
						text: `发现 ${newUpdatables.length} 个内置插件有更新可用：${names}，可前往设置或更新面板中更新。`,
						textEn: `Update available for ${newUpdatables.length} built-in plugin(s): ${names}. You can update in Settings or the Updates panel.`,
					});
				}
			} catch (err) {
				createLogger("host-capabilities").warn("plugin_updates_check_failed", { err });
			}

			const allItems = sortUpdateItems([...items, ...pluginItems]);
			updatesAllCache = { at: Date.now(), items: allItems };
			send({ type: "update_status_all", items: allItems, piSdk });
		} catch (err) {
			const items: UpdateItem[] = [
				{
					name: "pi-web-ui",
					kind: "webui",
					current: options.appVersion(),
					latest: null,
					latestPublishedAt: null,
					upToDate: false,
					error: `检查更新失败：${(err as Error).message}`,
				},
			];
			send({ type: "update_status_all", items });
		}
	};

	return {
		checkPluginUpdates,
		checkUpdatesAll,
	};
}
