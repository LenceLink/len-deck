/**
 * WS 连接的 hello 握手与消息分发（从 `server/index.ts` 的 `wss.on('connection')` 抽离）。
 *
 * 连接级可变状态都经 `WsHelloContext`（由 `ws-connection.ts` 创建的同对象）读写，
 * 避免抽离后变成副本语义；`dispatch` 的 Bot 能力校验（握手前入队重放补校验）保持单源。
 */
import { randomUUID } from "node:crypto";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { WebSocket, type WebSocketServer } from "ws";
import { QuiesceRejectedError } from "../contracts/agent-contracts.js";
import { handleCanvasMessage } from "../canvas/canvas-dispatch.js";
import type { CanvasOrchestrator } from "../canvas/canvas-orchestrator.js";
import type { HostNativeCliPasteContext } from "../contracts/host-command-context.js";
import type { ClientStateStore } from "../client-state.js";
import { configFilePath } from "../server-config.js";
import { botExecutionMessageAllowed } from "../device-center/bot-execution.js";
import {
	handleInteractiveResponseMessage,
	handlePlanAndGoalMessage,
	handleRemoteSshMessage,
	handleScheduleMessage,
	handleSessionLifecycleMessage,
} from "../dispatch-domain-handlers.js";
import { handlePluginMessage } from "../dispatch-plugin-handlers.js";
import { getCachedEngineStatuses, probeAllEngines } from "../engine-probe.js";
import type { EngineRuntime } from "../engine-runtime.js";
import type { DispatchSession, EngineService } from "../engine-service.js";
import { isLoopbackHost } from "../host-guard.js";
import { managedRefusal } from "../managed.js";
import type { MessageWindowConfig, MessageWindowTap } from "../message-window.js";
import { readMessageWindowConfig, resolveClientMessageWindowConfig } from "../message-window.js";
import type { MultiEngineBroker } from "../multi-engine.js";
import { materializeNativeCliReferences } from "../native-cli-references.js";
import type { PluginInstaller } from "../plugin-installer.js";
import type { PluginManager } from "../plugins.js";
import { PROTOCOL_VERSION } from "../protocol-version.js";
import type { ClientMessage, ServerMessage, ServiceSupervisor, UiServiceInfo } from "../protocol.js";
import type { RemoteSshService } from "../remote-ssh-service.js";
import type { PluginBridge } from "../routes/plugin-bridge-routes.js";
import { dispatchInlineMessage } from "../routes/ws-dispatch-routes.js";
import type { WsEngineRoutes } from "../routes/ws-engine-routes.js";
import {
	BG_SERVER_HOST_COMMAND_HANDLERS,
	FILE_HOST_COMMAND_HANDLERS,
	SCM_HOST_COMMAND_HANDLERS,
} from "../routes/dispatch/dispatch-files.js";
import { MODEL_PROVIDER_HOST_COMMAND_HANDLERS } from "../routes/dispatch/dispatch-models.js";
import { SANDBOX_HOST_COMMAND_HANDLERS } from "../routes/dispatch/dispatch-sandbox.js";
import {
	PRESET_AND_DSH_HOST_COMMAND_HANDLERS,
	SETTINGS_HOST_COMMAND_HANDLERS,
} from "../routes/dispatch/dispatch-settings.js";
import { TERMINAL_HOST_COMMAND_HANDLERS } from "../routes/dispatch/dispatch-terminal.js";
import { buildHostCommandContext, dispatchHostCommand } from "../routes/dispatch/host-command-bus.js";
import type { SchedulerStore } from "../scheduler-tasks.js";
import type { parseTabs } from "../tabs.js";
import { tabsRefusal } from "../tabs.js";
import type { UnifiedSessionIndex } from "../unified-sessions.js";
import { validateClientId } from "../ws-client-id.js";
import type { PendingCommandQueue } from "../ws-pending-queue.js";
import { refuse } from "../ws-refusal.js";
import { clampAbortOnDisconnectMs, type DisconnectAbortRegistry } from "./ws-disconnect-abort.js";
import { createLogger } from "../logger.js";

const helloLog = createLogger("ws");

