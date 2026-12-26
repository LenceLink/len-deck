/**
 * 插件宿主桥接（从 server/index.ts 抽离）。
 *
 * 汇集插件系统与宿主运行时的全部「接线」：
 *  - 审批 / 授权 / DOM 同意 / 重载推送（pending 请求表 + 推送函数 + 安装确认）；
 *  - 插件宿主 provider（对话列表/搜索/写入、模型、中断、引导、LLM 直调）；
 *  - 引擎生命周期回调接入（wireEngineHooks：工具事件、工具护栏、插件工具/命令/后台任务来源）；
 *  - 常驻插件执行者的 boot 注册。
 *
 * 全部通过 createPluginBridge(ctx) 依赖注入完成：index.ts 只负责把宿主服务以「惰性 getter」
 * 传进来并接回返回的方法，插件侧的状态（pending 表、推送函数）由本模块自持。
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { WebSocket } from "ws";
import { confirmPluginInstall } from "../plugin-installer.js";
import { syncPluginCatalog } from "../plugin-catalog-sync.js";
import { createLogger } from "../logger.js";

/** 插件桥接所需的依赖注入面。宿主服务用 any 承接，避免跨模块类型耦合。 */
const bridgeLog = createLogger("plugin-bridge");

export interface PluginBridgeCtx {
	/** 插件管理器 */
	pluginMgr: any;
	/** WebSocket 服务（向所有在线客户端广播） */
	wss: any;
	/** 多引擎服务门面（readConversationForPlugins / chatFromPlugin / applyPlugin* 等） */
	service: any;
	/** 设备中心（workItems / 移动通知） */
	deviceCenter: any;
	/** 移动推送服务（通知事件） */
	mobilePush: any;
	/** 后台执行者注册表（常驻插件 boot） */
	backgroundExecutors: any;
	/** 插件安装器（目录预同步用） */
	pluginInstaller: any;
	/** 数据目录 */
	dataDir: string;
	/** 惰性读取当前 pi 引擎实例 */
	getPiServiceInstance: () => any;
	/** 当前已激活的引擎列表 */
	activeEngines: () => any[];
	/** 惰性获取 pi 引擎（ensureEngine("pi")） */
	ensurePi: () => any;
	/** 惰性读取 MCP 项目运行时（插件工具来源） */
	getMcpProjects: () => any;
	/** 惰性读取调度器（挂到引擎上供定时任务使用） */
	getScheduler: () => any;
	/** 惰性读取退出函数（挂到引擎 onQuit） */
	getScheduleQuit: () => () => boolean;
}

/** 插件桥接暴露给 index.ts 的方法与自持状态。 */
export interface PluginBridge {
	reloadPluginsAndPush: (lang?: () => string) => Promise<void>;
	pushPluginGrants: () => void;
	pushPluginPermissions: () => void;
	findDomConsentById: (id: string) => PendingDomConsent | undefined;
	confirmPluginInstallHelper: (items: Array<{ id: string; source: string }>) => Promise<boolean>;
	pendingPathRequests: Map<string, PendingPathRequest>;
	pendingPermissionRequests: Map<string, PendingPermissionRequest>;
	pendingDomConsents: Map<string, PendingDomConsent>;
	/** 引擎生命周期回调接入插件系统（原 wireEngineHooks 赋值） */
	wireEngineHooks: (svc: any) => void;
	/** 注册常驻插件执行者（须在 scheduler 执行者注册之后调用以保持启动顺序） */
	registerAlwaysOnExecutor: () => void;
	/** 启动插件市场目录预同步（启动时后台执行，不阻断监听） */
	startCatalogSync: () => void;
}

