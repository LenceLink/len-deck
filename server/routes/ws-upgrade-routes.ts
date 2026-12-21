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

/** 带存活/延迟追踪字段的客户端套接字（心跳侧写、pong 侧读）。 */
export interface TrackedWebSocket extends WebSocket {
	isAlive?: boolean;
	missedPings?: number;
	pingSentAt?: number;
	latencyMs?: number;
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
	return (req, socket, head) => {
		let pathname = "/";
		try {
			pathname = new URL(req.url ?? "/", "http://localhost").pathname;
		} catch {}
		const proxyHit = deps.findProxy(pathname);
		if (proxyHit) {
			if (!deps.originAllowed(req)) {
				rejectUpgrade(socket, "HTTP/1.1 403 Forbidden");
				return;
			}
			if (deps.hasAuthToken() && !deps.tokenOk(req)) {
				rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
				return;
			}
			const target = createConnection(proxyHit.port, proxyHit.host);
			const tearDown = (): void => {
				try {
					socket.destroy();
				} catch {}
				try {
					target.destroy();
				} catch {}
			};
			target.on("error", tearDown);
			socket.on("error", tearDown);
			target.setTimeout(10000, tearDown);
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
			socket.destroy();
			return;
		}
		if (!deps.originAllowed(req)) {
			rejectUpgrade(socket, "HTTP/1.1 403 Forbidden");
			return;
		}
		if (deps.hasAuthToken() && !deps.tokenOk(req)) {
			rejectUpgrade(socket, "HTTP/1.1 401 Unauthorized");
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			wss.emit("connection", ws, req);
		});
	};
}

/**
 * 启动 WS 心跳：每 2s 广播一次 heartbeat（附宿主指标），连续 3 次 pong 缺失就 terminate。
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

				if (tracked.isAlive === false) {
					tracked.missedPings = (tracked.missedPings || 0) + 1;
					if (tracked.missedPings >= 3) {
						wsLog.warn("ws_heartbeat_timeout", {
							missedPings: tracked.missedPings,
							latencyMs: tracked.latencyMs ?? null,
							bufferedAmount: ws.bufferedAmount,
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
