/**
 * 引擎热切换与引擎管理 WS 处理器（switch_engine / update_engine / uninstall_engine / check_engines）。
 *
 * 从 `server/index.ts` 的 `wss.on('connection')` 纯结构抽离，行为零变化：
 * 连接级闭包状态（clientId / closed / attachGen / attachDone / pending）一律经 `WsEngineRoutesDeps`
 * 访问器转接，避免抽离后变成副本语义。
 */
import type { ClientMessage, EngineId, EngineStatus, ServerMessage } from "../protocol.js";
import { ENGINE_CATALOG, ENGINE_IDS, isEngineId } from "../engine-catalog.js";
import type { EngineService } from "../engine-service.js";
import { handleListCommands } from "../domains/host-capabilities.js";
import {
	ENGINE_PACKAGES,
	getCachedEngineStatuses,
	isEngineCachedInstalled,
	isEngineUninstalling,
	isEngineUpdating,
	probeAllEngines,
	probeEngine,
	resolveResidualCliPath,
	uninstallEngineBackground,
	updateEngineBackground,
} from "../engine-probe.js";
import type { MultiEngineBroker } from "../multi-engine.js";
import type { PluginManager } from "../plugins.js";
import { createLogger } from "../logger.js";

/** update_engine / uninstall_engine 共用的引擎展示名（原来两处各抄一份）。 */
const ENGINE_DISPLAY_NAMES: Record<string, { zh: string; en: string }> = {
	pi: { zh: "Pi", en: "Pi" },
	dsh: { zh: "DSH", en: "DSH" },
	claude: { zh: "Claude Code", en: "Claude Code" },
	codex: { zh: "Codex", en: "Codex" },
	durable: { zh: "Pi Durable", en: "Pi Durable" },
	"qoder-acp": { zh: "Qoder (ACP)", en: "Qoder (ACP)" },
	"cursor-acp": { zh: "Cursor (ACP)", en: "Cursor (ACP)" },
};

function resolveEngineDisplayName(engineId: string): { zh: string; en: string } {
	const explicit = ENGINE_DISPLAY_NAMES[engineId];
	if (explicit) return explicit;
	const catalogName = (ENGINE_CATALOG as Record<string, { name?: string } | undefined>)[engineId]?.name;
	if (catalogName) return { zh: catalogName, en: catalogName };
	return { zh: engineId.toUpperCase(), en: engineId.toUpperCase() };
}

const engineLog = createLogger("ws-engine");

export interface WsEngineRoutesDeps {
	/** 当前连接是否已握手拿到 clientId。 */
	clientId: () => string | null;
	isClosed: () => boolean;
	/** 连接级多引擎聚合路由器（未启用时为 null）。 */
	broker: () => MultiEngineBroker | null;
	ensureEngine: (engine: EngineId) => EngineService;
	resolveClientEngine: (clientId: string) => EngineId;
	setClientEngine: (clientId: string, engine: EngineId) => void;
	send: (msg: ServerMessage) => void;
	sendShared: (msg: ServerMessage) => void;
	/** 连接级 ready 包构造（引擎 / capabilities / 版本号都在调用方）。 */
	buildReady: (clientId: string) => ServerMessage;
	/** 挂载代数：每次切换/回滚前自增，用于丢弃过期回调。 */
	nextAttachGen: () => number;
	getAttachGen: () => number;
	setAttachDone: (done: boolean) => void;
	/** 握手期积压消息队列排空。 */
	drainPending: () => ClientMessage[];
	/** 排空后重新分发。 */
	dispatch: (msg: ClientMessage) => void;
	pluginMgr: () => PluginManager;
	managed: () => boolean;
	managedRefusal: (type: string, managed: boolean) => string | null;
	/** 把最新引擎状态广播给所有在线客户端。 */
	broadcastEngineStatuses: (list: EngineStatus[]) => void;
}

