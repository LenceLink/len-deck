/**
 * WS 连接壳（从 `server/index.ts` 的 `wss.on('connection')` 抽离）：
 * 负责心跳 pong、发送背压与 MessageWindowTap、插件 sender 注册、DOM 授权、
 * 引擎热切换路由构造，以及消息字节上限校验与连接关闭清理。
 * 握手与业务分发委托 `boot/ws-hello-dispatch.ts`。
 */
import { WebSocket } from "ws";
import type { ClientMessage, ServerMessage } from "../protocol.js";
import { createWsEngineRoutes } from "../routes/ws-engine-routes.js";
import type { TrackedWebSocket } from "../routes/ws-upgrade-routes.js";
import { managedRefusal } from "../managed.js";
import { MessageWindowTap, readMessageWindowConfig } from "../message-window.js";
import {
	MAX_PRE_HELLO_WS_BYTES,
	PendingCommandQueue,
	isClientMessageEnvelope,
	isClientMessageWithinByteLimit,
} from "../ws-pending-queue.js";
import {
	createWsHelloDispatch,
	type WsHelloContext,
	type WsHelloDeps,
	type WsHelloDispatch,
} from "./ws-hello-dispatch.js";
import { createDisconnectAbortRegistry } from "./ws-disconnect-abort.js";
import { createLogger } from "../logger.js";

const wsLog = createLogger("ws");

export type WsConnectionDeps = WsHelloDeps;

const SNAPSHOT_BACKPRESSURE_FACTOR = 3;
const SNAPSHOT_BACKPRESSURE_MIN_BYTES = 262_144;
const SNAPSHOT_RETRY_MS = 250;
/** 超大快照告警阈值与按 clientId 的 30s 限频窗，避免大快照刷屏日志。 */
const SNAPSHOT_LARGE_WARN_BYTES = 2 * 1024 * 1024;
const SNAPSHOT_LARGE_WARN_INTERVAL_MS = 30_000;
const snapshotLargeWarnAt = new Map<string, number>();

function shouldWarnLargeSnapshot(clientId: string, now: number): boolean {
	const last = snapshotLargeWarnAt.get(clientId) ?? 0;
	if (now - last < SNAPSHOT_LARGE_WARN_INTERVAL_MS) return false;
	snapshotLargeWarnAt.set(clientId, now);
	if (snapshotLargeWarnAt.size > 1024) {
		for (const [id, at] of snapshotLargeWarnAt) {
			if (now - at >= SNAPSHOT_LARGE_WARN_INTERVAL_MS) snapshotLargeWarnAt.delete(id);
		}
	}
	return true;
}

const serializedCache = new WeakMap<ServerMessage, string>();

function serializeShared(msg: ServerMessage): string {
	let s = serializedCache.get(msg);
	if (s === undefined) {
		s = JSON.stringify(msg);
		serializedCache.set(msg, s);
	}
	return s;
}

