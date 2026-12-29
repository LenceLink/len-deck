import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";
import { WebSocket, type Server as WebSocketServer } from "ws";
import type { ServerMessage } from "../protocol.js";
import { createHostMetricsSampler } from "../host-metrics.js";
import { createLogger } from "../logger.js";

const wsLog = createLogger("ws");

/** 广播/心跳发送前的背压阈值：套接字积压超过它就跳过本次投递（避免慢客户端拖垮事件循环）。 */
export const BROADCAST_BACKPRESSURE_MAX_BYTES = 262_144;
const HEARTBEAT_INTERVAL_MS = 2_000;
/** 连续无任何入站活动（pong / 客户端消息）超过该时长才判定连接真死，避免慢链路出站积压导致 ping/pong 迟到被误杀 */
export const HEARTBEAT_SILENT_TIMEOUT_MS = 120_000;
/** 最近仍有出站发送的窗口：窗口内即使缺 pong 也不计入连续丢包 */
const OUTBOUND_BUSY_WINDOW_MS = 5_000;

/** 带存活/延迟追踪字段的客户端套接字（心跳侧写、pong 侧读）。 */
export interface TrackedWebSocket extends WebSocket {
	isAlive?: boolean;
	missedPings?: number;
	pingSentAt?: number;
	latencyMs?: number;
	/** 最近一次收到入站帧（pong 或 message）的时间戳 */
	lastInboundAt?: number;
	/** 最近一次真正调用 ws.send 下发数据帧的时间戳 */
	lastSendAt?: number;
}

/** 插件 HTTP 代理命中的描述：宿主 / 端口 / 路径前缀。 */
export interface ProxyHit {
	host: string;
	port: number;
	prefix: string;
}

interface GuardDeps {
	/** 升级请求的 Origin / Host 校验（false 直接 403）。 */
	originAllowed: (req: IncomingMessage) => boolean;
	/** 口令校验；未配置口令时调用方自行短路。 */
	tokenOk: (req: IncomingMessage) => boolean;
	hasAuthToken: () => boolean;
	findProxy: (path: string) => ProxyHit | undefined;
}

