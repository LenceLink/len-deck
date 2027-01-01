import net, { type Socket } from "node:net";
import https from "node:https";
import type { ClientRequest } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { WebSocket } from "ws";

const gzipAsync = promisify(gzip);
/** P2P WebSocket 下行文本消息启用 gzip 压缩的体积阈值（与主 WS 16KB 阈值一致）。 */
const WS_GZIP_THRESHOLD_BYTES = 16 * 1024;
import { RELAY_LIMITS, WS_MESSAGE_BYTES } from "./relay.js";
import { cleanHeaders, isTunnelScope, safePath, type RelayAccessScope } from "./relay-path.js";
import {
	createReadonlyVisitorClientId,
	inspectReadonlyWsClientMessage,
	isTunnelHttpAllowed,
	isTunnelWsPathAllowed,
	READONLY_HTTP_ERROR_BODY,
	READONLY_WS_REFUSAL_NOTICE,
	type TunnelAccessMode,
} from "./tunnel-access.js";
import { desktopDownloadLimit } from "./desktop-files-protocol.js";
import type { DeviceLanConnection } from "./device-lan.js";

// Each ordered DataChannel is bridged by the existing helper to one loopback TCP stream.
// The PSK and local pi credential stay in the device process, never in the browser.
export async function createBrowserPeerGateway(
	connection: DeviceLanConnection,
	options: { scope?: RelayAccessScope; accessMode?: TunnelAccessMode } = {},
) {
	const accessScope: RelayAccessScope = options.scope ?? "account";
	const accessMode: TunnelAccessMode = isTunnelScope(accessScope) ? (options.accessMode ?? "full") : "full";
	const key = randomBytes(32).toString("hex");
	const sockets = new Set<Socket>();
	let closed = false;
	const server = net.createServer((socket) => {
		if (closed || sockets.size >= 32) return socket.destroy();
		// Frame delimiters and input/ACK records must not wait for Nagle's timer.
		socket.setNoDelay(true);
		sockets.add(socket);
		let buffer = Buffer.alloc(0),
			started = false,
			kind = "",
			ended = false,
			bytes = 0,
			stopped = false;
		let request: ClientRequest | undefined, ws: WebSocket | undefined;
		let wsSending: Promise<void> = Promise.resolve();
		const readonlyClientId = accessMode === "readonly" ? createReadonlyVisitorClientId() : "";
		let readonlyBlockedHttp = false;
		let chunks: Buffer[] = [],
			messageBytes = 0,
			unacked = 0,
			inputLimit = RELAY_LIMITS.body;
		const wake = new Set<() => void>();
		const timer = setTimeout(() => socket.destroy(), 5000);
		const stop = () => {
			if (stopped) return;
			stopped = true;
			clearTimeout(timer);
			request?.destroy();
			ws?.terminate();
			sockets.delete(socket);
			for (const notify of wake) notify();
			wake.clear();
			socket.destroy();
		};
		socket.on("error", stop);
		socket.on("close", stop);
		const write = async (type: number, data = Buffer.alloc(0)) => {
			if (socket.destroyed || data.length > 65536) throw new Error("Browser peer stream closed");
			const header = Buffer.alloc(5);
			header[0] = type;
			header.writeUInt32BE(data.length, 1);
			if (!socket.write(Buffer.concat([header, data])))
				await new Promise<void>((resolve, reject) => {
					const detach = () => {
						socket.off("drain", drained);
						socket.off("close", closed);
						socket.off("error", closed);
					};
					const drained = () => {
						detach();
						resolve();
					};
					const closed = () => {
						detach();
						reject(new Error("Browser peer stream closed"));
					};
					socket.once("drain", drained);
					socket.once("close", closed);
					socket.once("error", closed);
				});
		};
		const json = (value: object) => write(1, Buffer.from(JSON.stringify(value)));
		const waitCredit = () =>
			new Promise<void>((resolve) => {
				wake.add(resolve);
			});
		const open = (data: Buffer) => {
			if (started || data.length > 16384) throw new Error("Invalid browser peer request");
			const value = JSON.parse(data.toString());
			if (
				typeof value.key !== "string" ||
				value.key.length !== key.length ||
				!timingSafeEqual(Buffer.from(value.key), Buffer.from(key)) ||
				!["http", "ws"].includes(value.kind) ||
				!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(value.method) ||
				typeof value.path !== "string" ||
				value.path.length > 8192 ||
				value.path.includes("#") ||
				value.path.startsWith("/__") ||
				!value.headers ||
				typeof value.headers !== "object" ||
				Array.isArray(value.headers)
			)
				throw new Error("Unauthorized browser peer request");
			const pathAllowed = isTunnelScope(accessScope)
				? value.kind === "ws"
					? isTunnelWsPathAllowed(value.path, accessMode, accessScope)
					: isTunnelHttpAllowed(value.path, value.method, accessMode, accessScope)
				: safePath(value.path, value.kind === "ws" ? "WS" : value.method, accessScope);
			if (!pathAllowed) {
				// 隧道 HTTP 请求被权限或隔离边界拦截时，统一返回标准 403 JSON 完整帧序列，
				// 与中继层行为保持一致，避免浏览器仅见到无语义断流并误触发健康检查
				if (isTunnelScope(accessScope) && value.kind === "http") {
					started = true;
					kind = "http";
					readonlyBlockedHttp = true;
					clearTimeout(timer);
					const bodyBuf = Buffer.from(
						accessMode === "readonly"
							? READONLY_HTTP_ERROR_BODY
							: JSON.stringify({
									error: "tunnel_path_forbidden",
									code: "tunnel_path_forbidden",
									message: "此接口不允许在远程访问隧道中调用",
								}),
					);
					// 设置兜底超时并在写完结束帧后半关闭，防止恶意/滞留连接长期占用并发槽
					socket.setTimeout(5_000, stop);
					void (async () => {
						await json({
							kind: "response",
							status: 403,
							headers: {
								"content-type": "application/json; charset=utf-8",
								"cache-control": "no-store",
							},
						});
						await write(2, bodyBuf);
						await write(3);
						socket.end();
					})().catch(stop);
					return;
				}
				throw new Error("Unauthorized browser peer request");
			}
			started = true;
			kind = value.kind;
			clearTimeout(timer);
			socket.setTimeout(desktopDownloadLimit(value.path, value.method) ? 30 * 60_000 : 60_000, stop);
			const headers = cleanHeaders(value.headers);
			delete headers["content-length"];
			headers["accept-encoding"] = "identity";
			const url = new URL(value.path, connection.origin);
			if (url.origin !== connection.origin) throw new Error("Invalid browser peer destination");
			if (kind === "http") {
				const outputLimit = desktopDownloadLimit(value.path, value.method) ?? RELAY_LIMITS.body;
				request = https.request(url, { method: value.method, headers, agent: connection.agent }, (response) => {
					void (async () => {
						await json({
							kind: "response",
							status: response.statusCode ?? 502,
							headers: cleanHeaders(response.headers),
						});
						let size = 0;
						for await (const raw of response) {
							const data = Buffer.from(raw);
							size += data.length;
							if (size > outputLimit) throw new Error("Browser peer response too large");
							for (let offset = 0; offset < data.length; offset += 32768) {
								while (unacked >= 256 * 1024 && !socket.destroyed) await waitCredit();
								const part = data.subarray(offset, offset + 32768);
								unacked += part.length;
								await write(2, part);
							}
						}
						await write(3);
					})().catch(stop);
				});
				request.on("error", stop);
			} else {
				if (value.method !== "GET") throw new Error("Invalid WebSocket method");
				const wsGzipEnabled = value.wsCompress === "gzip";
				inputLimit = url.pathname === "/desktop-ws" ? 16384 : WS_MESSAGE_BYTES;
				const maxPayload = url.pathname === "/desktop-ws" ? 4 * 1024 * 1024 : WS_MESSAGE_BYTES;
				url.protocol = "wss:";
				ws = new WebSocket(url, {
					agent: connection.agent,
					headers,
					perMessageDeflate: false,
					maxPayload,
					handshakeTimeout: 8000,
				});
				ws.on("error", stop);
				ws.on("open", () => {
					socket.setTimeout(0);
					void json({ kind: "open" }).catch(stop);
				});
				let queued = 0;
				ws.on("message", (raw, binary) => {
					const data = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as Buffer);
					queued += data.length;
					if (queued > 2 * maxPayload) return stop();
					ws!.pause();
					wsSending = wsSending
						.then(async () => {
							let wire = data;
							let flag = binary ? "1" : "0";
							// 大文本快照（如会话切换全量 JSON）启用 level=1 gzip，兼顾压缩率（~85%）与低 CPU 延迟
							if (wsGzipEnabled && !binary && data.length >= WS_GZIP_THRESHOLD_BYTES) {
								const compressed = await gzipAsync(data, { level: 1 });
								if (compressed.length < data.length) {
									wire = compressed;
									flag = "g";
								}
							}
							for (let offset = 0; offset < wire.length; offset += 32768)
								await write(2, wire.subarray(offset, offset + 32768));
							await write(4, Buffer.from(flag));
							queued -= data.length;
							if (!queued && ws?.readyState === WebSocket.OPEN) ws.resume();
						})
						.catch(stop);
				});
				ws.on("close", (code) => {
					void wsSending.then(() => json({ kind: "close", code })).catch(stop);
				});
			}
		};
		const record = (type: number, data: Buffer) => {
			if (type === 0) return open(data);
			if (!started) throw new Error("Browser peer request not opened");
			if (type === 6) return stop();
			if (type === 5 && kind === "http") {
				if (data.length !== 4) throw new Error("Invalid browser peer credit");
				const credit = data.readUInt32BE(0);
				if (credit > unacked) throw new Error("Invalid browser peer credit");
				unacked -= credit;
				for (const notify of wake) notify();
				wake.clear();
				return;
			}
			if (type === 2 && !ended) {
				if (kind === "http") {
					bytes += data.length;
					if (bytes > inputLimit) throw new Error("Browser peer body too large");
					if (readonlyBlockedHttp) return;
					if (!request!.write(data)) {
						socket.pause();
						request!.once("drain", () => socket.resume());
					}
				} else {
					messageBytes += data.length;
					if (messageBytes > inputLimit) throw new Error("Browser peer message too large");
					chunks.push(data);
				}
				return;
			}
			if (type === 3 && kind === "http" && !ended && !data.length) {
				ended = true;
				if (!readonlyBlockedHttp) request!.end();
				return;
			}
			if (
				type === 4 &&
				kind === "ws" &&
				data.length === 1 &&
				[48, 49].includes(data[0]) &&
				ws?.readyState === WebSocket.OPEN
			) {
				if (ws.bufferedAmount + messageBytes > RELAY_LIMITS.queue) throw new Error("Browser peer queue full");
				const payload = Buffer.concat(chunks);
				const isBinary = data[0] === 49;
				chunks = [];
				messageBytes = 0;
				// 隧道只读旁观模式：严格按单源白名单裁定客户端上行消息，禁止二进制帧与写指令，并隔离改写 hello
				if (accessMode === "readonly") {
					if (isBinary) {
						const noticeBuf = Buffer.from(READONLY_WS_REFUSAL_NOTICE);
						wsSending = wsSending
							.then(async () => {
								await write(2, noticeBuf);
								await write(4, Buffer.from("0"));
							})
							.catch(stop);
						return;
					}
					const inspected = inspectReadonlyWsClientMessage(payload.toString("utf8"), readonlyClientId);
					if (!inspected.allowed) {
						if (!inspected.silent) {
							const noticeBuf = Buffer.from(READONLY_WS_REFUSAL_NOTICE);
							wsSending = wsSending
								.then(async () => {
									await write(2, noticeBuf);
									await write(4, Buffer.from("0"));
								})
								.catch(stop);
						}
						return;
					}
					ws.send(inspected.text, { binary: false });
					return;
				}
				ws.send(payload, { binary: isBinary });
				return;
			}
			throw new Error("Invalid browser peer record");
		};
		socket.on("data", (data) => {
			try {
				buffer = Buffer.concat([buffer, Buffer.from(data)]);
				while (buffer.length >= 5) {
					const length = buffer.readUInt32BE(1);
					if (length > 65536) throw new Error("Invalid frame length");
					if (buffer.length < length + 5) break;
					const type = buffer[0],
						payload = Buffer.from(buffer.subarray(5, 5 + length));
					buffer = buffer.subarray(5 + length);
					record(type, payload);
				}
			} catch {
				stop();
			}
		});
	});
	server.maxConnections = 32;
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		key,
		port: (server.address() as net.AddressInfo).port,
		close() {
			closed = true;
			for (const socket of sockets) socket.destroy();
			server.close();
			connection.close();
		},
	};
}