interface PendingPathRequest {
	resolve: (ok: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
	recipients: Set<string>;
}

interface PendingPermissionRequest {
	resolve: (ans: { ok: boolean; remember: boolean }) => void;
	timer: ReturnType<typeof setTimeout>;
	recipients: Set<string>;
}

interface PendingDomConsent {
	id: string;
	pluginId: string;
	recipients: Set<string>;
	timer: ReturnType<typeof setTimeout>;
}

/** 构建插件桥接：注册宿主回调并返回 index.ts 需要的方法与 pending 表。 */
export function createPluginBridge(ctx: PluginBridgeCtx): PluginBridge {
	const { pluginMgr, wss } = ctx;

	// ── 重载推送：重载插件后向所有客户端推插件列表与目录 ──
	async function reloadPluginsAndPush(lang?: () => string): Promise<void> {
		await pluginMgr.reload(lang);
		await pluginMgr.pushToAll();
		await pluginMgr.pushCatalog();
	}

	// ── 路径访问授权（审批流）──
	const pendingPathRequests = new Map<string, PendingPathRequest>();
	function pushPluginGrants(): void {
		const grants = pluginMgr.grants.list();
		const payload = JSON.stringify({ type: "plugin_grants", grants });
		for (const client of wss.clients) {
			if (client.readyState === WebSocket.OPEN) {
				try {
					client.send(payload);
				} catch {}
			}
		}
	}
	pluginMgr.pathAccessRequester = (pluginId: string, dir: string, reason?: string) =>
		new Promise<boolean>((resolve) => {
			const id = randomUUID();
			const timer = setTimeout(() => {
				pendingPathRequests.delete(id);
				resolve(false);
			}, 120_000);
			const recipients = new Set<string>(pluginMgr.onlineClientIds());
			pendingPathRequests.set(id, { resolve, timer, recipients });
			const payload = JSON.stringify({
				type: "plugin_path_request",
				id,
				pluginId,
				path: dir,
				...(reason ? { reason } : {}),
			});
			for (const client of wss.clients) {
				if (client.readyState === WebSocket.OPEN) {
					try {
						client.send(payload);
					} catch {}
				}
			}
		});
	pluginMgr.onGrantsChanged = () => pushPluginGrants();

	// ── 权限授权（审批流）──
	const pendingPermissionRequests = new Map<string, PendingPermissionRequest>();
	function pushPluginPermissions(): void {
		const payload = JSON.stringify({ type: "plugin_permissions", grants: pluginMgr.permGrants.list() });
		for (const client of wss.clients) {
			if (client.readyState === WebSocket.OPEN) {
				try {
					client.send(payload);
				} catch {}
			}
		}
	}
	pluginMgr.permissionRequester = (
		pluginId: string,
		req: { family: string; hosts?: string[]; models?: string[]; reason?: string },
	) =>
		new Promise<{ ok: boolean; remember: boolean }>((resolve) => {
			const id = randomUUID();
			const resolved = JSON.stringify({ type: "plugin_permission_resolved", id });
			const timer = setTimeout(() => {
				pendingPermissionRequests.delete(id);
				for (const client of wss.clients) {
					if (client.readyState === WebSocket.OPEN) {
						try {
							client.send(resolved);
						} catch {}
					}
				}
				resolve({ ok: false, remember: false });
			}, 120_000);
			const recipients = new Set<string>(pluginMgr.onlineClientIds());
			pendingPermissionRequests.set(id, { resolve, timer, recipients });
			const ask = JSON.stringify({
				type: "plugin_permission_request",
				id,
				pluginId,
				family: req.family,
				...(req.hosts ? { hosts: req.hosts } : {}),
				...(req.models ? { models: req.models } : {}),
				...(req.reason ? { reason: req.reason } : {}),
			});
			for (const client of wss.clients) {
				if (client.readyState === WebSocket.OPEN) {
					try {
						client.send(ask);
					} catch {}
				}
			}
		});
	pluginMgr.onPermGrantsChanged = () => pushPluginPermissions();

	// ── DOM 完全访问同意（审批流）──
	const pendingDomConsents = new Map<string, PendingDomConsent>();
	function findDomConsentById(id: string): PendingDomConsent | undefined {
		for (const p of pendingDomConsents.values()) if (p.id === id) return p;
		return undefined;
	}

	// ── 安装确认（把权限审批器借给安装器）──
	async function confirmPluginInstallHelper(items: Array<{ id: string; source: string }>): Promise<boolean> {
		return confirmPluginInstall(items, {
			permGrants: pluginMgr.permGrants,
			permissionRequester: pluginMgr.permissionRequester,
			onGrantsChanged: pushPluginPermissions,
		});
	}

	// ── 插件宿主 provider 注册 ──
	pluginMgr.conversationProvider = (opts: any) => ctx.service.readConversationForPlugins?.(opts) ?? null;
	pluginMgr.workItemsProvider = (pluginId: string, method: string, args: any) =>
		ctx.deviceCenter.workItems(method, { ...args, connectorId: pluginId });
	pluginMgr.chatProvider = (pluginId: string, req: any) =>
		ctx.service.chatFromPlugin?.(pluginId, req) ??
		Promise.reject(new Error("当前引擎不支持无头调用（仅标准 pi 引擎）"));
	pluginMgr.onAgentToolsChanged = () => {
		ctx.service.applyPluginAgentTools();
		void pluginMgr.pushToAll().catch((err: unknown) => bridgeLog.warn("plugin_push_failed", { err }));
	};
	pluginMgr.onCommandsChanged = () => ctx.service.applyPluginCommandCatalog();
	pluginMgr.onMarkersChanged = () => ctx.service.applyPluginMarkers?.();
	pluginMgr.onBgTasksChanged = () => ctx.service.refreshBackgroundServers();

	// ── 插件宿主桥接 provider（对话列表/搜索/写入、模型、中断、引导、LLM 直调）──
	{
		const pm = pluginMgr as unknown as Record<string, unknown>;
		type PluginConvListItem = { id: string; title: string; cwd: string; kind: string; isStreaming: boolean };
		type PluginListerClient = {
			listRunningForPlugins?: () => PluginConvListItem[];
			listHistoryForPlugins?: (limit?: number) => Promise<PluginConvListItem[]>;
		};
		type PluginSearchClient = {
			searchForPlugins?: (q: string, n?: number) => Promise<{ id: string; title: string }[]>;
		};
		type PluginWriteClient = {
			writeForPlugins?: (cid: string, t: string) => Promise<{ ok: boolean; error?: string }>;
		};
		type PluginModelsClient = {
			listModelsForPlugins?: () => Promise<{ id: string; provider: string; vision: boolean }[]>;
		};
		type PluginAbortClient = {
			abortForPlugins?: (cid: string) => Promise<{ ok: boolean; error?: string }>;
		};
		type PluginSteerClient = {
			steerForPlugins?: (cid: string, t: string) => Promise<{ ok: boolean; error?: string }>;
		};
		const pickClient = (): any => {
			try {
				const inst = ctx.getPiServiceInstance();
				return inst ? inst.pluginClient() : undefined;
			} catch (err) {
				bridgeLog.warn("plugin_provider_failed", { provider: "pickClient", err });
				return undefined;
			}
		};
		(pm as any).conversationLister = async () => {
			try {
				const cs = pickClient() as PluginListerClient | undefined;
				if (!cs) return [];
				const running = typeof cs.listRunningForPlugins === "function" ? cs.listRunningForPlugins() : [];
				const history = typeof cs.listHistoryForPlugins === "function" ? await cs.listHistoryForPlugins(50) : [];
				return [...running, ...history];
			} catch (err) {
				bridgeLog.warn("plugin_provider_failed", { provider: "conversationLister", err });
				return [];
			}
		};
		(pm as any).conversationSearcher = async (query: string, limit?: number) => {
			try {
				const cs = pickClient() as PluginSearchClient | undefined;
				if (!cs || typeof cs.searchForPlugins !== "function") return [];
				return await cs.searchForPlugins(query, limit ?? 20);
			} catch (err) {
				bridgeLog.warn("plugin_provider_failed", { provider: "conversationSearcher", err });
				return [];
			}
		};
		(pm as any).conversationWriter = async (id: string, text: string) => {
			try {
				const cs = pickClient() as PluginWriteClient | undefined;
				if (!cs || typeof cs.writeForPlugins !== "function")
					return { ok: false, error: "当前引擎不支持对话投递（仅标准 pi 引擎）" };
				return await cs.writeForPlugins(id, text);
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		};
		(pm as any).modelLister = async () => {
			try {
				const cs = pickClient() as PluginModelsClient | undefined;
				if (!cs || typeof cs.listModelsForPlugins !== "function") return [];
				return await cs.listModelsForPlugins();
			} catch (err) {
				bridgeLog.warn("plugin_provider_failed", { provider: "modelLister", err });
				return [];
			}
		};
		(pm as any).runSteerer = async (id: string, text: string) => {
			try {
				const cs = pickClient() as PluginSteerClient | undefined;
				if (!cs || typeof cs.steerForPlugins !== "function") return { ok: false, error: "not supported" };
				return await cs.steerForPlugins(id, text);
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		};
		(pm as any).runAborter = async (id: string) => {
			try {
				if (id.startsWith("pr-")) {
					const inst = ctx.getPiServiceInstance();
					if (!inst) return { ok: false, error: "not supported" };
					return await inst.abortPluginRun(id);
				}
				const cs = pickClient() as PluginAbortClient | undefined;
				if (!cs || typeof cs.abortForPlugins !== "function") return { ok: false, error: "not supported" };
				return await cs.abortForPlugins(id);
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		};
		(pm as any).llmProvider = async (pluginId: string, req: unknown) => {
			try {
				for (const s of ctx.activeEngines()) {
					if (s && typeof (s as any).completeForPlugins === "function") {
						return await (s as any).completeForPlugins(pluginId, (req ?? {}) as { prompt?: string });
					}
				}
				const svc = ctx.ensurePi() as unknown as {
					completeForPlugins?: (
						pluginId: string,
						req: { prompt?: string; system?: string; model?: string; maxChars?: number; timeoutMs?: number },
					) => Promise<{ ok: boolean; text?: string; model?: string; error?: string }>;
				};
				if (typeof svc.completeForPlugins !== "function") return { ok: false, error: "当前引擎不支持 LLM 直调" };
				return await svc.completeForPlugins(pluginId, (req ?? {}) as { prompt?: string });
			} catch (err) {
				return { ok: false, error: (err as Error).message };
			}
		};
	}

	// ── 引擎生命周期回调接入插件系统（工具事件 / 护栏 / 工具、命令、后台任务来源 / 工作区变更）──
	const wireEngineHooks = (svc: any): void => {
		svc.onNotificationEvent = async (event: any) => {
			const results = await Promise.allSettled([
				ctx.mobilePush.handleEvent(event),
				ctx.deviceCenter.publishMobileNotification(event),
			]);
			for (const result of results) {
				if (result.status === "rejected") {
					bridgeLog.warn("notification_queue_failed", {
						error: result.reason instanceof Error ? result.reason.message.slice(0, 500) : "unknown error",
					});
				}
			}
		};
		svc.onToolEvent = (ev: any) => pluginMgr.emitToolEvent(ev);
		svc.toolGuard = {
			pre: (req: any, lang: any) => pluginMgr.evaluateToolPre(req, lang),
			post: (req: any, lang: any) => pluginMgr.evaluateToolPost(req, lang),
		};
		svc.onRunEvent = (ev: any) => pluginMgr.emitRunEvent(ev);
		svc.onConversationChanged = () => pluginMgr.emitConversationChanged();
		svc.onClientModelChanged = (snap: any) => pluginMgr.emitClientModelChanged(snap);
		svc.pluginToolsProvider = (cwd: any) => [
			...pluginMgr.getAgentTools(),
			...(cwd ? ctx.getMcpProjects().getTools(cwd) : []),
		];
		svc.pluginCommandsProvider = () => pluginMgr.listCommands();
		svc.pluginBgTasksProvider = () => pluginMgr.bgTasks();
		svc.pluginStopBgTask = (taskId: any) => pluginMgr.stopPluginBgTask(taskId);
		svc.onClientCwdChanged = (cwd: any, roots: any) => {
			pluginMgr.notifyCwd(cwd);
			pluginMgr.notifyWorkspaceRoots(roots);
		};
		svc.onQuit = ctx.getScheduleQuit();
		if ("schedulerStore" in svc) {
			(svc as any).schedulerStore = ctx.getScheduler();
		}
	};

	// ── 常驻插件执行者 boot 注册（须在 scheduler 执行者之后调用，保持启动顺序）──
	function registerAlwaysOnExecutor(): void {
		// 只影响 boot 期插件诊断文案的语言（无客户端时取不到 cs.getLang()），复用 PI_WEB_LOCALE。
		const bootLang = (): string => process.env.PI_WEB_LOCALE?.trim() || "zh";
		ctx.backgroundExecutors.register({
			id: "plugins:always-on",
			kind: "boot",
			// 激活失败通常是暂时的（数据目录瞬断 / 外部依赖未就绪）：5min 冷却、最多 3 次，之后只报警。
			restart: "on-failure",
			start: async () => {
				const plugins = await pluginMgr.rescanAlwaysOn(bootLang);
				const alwaysOn = plugins.filter((p: any) => p.alwaysOn === true);
				const failed = alwaysOn.filter((p: any) => p.error);
				if (failed.length > 0) {
					throw new Error(
						`${failed.length}/${alwaysOn.length} alwaysOn plugin(s) failed: ${failed.map((p: any) => p.id).join(", ")}`,
					);
				}
			},
			health: () => {
				const loaded = pluginMgr.alwaysOnSnapshot();
				const broken = loaded.filter((p: any) => !p.active);
				// 出站/入站的死信与积压是「静默失败」的唯一可观测出口，一起进 health。
				const delivery = pluginMgr.deliveryStats();
				const deadLetters = delivery.totalDead;
				return {
					ok: broken.length === 0,
					detail:
						broken.length > 0
							? `${broken.length}/${loaded.length} alwaysOn plugin(s) not active: ${broken.map((p: any) => p.id).join(", ")}`
							: `${loaded.length} alwaysOn plugin(s) active; outbox queued ${delivery.totalQueued}, dead letters ${deadLetters}`,
					stats: {
						active: loaded.length - broken.length,
						total: loaded.length,
						ids: loaded.map((p: any) => p.id),
						outbox: delivery.plugins,
						outboxQueued: delivery.totalQueued,
						deadLetters,
					},
				};
			},
		});
	}

	// ── 插件市场目录预同步（启动时后台执行，不阻断监听）──
	function startCatalogSync(): void {
		const OFFICIAL_PLUGIN_CATALOG_URL = "https://xing-shuyin.github.io/pi-web-ui-plugins/catalog.json";
		const BOOT_CATALOG_URL =
			process.env.PI_WEB_PLUGIN_CATALOG_URL === undefined
				? OFFICIAL_PLUGIN_CATALOG_URL
				: process.env.PI_WEB_PLUGIN_CATALOG_URL.trim();
		const bootCatalogDisabled = !BOOT_CATALOG_URL || /^(0|off|false|no)$/i.test(BOOT_CATALOG_URL);
		const autoInstall = /^(1|true|yes)$/i.test(process.env.PI_WEB_PLUGIN_CATALOG_INSTALL ?? "");
		if (bootCatalogDisabled) return;
		void syncPluginCatalog(
			BOOT_CATALOG_URL,
			{ install: autoInstall },
			{
				customCatalogPath: pluginMgr.customCatalogPath,
				communityCatalogPath: pluginMgr.communityCatalogPath,
				pluginsDir: join(ctx.dataDir, "plugins"),
				installer: ctx.pluginInstaller,
				afterWrite: () => (autoInstall ? reloadPluginsAndPush() : pluginMgr.pushCatalog()),
			},
		).then((r) => {
			if (!r.ok) {
				bridgeLog.warn("plugin_catalog_sync_failed", {
					error: String(r.error ?? "unknown").slice(0, 500),
				});
				return;
			}
			if (autoInstall) {
				const bad = (r.installed ?? []).filter((i) => !i.ok);
				if (bad.length > 0) {
					bridgeLog.warn("plugin_catalog_install_failed", {
						failedCount: bad.length,
						installedCount: (r.installed ?? []).length,
						failedIds: bad.map((i) => i.id).slice(0, 20),
					});
				}
				console.log(
					`[catalog] 插件目录预同步完成：安装 ${(r.installed ?? []).length - bad.length} 成功 / ${bad.length} 失败` +
						(bad.length ? `：${bad.map((i) => `${i.id}(${i.error ?? "?"})`).join("；")}` : ""),
				);
			} else {
				console.log(`[catalog] 插件市场列表预同步完成（共 ${(r.entries ?? []).length} 个条目，按需安装）`);
			}
		});
	}

	return {
		reloadPluginsAndPush,
		pushPluginGrants,
		pushPluginPermissions,
		findDomConsentById,
		confirmPluginInstallHelper,
		pendingPathRequests,
		pendingPermissionRequests,
		pendingDomConsents,
		wireEngineHooks,
		registerAlwaysOnExecutor,
		startCatalogSync,
	};
}