const rejectUpgrade = (socket: Duplex, statusLine: string): void => {
	socket.write(`${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	socket.destroy();
};

/**
 * 处理 WS 升级请求：`/ws` 交给 wss；插件代理命中的路径原样转发到插件本地端口；其余一律断开。
 * 设备中心（LAN 访问 / 远程桌面）的升级在调用方更早一层已处理，这里不再关心。
 */
export function makeWsUpgradeHandler(
	wss: WebSocketServer,
	deps: GuardDeps,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
	const logRejected = (reason: string, pathname: string, req: IncomingMessage, proxyPrefix?: string): void => {
		// 严禁记录 token/cookie 原文，仅记录来源与请求头中的 host/origin 用于定位拒绝原因
		wsLog.warn("ws_upgrade_rejected", {
			pathname,
			reason,
			remote: req.socket?.remoteAddress ?? "",
			host: req.headers.host ?? "",
			origin: req.headers.origin ?? "",
			...(proxyPrefix ? { proxyPrefix } : {}),
		});
	};
	return (req, socket, head) => {
		let pathname = "/";
		try {
			pathname = new URL(req.url ?? "/", "http://localhost").pathname;
		} catch {}
		const proxyHit = deps.findProxy(pathname);
		if (proxyHit) {
			if (!deps.originAllowed(req)) {
				logRejected("origin_forbidden", pathname, req, proxyHit.prefix);
				rejectUpgrade(socket, "HTTP/1.1 403 Forbidden");
				return;
			}
			if (deps.hasAuthToken() && !deps.tokenOk(req)) {
				logRejected("token_invalid", pathname, req, proxyHit.prefix);
				rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
				return;
			}
			const target = createConnection(proxyHit.port, proxyHit.host);
			let tornDown = false;
			const tearDown = (): void => {
				if (tornDown) return;
				tornDown = true;
				try {
					socket.destroy();
				} catch {}
				try {
					target.destroy();
				} catch {}
			};
			target.on("error", (err) => {
				wsLog.warn("ws_proxy_upstream_error", {
					prefix: proxyHit.prefix,
					host: proxyHit.host,
					port: proxyHit.port,
					err,
				});
				tearDown();
			});
			target.on("close", tearDown);
			socket.on("error", tearDown);
			socket.on("close", tearDown);
			target.setTimeout(10000, () => {
				wsLog.warn("ws_proxy_upstream_error", {
					prefix: proxyHit.prefix,
					host: proxyHit.host,
					port: proxyHit.port,
					err: new Error("upstream timeout"),
				});
				tearDown();
			});
			target.on("connect", () => {
				target.setTimeout(0);
				let fwdPath = String(req.url ?? "/").slice(proxyHit.prefix.length) || "/";
				if (!fwdPath.startsWith("/")) fwdPath = `/${fwdPath}`;
				const lines = [`${req.method} ${fwdPath} HTTP/${req.httpVersion}`];
				for (const [k, v] of Object.entries(req.headers)) {
					if (k.toLowerCase() === "host") {
						lines.push(`host: 127.0.0.1:${proxyHit.port}`);
						continue;
					}
					if (Array.isArray(v)) for (const x of v) lines.push(`${k}: ${x}`);
					else if (v !== undefined) lines.push(`${k}: ${v}`);
				}
				lines.push("", "");
				try {
					target.write(lines.join("\r\n"));
					if (head?.length) target.write(head);
					socket.pipe(target).pipe(socket);
				} catch {
					tearDown();
				}
			});
			return;
		}
		if (pathname !== "/ws") {
			logRejected("unknown_path", pathname, req);
			socket.destroy();
			return;
		}
		if (!deps.originAllowed(req)) {
			logRejected("origin_forbidden", pathname, req);
			rejectUpgrade(socket, "HTTP/1.1 403 Forbidden");
			return;
		}
		if (deps.hasAuthToken() && !deps.tokenOk(req)) {
			logRejected("token_invalid", pathname, req);
			rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit("connection", ws, req);
		});
	};
}

/**
 * 启动 WS 心跳：每 2s 广播一次 heartbeat（附宿主指标）。
 * 连续 3 次 pong 缺失且距最近一次入站活动超过 HEARTBEAT_SILENT_TIMEOUT_MS 才 terminate，
 * 避免慢链路出站积压把 ping/pong 排在数据之后时误杀仍然活跃的连接。
 * 定时器 unref，不阻止进程退出。
 */
export function startWsHeartbeat(wss: WebSocketServer): NodeJS.Timeout {
	const sampleHostMetrics = createHostMetricsSampler();
	const slowWarnAt = new WeakMap<WebSocket, number>();
	const timer = setInterval(() => {
		const serverNow = Date.now();
		let message: ServerMessage = { type: "heartbeat", serverNow };
		try {
			message = { type: "heartbeat", hostMetrics: sampleHostMetrics(), serverNow };
		} catch {}

		if (wss.clients.size > 0) {
			const payload = JSON.stringify(message);
			for (const ws of wss.clients) {
				if (ws.readyState !== WebSocket.OPEN) continue;
				const tracked = ws as TrackedWebSocket;
				const outboundBusy =
					ws.bufferedAmount > 0 ||
					(typeof tracked.lastSendAt === "number" && serverNow - tracked.lastSendAt < OUTBOUND_BUSY_WINDOW_MS);

				if (tracked.isAlive === false) {
					if (!outboundBusy) {
						// 出站仍有积压时 ping/pong 排在数据后面迟到属正常现象，不计入连续丢包
						tracked.missedPings = (tracked.missedPings || 0) + 1;
					}
					const lastInboundAt = tracked.lastInboundAt ?? serverNow;
					const silentMs = serverNow - lastInboundAt;
					// 需同时满足「连续缺 pong」与「长时间无任何入站活动」才判死，避免慢链路误杀
					if (silentMs >= HEARTBEAT_SILENT_TIMEOUT_MS && (outboundBusy || (tracked.missedPings ?? 0) >= 3)) {
						wsLog.warn("ws_heartbeat_timeout", {
							missedPings: tracked.missedPings ?? 0,
							latencyMs: tracked.latencyMs ?? null,
							bufferedAmount: ws.bufferedAmount,
							silentMs,
						});
						try {
							ws.terminate?.();
						} catch {}
						continue;
					}
				} else {
					tracked.missedPings = 0;
				}
				const prevLatencyMs = tracked.latencyMs;
				tracked.isAlive = false;
				tracked.pingSentAt = performance.now();
				try {
					ws.ping();
				} catch (err) {
					wsLog.warn("ws_ping_failed", {
						error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
					});
					try {
						ws.terminate?.();
					} catch {}
					continue;
				}

				if (ws.bufferedAmount > BROADCAST_BACKPRESSURE_MAX_BYTES) {
					const now = Date.now();
					const lastAt = slowWarnAt.get(ws) ?? 0;
					if (now - lastAt >= 30_000) {
						slowWarnAt.set(ws, now);
						wsLog.warn("ws_broadcast_backpressure", {
							bufferedAmount: ws.bufferedAmount,
							limitBytes: BROADCAST_BACKPRESSURE_MAX_BYTES,
							latencyMs: tracked.latencyMs ?? null,
						});
					}
				}

				if (ws.bufferedAmount <= BROADCAST_BACKPRESSURE_MAX_BYTES) {
					try {
						if (typeof prevLatencyMs === "number" && Number.isFinite(prevLatencyMs)) {
							ws.send(JSON.stringify({ ...message, latencyMs: prevLatencyMs }));
						} else {
							ws.send(payload);
						}
					} catch {}
				}
			}
		}
	}, HEARTBEAT_INTERVAL_MS);
	timer.unref?.();
	return timer;
}