const ATTACH_SLOW_NOTICE_MS = 8_000;
const UNBIND_SHARED_MSG_TYPES = new Set(
	"new_chat,new_cli_chat,switch_session,switch_conversation,open_scheduled_conversation,open_shared_conversation,attach_conversation,take_over_conversation,set_cwd".split(
		",",
	),
);
const BROKER_ROUTED_MSG_TYPES = new Set(
	"prompt,new_chat,new_cli_chat,switch_conversation,switch_session,take_over_conversation,open_shared_conversation,attach_conversation,set_room_mode,dismiss_conversation,rename_conversation,pin_conversation,delete_session,rename_session,pin_session,list_sessions,search_sessions,set_cwd,list_projects,remove_project".split(
		",",
	),
);

export interface WsHelloContext {
	ws: WebSocket;
	clientId: string | null;
	closed: boolean;
	helloTimer: ReturnType<typeof setTimeout>;
	pending: PendingCommandQueue;
	botCheckedMessages: WeakSet<ClientMessage>;
	attachDone: boolean;
	attachGen: number;
	broker: MultiEngineBroker | null;
	windowTap: MessageWindowTap;
	baseWindowConfig: MessageWindowConfig;
	send: (msg: ServerMessage) => void;
	sendShared: (msg: ServerMessage) => void;
	applyDomConsent: (pluginId: string, granted: boolean) => void;
	/** 若客户端在 hello 中声明了断连宽限自动中止，记录钳制后的毫秒数；普通浏览器为 null */
	abortOnDisconnectMs: number | null;
}

export interface WsHelloDeps {
	service: EngineService;
	runtime: EngineRuntime;
	pluginMgr: PluginManager;
	pluginInstaller: PluginInstaller;
	pluginBridge: PluginBridge;
	scheduler: SchedulerStore;
	remoteSshService: RemoteSshService;
	canvasOrchestrator: CanvasOrchestrator;
	sharedStateStore: ClientStateStore;
	unifiedSessionIndex: UnifiedSessionIndex;
	wss: WebSocketServer;
	dataDir: string;
	cwd: string;
	host: string;
	managed: boolean;
	tabs: ReturnType<typeof parseTabs>;
	originSupervisor: ServiceSupervisor | null;
	scheduleQuit: () => boolean;
	getAuthToken: () => string;
	autoGeneratedToken: string;
	allowInsecureNoAuth: boolean;
	serverRunId: string;
	buildId: () => string;
	appVersion: () => string;
	serviceInfo: UiServiceInfo | null;
	disconnectAbort?: DisconnectAbortRegistry;
}

export interface WsHelloDispatch {
	dispatch: (msg: ClientMessage, wireBytes?: number) => void;
	handleIncoming: (msg: ClientMessage, wireBytes?: number) => void;
	readyMsg: (cid: string) => ServerMessage;
}