export interface WsEngineRoutes {
	handleSwitchEngine: (msg: Extract<ClientMessage, { type: "switch_engine" }>) => Promise<void>;
	handleUpdateEngine: (msg: Extract<ClientMessage, { type: "update_engine" }>) => Promise<void>;
	handleUninstallEngine: (msg: Extract<ClientMessage, { type: "uninstall_engine" }>) => Promise<void>;
	/** check_engines：按需强制重新探测并回推引擎状态。 */
	handleCheckEngines: (force?: boolean) => void;
}

export function createWsEngineRoutes(deps: WsEngineRoutesDeps): WsEngineRoutes {
	const { send, sendShared, ensureEngine, resolveClientEngine, setClientEngine } = deps;
	const handleSwitchEngine = async (msg: Extract<ClientMessage, { type: "switch_engine" }>): Promise<void> => {
		const targetEngine: EngineId | null = isEngineId(msg.engine) ? msg.engine : null;
		if (!targetEngine) {
			send({
				type: "notice",
				level: "error",
				text: `无效的引擎类型：${String(msg.engine)}（仅支持 ${ENGINE_IDS.join(" / ")}）`,
				textEn: `Invalid engine "${String(msg.engine)}" (supported: ${ENGINE_IDS.join(", ")})`,
			});
			return;
		}
		const clientId = deps.clientId();
		if (!clientId) return;

		const broker = deps.broker();
		if (broker) {
			const prevEngine = broker.getActiveEngine();
			if (prevEngine === targetEngine) {
				setClientEngine(clientId, targetEngine);
				return;
			}
			const isAgyCodingSibling = (e: EngineId): boolean => e === "agy" || e === "agy-acp";
			let siblingContext: { cwd: string; convId?: string; isEmptyDraft: boolean } | null = null;
			if (isAgyCodingSibling(prevEngine) && isAgyCodingSibling(targetEngine)) {
				const prevCs = ensureEngine(prevEngine).get(clientId);
				if (prevCs?.cwd) {
					const prevConvId = prevCs.activeConversationId?.();
					const prevMsgs = prevConvId ? prevCs.getMessagesOfConversation?.(prevConvId) : undefined;
					siblingContext = {
						cwd: prevCs.cwd,
						convId: prevConvId,
						isEmptyDraft: Boolean(prevConvId && Array.isArray(prevMsgs) && prevMsgs.length === 0),
					};
				}
			}
			const fromNewChat = Boolean(msg.fromNewChat && !msg.handoff);
			const newChatCwd = fromNewChat ? ensureEngine(prevEngine).get(clientId)?.cwd || undefined : undefined;
			let nextCs: Awaited<ReturnType<typeof broker.switchActiveEngine>> = null;
			try {
				nextCs = await broker.switchActiveEngine(targetEngine, {
					handoff: msg.handoff,
					...(fromNewChat ? { fromNewChat: true } : {}),
					...(newChatCwd ? { newChatCwd } : {}),
					...(siblingContext ? { skipRestoreLastSession: true } : {}),
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				engineLog.error("engine_switch_failed", {
					clientId,
					fromEngine: prevEngine,
					toEngine: targetEngine,
					error: message.slice(0, 500),
				});
				send({
					type: "notice",
					level: "error",
					text: `切换引擎 ${targetEngine.toUpperCase()} 失败：${message}`,
					textEn: `Failed to switch to engine ${targetEngine.toUpperCase()}: ${message}`,
				});
				return;
			}
			if (!nextCs || deps.isClosed()) return;
			if (!fromNewChat && siblingContext && typeof nextCs.adoptSiblingEngineContext === "function") {
				await nextCs
					.adoptSiblingEngineContext(siblingContext.cwd, siblingContext.convId, {
						isEmptyDraft: siblingContext.isEmptyDraft,
					})
					.catch(() => {});
			}
			// 复用 TTL 缓存的探测结果，避免每次切换引擎额外派生 CLI 子进程
			const resolveBrokerProbe = () => probeEngine(targetEngine, false);
			if (targetEngine === "claude") {
				void resolveBrokerProbe().then((probe) => {
					if (!probe.installed) {
						nextCs.emitNotice(
							"warning",
							"已热切换至 Claude Code 引擎。检测到未安装 Claude Code CLI，请在终端执行 npm i -g @anthropic-ai/claude-code 安装并运行 claude 完成登录。",
							"Switched to Claude Code engine. Claude Code CLI not found; run: npm i -g @anthropic-ai/claude-code and log in with claude.",
						);
					}
				});
			} else if (
				targetEngine === "agy" ||
				targetEngine === "agy-acp" ||
				targetEngine === "agy-quick" ||
				targetEngine === "agy-q"
			) {
				const label =
					targetEngine === "agy-q"
						? "AGY (极简 · 原生)"
						: targetEngine === "agy-quick"
							? "AGY (极简 · ACP)"
							: targetEngine === "agy-acp"
								? "AGY (ACP)"
								: "AGY (原生)";
				void resolveBrokerProbe().then((probe) => {
					if (!probe.installed) {
						nextCs.emitNotice(
							"warning",
							`已切换至 ${label} 引擎，但未检测到 agy CLI，请先安装并登录 agy。`,
							`Switched to ${label} engine, but agy CLI was not found.`,
						);
					}
				});
			} else if (targetEngine === "qoder-acp") {
				void resolveBrokerProbe().then((probe) => {
					if (!probe.installed) {
						nextCs.emitNotice(
							"warning",
							"已切换至 Qoder (ACP) 引擎，但未检测到 qodercli / qoder CLI，请先安装并完成登录。",
							"Switched to Qoder (ACP) engine, but qodercli / qoder CLI was not found. Please install and log in first.",
						);
					}
				});
			} else if (targetEngine === "cursor-acp") {
				void resolveBrokerProbe().then((probe) => {
					if (!probe.installed) {
						nextCs.emitNotice(
							"warning",
							"已切换至 Cursor (ACP) 引擎，但未检测到 agent / cursor-agent CLI，请先安装并完成登录。",
							"Switched to Cursor (ACP) engine, but agent / cursor-agent CLI was not found. Please install and log in first.",
						);
					}
				});
			}
			return;
		}

		let preProbedVersion: string | undefined;
		let didPreProbe = false;
		if (targetEngine !== "pi") {
			// 若缓存已确认安装或目标引擎已有活跃会话，直接放行热切换，切屏后再异步校验，避免阻塞在 CLI --version
			const skipPreProbe = isEngineCachedInstalled(targetEngine) || Boolean(ensureEngine(targetEngine).get(clientId));
			if (!skipPreProbe) {
				const probe = await probeEngine(targetEngine);
				didPreProbe = true;
				preProbedVersion = probe.version;
				if (!probe.installed) {
					send({
						type: "notice",
						level: "warning",
						text: `引擎 ${targetEngine.toUpperCase()} 尚未安装全局包（${probe.packageName ?? targetEngine}），请先安装后再切换`,
						textEn: `Engine ${targetEngine.toUpperCase()} global package (${probe.packageName ?? targetEngine}) is not installed; please install it before switching`,
					});
					return;
				}
			}
		}

		const prevEngine = resolveClientEngine(clientId);
		if (prevEngine === targetEngine) {
			setClientEngine(clientId, targetEngine);
			return;
		}

		// agy 与 agy-acp 同属编码模式且共用底层会话目录，互切时采集当前工作区与激活会话以便无缝带入；agy-quick 保持独立工作目录，不继承编码工作区
		const isAgyCodingSibling = (e: EngineId): boolean => e === "agy" || e === "agy-acp";
		let siblingContext: { cwd: string; convId?: string; isEmptyDraft: boolean } | null = null;
		if (isAgyCodingSibling(prevEngine) && isAgyCodingSibling(targetEngine)) {
			const prevCs = ensureEngine(prevEngine).get(clientId);
			if (prevCs?.cwd) {
				const prevConvId = prevCs.activeConversationId?.();
				const prevMsgs = prevConvId ? prevCs.getMessagesOfConversation?.(prevConvId) : undefined;
				siblingContext = {
					cwd: prevCs.cwd,
					convId: prevConvId,
					isEmptyDraft: Boolean(prevConvId && Array.isArray(prevMsgs) && prevMsgs.length === 0),
				};
			}
		}

		try {
			ensureEngine(prevEngine).detach(clientId, send);
		} catch {}
		setClientEngine(clientId, targetEngine);
		deps.setAttachDone(false);
		if (!deps.isClosed()) {
			send(deps.buildReady(clientId));
		}
		const cid = clientId;
		const nextSvc = ensureEngine(targetEngine);
		const switchGen = deps.nextAttachGen();
		nextSvc
			.attach(cid, send, sendShared)
			.then(async (newCs) => {
				if (deps.isClosed()) {
					nextSvc.detach(cid, send);
					return;
				}
				if (switchGen !== deps.getAttachGen()) {
					nextSvc.detach(cid, send);
					return;
				}
				// 在首屏快照发出前先同步同族引擎的目录与激活会话，避免先闪出旧实例缓存的无关目录或旧会话
				if (siblingContext && typeof newCs.adoptSiblingEngineContext === "function") {
					await newCs
						.adoptSiblingEngineContext(siblingContext.cwd, siblingContext.convId, {
							isEmptyDraft: siblingContext.isEmptyDraft,
						})
						.catch(() => {});
					if (deps.isClosed() || switchGen !== deps.getAttachGen()) {
						nextSvc.detach(cid, send);
						return;
					}
				}
				nextSvc.applyPluginCommandCatalog();
				newCs.pushSettings(); // 先推设置再推快照，避免首帧目标条晚一帧撑开 padding 跳动
				newCs.flushSnapshot(true);
				void newCs.refreshSessions();
				void newCs.pushProjects();
				void newCs.models.listModels();
				// 切换引擎后立即推送全局快捷命令列表（命令已改为全局持久化，不再依赖当前引擎/工作区）
				void handleListCommands(newCs.cwd, send);
				const pm = deps.pluginMgr();
				pm.ensureLoaded(() => newCs.getLang())
					.then((plugins) => {
						if (deps.isClosed()) return;
						send({ type: "plugins", plugins, epoch: pm.epoch });
						send({ type: "plugin_panel_items", groups: pm.panelGroups() });
					})
					.catch(() => {});
				deps.setAttachDone(true);
				for (const m of deps.drainPending()) deps.dispatch(m);
				const resolveSwitchProbe = () =>
					didPreProbe
						? Promise.resolve({ installed: true, version: preProbedVersion })
						: probeEngine(targetEngine, true);

				if (targetEngine === "claude") {
					void resolveSwitchProbe().then((probe) => {
						if (!probe.installed) {
							newCs.emitNotice(
								"warning",
								"已热切换至 Claude Code 引擎。检测到未安装 Claude Code CLI，请在终端执行 npm i -g @anthropic-ai/claude-code 安装并运行 claude 完成登录。",
								"Switched to Claude Code engine. Claude Code CLI not found; run: npm i -g @anthropic-ai/claude-code and log in with claude.",
							);
						} else {
							newCs.emitNotice(
								"info",
								"已热切换至 Claude Code 引擎（已连接本地 CLI 登录态，无需在页面配置 API Key）",
								"Switched to Claude Code engine (connected to local CLI login session, no API Key needed)",
							);
						}
					});
				} else if (targetEngine === "dsh") {
					newCs.emitNotice(
						"info",
						"已热切换至 DSH 引擎（其他引擎后台会话保持运行，可随时切回）",
						"Switched to DSH engine in-place (other background conversations keep running)",
					);
				} else if (
					targetEngine === "agy" ||
					targetEngine === "agy-acp" ||
					targetEngine === "agy-quick" ||
					targetEngine === "agy-q"
				) {
					const label =
						targetEngine === "agy-q"
							? "AGY (极简 · 原生)"
							: targetEngine === "agy-quick"
								? "AGY (极简 · ACP)"
								: targetEngine === "agy-acp"
									? "AGY (ACP)"
									: "AGY (原生)";
					void resolveSwitchProbe().then((probe) => {
						if (!probe.installed) {
							newCs.emitNotice(
								"warning",
								`已切换至 ${label} 引擎，但未检测到 agy CLI，请先安装并登录 agy。`,
								`Switched to ${label} engine, but agy CLI was not found.`,
							);
						} else {
							newCs.emitNotice(
								"info",
								`已热切换至 ${label} 引擎（agy ${probe.version ?? ""}）`,
								`Switched to ${label} engine (agy ${probe.version ?? ""})`,
							);
						}
					});
				} else if (targetEngine === "codebuddy-acp") {
					void resolveSwitchProbe().then((probe) => {
						if (!probe.installed) {
							newCs.emitNotice(
								"warning",
								"已切换至 CodeBuddy (ACP) 引擎，但 codebuddy CLI 探测失败，请确认已安装并完成登录。",
								"Switched to CodeBuddy (ACP), but codebuddy CLI probe failed. Please verify installation and login.",
							);
						} else {
							newCs.emitNotice(
								"info",
								`已热切换至 CodeBuddy (ACP) 引擎（codebuddy ${probe.version ?? ""}）`,
								`Switched to CodeBuddy (ACP) engine (codebuddy ${probe.version ?? ""})`,
							);
						}
					});
				} else if (targetEngine === "qoder-acp") {
					void resolveSwitchProbe().then((probe) => {
						if (!probe.installed) {
							newCs.emitNotice(
								"warning",
								"已切换至 Qoder (ACP) 引擎，但 qodercli CLI 探测失败，请确认已安装并完成登录。",
								"Switched to Qoder (ACP), but qodercli CLI probe failed. Please verify installation and login.",
							);
						} else {
							newCs.emitNotice(
								"info",
								`已热切换至 Qoder (ACP) 引擎（qodercli ${probe.version ?? ""}）`,
								`Switched to Qoder (ACP) engine (qodercli ${probe.version ?? ""})`,
							);
						}
					});
				} else if (targetEngine === "cursor-acp") {
					void resolveSwitchProbe().then((probe) => {
						if (!probe.installed) {
							newCs.emitNotice(
								"warning",
								"已切换至 Cursor (ACP) 引擎，但 agent / cursor-agent CLI 探测失败，请确认已安装并完成登录。",
								"Switched to Cursor (ACP), but agent / cursor-agent CLI probe failed. Please verify installation and login.",
							);
						} else {
							newCs.emitNotice(
								"info",
								`已热切换至 Cursor (ACP) 引擎（Cursor CLI ${probe.version ?? ""}）`,
								`Switched to Cursor (ACP) engine (Cursor CLI ${probe.version ?? ""})`,
							);
						}
					});
				} else {
					newCs.emitNotice(
						"info",
						"已热切换至 pi 引擎（其他引擎后台会话保持运行，可随时切回）",
						"Switched to pi engine in-place (other background conversations keep running)",
					);
				}
			})
			.catch((err: unknown) => {
				engineLog.error("engine_attach_failed", {
					clientId: cid,
					fromEngine: prevEngine,
					toEngine: targetEngine,
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
				setClientEngine(cid, prevEngine);
				const rollbackGen = deps.nextAttachGen();
				ensureEngine(prevEngine)
					.attach(cid, send, sendShared)
					.then((rollbackCs) => {
						if (deps.isClosed() || rollbackGen !== deps.getAttachGen()) {
							ensureEngine(prevEngine).detach(cid, send);
							return;
						}
						rollbackCs.flushSnapshot(true);
						deps.setAttachDone(true);
						for (const m of deps.drainPending()) deps.dispatch(m);
					})
					.catch((rollbackErr) => {
						engineLog.warn("engine_switch_rollback_failed", {
							clientId: cid,
							prevEngine,
							error:
								rollbackErr instanceof Error ? rollbackErr.message.slice(0, 500) : String(rollbackErr).slice(0, 500),
						});
						deps.setAttachDone(true);
					});
				send({
					type: "notice",
					level: "error",
					text: `切换引擎失败，已恢复至 ${prevEngine} 引擎：${(err as Error).message}`,
					textEn: `Failed to switch engine, rolled back to ${prevEngine}: ${(err as Error).message}`,
				});
			});
	};

	const handleUpdateEngine = async (msg: Extract<ClientMessage, { type: "update_engine" }>): Promise<void> => {
		const targetEngine = String(msg.engineId || "").trim();
		const meta = ENGINE_PACKAGES[targetEngine];
		if (!meta || !meta.packageName) {
			// 区分未知引擎与已知但不走 npm 托管的引擎（agy 系列 / cursor-acp），避免误报「未知引擎」
			const known = isEngineId(targetEngine);
			const name = resolveEngineDisplayName(targetEngine);
			send({
				type: "notice",
				level: "error",
				text: known ? `引擎「${name.zh}」不支持一键更新，请手动更新` : `不支持或未知的引擎「${targetEngine}」`,
				textEn: known
					? `Engine "${name.en}" does not support one-click update; please update it manually`
					: `Unsupported or unknown engine "${targetEngine}"`,
			});
			return;
		}

		const refusal = deps.managedRefusal("update_engine", deps.managed());
		if (refusal) {
			send({ type: "notice", level: "error", text: refusal });
			return;
		}

		if (isEngineUpdating(targetEngine)) {
			send({
				type: "notice",
				level: "warning",
				text: `引擎「${targetEngine.toUpperCase()}」正在后台更新中，请稍候…`,
				textEn: `Engine "${targetEngine.toUpperCase()}" is already updating, please wait…`,
			});
			return;
		}

		const displayName = resolveEngineDisplayName(targetEngine);
		const broadcastStatuses = deps.broadcastEngineStatuses;

		send({
			type: "notice",
			level: "info",
			text: `正在后台更新 ${displayName.zh} 引擎（npm i -g ${meta.packageName}@latest）…`,
			textEn: `Updating ${displayName.en} engine in background (npm i -g ${meta.packageName}@latest)…`,
		});

		const updatePromise = updateEngineBackground(targetEngine);
		broadcastStatuses(getCachedEngineStatuses());

		const res = await updatePromise;
		const freshEngines = await probeAllEngines(true);
		broadcastStatuses(freshEngines);

		if (res.ok) {
			const needsRestartHint = targetEngine === "pi";
			send({
				type: "notice",
				level: "info",
				text: needsRestartHint
					? `✅ ${displayName.zh} 引擎更新完成，重启服务后生效`
					: `✅ ${displayName.zh} 引擎更新完成`,
				textEn: needsRestartHint
					? `✅ ${displayName.en} engine updated successfully, restart the service to take effect`
					: `✅ ${displayName.en} engine updated successfully`,
			});
		} else {
			const detail = res.error || (res.output ? res.output.slice(-200) : "");
			engineLog.warn("engine_update_failed", {
				engine: targetEngine,
				error: detail.slice(0, 500),
			});
			send({
				type: "notice",
				level: "error",
				text: `❌ ${displayName.zh} 引擎更新失败${detail ? `：${detail}` : ""}`,
				textEn: `❌ Failed to update ${displayName.en} engine${detail ? `: ${detail}` : ""}`,
			});
		}
	};

	const handleUninstallEngine = async (msg: Extract<ClientMessage, { type: "uninstall_engine" }>): Promise<void> => {
		const targetEngine = String(msg.engineId || "").trim();
		if (targetEngine === "pi") {
			send({
				type: "notice",
				level: "error",
				text: "Pi 为内置核心引擎，不支持卸载",
				textEn: "Pi is the built-in core engine and cannot be uninstalled",
			});
			return;
		}

		const meta = ENGINE_PACKAGES[targetEngine];
		if (!meta || !meta.packageName) {
			// 区分未知引擎与已知但不走 npm 托管的引擎（agy 系列 / cursor-acp），避免误报「未知引擎」
			const known = isEngineId(targetEngine);
			const name = resolveEngineDisplayName(targetEngine);
			send({
				type: "notice",
				level: "error",
				text: known ? `引擎「${name.zh}」不支持一键卸载，请手动卸载` : `不支持或未知的引擎「${targetEngine}」`,
				textEn: known
					? `Engine "${name.en}" does not support one-click uninstall; please uninstall it manually`
					: `Unsupported or unknown engine "${targetEngine}"`,
			});
			return;
		}

		const refusal = deps.managedRefusal("uninstall_engine", deps.managed());
		if (refusal) {
			send({ type: "notice", level: "error", text: refusal });
			return;
		}

		if (isEngineUpdating(targetEngine)) {
			send({
				type: "notice",
				level: "warning",
				text: `引擎「${targetEngine.toUpperCase()}」正在后台更新中，请稍候再试`,
				textEn: `Engine "${targetEngine.toUpperCase()}" is currently updating, please wait…`,
			});
			return;
		}

		if (isEngineUninstalling(targetEngine)) {
			send({
				type: "notice",
				level: "warning",
				text: `引擎「${targetEngine.toUpperCase()}」正在后台卸载中，请稍候…`,
				textEn: `Engine "${targetEngine.toUpperCase()}" is already uninstalling, please wait…`,
			});
			return;
		}

		const displayName = resolveEngineDisplayName(targetEngine);
		const broadcastStatuses = deps.broadcastEngineStatuses;

		send({
			type: "notice",
			level: "info",
			text: `正在后台卸载 ${displayName.zh} 引擎（npm uninstall -g ${meta.packageName}）…`,
			textEn: `Uninstalling ${displayName.en} engine in background (npm uninstall -g ${meta.packageName})…`,
		});

		const uninstallPromise = uninstallEngineBackground(targetEngine);
		broadcastStatuses(getCachedEngineStatuses());

		const res = await uninstallPromise;
		const freshEngines = await probeAllEngines(true);
		broadcastStatuses(freshEngines);

		if (res.ok) {
			// 卸载后仍被探测为已安装：npm 包已卸但 PATH 中还有原生/手动安装的同名 CLI，明确提示残留位置
			const stillInstalled = freshEngines.find((e) => e.id === targetEngine)?.installed === true;
			if (stillInstalled) {
				const residualCliPath = resolveResidualCliPath(targetEngine);
				const cliName = isEngineId(targetEngine) ? ENGINE_CATALOG[targetEngine].cliCommand : null;
				const cliLabel = cliName ? `${cliName} CLI` : "引擎 CLI";
				const where = residualCliPath ? `（${residualCliPath}）` : "";
				send({
					type: "notice",
					level: "warning",
					text: `⚠️ 已卸载 ${displayName.zh} 的 npm 包，但系统仍检测到 ${cliLabel}${where}，可能来自原生/手动安装，请手动卸载`,
					textEn: `⚠️ Uninstalled the npm package for ${displayName.en}, but the ${cliLabel} is still detected${residualCliPath ? ` (${residualCliPath})` : ""}. It may be a native/manual install; please remove it manually`,
				});
			} else {
				send({
					type: "notice",
					level: "info",
					text: `✅ ${displayName.zh} 引擎卸载完成`,
					textEn: `✅ ${displayName.en} engine uninstalled successfully`,
				});
			}
		} else {
			const detail = res.error || (res.output ? res.output.slice(-200) : "");
			engineLog.warn("engine_uninstall_failed", {
				engine: targetEngine,
				error: detail.slice(0, 500),
			});
			send({
				type: "notice",
				level: "error",
				text: `❌ ${displayName.zh} 引擎卸载失败${detail ? `：${detail}` : ""}`,
				textEn: `❌ Failed to uninstall ${displayName.en} engine${detail ? `: ${detail}` : ""}`,
			});
		}
	};
	const handleCheckEngines = (force?: boolean): void => {
		// 强制重探安装状态但沿用 npm registry 版本缓存，避免设置页轮询反复请求外部网络
		void probeAllEngines(force, false).then((engines) => {
			if (!deps.isClosed()) deps.send({ type: "engines_status", engines });
		});
	};

	return { handleSwitchEngine, handleUpdateEngine, handleUninstallEngine, handleCheckEngines };
}