export function createWsConnectionHandler(deps: WsHelloDeps): (ws: WebSocket) => void {
	const disconnectAbort = deps.disconnectAbort ?? createDisconnectAbortRegistry();
	const helloDeps: WsHelloDeps = deps.disconnectAbort ? deps : { ...deps, disconnectAbort };
	return (ws) => {
		const tracked = ws as TrackedWebSocket;
		tracked.isAlive = true;
		tracked.missedPings = 0;
		tracked.lastInboundAt = Date.now();
		tracked.lastSendAt = Date.now();
		ws.on("pong", () => {
			tracked.isAlive = true;
			tracked.missedPings = 0;
			tracked.lastInboundAt = Date.now();
			if (typeof tracked.pingSentAt === "number") {
				tracked.latencyMs = Math.max(0, Math.round(performance.now() - tracked.pingSentAt));
			}
		});
		tracked.pingSentAt = performance.now();
		try {
			ws.ping();
		} catch {}

		deps.service.noteSocketOpen();
		let send!: (msg: ServerMessage) => void;
		let sendShared!: (msg: ServerMessage) => void;
		const ctx: WsHelloContext = {
			ws,
			clientId: null,
			closed: false,
			helloTimer: undefined as unknown as ReturnType<typeof setTimeout>,
			pending: new PendingCommandQueue(),
			// 已经过 botExecutionMessageAllowed 校验的消息（避免入队重放时重复消费交互回执）
			botCheckedMessages: new WeakSet<ClientMessage>(),
			attachDone: false,
			attachGen: 0,
			broker: null,
			windowTap: undefined as unknown as MessageWindowTap,
			baseWindowConfig: readMessageWindowConfig(process.env),
			send: (msg) => send(msg),
			sendShared: (msg) => sendShared(msg),
			applyDomConsent: () => {},
			abortOnDisconnectMs: null,
			role: "ui",
			subscribeSessions: true,
		};
		ctx.helloTimer = setTimeout(() => {
			if (!ctx.clientId) {
				wsLog.warn("ws_handshake_timeout", { timeoutMs: 15_000, closeCode: 1008 });
				ws.close(1008, "Handshake timed out");
			}
		}, 15_000);
		ctx.helloTimer.unref?.();
		let lastSnapshotBytes = 0;
		let snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;
		let lastSlowConsumerWarnAt = 0;

		ws.on("error", (err) => {
			console.error(`[ws] socket error${ctx.clientId ? ` (${ctx.clientId})` : ""}:`, err.message);
			wsLog.warn("ws_socket_error", {
				clientId: ctx.clientId ?? undefined,
				message: String(err.message ?? "").slice(0, 500),
			});
			try {
				ws.close();
			} catch {}
		});

		// 仅拦截非 UI 委托端不需要的纯 UI 广播（保留 sessions 由 subscribeSessions 单独控制，不误杀显式 list_projects / check_engines 回包）
		const DELEGATE_UI_ONLY_TYPES = new Set<string>([
			"unread_state",
			"plugins",
			"plugin_catalog",
			"plugin_panel_items",
			"plugin_grants",
			"plugin_permissions",
			"scheduler_tasks",
		]);
		const sendRaw = (msg: ServerMessage): void => {
			if (ctx.closed || ws.readyState !== WebSocket.OPEN) return;
			// 轻量订阅模式：跳过非订阅的全局 sessions 广播及纯 UI 广播，避免非 UI 委托端被无关全量列表刷屏
			if (!ctx.subscribeSessions && msg.type === "sessions") return;
			if (ctx.role === "delegate" && DELEGATE_UI_ONLY_TYPES.has(msg.type)) return;
			// 全局会话模型：快照/增量帧统一透传 viewSeq / origin / readOnly / subscriberCount
			if (ctx.clientId && (msg.type === "snapshot" || msg.type === "snapshot_delta")) {
				try {
					msg = deps.service.decorateRoomFrame?.(ctx.clientId, msg) ?? msg;
				} catch {}
			}
			if (
				(msg.type === "snapshot" || msg.type === "snapshot_delta") &&
				lastSnapshotBytes > 0 &&
				ws.bufferedAmount > Math.max(SNAPSHOT_BACKPRESSURE_MIN_BYTES, SNAPSHOT_BACKPRESSURE_FACTOR * lastSnapshotBytes)
			) {
				// 无论丢弃的是 snapshot 还是 snapshot_delta，底层 emittedRev 与 MessageWindowTap 都已前移，
				// 重试必须强制全量 snapshot，避免客户端 baseRev 断链陷入反复 resync
				const now = Date.now();
				if (now - lastSlowConsumerWarnAt >= 10_000) {
					lastSlowConsumerWarnAt = now;
					wsLog.warn("ws_slow_consumer", {
						clientId: ctx.clientId ?? undefined,
						msgType: msg.type,
						bufferedAmount: ws.bufferedAmount,
						lastSnapshotBytes,
					});
				}
				if (!snapshotRetryTimer) {
					snapshotRetryTimer = setTimeout(() => {
						snapshotRetryTimer = null;
						if (!deps.service.dispatchSharedConversationMessage?.(ctx.clientId ?? "", { type: "get_state" })) {
							(ctx.broker?.getActiveSession() ?? deps.service.get(ctx.clientId ?? ""))?.flushSnapshot(true);
						}
					}, SNAPSHOT_RETRY_MS);
				}
				return;
			}
			const wire = serializeShared(msg);
			if (msg.type === "snapshot") {
				lastSnapshotBytes = wire.length * 2;
				const bytes = Buffer.byteLength(wire, "utf8");
				if (bytes >= SNAPSHOT_LARGE_WARN_BYTES && ctx.clientId && shouldWarnLargeSnapshot(ctx.clientId, Date.now())) {
					wsLog.warn("ws_snapshot_large", {
						clientId: ctx.clientId,
						convId: msg.state.conversationId ?? "",
						bytes,
					});
				}
			}
			ws.send(wire);
			tracked.lastSendAt = Date.now();
		};

		const baseWindowConfig = ctx.baseWindowConfig;
		const windowTap = new MessageWindowTap(sendRaw, baseWindowConfig);
		ctx.windowTap = windowTap;
		sendShared = (msg: ServerMessage): void => {
			const shared = ctx.clientId ? deps.service.sharedConversationTarget?.(ctx.clientId) : undefined;
			windowTap.setScope(
				shared ? `shared:${JSON.stringify([shared.ownerClientId, shared.conversationId])}` : `local:${ctx.clientId}`,
			);
			windowTap.accept(msg);
		};
		send = (msg: ServerMessage): void => {
			if (
				ctx.clientId &&
				deps.service.sharedConversationTarget?.(ctx.clientId) &&
				(msg.type === "snapshot" ||
					msg.type === "snapshot_delta" ||
					msg.type === "tool_delta" ||
					msg.type === "message_delta" ||
					msg.type === "terminal_output" ||
					msg.type === "terminal_list" ||
					msg.type === "terminal_exit")
			)
				return;
			if (msg.type === "snapshot" || msg.type === "snapshot_delta") windowTap.setScope(`local:${ctx.clientId}`);
			windowTap.accept(msg);
		};

		const removePluginSender = deps.pluginMgr.addSender(
			(msg) => {
				// Task sockets and delegate clients receive only their own session events.
				if (!ctx.clientId || ctx.clientId.startsWith("device-task-") || ctx.role === "delegate") return;
				send(msg);
			},
			() => ctx.clientId,
		);

		const applyDomConsent = (pluginId: string, granted: boolean): void => {
			void deps.pluginMgr
				.setDomConsent(pluginId, granted)
				.then((r) => {
					const cs2 = ctx.clientId ? deps.service.get(ctx.clientId) : undefined;
					if (r.error) cs2?.emitNotice("warning", `DOM 授权失败：${r.error}`, `DOM consent failed: ${r.error}`);
					else if (r.changed)
						cs2?.emitNotice(
							"info",
							granted ? `已授权插件「${pluginId}」完全 DOM 访问` : `已撤销插件「${pluginId}」完全 DOM 访问`,
							granted
								? `Granted full DOM access to plugin "${pluginId}"`
								: `Revoked full DOM access from plugin "${pluginId}"`,
						);
				})
				.catch(() => {});
		};
		ctx.applyDomConsent = applyDomConsent;

		let helloDispatch!: WsHelloDispatch;
		const engineRoutes = createWsEngineRoutes({
			clientId: () => ctx.clientId,
			isClosed: () => ctx.closed,
			broker: () => ctx.broker,
			ensureEngine: deps.runtime.ensureEngine,
			resolveClientEngine: deps.runtime.resolveClientEngine,
			setClientEngine: deps.runtime.setClientEngine,
			send: (msg) => send(msg),
			sendShared: (msg) => sendShared(msg),
			buildReady: (cid) => helloDispatch.readyMsg(cid),
			nextAttachGen: () => ++ctx.attachGen,
			getAttachGen: () => ctx.attachGen,
			setAttachDone: (done) => {
				ctx.attachDone = done;
			},
			drainPending: () => ctx.pending.drain(),
			dispatch: (m) => helloDispatch.dispatch(m),
			pluginMgr: () => deps.pluginMgr,
			managed: () => deps.managed,
			managedRefusal: (type, managed) => managedRefusal(type, managed),
			broadcastEngineStatuses: (list) => {
				const payload = JSON.stringify({ type: "engines_status", engines: list });
				for (const c of deps.wss.clients) {
					if (c.readyState === WebSocket.OPEN) {
						try {
							c.send(payload);
						} catch {}
					}
				}
			},
		});
		helloDispatch = createWsHelloDispatch(ctx, helloDeps, engineRoutes);

		ws.on("message", (data) => {
			tracked.isAlive = true;
			tracked.missedPings = 0;
			tracked.lastInboundAt = Date.now();
			const wireBytes = Array.isArray(data) ? data.reduce((n, chunk) => n + chunk.length, 0) : data.byteLength;
			if (!ctx.clientId && wireBytes > MAX_PRE_HELLO_WS_BYTES) {
				wsLog.warn("ws_prehello_too_large", { wireBytes, limitBytes: MAX_PRE_HELLO_WS_BYTES });
				ws.close(1009, "Handshake message too large");
				return;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(data.toString());
			} catch {
				return;
			}
			if (!isClientMessageEnvelope(parsed)) return;
			if (!isClientMessageWithinByteLimit(parsed.type, wireBytes, !!ctx.clientId)) {
				wsLog.warn("ws_message_budget_exceeded", {
					clientId: ctx.clientId ?? undefined,
					msgType: parsed.type,
					wireBytes,
				});
				ws.close(1009, "Message budget exceeded");
				return;
			}
			const msg = parsed as ClientMessage;
			helloDispatch.handleIncoming(msg, wireBytes);
		});

		ws.on("close", (code) => {
			if (code !== 1000 && code !== 1001) {
				wsLog.warn("ws_closed_abnormal", { clientId: ctx.clientId ?? undefined, code });
			}
			clearTimeout(ctx.helloTimer);
			deps.service.noteSocketClose();
			ctx.closed = true;
			ctx.pending.clear();
			removePluginSender();
			if (snapshotRetryTimer) {
				clearTimeout(snapshotRetryTimer);
				snapshotRetryTimer = null;
			}
			const disconnectedClientId = ctx.clientId;
			const disconnectAbortMs = ctx.abortOnDisconnectMs;
			const disconnectedEngine =
				disconnectedClientId && disconnectAbortMs !== null
					? deps.runtime.resolveClientEngine(disconnectedClientId)
					: null;
			if (ctx.broker) {
				ctx.broker.dispose();
				ctx.broker = null;
			} else if (ctx.clientId) {
				deps.service.detach(ctx.clientId, send);
			}
			if (ctx.clientId) {
				deps.runtime.forgetClientEngine(ctx.clientId);
			}
			if (disconnectedClientId && disconnectAbortMs !== null) {
				if (code === 1000) {
					// 客户端显式正常关闭（如委托任务已正常完成），清理旧定时器并不再挂起断连中止
					disconnectAbort.cancel(disconnectedClientId);
				} else {
					const findSessions = () => {
						const entries = deps.runtime.activeEngineEntries();
						const ordered = disconnectedEngine
							? [
									...entries.filter((e) => e.engine === disconnectedEngine),
									...entries.filter((e) => e.engine !== disconnectedEngine),
								]
							: entries;
						const list: Array<ReturnType<typeof deps.service.get> & { disposed?: boolean; sinkCount?: () => number }> =
							[];
						for (const { service: svc } of ordered) {
							const cs = svc.get(disconnectedClientId);
							if (cs) list.push(cs);
						}
						const fallbackCs = deps.service.get(disconnectedClientId);
						if (fallbackCs && !list.includes(fallbackCs)) list.push(fallbackCs);
						return list;
					};
					// 若旧连接迟到 close 时已有新连接接管同一 clientId（sinkCount > 0），不挂起定时器避免干扰新连接
					const alreadyReattached = findSessions().some(
						(cs) => cs && !cs.disposed && typeof cs.sinkCount === "function" && cs.sinkCount() > 0,
					);
					if (!alreadyReattached) {
						wsLog.info("ws_disconnect_abort_scheduled", {
							clientId: disconnectedClientId,
							delayMs: disconnectAbortMs,
							code,
						});
						disconnectAbort.schedule(disconnectedClientId, disconnectAbortMs, async () => {
							for (const cs of findSessions()) {
								if (!cs || cs.disposed) continue;
								// 仅当确实无活跃客户端附着时才中止，避免误杀已重连或被接管的会话
								if (typeof cs.sinkCount === "function" && cs.sinkCount() > 0) return;
								wsLog.warn("ws_disconnect_abort_fired", {
									clientId: disconnectedClientId,
									delayMs: disconnectAbortMs,
									code: code ?? null,
								});
								await cs.abort();
								return;
							}
						});
					}
				}
			}
		});
	};
}