export function createWsHelloDispatch(
	ctx: WsHelloContext,
	deps: WsHelloDeps,
	engineRoutes: WsEngineRoutes,
): WsHelloDispatch {
	const { ws, pending, botCheckedMessages, windowTap, baseWindowConfig } = ctx;
	const { service, runtime, pluginMgr, sharedStateStore } = deps;
	const { ensureEngine, resolveClientEngine, setClientEngine } = runtime;
	const { dataDir: DATA_DIR, cwd: CWD, pluginBridge } = deps;

	const dispatch = (msg: ClientMessage, wireBytes?: number): void => {
		if (!ctx.clientId) {
			if (!pending.push(msg, wireBytes)) {
				helloLog.warn("ws_pending_overflow", {
					phase: "pre_hello",
					msgType: msg.type,
					pendingSize: pending.size,
					wireBytes: wireBytes ?? null,
				});
				ws.close(1009, "Pending command budget exceeded");
			}
			return;
		}
		const clientId = ctx.clientId;
		if (ctx.closed || ws.readyState !== WebSocket.OPEN) return;
		// 握手前入队的消息在 hello 之后重放：此时 clientId 才确定，必须补做 Bot 能力校验，
		// 不能因为没走 ws.on("message") 的握手前检查就绕过白名单。
		if (!botCheckedMessages.has(msg)) {
			try {
				if (!botExecutionMessageAllowed(clientId, msg.type, msg)) {
					ws.close(1008, "Bot control command denied");
					return;
				}
			} catch {
				ws.close(1008, "Invalid Bot execution capability");
				return;
			}
			botCheckedMessages.add(msg);
		}

		if (msg.type === "switch_engine") {
			// 切引擎纳入 broker 串行协调通道，消除 switchActiveEngine 与在途 switch_session/prompt 并发改 activeEngine 的竞态
			const runSwitch = async () => {
				if (ctx.closed || ws.readyState !== WebSocket.OPEN) return;
				// 切引擎前先解除任意引擎上的共享会话绑定，防止残留只读视图锁死页面
				service.closeSharedConversation?.(clientId);
				await engineRoutes.handleSwitchEngine(msg);
			};
			const onSwitchError = (err: unknown) => {
				if (ctx.closed) return;
				const message = err instanceof Error ? err.message : String(err);
				helloLog.warn("ws_switch_engine_failed", { clientId, error: message.slice(0, 500) });
			};
			if (ctx.broker) {
				void ctx.broker.runSerialized(runSwitch).catch(onSwitchError);
			} else {
				void runSwitch().catch(onSwitchError);
			}
			return;
		}

		// 视图附着序号透传：仅对直接由本端会话承接的切换类消息记录 viewSeq；
		// attach_conversation / open_shared_conversation 需等 broker 路由完成、目标引擎真正 attachViewer 时再写入，
		// 否则旧会话的在途 delta 会被立刻打上新 viewSeq 并提前终结前端过渡。
		if (
			(msg.type === "switch_conversation" || msg.type === "switch_session") &&
			typeof (msg as { viewSeq?: unknown }).viewSeq === "number"
		) {
			service.recordViewSeq?.(ctx.clientId, (msg as { viewSeq: number }).viewSeq);
		}

		if (msg.type === "update_engine") {
			void engineRoutes.handleUpdateEngine(msg);
			return;
		}

		if (msg.type === "uninstall_engine") {
			void engineRoutes.handleUninstallEngine(msg);
			return;
		}

		if (msg.type === "check_engines") {
			engineRoutes.handleCheckEngines(msg.force);
			return;
		}

		const cs = ctx.broker?.getActiveSession() ?? service.get(ctx.clientId);
		if (!cs || !ctx.attachDone) {
			if (!pending.push(msg, wireBytes)) {
				helloLog.warn("ws_pending_overflow", {
					phase: "attach_pending",
					clientId: ctx.clientId,
					msgType: msg.type,
					pendingSize: pending.size,
					wireBytes: wireBytes ?? null,
				});
				ws.close(1009, "Pending command budget exceeded");
			}
			return;
		}
		if (msg.type === "load_earlier_messages") {
			const sharedTarget = service.sharedConversationTarget?.(ctx.clientId);
			if (sharedTarget && msg.conversationId && msg.conversationId !== sharedTarget.conversationId) return;
			windowTap.setScope(
				sharedTarget
					? `shared:${JSON.stringify([sharedTarget.ownerClientId, sharedTarget.conversationId])}`
					: `local:${ctx.clientId}`,
			);
			let handled = windowTap.loadEarlier({
				count: msg.count,
				all: msg.all,
				conversationId: msg.conversationId,
				beforeId: msg.beforeId,
				before: msg.before,
				historyGeneration: msg.historyGeneration,
			});
			if (!handled && cs) {
				const shared = service.sharedConversationTarget?.(ctx.clientId);
				const historyOwner = shared?.owner ?? cs;
				const activeId =
					shared?.conversationId ??
					(typeof cs.activeConversationId === "function" ? cs.activeConversationId() : undefined);
				const convId = msg.conversationId || activeId;
				if (shared && convId !== shared.conversationId) return;
				const full = convId ? historyOwner.getMessagesOfConversation?.(convId) : undefined;
				if (convId && full && full.length > 0) {
					windowTap.rehydrate(convId, full, msg.before);
					handled = windowTap.loadEarlier({
						count: msg.count,
						all: msg.all,
						conversationId: convId,
						beforeId: msg.beforeId,
						before: msg.before,
						historyGeneration: msg.historyGeneration,
					});
				}
				if (!handled && (!msg.conversationId || msg.conversationId === activeId)) {
					if (!service.dispatchSharedConversationMessage?.(ctx.clientId, { type: "get_state" })) cs.flushSnapshot(true);
				}
			}
			return;
		}
		const refusal = managedRefusal(msg.type, deps.managed) ?? tabsRefusal(msg.type, deps.tabs);
		if (refusal) {
			// 请求型消息必须回它自己的结果包（notice 只是附加提示），否则等待方永久 loading。
			refuse(msg, { text: refusal, textEn: refusal, error: refusal }, ctx.send);
			return;
		}
		const cidForRoute = ctx.clientId;
		// 导航/切换类消息在进入多引擎 broker 之前统一解除跨引擎共享绑定，避免残留 pi 侧只读共享会话。
		if (UNBIND_SHARED_MSG_TYPES.has(msg.type)) service.closeSharedConversation?.(cidForRoute);
		if (ctx.broker && BROKER_ROUTED_MSG_TYPES.has(msg.type)) {
			void ctx.broker
				.routeMessage(msg)
				.then(({ handled, targetCs, targetService, rewrittenMsg }) => {
					if (!handled && targetCs && !ctx.closed) {
						dispatchToSession(rewrittenMsg ?? msg, targetCs, targetService ?? service, cidForRoute);
						if (msg.type === "switch_session" && (targetService ?? service).sharedConversationTarget?.(cidForRoute))
							ctx.broker?.clearPendingSessionTarget();
					}
				})
				.catch((err) => {
					if (ctx.closed) return;
					const message = err instanceof Error ? err.message : String(err);
					helloLog.warn("ws_broker_route_failed", {
						clientId: ctx.clientId ?? undefined,
						msgType: msg.type,
						error: message.slice(0, 500),
					});
					ctx.send({
						type: "notice",
						level: "error",
						text: `操作失败：${message}`,
						textEn: `Operation failed: ${message}`,
					});
				});
			return;
		}
		dispatchToSession(msg, cs, service, cidForRoute);
	};

	const dispatchToSession = (
		msg: ClientMessage,
		cs: DispatchSession,
		targetSvc: EngineService,
		clientId: string,
	): void => {
		try {
			if (targetSvc.dispatchSharedConversationMessage?.(clientId, msg)) return;
			if (handleInteractiveResponseMessage(msg, cs, targetSvc, clientId, ctx.send)) return;
			// 宿主命令总线（架构重构 10.2b）：按原优先级依次派发各域，命中即停。
			const baseCtx = buildHostCommandContext(cs);
			const sendCtx = buildHostCommandContext(cs, { send: ctx.send });
			if (dispatchHostCommand(msg, baseCtx, SANDBOX_HOST_COMMAND_HANDLERS)) return;
			if (dispatchHostCommand(msg, baseCtx, FILE_HOST_COMMAND_HANDLERS)) return;
			if (dispatchHostCommand(msg, sendCtx, SCM_HOST_COMMAND_HANDLERS)) return;
			if (dispatchHostCommand(msg, baseCtx, BG_SERVER_HOST_COMMAND_HANDLERS)) return;
			if (dispatchHostCommand(msg, baseCtx, PRESET_AND_DSH_HOST_COMMAND_HANDLERS)) return;
			if (dispatchHostCommand(msg, baseCtx, MODEL_PROVIDER_HOST_COMMAND_HANDLERS)) return;
			const cliPasteClientId = clientId;
			const cliPasteSettings = sharedStateStore.getSettingsSnapshot(cliPasteClientId);
			const cliPasteContext: HostNativeCliPasteContext = {
				clientId: cliPasteClientId,
				dataDir: DATA_DIR,
				settings: cliPasteSettings,
				send: ctx.send,
				materializeAttachments: (attachments, conversationId, pasteText) =>
					materializeNativeCliReferences(attachments, {
						clientId: cliPasteClientId,
						settings: cliPasteSettings,
						dataDir: DATA_DIR,
						pasteText,
						readPage: async (req, signal) => {
							if (!cs.pageCall) throw new Error("This engine cannot read browser references");
							return cs.pageCall(req, signal, conversationId);
						},
						readConversation: async (source, signal) => {
							if (!cs.readQuickAskConversation) throw new Error("This engine cannot read conversation references");
							return cs.readQuickAskConversation(source, signal);
						},
					}),
			};
			if (
				dispatchHostCommand(
					msg,
					buildHostCommandContext(cs, { send: ctx.send, nativeCliPaste: cliPasteContext }),
					TERMINAL_HOST_COMMAND_HANDLERS,
				)
			)
				return;
			if (handleSessionLifecycleMessage(msg, cs, ctx.send, targetSvc, clientId, ctx.sendShared)) return;
			if (handlePlanAndGoalMessage(msg, cs, ctx.send)) return;
			if (handleScheduleMessage(msg, deps.scheduler, ctx.send)) return;
			if (handleRemoteSshMessage(msg, deps.remoteSshService, ctx.send)) return;
			if (dispatchHostCommand(msg, sendCtx, SETTINGS_HOST_COMMAND_HANDLERS)) return;
			if (handleCanvasMessage(msg, DATA_DIR, deps.canvasOrchestrator, ctx.send, { runBase: cs.cwd })) return;
			if (
				handlePluginMessage(msg, {
					pluginMgr,
					pluginInstaller: deps.pluginInstaller,
					cs,
					clientId,
					send: ctx.send,
					dataDir: DATA_DIR,
					cwd: CWD,
					clients: deps.wss.clients,
					pendingPathRequests: pluginBridge.pendingPathRequests,
					pendingPermissionRequests: pluginBridge.pendingPermissionRequests,
					pendingDomConsents: pluginBridge.pendingDomConsents,
					findDomConsentById: pluginBridge.findDomConsentById,
					applyDomConsent: ctx.applyDomConsent,
					pushPluginGrants: pluginBridge.pushPluginGrants,
					pushPluginPermissions: pluginBridge.pushPluginPermissions,
					reloadPluginsAndPush: pluginBridge.reloadPluginsAndPush,
					confirmPluginInstallHelper: pluginBridge.confirmPluginInstallHelper,
				})
			)
				return;

			dispatchInlineMessage(
				{ msg, cs, clientId },
				{
					send: ctx.send,
					sendShared: ctx.sendShared,
					isClosed: () => ctx.closed,
					service: () => service,
					scheduler: () => deps.scheduler,
					unifiedSessionIndex: () => deps.unifiedSessionIndex,
					supervisor: () => Boolean(deps.originSupervisor),
					scheduleQuit: deps.scheduleQuit,
				},
			);
		} catch (err) {
			console.error(`[dispatch error on "${msg.type}"]:`, err);
			helloLog.error("ws_dispatch_error", {
				clientId: ctx.clientId ?? undefined,
				msgType: msg.type,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			if (!ctx.closed) {
				ctx.send({
					type: "notice",
					level: "error",
					text: `操作「${msg.type}」执行出错：${err instanceof Error ? err.message : String(err)}`,
					textEn: `Error executing "${msg.type}": ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
	};

	const readyMsg = (cid: string): ServerMessage => ({
		type: "ready",
		clientId: cid,
		serverVersion: VERSION,
		protocolVersion: PROTOCOL_VERSION,
		engine: resolveClientEngine(cid),
		engineCapabilities: ensureEngine(resolveClientEngine(cid)).getCapabilities?.(),
		appVersion: deps.appVersion(),
		buildId: deps.buildId(),
		runId: deps.serverRunId,
		managed: deps.managed,
		tabs: deps.tabs ? [...deps.tabs] : undefined,
		service: deps.serviceInfo ?? undefined,
		engines: getCachedEngineStatuses(),
		serverNow: Date.now(),
	});

	const handleIncoming = (msg: ClientMessage, wireBytes?: number): void => {
		try {
			const botClientId = ctx.clientId ?? (msg.type === "hello" ? msg.clientId : undefined);
			if (botClientId && !botExecutionMessageAllowed(botClientId, msg.type, msg)) {
				ws.close(1008, "Bot control command denied");
				return;
			}
			if (botClientId) botCheckedMessages.add(msg);
		} catch {
			ws.close(1008, "Invalid Bot execution capability");
			return;
		}

		if (msg.type === "hello") {
			clearTimeout(ctx.helloTimer);
			windowTap.updateConfig(resolveClientMessageWindowConfig(baseWindowConfig, msg.viewportWidth));
			if (ctx.clientId) {
				if (!ctx.closed) ctx.send(readyMsg(ctx.clientId));
				return;
			}
			const requestedCid = validateClientId(msg.clientId);
			const resumeCandidate = validateClientId((msg as { resumeClientId?: string }).resumeClientId);
			let cid = requestedCid ?? randomUUID();
			// 新标签页/杀浏览器重开时，若上次的 clientId 在内存中仍存活且当前无活跃连接（sinkCount === 0），自动接管以续播流式过程
			if (resumeCandidate && resumeCandidate !== requestedCid && (!requestedCid || !service.get(requestedCid))) {
				const orphanSession = service.get(resumeCandidate) as
					(DispatchSession & { disposed?: boolean; sinkCount?: () => number }) | undefined;
				if (
					orphanSession &&
					!orphanSession.disposed &&
					typeof orphanSession.sinkCount === "function" &&
					orphanSession.sinkCount() === 0 &&
					botExecutionMessageAllowed(resumeCandidate, msg.type, msg)
				) {
					cid = resumeCandidate;
				}
			}
			ctx.clientId = cid;
			// 同 clientId 重新握手接管时，立即取消此前断连挂起的延时 abort
			deps.disconnectAbort?.cancel(cid);
			ctx.abortOnDisconnectMs = clampAbortOnDisconnectMs(msg.abortOnDisconnectMs);
			if (msg.locale) {
				const code = msg.locale.trim().slice(0, 16);
				if (code) sharedStateStore.saveLocale(cid, code);
			}
			if (!ctx.closed) {
				ctx.send(readyMsg(cid));
				void probeAllEngines().then((engines) => {
					if (!ctx.closed) ctx.send({ type: "engines_status", engines });
				});
				if (deps.autoGeneratedToken) {
					ctx.send({
						type: "notice",
						level: "info",
						text: `零信任保护：服务监听在非回环地址 (${deps.host})，已生成访问口令并写入 ${configFilePath(DATA_DIR)}（0600）。`,
						textEn: `Zero-Trust: Server is bound to non-loopback (${deps.host}); an access token was generated and stored in ${configFilePath(DATA_DIR)} (0600).`,
					});
				} else if (!isLoopbackHost(deps.host) && !deps.getAuthToken() && deps.allowInsecureNoAuth) {
					ctx.send({
						type: "notice",
						level: "warning",
						text: `安全告警：服务监听在非回环地址 (${deps.host}) 且开启了免密模式，局域网设备可在未授权状态下访问与执行命令！`,
						textEn: `Security Warning: Server is bound to non-loopback (${deps.host}) in insecure mode; any device on the network can access without authentication!`,
					});
				}
			}
			const attachT0 = performance.now();
			const helloEngine = resolveClientEngine(cid);
			const slowTimer = setTimeout(() => {
				if (ctx.closed) return;
				helloLog.warn("ws_hello_attach_slow", {
					clientId: cid,
					engine: helloEngine,
					elapsedMs: Math.round(performance.now() - attachT0),
				});
				ctx.send({
					type: "notice",
					level: "warning",
					text: "会话初始化耗时较长（可能在扫描工作区目录），请稍候…",
					textEn: "Session init is taking a while (possibly scanning the workspace) — hang on…",
				});
			}, ATTACH_SLOW_NOTICE_MS);
			if (!cid.startsWith("device-task-")) {
				ctx.broker = runtime.createClientBroker({
					clientId: cid,
					send: ctx.send,
					sendShared: ctx.sendShared,
					sessionIndex: deps.unifiedSessionIndex,
					buildReady: (engine) => {
						setClientEngine(cid, engine);
						return readyMsg(cid);
					},
					onEngineChanged: (engine) => {
						setClientEngine(cid, engine);
					},
					onDefaultEngineSelected: (engine) => {
						sharedStateStore.saveSettings(cid, { defaultEngine: engine });
						ctx.broker?.getActiveSession()?.pushSettings?.();
					},
					onAfterActiveAttach: (_engine, nextCs) => {
						nextCs.flushSnapshot(true); // 随全量快照原子携带 engineChrome（goalMode/presets/permission）
						nextCs.pushSettings();
						void nextCs.listModels();
						void nextCs.pushProjects();
						void nextCs.listCommands?.();
						void nextCs.refreshAgentPresets?.();
						void nextCs.refreshPermission?.();
						void nextCs.refreshPermissionOptions?.();
						nextCs.pushClaudePermission?.();
						void nextCs.listBgServers();
					},
				});
			}
			const helloSvc = ensureEngine(helloEngine);
			const helloGen = ++ctx.attachGen;
			(ctx.broker ? ctx.broker.attachInitial() : helloSvc.attach(cid, ctx.send, ctx.sendShared))
				.then((cs) => {
					clearTimeout(slowTimer);
					if (ctx.closed) {
						if (ctx.broker) ctx.broker.dispose();
						else helloSvc.detach(cid, ctx.send);
						return;
					}
					if (helloGen !== ctx.attachGen) {
						if (ctx.broker) ctx.broker.dispose();
						else helloSvc.detach(cid, ctx.send);
						return;
					}
					helloLog.debug("ws_hello_attach_ok", {
						clientId: cid,
						engine: helloEngine,
						durMs: Math.round(performance.now() - attachT0),
					});
					pluginMgr
						.ensureLoaded(() => service.get(cid)?.getLang() ?? "en")
						.then((plugins) => {
							if (ctx.closed) return;
							ctx.send({ type: "unread_state", unreadKeys: deps.unifiedSessionIndex.listUnreadKeys() });
							ctx.send({ type: "plugins", plugins, epoch: pluginMgr.epoch });
							ctx.send({
								type: "plugin_catalog",
								entries: pluginMgr.catalog(),
								epoch: pluginMgr.catalogEpochValue,
							});
							pluginMgr.notifyAttach(cid);
							ctx.send({ type: "plugin_panel_items", groups: pluginMgr.panelGroups() });
							ctx.send({ type: "plugin_grants", grants: pluginMgr.grants.list() });
							ctx.send({ type: "plugin_permissions", grants: pluginMgr.permGrants.list() });
							service.applyPluginCommandCatalog();
							cs.flushSnapshot(true);
							void cs.pushProjects();
							void cs.refreshSessions();
							try {
								ctx.send({ type: "scheduler_tasks", tasks: deps.scheduler.list() });
							} catch {}
							replayQueued();
						})
						.catch((err: unknown) => {
							helloLog.warn("ws_plugin_load_failed", { clientId: cid, err });
							if (ctx.closed) return;
							cs.flushSnapshot(true);
							void cs.pushProjects();
							void cs.refreshSessions();
							replayQueued();
						});
					if (msg.locale) void service.setLocale(cid, msg.locale);
					const replayQueued = (): void => {
						ctx.attachDone = true;
						for (const m of pending.drain()) dispatch(m);
					};
				})
				.catch((err: unknown) => {
					clearTimeout(slowTimer);
					const disposeBroker = (): void => {
						try {
							ctx.broker?.dispose();
						} catch {}
						ctx.broker = null;
					};
					if (ctx.closed) {
						service.detach(cid, ctx.send);
						disposeBroker();
						ctx.clientId = null;
						ctx.abortOnDisconnectMs = null;
						ctx.attachDone = false;
						pending.clear();
						return;
					}
					if (err instanceof QuiesceRejectedError) {
						helloLog.warn("ws_hello_quiesced", { clientId: cid });
						ctx.closed = true;
						disposeBroker();
						if (ws.readyState === WebSocket.OPEN) {
							try {
								ws.close(4403, "quiesced");
							} catch {}
							setTimeout(() => {
								try {
									if (ws.readyState !== WebSocket.CLOSED) ws.terminate?.();
								} catch {}
							}, 500);
						} else {
							try {
								ws.terminate?.();
							} catch {}
						}
						return;
					}
					helloLog.error("ws_hello_attach_failed", {
						clientId: cid,
						engine: helloEngine,
						durMs: Math.round(performance.now() - attachT0),
						err,
					});
					// attach 失败时重置连接会话绑定，允许客户端重发 hello 重试，避免 clientId 残留导致后续命令永久滞留
					ctx.clientId = null;
					ctx.abortOnDisconnectMs = null;
					disposeBroker();
					ctx.attachDone = false;
					pending.clear();
					ctx.send({
						type: "notice",
						level: "error",
						text: `会话初始化失败：${(err as Error).message}`,
						textEn: `Failed to initialize session: ${(err as Error).message}`,
					});
				});
			return;
		}

		dispatch(msg, wireBytes);
	};

	return { dispatch, handleIncoming, readyMsg };
}
