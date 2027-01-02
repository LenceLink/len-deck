import { deviceLabel } from "./device-label.js";
import { legacyHubHosts } from "./hub-origins.js";
import { randomBytes, randomUUID } from "node:crypto";
import { parseReportMetadata } from "./report-metadata.js";
import { computeLegacyOutcomeFingerprint } from "./task-outcome.js";
import type { DeviceTaskEventFrame } from "../protocol.js";
import { integrationErrorFromCode } from "./integration-errors.js";
import { INTEGRATION_RPC_TIMEOUT_MS, VERIFICATION_RPC_TIMEOUT_MS } from "./verification-limits.js";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { createLogger } from "../logger.js";
import { DEVICE_P2P_SIGNAL_TIMEOUT_MS, validDeviceP2PSignal } from "./device-p2p-protocol.js";
import { desktopDownloadLimit } from "./desktop-files-protocol.js";
import { desktopDeviceChoices } from "./desktop-device-choices.js";
import { COMMANDS, RELAY_LIMITS, resolveRelayHeartbeatConfig, type DeviceCommand } from "./protocol-constants.js";

import {
	capabilityBase,
	createPortalResponse,
	nativeResourceContentType,
	parseDevicePath,
	portalHeaders,
	renderTunnelLandingPage,
	renderTunnelUnavailablePage,
	wrapperHtml,
} from "./path-portal.js";
import { HubRateLimiter, nativeOrigin, type NativeOrigin } from "./hub-auth.js";
import type { NativeCapabilityGrant, NativeCapabilityRenewRequest, NativeCapabilityRequest } from "./hub-mobile.js";
import {
	AllowAllEntitlementGate,
	decisionToEntitlementSummary,
	deriveManagedDeviceId,
	isValidManagedClientKey,
	managedOwnerScope,
	type TunnelEntitlementDecision,
	type TunnelEntitlementGate,
} from "./tunnel-entitlement.js";
import {
	TUNNEL_ROUTE_KINDS,
	type TunnelLinkManager,
	type TunnelLinkTtlMode,
	type TunnelPasscodeMode,
	type TunnelRouteKind,
} from "./tunnel-links.js";
import { cleanHeaders, isTunnelScope, safePath, type RelayAccessScope } from "./relay-path.js";
import {
	createReadonlyVisitorClientId,
	inspectReadonlyWsClientMessage,
	isTunnelHttpAllowed,
	isTunnelWsPathAllowed,
	normalizeTunnelAccessMode,
	READONLY_HTTP_ERROR_BODY,
	READONLY_WS_REFUSAL_NOTICE,
	type TunnelAccessMode,
} from "./tunnel-access.js";

export { cleanHeaders, safePath, type RelayAccessScope };
export { COMMANDS, RELAY_LIMITS, type DeviceCommand } from "./protocol-constants.js";

const relayLog = createLogger("device-relay");
/** 访客 tunnel capability 在无任何活跃流/WS 且无流量交互时的空闲回收阈值（90 秒，防强关标签页占满 maxSessions）。 */
const TUNNEL_CAPABILITY_IDLE_MS = 90_000;
/** The hub owns the browser P2P session lifetime; the device's grant is only an upper bound. */
const BROWSER_SESSION_MAX = 30 * 60_000;
/** Devices report their own clock, so a grant needs bounded skew before it counts as dead. */
const BROWSER_SESSION_SKEW = 60_000;
/**
 * Devices answer with the expiry of their own LAN grant, computed on the device clock, while the
 * grant TTL equals the hub cap. Any positive clock drift therefore lands just past `now + cap`;
 * clamping keeps such a healthy direct connection instead of failing it back to the hub relay.
 */
export function browserSessionExpiry(deviceExpiresAt: number, now = Date.now()) {
	return Math.min(deviceExpiresAt, now + BROWSER_SESSION_MAX);
}
export type RelayFrame = { type: string; id?: string; [key: string]: unknown };
export function loopback(host: string) {
	return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";
}
export function checkedUrl(value: string) {
	const url = new URL(value);
	if (
		url.username ||
		url[("pass" + "word") as keyof URL] ||
		url.hash ||
		!["https:", "wss:", "http:", "ws:"].includes(url.protocol)
	)
		throw new Error("HTTP(S) or WS(S) URL required, without credentials or fragment");
	return url;
}
export function sendFrame(ws: WebSocket, frame: RelayFrame): boolean {
	const data = JSON.stringify(frame);
	if (ws.readyState !== WebSocket.OPEN) return false;
	if (
		Buffer.byteLength(data) > RELAY_LIMITS.frame ||
		ws.bufferedAmount + Buffer.byteLength(data) > RELAY_LIMITS.queue
	) {
		relayLog.warn("relay_send_frame_overflow", {
			transport: "device",
			frameType: frame.type,
			bytes: Buffer.byteLength(data),
			bufferedAmount: ws.bufferedAmount,
		});
		ws.terminate();
		return false;
	}
	ws.send(data, (error) => {
		if (error) ws.terminate();
	});
	return true;
}

/**
 * 等待 WS 发送缓冲降到阈值以下：优先监听底层 TCP socket 的 drain 事件，辅以短定时兜底，
 * 避免高吞吐流式传输时的 5ms 忙等轮询或大上传冲爆队列水位。
 */
async function waitForWsDrain(ws: WebSocket, threshold: number, cancelled: () => boolean): Promise<boolean> {
	// 同一中继连接可承载多路并发流，提前调高监听器上限避免 EventEmitter 发出 MaxListenersExceededWarning
	if (typeof ws.getMaxListeners === "function" && typeof ws.setMaxListeners === "function") {
		const curMax = ws.getMaxListeners();
		if (curMax > 0 && curMax < 64) ws.setMaxListeners(64);
	}
	while (ws.bufferedAmount > threshold) {
		if (cancelled() || ws.readyState !== WebSocket.OPEN) return false;
		await new Promise<void>((resolve) => {
			let settled = false;
			const sock = (
				ws as unknown as {
					_socket?: {
						once?: (ev: string, fn: () => void) => void;
						off?: (ev: string, fn: () => void) => void;
						removeListener?: (ev: string, fn: () => void) => void;
					};
				}
			)._socket;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (sock?.off) sock.off("drain", done);
				else sock?.removeListener?.("drain", done);
				ws.off("close", done);
				resolve();
			};
			sock?.once?.("drain", done);
			ws.once("close", done);
			const timer = setTimeout(done, 25);
			timer.unref();
		});
		if (cancelled() || ws.readyState !== WebSocket.OPEN) return false;
	}
	return !cancelled() && ws.readyState === WebSocket.OPEN;
}
export function parseFrame(data: Buffer): RelayFrame {
	if (data.length > RELAY_LIMITS.frame) throw new Error("Frame too large");
	const frame = JSON.parse(data.toString());
	if (!frame || typeof frame !== "object" || typeof frame.type !== "string") throw new Error("Invalid frame");
	return frame;
}
export function decodeChunk(value: unknown): Buffer {
	if (
		typeof value !== "string" ||
		value.length > Math.ceil(RELAY_LIMITS.chunk / 3) * 4 ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
	)
		throw new Error("Invalid chunk");
	return Buffer.from(value, "base64");
}
export function sendChunks(ws: WebSocket, type: string, id: string, data: Buffer, extra: Record<string, unknown> = {}) {
	for (let offset = 0; offset < data.length; offset += RELAY_LIMITS.chunk)
		if (
			!sendFrame(ws, {
				type,
				id,
				data: data.subarray(offset, offset + RELAY_LIMITS.chunk).toString("base64"),
				...extra,
			})
		)
			return false;
	return true;
}

const RPC_BYTES = 12 * 1024 * 1024;
/** Bounded chunked RPC, scoped to exactly one authenticated connection. */
export function createCommandChannel(
	ws: WebSocket,
	handler?: (action: DeviceCommand, payload: unknown, signal: AbortSignal) => Promise<unknown>,
) {
	const pending = new Map<
		string,
		{
			chunks: Buffer[];
			bytes: number;
			incoming: boolean;
			executing?: boolean;
			cancelling?: boolean;
			action?: DeviceCommand;
			controller: AbortController;
			timer: NodeJS.Timeout;
			resolve?: (value: unknown) => void;
			reject?: (error: Error) => void;
			detach?: () => void;
		}
	>();
	let ended = false;
	function remove(id: string, error?: Error) {
		const item = pending.get(id);
		if (!item) return;
		pending.delete(id);
		clearTimeout(item.timer);
		item.detach?.();
		item.controller.abort();
		if (error) item.reject?.(error);
	}
	function add(id: string, incoming: boolean, action: DeviceCommand) {
		if (ended || pending.size >= 4 || pending.has(id)) throw new Error("Command capacity exceeded");
		const timer = setTimeout(
			() => {
				sendFrame(ws, { type: "rpc_cancel", id });
				const err = Object.assign(new Error("Command timed out"), { stopUnconfirmed: true });
				remove(id, err);
			},
			action === "integration_verify"
				? VERIFICATION_RPC_TIMEOUT_MS
				: action.startsWith("integration_")
					? INTEGRATION_RPC_TIMEOUT_MS
					: 60_000,
		);
		timer.unref();
		const item = {
			chunks: [] as Buffer[],
			bytes: 0,
			incoming,
			controller: new AbortController(),
			timer,
		} as NonNullable<ReturnType<typeof pending.get>>;
		pending.set(id, item);
		return item;
	}
	async function transmit(id: string, type: string, value: unknown, signal: AbortSignal) {
		const json = JSON.stringify(value ?? null);
		if (json.length > RPC_BYTES) throw new Error("Command payload too large");
		const bytes = Buffer.from(json);
		if (bytes.length > RPC_BYTES) throw new Error("Command payload too large");
		for (let offset = 0; offset < bytes.length; offset += RELAY_LIMITS.chunk) {
			if (!(await waitForWsDrain(ws, RELAY_LIMITS.queue / 2, () => signal.aborted || ended))) {
				throw new Error("Command cancelled");
			}
			if (
				signal.aborted ||
				ended ||
				!sendFrame(ws, {
					type: `${type}_chunk`,
					id,
					data: bytes.subarray(offset, offset + RELAY_LIMITS.chunk).toString("base64"),
				})
			)
				throw new Error("Command cancelled");
		}
		if (!sendFrame(ws, { type: `${type}_end`, id })) throw new Error("Command disconnected");
	}
	return {
		call(action: DeviceCommand, payload: unknown, options: { signal?: AbortSignal } = {}): Promise<unknown> {
			if (!COMMANDS.includes(action)) return Promise.reject(new Error("Command forbidden"));
			if (options.signal?.aborted) return Promise.reject(new Error("Command cancelled"));
			return new Promise((resolve, reject) => {
				const id = randomUUID();
				let item: ReturnType<typeof add>;
				try {
					item = add(id, false, action);
				} catch (error) {
					reject(error);
					return;
				}
				item.resolve = resolve;
				item.reject = reject;
				item.action = action;
				const abort = () => {
					if (item.cancelling) return;
					item.cancelling = true;
					sendFrame(ws, { type: "rpc_cancel", id });
					clearTimeout(item.timer);
					item.timer = setTimeout(() => {
						const err = Object.assign(new Error("Command cancellation unconfirmed: timeout"), {
							stopUnconfirmed: true,
						});
						remove(id, err);
					}, 30_000);
					item.timer.unref();
				};
				options.signal?.addEventListener("abort", abort, { once: true });
				item.detach = () => options.signal?.removeEventListener("abort", abort);
				if (!sendFrame(ws, { type: "rpc_start", id, action })) {
					remove(id, new Error("Command disconnected"));
					return;
				}
				void transmit(id, "rpc_request", payload, item.controller.signal).catch((error) => {
					if (!item.cancelling) {
						sendFrame(ws, { type: "rpc_cancel", id });
						remove(id, error);
					}
				});
			});
		},
		handle(frame: RelayFrame): boolean {
			if (!frame.type.startsWith("rpc_")) return false;
			const id = frame.id;
			if (typeof id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
				throw new Error("Invalid command id");
			if (frame.type === "rpc_start") {
				if (!handler || !COMMANDS.includes(frame.action as DeviceCommand)) {
					sendFrame(ws, { type: "rpc_error", id });
					return true;
				}
				const item = add(id, true, frame.action as DeviceCommand);
				item.action = frame.action as DeviceCommand;
				return true;
			}
			const item = pending.get(id);
			if (!item) return true;
			if (frame.type === "rpc_cancel") {
				if (item.incoming && item.executing) {
					item.controller.abort();
					return true;
				}
				remove(id, new Error("Remote command rejected"));
				return true;
			}
			if (frame.type === "rpc_cancel_ack") {
				remove(id, new Error("Remote command cancelled"));
				return true;
			}
			if (frame.type === "rpc_error") {
				const safeError = item.action?.startsWith("integration_") ? integrationErrorFromCode(frame.code) : undefined;
				const error = safeError ?? new Error("Remote command rejected");
				if (frame.stopUnconfirmed === true) Object.assign(error, { stopUnconfirmed: true });
				remove(id, error);
				return true;
			}
			if (item.executing) throw new Error("Command already executing");
			const prefix = item.incoming ? "rpc_request" : "rpc_response";
			if (frame.type === `${prefix}_chunk`) {
				const data = decodeChunk(frame.data);
				item.bytes += data.length;
				if (!data.length || item.bytes > RPC_BYTES || item.chunks.length >= Math.ceil(RPC_BYTES / RELAY_LIMITS.chunk))
					throw new Error("Command too large");
				item.chunks.push(data);
				return true;
			}
			if (frame.type !== `${prefix}_end`) throw new Error("Invalid command frame");
			const value = JSON.parse(Buffer.concat(item.chunks, item.bytes).toString("utf8"));
			item.chunks = [];
			item.bytes = 0;
			if (!item.incoming) {
				item.resolve?.(value);
				remove(id);
				return true;
			}
			item.executing = true;
			const run = async () => {
				let wasAborted = false;
				let stopUnconfirmed = false;
				const onAbort = () => {
					wasAborted = true;
				};
				item.controller.signal.addEventListener("abort", onAbort, { once: true });
				try {
					const result = await handler!(item.action!, value, item.controller.signal);
					const stop = result && typeof result === "object" && "publishStop" in result ? result.publishStop : undefined;
					stopUnconfirmed =
						!!stop && typeof stop === "object" && "stopConfirmed" in stop && stop.stopConfirmed === false;
					if (stopUnconfirmed && (wasAborted || item.controller.signal.aborted) && pending.get(id) === item)
						sendFrame(ws, { type: "rpc_error", id, stopUnconfirmed: true });
					if (pending.get(id) !== item) return;
					if (wasAborted || item.controller.signal.aborted) return;
					await transmit(id, "rpc_response", result, item.controller.signal);
				} catch (error) {
					stopUnconfirmed =
						!!error && typeof error === "object" && "stopUnconfirmed" in error && error.stopUnconfirmed === true;
					if (stopUnconfirmed && pending.get(id) === item)
						sendFrame(ws, { type: "rpc_error", id, stopUnconfirmed: true });
					if (!stopUnconfirmed && !wasAborted && !item.controller.signal.aborted && pending.get(id) === item) {
						const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
						const safeError = item.action?.startsWith("integration_") ? integrationErrorFromCode(code) : undefined;
						sendFrame(ws, { type: "rpc_error", id, ...(safeError ? { code } : {}) });
					}
				} finally {
					item.controller.signal.removeEventListener("abort", onAbort);
					if (!stopUnconfirmed && (wasAborted || item.controller.signal.aborted)) {
						sendFrame(ws, { type: "rpc_cancel_ack", id });
					}
					remove(id);
				}
			};
			void run();
			return true;
		},
		close() {
			ended = true;
			for (const [id, item] of pending.entries()) {
				const err = Object.assign(
					new Error(
						item.cancelling
							? "Command cancellation unconfirmed: device disconnected"
							: "Device disconnected before command completed",
					),
					{ stopUnconfirmed: true },
				);
				remove(id, err);
			}
		},
	};
}

export const WS_MESSAGE_BYTES = 16 * 1024 * 1024;
export function createWsMessageChannel(transport: WebSocket) {
	const assemblies = new Map<
		string,
		{ messageId: string; binary: boolean; chunks: Buffer[]; bytes: number; timer: NodeJS.Timeout }
	>();
	let aggregate = 0;
	let queued = 0;
	let queuedMessages = 0;
	let ended = false;
	let tail = Promise.resolve();
	function discard(id: string) {
		const item = assemblies.get(id);
		if (item) {
			clearTimeout(item.timer);
			aggregate -= item.bytes;
			assemblies.delete(id);
		}
	}
	return {
		send(id: string, data: Buffer, binary: boolean): boolean {
			if (
				ended ||
				queuedMessages >= 128 ||
				data.length > WS_MESSAGE_BYTES ||
				queued + data.length > 2 * WS_MESSAGE_BYTES
			)
				return false;
			queuedMessages++;
			queued += Math.max(1, data.length);
			tail = tail
				.then(async () => {
					const messageId = randomUUID();
					for (let offset = 0; offset < data.length; offset += RELAY_LIMITS.chunk) {
						if (!(await waitForWsDrain(transport, RELAY_LIMITS.queue / 2, () => ended))) {
							throw new Error("Disconnected");
						}
						if (
							ended ||
							!sendFrame(transport, {
								type: "ws_chunk",
								id,
								messageId,
								binary,
								data: data.subarray(offset, offset + RELAY_LIMITS.chunk).toString("base64"),
							})
						)
							throw new Error("Disconnected");
					}
					if (ended || !sendFrame(transport, { type: "ws_end", id, messageId, binary }))
						throw new Error("Disconnected");
				})
				.catch(() => transport.terminate())
				.finally(() => {
					queued -= Math.max(1, data.length);
					queuedMessages--;
				});
			return true;
		},
		receive(frame: RelayFrame, target: WebSocket) {
			const id = frame.id!;
			if (typeof frame.messageId !== "string" || frame.messageId.length > 64 || typeof frame.binary !== "boolean")
				throw new Error("Invalid WS message");
			let item = assemblies.get(id);
			if (!item) {
				if (assemblies.size >= RELAY_LIMITS.streams) throw new Error("Too many WS messages");
				const timer = setTimeout(() => {
					discard(id);
					target.terminate();
				}, 60_000);
				timer.unref();
				item = { messageId: frame.messageId, binary: frame.binary, chunks: [], bytes: 0, timer };
				assemblies.set(id, item);
			}
			if (item.messageId !== frame.messageId || item.binary !== frame.binary) throw new Error("Interleaved WS message");
			if (frame.type === "ws_chunk") {
				const data = decodeChunk(frame.data);
				if (
					!data.length ||
					item.bytes + data.length > WS_MESSAGE_BYTES ||
					aggregate + data.length > 2 * WS_MESSAGE_BYTES ||
					item.chunks.length >= WS_MESSAGE_BYTES / RELAY_LIMITS.chunk
				)
					throw new Error("WS assembly exceeded");
				item.chunks.push(data);
				item.bytes += data.length;
				aggregate += data.length;
				return;
			}
			if (frame.type !== "ws_end") throw new Error("Invalid WS frame");
			const data = Buffer.concat(item.chunks, item.bytes);
			discard(id);
			if (target.readyState !== WebSocket.OPEN || target.bufferedAmount + data.length > 2 * WS_MESSAGE_BYTES)
				throw new Error("WS target queue exceeded");
			target.send(data, { binary: item.binary }, (error) => {
				if (error) target.terminate();
			});
		},
		discard,
		close() {
			ended = true;
			for (const id of assemblies.keys()) discard(id);
		},
	};
}

export interface DeviceRelayOptions {
	server: Server;
	publicUrl: string;
	legacyOrigins?: string[];
	deviceDomain?: string;
	pathAccess?: boolean;
	deviceOrigins?: () => ReadonlyMap<string, string>;
	authenticateDevice: (deviceId: string, credential: string) => boolean | Promise<boolean>;
	getAccount: (
		req: IncomingMessage,
	) => string | { id: string } | null | undefined | Promise<string | { id: string } | null | undefined>;
	ownsDevice: (accountId: string, deviceId: string) => boolean | Promise<boolean>;
	getDeviceName?: (deviceId: string) => string | undefined;
	getDeviceIds?: (accountId: string) => string[];
	getDeviceRemark?: (deviceId: string) => string | undefined;
	onTaskEvent?: (
		deviceId: string,
		event: any,
	) => void | import("./store.js").HubTask | Promise<void | import("./store.js").HubTask>;
	onTaskProgress?: (deviceId: string, event: any) => void | Promise<void>;
	onTaskInteractions?: (deviceId: string, event: any) => void | Promise<void>;
	onTaskClaim?: (
		deviceId: string,
		claim: import("../protocol.js").DeviceTaskClaim,
	) => Promise<import("../protocol.js").DeviceTaskClaimResult> | import("../protocol.js").DeviceTaskClaimResult;
	onTaskLeaseRenew?: (
		deviceId: string,
		renew: import("../protocol.js").DeviceTaskLeaseRenew,
	) => Promise<import("../protocol.js").DeviceTaskLeaseResult> | import("../protocol.js").DeviceTaskLeaseResult;
	onTaskToolLifecycle?: (
		deviceId: string,
		lifecycle: import("../protocol.js").DeviceTaskToolLifecycleFrame,
	) => Promise<void> | void;
	onTaskPlanReady?: (
		deviceId: string,
		frame: import("../protocol.js").DeviceTaskPlanReadyFrame,
	) => Promise<boolean> | boolean;
	onTaskDisconnect?: (deviceId: string, taskId: string, attemptId: string) => void | Promise<void>;
	onDeviceConnect?: (deviceId: string) => void | Promise<void>;
	/** 开启统一托管隧道中继模式（启用 /tunnel-connect 与 /t/<token> 公开链接入口） */
	managedTunnel?: boolean;
	/** 托管隧道链接管理器单源（托管模式下必传） */
	tunnelLinks?: TunnelLinkManager;
	/** 托管隧道权益门禁（默认 AllowAllEntitlementGate） */
	entitlementGate?: TunnelEntitlementGate;
}
export interface RelayTaskBinding {
	attemptId: string;
	botId: string;
	hasLease?: boolean;
	leaseToken?: string;
	leaseGeneration?: number;
}

export function createDeviceRelay(options: DeviceRelayOptions) {
	const hub = checkedUrl(options.publicUrl);
	const legacyHosts = legacyHubHosts(options.legacyOrigins);
	const domain = options.deviceDomain?.toLowerCase();
	if (domain !== undefined) {
		if (!/^[a-z0-9.-]+(?::\d+)?$/.test(domain)) throw new Error("Invalid device domain");
		const parsed = new URL(`${hub.protocol}//${domain}`);
		if (parsed.host !== domain) throw new Error("Invalid device domain");
		const domainHost = parsed.hostname;
		if (
			hub.hostname === domainHost ||
			hub.hostname.endsWith(`.${domainHost}`) ||
			domainHost.endsWith(`.${hub.hostname}`)
		)
			throw new Error("Device domain must be independent of hub domain");
	}
	if (!["http:", "https:"].includes(hub.protocol) || hub.pathname !== "/" || hub.search)
		throw new Error("publicUrl must be an HTTP(S) root origin");
	const interactionAcks = new Map<string, { ws: WebSocket; finish: (ok: boolean) => void }>();
	const deviceGenerations = new Map<string, number>();
	const tunnelLinks = options.tunnelLinks;
	const entitlementGate = options.entitlementGate ?? new AllowAllEntitlementGate();
	const tunnelConnectLimiter = new HubRateLimiter(30, 60_000);
	const devices = new Map<
		string,
		{
			generation: number;
			ws: WebSocket;
			managedOwnerScope?: string;
			lastEntitlement?: TunnelEntitlementDecision;
			streams: Map<
				string,
				{
					res?: ServerResponse;
					ws?: WebSocket;
					portal?: ReturnType<typeof createPortalResponse>;
					bytes: number;
					responseLimit?: number;
					timer: NodeJS.Timeout;
					cleanupCap?: () => void;
				}
			>;
			tasks: Map<string, RelayTaskBinding>;
			cancellations: Map<string, { taskId: string; attemptId: string; finish: (stopped: boolean) => void }>;
			steerings: Map<string, { taskId: string; attemptId: string; finish: (steered: boolean) => void }>;
			rpc: ReturnType<typeof createCommandChannel>;
			messages: ReturnType<typeof createWsMessageChannel>;
		}
	>();
	const stalledResponses = new WeakMap<WebSocket, Set<ServerResponse>>();
	function pauseForResponse(ws: WebSocket, res: ServerResponse) {
		let stalled = stalledResponses.get(ws);
		if (!stalled) stalledResponses.set(ws, (stalled = new Set()));
		if (stalled.has(res)) return;
		stalled.add(res);
		ws.pause();
		const resume = () => {
			res.off("drain", resume);
			res.off("close", resume);
			stalled.delete(res);
			if (!stalled.size && ws.readyState === WebSocket.OPEN) ws.resume();
		};
		res.once("drain", resume);
		res.once("close", resume);
	}
	const tickets = new Map<string, { deviceId: string; accountId: string; generation: number; expiresAt: number }>();
	const sessions = new Map<string, { deviceId: string; expiresAt: number }>();
	const capabilities = new Map<
		string,
		{
			deviceId: string;
			accountId: string;
			expiresAt: number;
			scope?: RelayAccessScope;
			accessMode?: TunnelAccessMode;
			tunnelLinkId?: string;
			/** 同步内存态 O(1) 授权断言，热路径禁 await 查库 */
			isGrantActive?: () => boolean;
			/** 最近活跃时间戳（用于无活跃流/WS 时回收泄漏的 tunnel capability） */
			lastActivityAt?: number;
			lastRouteReportAt?: number;
			nativeOrigin?: NativeOrigin;
			isSessionActive?: () => boolean;
			browserSession?: string;
			browserPending?: boolean;
		}
	>();
	/** 按 capability 追踪全部活跃 HTTP 流与浏览器 WS，撤销单条链接时精准秒踢不误伤同设备其他链接。 */
	const capabilityStreams = new Map<string, Set<() => void>>();
	function revokeCapabilityToken(token: string) {
		const grant = capabilities.get(token);
		capabilities.delete(token);
		if (isTunnelScope(grant?.scope)) {
			tunnelLinks?.unregisterCapability(token);
		}
		// 若该 capability 关联了设备端 P2P 会话，回收时同步关闭，避免 P2P 直连继续存活
		if (grant?.browserSession) {
			const session = grant.browserSession;
			grant.browserSession = undefined;
			const entry = devices.get(grant.deviceId);
			if (entry && entry.ws.readyState === WebSocket.OPEN) {
				void entry.rpc
					.call("device_browser_p2p", { op: "close", session }, { signal: AbortSignal.timeout(3000) })
					.catch(() => {});
			}
		}
		const closers = capabilityStreams.get(token);
		if (closers) {
			capabilityStreams.delete(token);
			for (const close of Array.from(closers)) {
				try {
					close();
				} catch {
					// 单个流关闭失败不阻断其余活跃连接清理
				}
			}
		}
	}
	function revokeTunnelCapabilities(deviceId: string, linkId: string, tokens: string[]) {
		for (const token of tokens) revokeCapabilityToken(token);
		// 同步兜底清扫仍在 capabilities 中归属该 linkId 的条目
		for (const [token, grant] of Array.from(capabilities)) {
			if (grant.tunnelLinkId === linkId) revokeCapabilityToken(token);
		}
		const entry = devices.get(deviceId);
		if (entry && entry.ws.readyState === WebSocket.OPEN) {
			sendFrame(entry.ws, { type: "tunnel_link_revoked", linkId });
		}
	}
	function pushTunnelRoutes(deviceId: string) {
		if (!tunnelLinks) return;
		const entry = devices.get(deviceId);
		if (!entry?.managedOwnerScope || entry.ws.readyState !== WebSocket.OPEN) return;
		sendFrame(entry.ws, {
			type: "tunnel_route_update",
			links: tunnelLinks.listDeviceLinks(entry.managedOwnerScope, deviceId),
		});
	}
	const nativeSockets = new Map<WebSocket, () => Promise<boolean>>();
	const pathRequest = (req: IncomingMessage) => {
		if (req.headers.host?.toLowerCase() !== hub.host.toLowerCase()) return null;
		const path = parseDevicePath(req.url);
		// Desktop embedding uses an opaque capability on the Hub even with legacy device origins.
		return options.pathAccess || path?.tail === "/__open" || (path?.token && capabilities.has(path.token))
			? path
			: null;
	};
	async function pathAuthorized(req: IncomingMessage, id: string, websocket = false) {
		const path = pathRequest(req);
		const grant = path?.token ? capabilities.get(path.token) : undefined;
		const scope: RelayAccessScope = grant?.scope ?? "account";
		const wsAllowed = isTunnelScope(scope)
			? isTunnelWsPathAllowed(path?.path, grant?.accessMode ?? "full", scope)
			: safePath(path?.path, "WS", scope);
		if (
			!grant ||
			grant.deviceId !== id ||
			grant.expiresAt <= Date.now() ||
			grant.isGrantActive?.() === false ||
			!path?.path ||
			(websocket && !wsAllowed)
		)
			return false;
		grant.lastActivityAt = Date.now();
		if (!grant.nativeOrigin)
			return (!req.headers.origin || req.headers.origin === "null") && (!websocket || req.headers.origin === "null");
		if (req.headers.origin !== grant.nativeOrigin || !grant.isSessionActive?.()) return false;
		if (!websocket && !path.path.startsWith("/api/") && !nativeResourceContentType(path.path, req.method || "GET"))
			return false;
		const owns = await options.ownsDevice(grant.accountId, id);
		return owns && grant.expiresAt > Date.now() && grant.isSessionActive() && capabilities.get(path.token!) === grant;
	}
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: RELAY_LIMITS.frame,
		perMessageDeflate: { threshold: 16 * 1024 },
	});
	const browserWss = new WebSocketServer({
		noServer: true,
		maxPayload: WS_MESSAGE_BYTES,
		perMessageDeflate: { threshold: 16 * 1024 },
	});
	let closed = false;
	let revision = 0;
	let authenticating = 0;
	const heartbeatConfig = resolveRelayHeartbeatConfig();
	const missedPongs = new WeakMap<WebSocket, number>();
	const origin = (id: string) =>
		options.deviceOrigins?.().get(id) ?? (domain ? `${hub.protocol}//${id}.${domain}` : undefined);
	const deviceCookie = (id: string) =>
		`${hub.protocol === "https:" ? "__Host-device" : "device"}${options.deviceOrigins?.().has(id) ? `-${new URL(origin(id)!).port}-${id}` : ""}`;
	const deviceId = (req: IncomingMessage) => {
		const path = pathRequest(req);
		if (path) return path.id;
		for (const [id, value] of options.deviceOrigins?.() ?? []) {
			if (req.headers.host?.toLowerCase() === new URL(value).host.toLowerCase()) return id;
		}
		if (!domain) return null;
		const host = req.headers.host?.toLowerCase() || "";
		const suffix = `.${domain}`;
		if (!host.endsWith(suffix)) return null;
		const id = host.slice(0, -suffix.length);
		return /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) ? id : null;
	};
	function authorized(req: IncomingMessage, id: string, websocket = false) {
		const cookieName = deviceCookie(id);
		const cookie = req.headers.cookie
			?.split(";")
			.map((x) => x.trim())
			.find((x) => x.startsWith(`${cookieName}=`))
			?.slice(cookieName.length + 1);
		const session = cookie ? sessions.get(cookie) : undefined;
		if (!session || session.deviceId !== id || session.expiresAt <= Date.now()) return false;
		if (req.headers.origin && req.headers.origin !== origin(id)) return false;
		if (websocket && req.headers.origin !== origin(id)) return false;
		if (!["GET", "HEAD", "OPTIONS"].includes(req.method || "GET") && req.headers.origin !== origin(id)) return false;
		return true;
	}
	function drop(
		id: string,
		entry: typeof devices extends Map<string, infer T> ? T : never,
		optionsDrop?: { isRevoke?: boolean },
	) {
		for (const pending of interactionAcks.values()) if (pending.ws === entry.ws) pending.finish(false);
		for (const pending of entry.cancellations.values()) pending.finish(false);
		for (const pending of entry.steerings.values()) pending.finish(false);
		const pendingTasks = entry.tasks.size;
		entry.rpc.close();
		entry.messages.close();
		for (const [taskId, { attemptId, botId, hasLease, leaseToken, leaseGeneration }] of entry.tasks) {
			if (optionsDrop?.isRevoke || !hasLease) {
				Promise.resolve()
					.then(() =>
						options.onTaskEvent?.(id, {
							taskId,
							botId,
							attemptId,
							leaseToken,
							leaseGeneration,
							status: "interrupted",
							report: optionsDrop?.isRevoke
								? "Device revoked; task interrupted."
								: "Device connection lost; task is not replayed",
						}),
					)
					.catch(() => {});
			} else {
				Promise.resolve()
					.then(() => options.onTaskDisconnect?.(id, taskId, attemptId))
					.catch(() => {});
			}
		}
		entry.tasks.clear();
		for (const stream of entry.streams.values()) {
			clearTimeout(stream.timer);
			stream.cleanupCap?.();
			stream.res?.destroy();
			stream.ws?.terminate();
		}
		entry.streams.clear();
		// 设备断开时同步释放其名下全部 tunnel capability（含空闲未发流会话），防止 maxSessions 占满与缓存泄漏
		for (const [token, grant] of Array.from(capabilities)) {
			if (grant.deviceId === id && isTunnelScope(grant.scope)) {
				revokeCapabilityToken(token);
			}
		}
		if (entry.managedOwnerScope) {
			tunnelLinks?.evictOwnerEntitlementCache(entry.managedOwnerScope);
		}
		if (devices.get(id) === entry) devices.delete(id);
		relayLog.warn(optionsDrop?.isRevoke ? "relay_device_revoked" : "relay_device_disconnected", {
			deviceId: id,
			pendingTasks,
			generation: entry.generation,
		});
	}
	function addStream(
		entry: typeof devices extends Map<string, infer T> ? T : never,
		id: string,
		stream: {
			res?: ServerResponse;
			ws?: WebSocket;
			portal?: ReturnType<typeof createPortalResponse>;
			responseLimit?: number;
			capabilityToken?: string;
		},
	) {
		let cleaned = false;
		let cleanupCap: (() => void) | undefined;
		const closeStream = () => {
			if (cleaned) return;
			cleaned = true;
			clearTimeout(timer);
			cleanupCap?.();
			if (entry.streams.delete(id)) {
				entry.messages.discard(id);
				sendFrame(entry.ws, { type: stream.ws ? "ws_close" : "cancel", id });
			}
			stream.res?.destroy();
			stream.ws?.terminate();
		};
		if (stream.capabilityToken) {
			const token = stream.capabilityToken;
			let bucket = capabilityStreams.get(token);
			if (!bucket) {
				bucket = new Set();
				capabilityStreams.set(token, bucket);
			}
			bucket.add(closeStream);
			cleanupCap = () => {
				const set = capabilityStreams.get(token);
				if (!set) return;
				set.delete(closeStream);
				if (set.size === 0) capabilityStreams.delete(token);
			};
		}
		const timer = setTimeout(closeStream, 30 * 60_000);
		timer.unref();
		const item = {
			res: stream.res,
			ws: stream.ws,
			portal: stream.portal,
			responseLimit: stream.responseLimit,
			bytes: 0,
			timer,
			cleanupCap,
		};
		entry.streams.set(id, item);
		return item;
	}
	async function handleOpen(
		req: IncomingMessage,
		res: ServerResponse,
		id: string,
		redirect = false,
		preferLan = false,
		p2pOffer?: unknown,
	) {
		const generation = revision;
		const account = await options.getAccount(req);
		const accountId = typeof account === "string" ? account : account?.id;
		if (
			closed ||
			(redirect ? req.method !== "GET" : req.method !== "POST") ||
			req.headers.host !== hub.host ||
			(!redirect && req.headers.origin !== hub.origin) ||
			!accountId ||
			!(await options.ownsDevice(accountId, id))
		) {
			res.writeHead(403).end();
			return;
		}
		if (!options.pathAccess && !origin(id)) {
			res.writeHead(409, { "content-type": "application/json", "cache-control": "no-store" }).end(
				JSON.stringify({
					error: "Device web access requires an independent origin",
					code: "DEVICE_WEB_ORIGIN_REQUIRED",
				}),
			);
			return;
		}
		if (generation !== revision || closed || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) || !devices.has(id)) {
			res.writeHead(409).end();
			return;
		}
		if (tickets.size >= RELAY_LIMITS.sessions) {
			res.writeHead(503).end();
			return;
		}
		if (p2pOffer !== undefined && (!preferLan || !validDeviceP2PSignal(p2pOffer))) {
			res.writeHead(400).end();
			return;
		}
		let deviceLan: unknown;
		let deviceP2P: unknown;
		if (preferLan && !redirect) {
			const entry = devices.get(id)!;
			const signalDeadline = AbortSignal.timeout(DEVICE_P2P_SIGNAL_TIMEOUT_MS);
			try {
				if (p2pOffer !== undefined) {
					deviceP2P = await entry.rpc.call("device_p2p", p2pOffer, { signal: signalDeadline });
				} else {
					const direct = await entry.rpc.call("device_lan", { p2p: 1 }, { signal: AbortSignal.timeout(1500) });
					if (direct && typeof direct === "object" && typeof Reflect.get(direct, "deviceP2P") === "boolean") {
						deviceLan = Reflect.get(direct, "deviceLan");
						deviceP2P = Reflect.get(direct, "deviceP2P");
					} else deviceLan = direct;
				}
			} catch {
				if (p2pOffer !== undefined)
					deviceP2P = { failure: signalDeadline.aborted ? "signal-timeout" : "signal-failed" };
			}
			if (closed || generation !== revision || devices.get(id) !== entry || res.destroyed) {
				res.writeHead(409).end();
				return;
			}
		}
		const ticket = randomBytes(32).toString("hex");
		const expiresAt = Date.now() + 30_000;
		tickets.set(ticket, { deviceId: id, accountId, generation, expiresAt });
		const url = options.pathAccess
			? `${hub.origin}/device/${id}/__open?ticket=${ticket}`
			: `${origin(id)}/__device/open?ticket=${ticket}`;
		if (redirect)
			res.writeHead(302, { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
		else
			res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(
				JSON.stringify({
					url,
					expiresAt,
					deviceLabel: deviceLabel(options.getDeviceName?.(id), options.getDeviceRemark?.(id), id),
					...(deviceLan ? { deviceLan } : {}),
					...(deviceP2P ? { deviceP2P } : {}),
				}),
			);
	}
	function sendWrapper(res: ServerResponse, id: string, accountId: string, initialPath = "") {
		if (closed || !devices.has(id)) {
			res.writeHead(503).end();
			return;
		}
		if (capabilities.size >= RELAY_LIMITS.sessions) {
			res.writeHead(503).end();
			return;
		}
		const token = randomBytes(32).toString("hex");
		capabilities.set(token, { deviceId: id, accountId, expiresAt: Date.now() + 8 * 60 * 60_000 });
		const label = deviceLabel(options.getDeviceName?.(id), options.getDeviceRemark?.(id), id);
		const wrapper = wrapperHtml(
			capabilityBase(id, token),
			initialPath,
			["desktop", "desktop-preview"].includes(initialPath) ? hub : undefined,
			label,
			JSON.stringify([accountId, id]),
			undefined,
			"hub",
			undefined,
			hub.origin + capabilityBase(id, token) + "__desktop_open",
			undefined,
			undefined,
			hub.origin + capabilityBase(id, token) + "__browser_p2p",
		);
		res
			.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy": wrapper.csp,
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			})
			.end(wrapper.html);
	}
	async function accountWrapper(req: IncomingMessage, res: ServerResponse, id: string) {
		const generation = revision;
		try {
			if (
				req.headers.origin === "null" ||
				req.headers["sec-fetch-dest"] === "iframe" ||
				(req.headers.origin && req.headers.origin !== hub.origin)
			) {
				res.writeHead(401).end();
				return;
			}
			const account = await options.getAccount(req);
			const accountId = typeof account === "string" ? account : account?.id;
			if (!accountId || !(await options.ownsDevice(accountId, id))) {
				res.writeHead(401).end();
				return;
			}
			if (generation !== revision || closed || res.destroyed) {
				res.writeHead(403).end();
				return;
			}
			sendWrapper(res, id, accountId);
		} catch {
			if (!res.headersSent) res.writeHead(401).end();
			else res.destroy();
		}
	}
	function sendTunnelWrapper(
		res: ServerResponse,
		id: string,
		linkId: string,
		token: string,
		capabilityExpiresAt: number,
		accessMode: TunnelAccessMode = "full",
		ttlMode: TunnelLinkTtlMode = "fixed_duration",
	) {
		if (closed || !devices.has(id) || !tunnelLinks) {
			tunnelLinks?.unregisterCapability(token);
			const page = renderTunnelUnavailablePage({
				title: "目标设备不在线",
				message: "目标设备当前未连接到中继服务器，请确认设备已开启远程访问后重试。",
			});
			res
				.writeHead(503, {
					"content-type": "text/html; charset=utf-8",
					"content-security-policy": page.csp,
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
					"x-content-type-options": "nosniff",
				})
				.end(page.html);
			return;
		}
		if (capabilities.size >= RELAY_LIMITS.sessions) {
			tunnelLinks.unregisterCapability(token);
			res.writeHead(503).end();
			return;
		}
		const now = Date.now();
		// 固定专属链接（follow_entitlement）赋予 tunnel_owner 作用域，临时链接（fixed_duration）保持受限 tunnel。
		const tunnelScope: RelayAccessScope = ttlMode === "follow_entitlement" ? "tunnel_owner" : "tunnel";
		capabilities.set(token, {
			deviceId: id,
			accountId: "",
			expiresAt: capabilityExpiresAt,
			scope: tunnelScope,
			accessMode,
			tunnelLinkId: linkId,
			lastActivityAt: now,
			isGrantActive: () => tunnelLinks.isCapabilityActiveSync(token),
		});
		pushTunnelRoutes(id);
		const label = deviceLabel(options.getDeviceName?.(id), options.getDeviceRemark?.(id), "Remote LenDeck");
		const base = capabilityBase(id, token);
		const wrapper = wrapperHtml(
			base,
			"",
			undefined,
			label,
			JSON.stringify(["tunnel", linkId]),
			undefined,
			"hub",
			hub.origin + base + "__tunnel_close",
			undefined,
			undefined,
			undefined,
			hub.origin + base + "__browser_p2p",
			{
				tunnelVisitor: true,
				routeReportPath: hub.origin + base + "__tunnel_route",
				accessMode,
			},
		);
		res
			.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy": wrapper.csp,
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			})
			.end(wrapper.html);
	}
	function normalizeSocketIp(raw: string | undefined): string {
		if (!raw) return "unknown";
		return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
	}
	function isLoopbackIp(ip: string): boolean {
		return ip === "127.0.0.1" || ip === "::1";
	}
	/**
	 * 提取来源 IP 用于限速：默认严格以 socket.remoteAddress 为准，防客户端伪造 X-Forwarded-For 绕过限速；
	 * 仅当直连来自本机回环反代（如 Nginx 127.0.0.1）时，取 X-Real-IP 或 X-Forwarded-For 最右侧非客户端首段（反代追加项）。
	 */
	function extractRemoteIp(req: IncomingMessage): string {
		const socketIp = normalizeSocketIp(req.socket.remoteAddress);
		if (!isLoopbackIp(socketIp)) return socketIp;
		const realIp =
			typeof req.headers["x-real-ip"] === "string" ? normalizeSocketIp(req.headers["x-real-ip"].trim()) : "";
		if (realIp && realIp.length <= 64 && /^[a-fA-F0-9:.]+$/.test(realIp) && !isLoopbackIp(realIp)) {
			return realIp;
		}
		const forwarded = req.headers["x-forwarded-for"];
		if (typeof forwarded === "string") {
			const parts = forwarded
				.split(",")
				.map((s) => normalizeSocketIp(s.trim()))
				.filter((s) => s.length > 0 && s.length <= 64 && /^[a-fA-F0-9:.]+$/.test(s));
			// 取最右一项（可信反代写入的直连对端），绝不取攻击者可控的最左第一段
			const rightmost = parts[parts.length - 1];
			if (rightmost) return rightmost;
		}
		return socketIp;
	}
	function sendTunnelPage(res: ServerResponse, status: number, page: { html: string; csp: string }) {
		res
			.writeHead(status, {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy": page.csp,
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			})
			.end(page.html);
	}
	async function handleTunnelPublicRequest(req: IncomingMessage, res: ServerResponse, token: string) {
		if (!tunnelLinks) {
			res.writeHead(404).end();
			return;
		}
		const actionPath = `/t/${token}`;
		if (req.method === "GET" || req.method === "HEAD") {
			const inspected = await tunnelLinks.inspectToken(
				token,
				(devId) => devices.get(devId)?.ws.readyState === WebSocket.OPEN,
			);
			if (inspected.state === "not_found" || inspected.state === "revoked") {
				sendTunnelPage(
					res,
					inspected.state === "not_found" ? 404 : 410,
					renderTunnelUnavailablePage({
						title: "链接已失效",
						message: "该远程访问链接不存在或已被设备端撤销/重新生成，请向设备端获取最新链接。",
					}),
				);
				return;
			}
			if (inspected.state === "paused_expired") {
				sendTunnelPage(
					res,
					403,
					renderTunnelUnavailablePage({
						title: "远程访问权益已到期",
						message: "该设备的远程访问权益已到期，原专属链接已保留；续费激活后本链接将自动恢复使用。",
					}),
				);
				return;
			}
			if (inspected.state === "paused_by_owner") {
				sendTunnelPage(
					res,
					403,
					renderTunnelUnavailablePage({
						title: "远程访问已暂停",
						message: "设备端已手动暂停共享，开启后可使用原链接继续访问。",
					}),
				);
				return;
			}
			if (inspected.state === "offline") {
				sendTunnelPage(
					res,
					503,
					renderTunnelUnavailablePage({
						title: "目标设备不在线",
						message: "目标设备当前未连接到托管中继，请确认设备处于开机联网状态后刷新页面。",
					}),
				);
				return;
			}
			sendTunnelPage(
				res,
				200,
				renderTunnelLandingPage({
					actionPath,
					requiresPasscode: inspected.requiresPasscode === true,
					accessMode: inspected.accessMode,
				}),
			);
			return;
		}
		if (req.method !== "POST") {
			res.writeHead(405, { allow: "GET, POST" }).end();
			return;
		}
		// 仅读取最多 4KB 表单/JSON 体，避免慢速大包 DoS
		let bodyText = "";
		try {
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of req) {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				size += buf.length;
				if (size > 4096) {
					res.writeHead(413).end();
					return;
				}
				chunks.push(buf);
			}
			bodyText = Buffer.concat(chunks).toString("utf8");
		} catch {
			res.writeHead(400).end();
			return;
		}
		let passcode: string | undefined;
		const contentType = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
		if (contentType === "application/json") {
			try {
				const parsed = JSON.parse(bodyText) as Record<string, unknown>;
				if (typeof parsed?.passcode === "string") passcode = parsed.passcode;
			} catch {
				res.writeHead(400).end();
				return;
			}
		} else {
			const params = new URLSearchParams(bodyText);
			passcode = params.get("passcode") ?? undefined;
		}
		const redeemed = await tunnelLinks.verifyRedeem({
			linkToken: token,
			passcode,
			remoteIp: extractRemoteIp(req),
			isDeviceOnline: (devId) => devices.get(devId)?.ws.readyState === WebSocket.OPEN,
		});
		if (!redeemed.ok) {
			if (
				redeemed.reason === "passcode_required" ||
				redeemed.reason === "passcode_invalid" ||
				redeemed.reason === "rate_limited"
			) {
				sendTunnelPage(
					res,
					redeemed.status,
					renderTunnelLandingPage({
						actionPath,
						requiresPasscode: true,
						errorMessage: redeemed.message,
						accessMode: redeemed.accessMode,
					}),
				);
				return;
			}
			sendTunnelPage(
				res,
				redeemed.status,
				renderTunnelUnavailablePage({
					title: redeemed.reason === "paused_expired" ? "远程访问权益已到期" : "无法打开远程设备",
					message: redeemed.message,
				}),
			);
			return;
		}
		relayLog.info("tunnel_link_redeemed", {
			linkId: redeemed.linkId,
			deviceId: redeemed.deviceId,
			accessMode: redeemed.accessMode,
		});
		sendTunnelWrapper(
			res,
			redeemed.deviceId,
			redeemed.linkId,
			redeemed.capabilityToken,
			redeemed.capabilityExpiresAt,
			redeemed.accessMode,
			redeemed.ttlMode,
		);
	}
	function handleRequest(req: IncomingMessage, res: ServerResponse): boolean {
		if (tunnelLinks && req.headers.host?.toLowerCase() === hub.host.toLowerCase()) {
			const pathname = (req.url || "").split("?")[0];
			const match = /^\/t\/([A-Za-z0-9_-]{16,128})\/?$/.exec(pathname);
			if (match) {
				void handleTunnelPublicRequest(req, res, match[1]).catch((error) => {
					relayLog.warn("tunnel_public_request_failed", { err: error });
					if (!res.headersSent) res.writeHead(500).end();
					else res.destroy();
				});
				return true;
			}
		}
		const id = deviceId(req);
		if (!id) {
			if (domain && req.headers.host?.toLowerCase().endsWith(`.${domain}`)) {
				res.writeHead(403).end();
				return true;
			}
			return false;
		}
		void handleDeviceRequest(req, res, id).catch(() => {
			if (!res.headersSent) res.writeHead(403).end();
			else res.destroy();
		});
		return true;
	}
	async function handleDeviceRequest(req: IncomingMessage, res: ServerResponse, id: string) {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		const path = pathRequest(req);
		const url = new URL(req.url || "/", path ? hub.origin : origin(id)!);
		if (path && !path.token && path.tail !== "/__open") {
			if (path.tail !== "/" || req.method !== "GET") res.writeHead(404).end();
			else void accountWrapper(req, res, id);
			return true;
		}
		if ((path && path.tail === "/__open") || (!path && url.pathname === "/__device/open")) {
			const nextDesktop = url.searchParams.get("next") === "/desktop-preview" ? "/desktop-preview" : "/desktop";
			const isDesktop = ["/desktop", "/desktop-preview"].includes(url.searchParams.get("next") ?? "");
			const key = url.searchParams.get("ticket") || "";
			const ticket = tickets.get(key);
			if (
				req.method !== "GET" ||
				!ticket ||
				ticket.deviceId !== id ||
				ticket.generation !== revision ||
				ticket.expiresAt <= Date.now() ||
				!devices.has(id) ||
				sessions.size >= RELAY_LIMITS.sessions
			) {
				res.writeHead(403).end();
				return true;
			}
			tickets.delete(key);
			if (isDesktop && !path) {
				// Exchange the one-use legacy ticket for a fresh one on the Hub origin.
				const desktopTicket = randomBytes(32).toString("hex");
				tickets.set(desktopTicket, ticket);
				res
					.writeHead(302, {
						location: `${hub.origin}/device/${id}/__open?ticket=${desktopTicket}&next=${nextDesktop}`,
						"cache-control": "no-store",
						"referrer-policy": "no-referrer",
					})
					.end();
				return true;
			}
			if (path) {
				sendWrapper(res, id, ticket.accountId, isDesktop ? nextDesktop.slice(1) : "");
				return true;
			}
			const token = randomBytes(32).toString("hex");
			sessions.set(token, { deviceId: id, expiresAt: Date.now() + 15 * 60_000 });
			res
				.writeHead(302, {
					"set-cookie": `${deviceCookie(id)}=${token}; Path=/; Max-Age=900;${hub.protocol === "https:" ? " Secure;" : ""} HttpOnly; SameSite=Lax`,
					location: isDesktop ? nextDesktop : "/",
				})
				.end();
			return true;
		}
		if (path?.path === "/__browser_p2p") {
			const generation = revision,
				grant = capabilities.get(path.token!),
				entry = devices.get(id);
			const isTunnel = isTunnelScope(grant?.scope);
			let tunnelRuntime: Awaited<ReturnType<TunnelLinkManager["checkRuntimeForCapability"]>> | undefined;
			if (isTunnel && grant && tunnelLinks) {
				tunnelRuntime = await tunnelLinks.checkRuntimeForCapability(path.token!);
			}
			const accessAllowed = isTunnel
				? Boolean(grant?.isGrantActive?.() !== false && tunnelRuntime?.allowed)
				: Boolean(grant && (await options.ownsDevice(grant.accountId, id)));
			if (
				!["POST", "OPTIONS"].includes(req.method || "") ||
				![hub.origin, "null"].includes(req.headers.origin || "") ||
				!grant ||
				grant.nativeOrigin ||
				grant.deviceId !== id ||
				grant.expiresAt <= Date.now() ||
				!entry ||
				!accessAllowed ||
				closed ||
				revision !== generation ||
				capabilities.get(path.token!) !== grant ||
				devices.get(id) !== entry
			) {
				res.writeHead(403).end();
				return true;
			}
			if (req.headers.origin === "null") {
				res.setHeader("Access-Control-Allow-Origin", "null");
				res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
				res.setHeader("Access-Control-Allow-Headers", "content-type");
			}
			if (req.method === "OPTIONS") {
				res.writeHead(204).end();
				return true;
			}
			if (grant.browserPending) {
				res.writeHead(409).end();
				return true;
			}
			grant.browserPending = true;
			const cancel = new AbortController();
			const abort = () => cancel.abort();
			res.once("close", abort);
			const deadline = AbortSignal.any([cancel.signal, AbortSignal.timeout(15000)]);
			const timeout = () => {
				if (!res.headersSent) res.writeHead(504).end();
				req.destroy();
			};
			deadline.addEventListener("abort", timeout, { once: true });
			const valid = () =>
				!closed &&
				!deadline.aborted &&
				revision === generation &&
				capabilities.get(path.token!) === grant &&
				grant.expiresAt > Date.now() &&
				grant.isGrantActive?.() !== false &&
				devices.get(id) === entry;
			try {
				const chunks: Buffer[] = [];
				let bytes = 0;
				for await (const part of req) {
					bytes += part.length;
					if (bytes > 40 * 1024) throw new Error("Signal too large");
					chunks.push(part);
				}
				const value = JSON.parse(Buffer.concat(chunks).toString());
				if (!valid() || (value?.close !== true && !validDeviceP2PSignal(value)))
					throw new Error("Invalid browser signal");
				// A delayed unload from an older page must not revoke the replacement connection.
				if (value.close === true && value.session !== grant.browserSession) {
					res.writeHead(204).end();
					return true;
				}
				if (grant.browserSession) {
					const session = grant.browserSession;
					grant.browserSession = undefined;
					await entry.rpc.call("device_browser_p2p", { op: "close", session }, { signal: deadline });
				}
				if (value.close === true) {
					res.writeHead(204).end();
					return true;
				}
				// 隧道访客采用嵌套信封携带 tunnelLinkId / maxLifetimeMs / scope / accessMode，同时保留 2 键信令校验
				const rpcPayload = isTunnel
					? {
							op: "open",
							signal: { version: 1, sdp: value.sdp },
							tunnelLinkId: grant.tunnelLinkId,
							...(tunnelRuntime?.maxP2PLifetimeMs !== undefined
								? { maxLifetimeMs: tunnelRuntime.maxP2PLifetimeMs }
								: {}),
							scope: grant.scope === "tunnel_owner" ? ("tunnel_owner" as const) : ("tunnel" as const),
							accessMode: grant.accessMode ?? ("full" as const),
						}
					: { version: 1, sdp: value.sdp };
				const answer: any = await entry.rpc.call("device_browser_p2p", rpcPayload, { signal: deadline });
				if (
					!answer ||
					answer.version !== 1 ||
					!validDeviceP2PSignal(answer.signal) ||
					typeof answer.key !== "string" ||
					!/^[a-f0-9]{64}$/.test(answer.key) ||
					!Number.isSafeInteger(answer.expiresAt) ||
					answer.expiresAt <= Date.now() - BROWSER_SESSION_SKEW
				)
					throw new Error("Browser P2P unavailable");
				// A device whose clock runs behind the hub would report an already-dead grant; tolerate
				// bounded skew so clock differences alone never decide the outcome, then clamp to the cap.
				const sessionExpiresAt = browserSessionExpiry(answer.expiresAt);
				if (!valid()) {
					void entry.rpc
						.call("device_browser_p2p", { op: "close", session: answer.key }, { signal: AbortSignal.timeout(3000) })
						.catch(() => {});
					throw new Error("Browser P2P cancelled");
				}
				grant.browserSession = answer.key;
				grant.lastActivityAt = Date.now();
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						version: 1,
						signal: { version: 1, sdp: answer.signal.sdp },
						key: answer.key,
						expiresAt: sessionExpiresAt,
					}),
				);
			} catch (error) {
				relayLog.warn("relay_browser_p2p_failed", { deviceId: id, err: error });
				if (!res.headersSent && !res.destroyed) res.writeHead(503).end();
			} finally {
				grant.browserPending = false;
				res.off("close", abort);
				deadline.removeEventListener("abort", timeout);
			}
			return true;
		}
		if (path?.path === "/__tunnel_route") {
			const grant = path.token ? capabilities.get(path.token) : undefined;
			if (
				!tunnelLinks ||
				req.method !== "POST" ||
				![hub.origin, "null"].includes(req.headers.origin || "") ||
				!grant ||
				!isTunnelScope(grant.scope) ||
				grant.deviceId !== id ||
				grant.expiresAt <= Date.now() ||
				grant.isGrantActive?.() === false
			) {
				res.writeHead(403).end();
				return true;
			}
			const now = Date.now();
			if (grant.lastRouteReportAt && now - grant.lastRouteReportAt < 5000) {
				res.writeHead(429).end();
				return true;
			}
			let bodyText = "";
			try {
				const chunks: Buffer[] = [];
				let size = 0;
				for await (const part of req) {
					const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
					size += buf.length;
					if (size > 512) {
						res.writeHead(413).end();
						return true;
					}
					chunks.push(buf);
				}
				bodyText = Buffer.concat(chunks).toString("utf8");
			} catch {
				res.writeHead(400).end();
				return true;
			}
			let parsedRoute: unknown;
			try {
				parsedRoute = (JSON.parse(bodyText) as { route?: unknown })?.route;
			} catch {
				res.writeHead(400).end();
				return true;
			}
			if (typeof parsedRoute !== "string" || !TUNNEL_ROUTE_KINDS.has(parsedRoute as TunnelRouteKind)) {
				res.writeHead(400).end();
				return true;
			}
			grant.lastRouteReportAt = now;
			grant.lastActivityAt = now;
			tunnelLinks.updateCapabilityRoute(path.token!, parsedRoute as TunnelRouteKind);
			pushTunnelRoutes(id);
			res.writeHead(204).end();
			return true;
		}
		// 访客关闭标签页 / 刷新时由包装页 pagehide keepalive 上报，立即释放 capability 名额
		if (path?.path === "/__tunnel_close") {
			const grant = capabilities.get(path.token!);
			if (
				req.method !== "POST" ||
				req.headers.origin !== hub.origin ||
				!grant ||
				!isTunnelScope(grant.scope) ||
				grant.deviceId !== id
			) {
				res.writeHead(403).end();
				return true;
			}
			revokeCapabilityToken(path.token!);
			res.writeHead(204).end();
			return true;
		}
		if (path?.path === "/__desktop_devices") {
			const generation = revision,
				grant = capabilities.get(path.token!);
			if (
				req.method !== "GET" ||
				!grant ||
				isTunnelScope(grant.scope) ||
				grant.nativeOrigin ||
				!(await pathAuthorized(req, id)) ||
				!(await options.ownsDevice(grant.accountId, id))
			) {
				res.writeHead(403).end();
				return true;
			}
			const candidates = (options.getDeviceIds?.(grant.accountId) ?? [...devices.keys()]).slice(0, 2048);
			const choices = await Promise.all(
				candidates.map(async (target) =>
					(await options.ownsDevice(grant.accountId, target))
						? {
								id: target,
								name: options.getDeviceName?.(target) || target,
								remark: options.getDeviceRemark?.(target),
								online: devices.get(target)?.ws.readyState === WebSocket.OPEN,
							}
						: null,
				),
			);
			if (
				closed ||
				revision !== generation ||
				capabilities.get(path.token!) !== grant ||
				grant.expiresAt <= Date.now()
			) {
				res.writeHead(403).end();
				return true;
			}
			res
				.writeHead(200, { ...portalHeaders(hub, capabilityBase(id, path.token!)), "content-type": "application/json" })
				.end(JSON.stringify({ devices: desktopDeviceChoices(choices) }));
			return true;
		}
		if (path?.path?.split("?")[0] === "/__desktop_target") {
			const generation = revision;
			const grant = capabilities.get(path.token!);
			const target = url.searchParams.get("device") ?? "";
			if (
				req.method !== "GET" ||
				!grant ||
				isTunnelScope(grant.scope) ||
				grant.nativeOrigin ||
				!/^[a-z0-9][a-z0-9-]{0,62}$/.test(target) ||
				!(await pathAuthorized(req, id)) ||
				!(await options.ownsDevice(grant.accountId, id)) ||
				!(await options.ownsDevice(grant.accountId, target)) ||
				closed ||
				revision !== generation ||
				capabilities.get(path.token!) !== grant ||
				grant.expiresAt <= Date.now()
			) {
				res.writeHead(403).end();
				return true;
			}
			sendWrapper(
				res,
				target,
				grant.accountId,
				url.searchParams.get("preview") === "1" ? "desktop-preview" : "desktop",
			);
			return true;
		}
		if (path?.path?.split("?")[0] === "/__desktop_open") {
			const generation = revision;
			const grant = capabilities.get(path.token!);
			const target = url.searchParams.get("device") ?? id;
			if (
				req.method !== "POST" ||
				req.headers.origin !== hub.origin ||
				!grant ||
				isTunnelScope(grant.scope) ||
				grant.nativeOrigin ||
				grant.deviceId !== id ||
				grant.expiresAt <= Date.now() ||
				!(await options.ownsDevice(grant.accountId, id)) ||
				!/^[a-z0-9][a-z0-9-]{0,62}$/.test(target) ||
				!(await options.ownsDevice(grant.accountId, target)) ||
				closed ||
				revision !== generation ||
				capabilities.get(path.token!) !== grant
			) {
				res.writeHead(403).end();
				return true;
			}
			if (!devices.has(target) || tickets.size >= RELAY_LIMITS.sessions) {
				res.writeHead(503).end();
				return true;
			}
			const ticket = randomBytes(32).toString("hex");
			tickets.set(ticket, { deviceId: target, accountId: grant.accountId, generation, expiresAt: Date.now() + 30_000 });
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ url: `${hub.origin}/device/${target}/__open?ticket=${ticket}` }));
			return true;
		}
		if (!(path ? await pathAuthorized(req, id) : authorized(req, id))) {
			res.writeHead(403).end();
			return true;
		}
		const requestGrant = path?.token ? capabilities.get(path.token) : undefined;
		const requestNativeOrigin = requestGrant?.nativeOrigin;
		const requestScope: RelayAccessScope = requestGrant?.scope ?? "account";
		if (path && req.method === "OPTIONS") {
			res.writeHead(204, portalHeaders(hub, capabilityBase(id, path.token!), requestNativeOrigin)).end();
			return true;
		}
		// Only authenticated capability requests receive opaque-origin response headers.
		if (path) {
			for (const [key, value] of Object.entries(
				portalHeaders(hub, capabilityBase(id, path.token!), requestNativeOrigin),
			))
				res.setHeader(key, value);
		}
		const forwardPath = path ? path.path! : req.url;
		if (
			path &&
			!isTunnelScope(requestScope) &&
			req.method === "GET" &&
			["/api/device-center/chat-status", "/api/device-center/status"].includes(forwardPath?.split("?")[0] ?? "")
		) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ hubUrl: hub.origin, deviceId: id }));
			return true;
		}
		const entry = devices.get(id);
		if (!entry || entry.streams.size >= RELAY_LIMITS.streams) {
			res.writeHead(503).end();
			return true;
		}
		const requestAccessMode: TunnelAccessMode = requestGrant?.accessMode ?? "full";
		if (!safePath(forwardPath, req.method, requestScope)) {
			if (isTunnelScope(requestScope)) {
				const cleanForward = (forwardPath || "").split("?")[0];
				const isRemoteAccessPath =
					cleanForward === "/api/remote-access" || cleanForward.startsWith("/api/remote-access/");
				res.writeHead(403, { "content-type": "application/json; charset=utf-8" }).end(
					JSON.stringify({
						error: isRemoteAccessPath ? "remote_access_local_only" : "tunnel_path_forbidden",
						code: isRemoteAccessPath ? "remote_access_local_only" : "tunnel_path_forbidden",
						message: isRemoteAccessPath
							? "Remote access management is only available on the host device."
							: "This endpoint is not accessible over a remote access tunnel.",
					}),
				);
			} else {
				res.writeHead(400).end();
			}
			return true;
		}
		if (
			isTunnelScope(requestScope) &&
			!isTunnelHttpAllowed(forwardPath, req.method || "GET", requestAccessMode, requestScope)
		) {
			res.writeHead(403, { "content-type": "application/json; charset=utf-8" }).end(READONLY_HTTP_ERROR_BODY);
			return true;
		}
		const rewriteHtml = !!path && ["/", "/desktop", "/desktop-preview"].includes(path.path!.split("?")[0]);
		const streamId = randomBytes(12).toString("hex");
		addStream(entry, streamId, {
			res,
			responseLimit: desktopDownloadLimit(forwardPath, req.method),
			capabilityToken: path?.token,
			...(path
				? {
						portal: createPortalResponse(
							res,
							hub,
							capabilityBase(id, path.token!),
							rewriteHtml,
							requestNativeOrigin,
							requestNativeOrigin ? nativeResourceContentType(forwardPath!, req.method || "GET") : undefined,
							!requestNativeOrigin,
						),
					}
				: {}),
		});
		let bytes = 0;
		let reqPaused = false;
		let reqEnded = false;
		let reqFailed = false;
		let reqChain: Promise<void> = Promise.resolve();
		const abortUploadStream = () => {
			if (reqFailed) return;
			reqFailed = true;
			sendFrame(entry.ws, { type: "cancel", id: streamId });
			req.destroy();
		};
		sendFrame(entry.ws, {
			type: "request",
			id: streamId,
			method: req.method,
			path: forwardPath,
			headers: { ...cleanHeaders(req.headers), ...(rewriteHtml ? { "accept-encoding": "identity" } : {}) },
			...(isTunnelScope(requestScope) ? { scope: requestScope } : {}),
		});
		req.on("data", (chunk: Buffer) => {
			if (reqFailed) return;
			bytes += chunk.length;
			if (bytes > RELAY_LIMITS.body) {
				abortUploadStream();
				return;
			}
			// 队列水位过半时暂停 HTTP 读取，避免大上传打爆 RELAY_LIMITS.queue 触发 ws.terminate() 误杀整条设备连接
			if (entry.ws.bufferedAmount > RELAY_LIMITS.queue / 2 && !reqPaused) {
				reqPaused = true;
				req.pause();
			}
			reqChain = reqChain.then(async () => {
				if (reqFailed) return;
				for (let offset = 0; offset < chunk.length; offset += RELAY_LIMITS.chunk) {
					const ok = await waitForWsDrain(
						entry.ws,
						RELAY_LIMITS.queue / 2,
						() => reqFailed || entry.ws.readyState !== WebSocket.OPEN,
					);
					if (!ok) {
						abortUploadStream();
						return;
					}
					if (
						!sendFrame(entry.ws, {
							type: "request_body",
							id: streamId,
							data: chunk.subarray(offset, offset + RELAY_LIMITS.chunk).toString("base64"),
						})
					) {
						abortUploadStream();
						return;
					}
				}
				if (reqPaused && !reqFailed && !reqEnded) {
					if (entry.ws.bufferedAmount <= RELAY_LIMITS.queue / 2) {
						reqPaused = false;
						req.resume();
					} else {
						// 发送当前 chunk 后水位若再次超半，必须继续等待 drain 再恢复 req，否则 req 永远处于 paused 导致上传死锁
						const drained = await waitForWsDrain(
							entry.ws,
							RELAY_LIMITS.queue / 2,
							() => reqFailed || reqEnded || entry.ws.readyState !== WebSocket.OPEN,
						);
						if (drained && reqPaused && !reqFailed && !reqEnded) {
							reqPaused = false;
							req.resume();
						}
					}
				}
			});
		});
		req.on("end", () => {
			reqEnded = true;
			reqChain = reqChain.then(() => {
				if (!reqFailed) sendFrame(entry.ws, { type: "request_end", id: streamId });
			});
		});
		res.on("close", () => {
			reqFailed = true;
			const item = entry.streams.get(streamId);
			if (item) {
				clearTimeout(item.timer);
				item.cleanupCap?.();
				entry.messages.discard(streamId);
				entry.streams.delete(streamId);
				sendFrame(entry.ws, { type: "cancel", id: streamId });
			}
		});
		req.on("error", () => {
			reqFailed = true;
			res.destroy();
		});
		req.on("aborted", () => {
			reqFailed = true;
			res.destroy();
		});
		return true;
	}
	async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
		const id = deviceId(req);
		if (!id && domain && req.headers.host?.toLowerCase().endsWith(`.${domain}`)) {
			socket.destroy();
			return;
		}
		if (id) {
			const path = pathRequest(req);
			const entry = devices.get(id);
			const wsGrant = path?.token ? capabilities.get(path.token) : undefined;
			const wsScope: RelayAccessScope = wsGrant?.scope ?? "account";
			const wsAccessMode: TunnelAccessMode = wsGrant?.accessMode ?? "full";
			const wsForwardPath = path ? path.path : req.url;
			const wsPathAllowed = isTunnelScope(wsScope)
				? isTunnelWsPathAllowed(wsForwardPath, wsAccessMode, wsScope)
				: safePath(wsForwardPath, "WS", wsScope);
			if (
				!entry ||
				!(path ? await pathAuthorized(req, id, true) : authorized(req, id, true)) ||
				devices.get(id) !== entry ||
				entry.streams.size >= RELAY_LIMITS.streams ||
				!wsPathAllowed
			) {
				socket.destroy();
				return;
			}
			browserWss.handleUpgrade(req, socket, head, (ws) => {
				if (path?.token && capabilities.get(path.token)?.nativeOrigin) {
					nativeSockets.set(ws, () => pathAuthorized(req, id, true));
					ws.once("close", () => nativeSockets.delete(ws));
				}
				const streamId = randomBytes(12).toString("hex");
				const readonlyClientId =
					isTunnelScope(wsScope) && wsAccessMode === "readonly" ? createReadonlyVisitorClientId() : "";
				addStream(entry, streamId, { ws, capabilityToken: path?.token });
				ws.pause();
				sendFrame(entry.ws, {
					type: "ws_open",
					id: streamId,
					path: wsForwardPath,
					headers: cleanHeaders(req.headers),
					protocols: req.headers["sec-websocket-protocol"],
					...(isTunnelScope(wsScope) ? { scope: wsScope } : {}),
				});
				ws.on("message", (data, binary) => {
					const buffer = Buffer.from(data as Buffer);
					if (isTunnelScope(wsScope) && wsAccessMode === "readonly") {
						if (binary) {
							if (ws.readyState === WebSocket.OPEN) ws.send(READONLY_WS_REFUSAL_NOTICE);
							return;
						}
						const inspected = inspectReadonlyWsClientMessage(buffer.toString("utf8"), readonlyClientId);
						if (!inspected.allowed) {
							if (!inspected.silent && ws.readyState === WebSocket.OPEN) {
								ws.send(READONLY_WS_REFUSAL_NOTICE);
							}
							return;
						}
						if (!entry.messages.send(streamId, Buffer.from(inspected.text, "utf8"), false)) ws.terminate();
						return;
					}
					if (!entry.messages.send(streamId, buffer, binary)) ws.terminate();
				});
				ws.on("close", () => {
					const item = entry.streams.get(streamId);
					if (item) {
						clearTimeout(item.timer);
						item.cleanupCap?.();
						entry.messages.discard(streamId);
						entry.streams.delete(streamId);
						sendFrame(entry.ws, { type: "ws_close", id: streamId });
					}
				});
				ws.on("error", () => ws.terminate());
			});
			return;
		}
		let url: URL;
		try {
			url = new URL(req.url || "/", hub);
		} catch {
			socket.destroy();
			return;
		}
		const isManagedTunnelConnect = Boolean(options.managedTunnel && tunnelLinks && url.pathname === "/tunnel-connect");
		if (url.pathname !== "/device-connect" && !isManagedTunnelConnect) return;
		if (authenticating >= RELAY_LIMITS.devices) {
			socket.destroy();
			return;
		}
		authenticating++;
		const generation = revision;
		let device = "";
		let managedScope: string | undefined;
		let managedEntitlement: TunnelEntitlementDecision | undefined;
		const rejectUpgradeJson = (status: number, body: Record<string, unknown>) => {
			if (socket.destroyed) return;
			const payload = JSON.stringify(body);
			const text =
				status === 429
					? "Too Many Requests"
					: status === 403
						? "Forbidden"
						: status === 400
							? "Bad Request"
							: "Unauthorized";
			socket.end(
				`HTTP/1.1 ${status} ${text}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
			);
		};
		try {
			const hostOk = req.headers.host === hub.host || legacyHosts.has(req.headers.host ?? "");
			if (isManagedTunnelConnect) {
				const remoteIp = extractRemoteIp(req);
				if (!tunnelConnectLimiter.allow(remoteIp)) {
					rejectUpgradeJson(429, { error: "quota_exceeded", message: "连接过于频繁，请稍后重试" });
					return;
				}
				const clientKeyHeader = req.headers["x-len-client-key"];
				const clientKeyId = Array.isArray(clientKeyHeader) ? clientKeyHeader[0] : clientKeyHeader;
				const clientSecret = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
				const tokenHeader = req.headers["x-len-entitlement-token"];
				const licenseToken = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
				if (closed || !hostOk || req.headers.origin || !isValidManagedClientKey(clientKeyId)) {
					rejectUpgradeJson(400, { error: "activation_required", message: "无效的隧道客户端标识" });
					return;
				}
				if (!tunnelLinks!.verifyOrRegisterClientSecret(clientKeyId, clientSecret)) {
					relayLog.warn("tunnel_connect_secret_rejected", { clientKeyPrefix: clientKeyId.slice(0, 8) });
					rejectUpgradeJson(401, { error: "invalid_client_secret", message: "隧道客户端密钥校验失败" });
					return;
				}
				const decision = await entitlementGate.checkConnect({
					clientKeyId,
					licenseToken: typeof licenseToken === "string" && licenseToken.length <= 1024 ? licenseToken : undefined,
					remoteAddress: remoteIp,
				});
				if (!decision.allowed) {
					relayLog.warn("tunnel_connect_entitlement_rejected", {
						clientKeyPrefix: clientKeyId.slice(0, 8),
						reason: decision.reason,
					});
					rejectUpgradeJson(403, {
						error: decision.reason,
						message: "当前远程访问权益未激活或已到期",
						...(decision.expiresAt !== undefined ? { expiresAt: decision.expiresAt } : {}),
					});
					return;
				}
				device = deriveManagedDeviceId(clientKeyId);
				managedScope = managedOwnerScope(clientKeyId);
				managedEntitlement = decision;
				tunnelLinks!.updateOwnerEntitlementCache(managedScope, decision);
				if (
					(devices.size >= RELAY_LIMITS.devices && !devices.has(device)) ||
					socket.destroyed ||
					generation !== revision ||
					closed
				) {
					rejectUpgradeJson(503, { error: "quota_exceeded", message: "中继节点连接容量已满，请稍后重试" });
					return;
				}
			} else {
				device = url.searchParams.get("deviceId") || "";
				const credential = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
				if (
					closed ||
					!hostOk ||
					req.headers.origin ||
					!/^[a-z0-9][a-z0-9-]{0,62}$/.test(device) ||
					!credential ||
					credential.length > 4096 ||
					!(await options.authenticateDevice(device, credential)) ||
					(devices.size >= RELAY_LIMITS.devices && !devices.has(device)) ||
					socket.destroyed ||
					generation !== revision ||
					closed
				) {
					// 握手/鉴权拒绝：只记录设备 ID 与布尔原因，绝不记录凭据。
					relayLog.warn("relay_connect_rejected", {
						deviceId: /^[a-z0-9][a-z0-9-]{0,62}$/.test(device) ? device : undefined,
						hostOk,
						originPresent: !!req.headers.origin,
						hasCredential: !!credential,
						closed,
						generationChanged: generation !== revision,
					});
					socket.destroy();
					return;
				}
			}
			wss.handleUpgrade(req, socket, head, (ws) => {
				const old = devices.get(device);
				if (old) {
					relayLog.warn("relay_device_replaced", {
						deviceId: device,
						oldGeneration: old.generation,
					});
					drop(device, old);
					old.ws.terminate();
				}
				const gen = (deviceGenerations.get(device) ?? 0) + 1;
				deviceGenerations.set(device, gen);
				const entry = {
					generation: gen,
					ws,
					managedOwnerScope: managedScope,
					lastEntitlement: managedEntitlement,
					streams: new Map(),
					tasks: new Map<string, RelayTaskBinding>(),
					cancellations: new Map<string, { taskId: string; attemptId: string; finish: (stopped: boolean) => void }>(),
					steerings: new Map<string, { taskId: string; attemptId: string; finish: (steered: boolean) => void }>(),
					rpc: createCommandChannel(ws),
					messages: createWsMessageChannel(ws),
				};
				devices.set(device, entry);
				missedPongs.set(ws, 0);
				if (managedScope && tunnelLinks) {
					sendFrame(ws, {
						type: "tunnel_ready",
						deviceId: device,
						publicUrl: hub.origin,
						entitlement: managedEntitlement ? decisionToEntitlementSummary(managedEntitlement) : undefined,
						links: tunnelLinks.listDeviceLinks(managedScope, device),
					});
				}
				ws.on("pong", () => missedPongs.set(ws, 0));
				ws.on("message", (raw) => {
					try {
						if (devices.get(device) !== entry) return;
						const frame = parseFrame(Buffer.from(raw as Buffer));
						if (entry.rpc.handle(frame)) return;
						// 托管隧道客户端向中继发起的链接控制 RPC（create / rotate / revoke / list / stop）
						if (frame.type === "tunnel_rpc" && entry.managedOwnerScope && tunnelLinks) {
							const reqId = typeof frame.id === "string" && frame.id.length <= 128 ? frame.id : "";
							const action = typeof frame.action === "string" ? frame.action : "";
							const payload =
								frame.payload && typeof frame.payload === "object" && !Array.isArray(frame.payload)
									? (frame.payload as Record<string, unknown>)
									: {};
							if (!reqId) return;
							const ownerScope = entry.managedOwnerScope;
							void (async () => {
								try {
									if (action === "create") {
										const passcodeMode: TunnelPasscodeMode | undefined =
											payload.passcodeMode === "random" ||
											payload.passcodeMode === "custom" ||
											payload.passcodeMode === "none"
												? payload.passcodeMode
												: undefined;
										const created = await tunnelLinks.createLink({
											ownerScope,
											deviceId: device,
											ttlMode: payload.ttlMode === "fixed_duration" ? "fixed_duration" : "follow_entitlement",
											...(payload.accessMode === "full" || payload.accessMode === "readonly"
												? { accessMode: payload.accessMode }
												: {}),
											ttlMs: typeof payload.ttlMs === "number" ? payload.ttlMs : undefined,
											passcodeMode,
											passcode: typeof payload.passcode === "string" ? payload.passcode : undefined,
											maxSessions: typeof payload.maxSessions === "number" ? payload.maxSessions : undefined,
											reuseFixed: payload.reuseFixed !== false,
										});
										if (devices.get(device) !== entry) return;
										if (!created.ok) {
											sendFrame(ws, {
												type: "tunnel_rpc_result",
												id: reqId,
												ok: false,
												error: created.error,
												message: created.message,
												...(created.expiresAt !== undefined ? { expiresAt: created.expiresAt } : {}),
											});
											return;
										}
										entry.lastEntitlement = created.entitlement;
										sendFrame(ws, {
											type: "tunnel_rpc_result",
											id: reqId,
											ok: true,
											data: {
												link: created.link,
												...(created.token ? { token: created.token, url: `${hub.origin}/t/${created.token}` } : {}),
												...(created.passcode ? { passcode: created.passcode } : {}),
												reused: created.reused,
												entitlement: decisionToEntitlementSummary(created.entitlement),
											},
										});
										return;
									}
									if (action === "rotate") {
										const linkId = typeof payload.linkId === "string" ? payload.linkId : "";
										const passcodeMode: TunnelPasscodeMode | undefined =
											payload.passcodeMode === "random" ||
											payload.passcodeMode === "custom" ||
											payload.passcodeMode === "none"
												? payload.passcodeMode
												: undefined;
										const rotated = await tunnelLinks.rotateLink({
											ownerScope,
											deviceId: device,
											linkId,
											...(payload.accessMode === "full" || payload.accessMode === "readonly"
												? { accessMode: payload.accessMode }
												: {}),
											passcodeMode,
											passcode:
												payload.passcode === null || typeof payload.passcode === "string"
													? (payload.passcode as string | null)
													: undefined,
											maxSessions: typeof payload.maxSessions === "number" ? payload.maxSessions : undefined,
											ttlMs: typeof payload.ttlMs === "number" ? payload.ttlMs : undefined,
										});
										if (devices.get(device) !== entry) return;
										if (!rotated.ok) {
											sendFrame(ws, {
												type: "tunnel_rpc_result",
												id: reqId,
												ok: false,
												error: rotated.error,
												message: rotated.message,
												...(rotated.expiresAt !== undefined ? { expiresAt: rotated.expiresAt } : {}),
											});
											return;
										}
										entry.lastEntitlement = rotated.entitlement;
										sendFrame(ws, {
											type: "tunnel_rpc_result",
											id: reqId,
											ok: true,
											data: {
												link: rotated.link,
												...(rotated.token ? { token: rotated.token, url: `${hub.origin}/t/${rotated.token}` } : {}),
												...(rotated.passcode ? { passcode: rotated.passcode } : {}),
												entitlement: decisionToEntitlementSummary(rotated.entitlement),
											},
										});
										return;
									}
									if (action === "revoke") {
										const linkId = typeof payload.linkId === "string" ? payload.linkId : "";
										const result = tunnelLinks.revokeLink(ownerScope, device, linkId);
										if (devices.get(device) !== entry) return;
										sendFrame(ws, {
											type: "tunnel_rpc_result",
											id: reqId,
											ok: result.ok,
											data: { linkId, revoked: result.ok },
											...(result.ok
												? {}
												: {
														error: result.error ?? "not_found",
														message: result.message ?? "指定的链接不存在",
													}),
										});
										return;
									}
									if (action === "stop") {
										const stopped = tunnelLinks.pauseAllForDevice(ownerScope, device, "owner_stop");
										if (devices.get(device) !== entry) return;
										sendFrame(ws, {
											type: "tunnel_rpc_result",
											id: reqId,
											ok: true,
											data: {
												pausedLinkIds: stopped.pausedLinkIds,
												revokedCount: stopped.revokedCapabilities.length,
											},
										});
										return;
									}
									if (action === "list") {
										sendFrame(ws, {
											type: "tunnel_rpc_result",
											id: reqId,
											ok: true,
											data: {
												links: tunnelLinks.listDeviceLinks(ownerScope, device),
												entitlement: entry.lastEntitlement
													? decisionToEntitlementSummary(entry.lastEntitlement)
													: undefined,
											},
										});
										return;
									}
									sendFrame(ws, {
										type: "tunnel_rpc_result",
										id: reqId,
										ok: false,
										error: "invalid_input",
										message: `Unsupported tunnel action: ${action}`,
									});
								} catch (error) {
									relayLog.error("tunnel_rpc_failed", { deviceId: device, action, err: error });
									if (devices.get(device) === entry && ws.readyState === WebSocket.OPEN) {
										sendFrame(ws, {
											type: "tunnel_rpc_result",
											id: reqId,
											ok: false,
											error: "internal_error",
											message: "中继处理隧道请求失败",
										});
									}
								}
							})();
							return;
						}
						if (frame.type === "task_cancelled") {
							const pending = typeof frame.id === "string" ? entry.cancellations.get(frame.id) : undefined;
							if (!pending) return;
							if (
								pending.taskId !== frame.taskId ||
								pending.attemptId !== frame.attemptId ||
								typeof frame.stopped !== "boolean"
							)
								throw new Error("Invalid task cancellation acknowledgement");
							pending.finish(frame.stopped);
							return;
						}
						if (frame.type === "task_steered") {
							const pending = typeof frame.id === "string" ? entry.steerings.get(frame.id) : undefined;
							if (!pending) return;
							if (
								pending.taskId !== frame.taskId ||
								pending.attemptId !== frame.attemptId ||
								typeof frame.steered !== "boolean"
							)
								throw new Error("Invalid task steer acknowledgement");
							pending.finish(frame.steered);
							return;
						}
						if (frame.type === "task_interaction_result") {
							const pending = typeof frame.id === "string" ? interactionAcks.get(frame.id) : undefined;
							if (pending?.ws === ws) pending.finish(frame.accepted === true);
							return;
						}
						if (frame.type === "task_interactions") {
							if (typeof frame.taskId !== "string") return;
							const task = entry.tasks.get(frame.taskId);
							if (!task || task.attemptId !== frame.attemptId || task.botId !== frame.botId) return;
							Promise.resolve()
								.then(() => options.onTaskInteractions?.(device, frame))
								.catch(() => {});
							return;
						}
						if (frame.type === "task_tool_lifecycle") {
							if (typeof frame.taskId !== "string") return;
							const task = entry.tasks.get(frame.taskId);
							if (!task || task.attemptId !== frame.attemptId || task.botId !== frame.botId) return;
							Promise.resolve()
								.then(() =>
									options.onTaskToolLifecycle?.(
										device,
										frame as unknown as import("../protocol.js").DeviceTaskToolLifecycleFrame,
									),
								)
								.catch(() => {});
							return;
						}
						if (frame.type === "task_plan_ready") {
							if (typeof frame.taskId !== "string") return;
							const task = entry.tasks.get(frame.taskId);
							const authorized = task && task.attemptId === frame.attemptId && task.botId === frame.botId;
							Promise.resolve()
								.then(() =>
									authorized
										? options.onTaskPlanReady?.(
												device,
												frame as unknown as import("../protocol.js").DeviceTaskPlanReadyFrame,
											)
										: false,
								)
								.catch(() => false)
								.then((accepted) => {
									if (ws.readyState === WebSocket.OPEN)
										sendFrame(ws, {
											type: "task_plan_ack",
											taskId: frame.taskId,
											botId: frame.botId,
											attemptId: frame.attemptId,
											accepted: accepted === true,
										});
								});
							return;
						}
						if (frame.type === "task_progress") {
							if (typeof frame.taskId !== "string") return;
							const task = entry.tasks.get(frame.taskId);
							if (!task || task.attemptId !== frame.attemptId || task.botId !== frame.botId) return;
							Promise.resolve()
								.then(() => options.onTaskProgress?.(device, frame))
								.catch(() => {});
							return;
						}
						if (frame.type === "task_event") {
							const taskId = frame.taskId;
							const botId = frame.botId;
							const attemptId = frame.attemptId;
							if (
								typeof taskId !== "string" ||
								typeof botId !== "string" ||
								typeof attemptId !== "string" ||
								!["running", "completed", "failed", "interrupted"].includes(String(frame.status))
							)
								throw new Error("Unknown task");
							if (frame.reportMetadata !== undefined) frame.reportMetadata = parseReportMetadata(frame.reportMetadata);
							const current = entry.tasks.get(taskId);
							if (
								current &&
								(current.botId !== botId || (frame.status === "running" && current.attemptId !== attemptId))
							)
								throw new Error("Unknown task");
							Promise.resolve()
								.then(() => options.onTaskEvent?.(device, frame))
								.then((committed) => {
									if (devices.get(device) !== entry) return;
									if (frame.status === "completed" || frame.status === "failed" || frame.status === "interrupted") {
										const postCheck = entry.tasks.get(taskId);
										if (postCheck?.attemptId === attemptId && postCheck.botId === botId) entry.tasks.delete(taskId);
										if (
											committed &&
											committed.id === taskId &&
											committed.attemptId === attemptId &&
											committed.botId === botId &&
											committed.status === frame.status
										) {
											const outcome = frame as unknown as DeviceTaskEventFrame;
											const legacyDuplicate =
												outcome.leaseToken === undefined &&
												outcome.leaseGeneration === undefined &&
												outcome.artifact === undefined &&
												outcome.executionCompleted === undefined &&
												outcome.artifactProduced === undefined &&
												outcome.fingerprint ===
													computeLegacyOutcomeFingerprint(
														taskId,
														attemptId,
														outcome.status,
														outcome.report,
														outcome.error,
														outcome.reportMetadata,
													);
											if (!committed.outcomeFingerprint && !legacyDuplicate) return;
											sendFrame(ws, {
												type: "task_result_ack",
												taskId,
												attemptId,
												accepted: true,
												status: committed.status,
												fingerprint: legacyDuplicate ? outcome.fingerprint : committed.outcomeFingerprint,
												artifactDigest: committed.artifact?.digest,
											});
										}
									}
								})
								.catch((error: unknown) => {
									const rejection = error as { permanent?: unknown; reasonCode?: unknown } | undefined;
									if (
										devices.get(device) === entry &&
										frame.status !== "running" &&
										rejection?.permanent === true &&
										["terminal_conflict", "attempt_expired", "legacy_lease_missing"].includes(
											String(rejection.reasonCode),
										) &&
										typeof frame.fingerprint === "string"
									) {
										const pending = entry.tasks.get(taskId);
										if (pending?.attemptId === attemptId && pending.botId === botId) entry.tasks.delete(taskId);
										sendFrame(ws, {
											type: "task_result_ack",
											taskId,
											attemptId,
											accepted: false,
											status: frame.status,
											permanent: true,
											reasonCode: rejection.reasonCode as import("../protocol.js").DeviceTaskResultRejectReasonCode,
											fingerprint: frame.fingerprint,
											artifactDigest:
												typeof (frame.artifact as { digest?: unknown } | undefined)?.digest === "string"
													? (frame.artifact as { digest: string }).digest
													: undefined,
										});
									} else ws.terminate();
								});
							return;
						}
						if (frame.type === "task_claim") {
							const rawClaim = (frame as { claim?: unknown }).claim ?? frame;
							if (
								!rawClaim ||
								typeof rawClaim !== "object" ||
								typeof (rawClaim as Record<string, unknown>).taskId !== "string" ||
								((rawClaim as Record<string, unknown>).taskId as string).length > 128 ||
								typeof (rawClaim as Record<string, unknown>).attemptId !== "string" ||
								((rawClaim as Record<string, unknown>).attemptId as string).length > 128 ||
								typeof (rawClaim as Record<string, unknown>).botId !== "string" ||
								((rawClaim as Record<string, unknown>).botId as string).length > 128
							)
								return;
							const claim = rawClaim as import("../protocol.js").DeviceTaskClaim;
							Promise.resolve()
								.then(() => options.onTaskClaim?.(device, claim))
								.then((result) => {
									if (devices.get(device) !== entry) return;
									const accepted = result?.accepted === true;
									if (accepted) {
										entry.tasks.set(claim.taskId, {
											attemptId: claim.attemptId,
											botId: claim.botId,
											hasLease: true,
											leaseToken: claim.leaseToken,
											leaseGeneration: claim.leaseGeneration,
										});
									}
									sendFrame(ws, {
										type: "task_claim_result",
										taskId: claim.taskId,
										attemptId: claim.attemptId,
										accepted,
										reason: result?.reason,
									});
								})
								.catch(() => {
									if (devices.get(device) === entry) {
										sendFrame(ws, {
											type: "task_claim_result",
											taskId: claim.taskId,
											attemptId: claim.attemptId,
											accepted: false,
											reason: "Claim rejected",
										});
									}
								});
							return;
						}
						if (frame.type === "task_lease_renew") {
							const rawRenew = (frame as { renew?: unknown }).renew;
							if (
								!rawRenew ||
								typeof rawRenew !== "object" ||
								typeof (rawRenew as Record<string, unknown>).taskId !== "string" ||
								((rawRenew as Record<string, unknown>).taskId as string).length > 128 ||
								typeof (rawRenew as Record<string, unknown>).attemptId !== "string" ||
								((rawRenew as Record<string, unknown>).attemptId as string).length > 128
							)
								return;
							const renew = rawRenew as import("../protocol.js").DeviceTaskLeaseRenew;
							Promise.resolve()
								.then(() => options.onTaskLeaseRenew?.(device, renew))
								.then((result) => {
									if (devices.get(device) !== entry) return;
									sendFrame(ws, {
										type: "task_lease_result",
										taskId: renew.taskId,
										attemptId: renew.attemptId,
										accepted: result?.accepted === true,
										reason: result?.reason,
									});
								})
								.catch(() => {});
							return;
						}
						const item = entry.streams.get(frame.id);
						if (!item) return;
						if (frame.type === "response") {
							const status = Number(frame.status);
							if (!Number.isInteger(status) || status < 200 || status > 599 || !item.res || item.res.headersSent)
								throw new Error("Invalid response");
							const headers = cleanHeaders((frame.headers || {}) as Record<string, unknown>);
							if (item.portal) {
								try {
									item.portal.start(status, headers);
								} catch (error) {
									// 单条门户响应头/重定向校验异常只收敛到该流，不终止整台设备的 Relay WS
									relayLog.warn("relay_portal_stream_error", { deviceId: device, streamId: frame.id, err: error });
									if (!item.res.headersSent && !item.res.destroyed) item.res.writeHead(502).end();
									else item.res.destroy();
									clearTimeout(item.timer);
									item.cleanupCap?.();
									entry.streams.delete(frame.id);
									sendFrame(ws, { type: "cancel", id: frame.id });
								}
							} else {
								item.res.writeHead(status, headers);
								item.res.flushHeaders();
							}
						} else if (frame.type === "response_body") {
							const data = decodeChunk(frame.data);
							item.bytes += data.length;
							if (item.bytes <= (item.responseLimit ?? RELAY_LIMITS.body)) {
								if (item.portal) {
									try {
										item.portal.write(data);
									} catch (error) {
										relayLog.warn("relay_portal_stream_error", { deviceId: device, streamId: frame.id, err: error });
										item.res?.destroy();
										clearTimeout(item.timer);
										item.cleanupCap?.();
										entry.streams.delete(frame.id);
										sendFrame(ws, { type: "cancel", id: frame.id });
										return;
									}
								} else if (item.res?.headersSent) item.res.write(data);
							}
							if (item.bytes > (item.responseLimit ?? RELAY_LIMITS.body) || (!item.portal && !item.res?.headersSent)) {
								item.res?.destroy();
								sendFrame(ws, { type: "cancel", id: frame.id });
							} else if (item.res && item.res.writableLength > RELAY_LIMITS.queue / 2) {
								pauseForResponse(ws, item.res);
							}
						} else if (frame.type === "response_end" || frame.type === "error") {
							if (frame.type === "error") item.res?.destroy();
							else if (item.portal) {
								try {
									item.portal.end();
								} catch (error) {
									relayLog.warn("relay_portal_stream_error", { deviceId: device, streamId: frame.id, err: error });
									item.res?.destroy();
								}
							} else item.res?.end();
							item.ws?.terminate();
							clearTimeout(item.timer);
							item.cleanupCap?.();
							entry.streams.delete(frame.id);
						} else if (frame.type === "ws_ready") {
							item.ws?.resume();
						} else if (frame.type === "ws_chunk" || frame.type === "ws_end") {
							if (!item.ws) throw new Error("Missing WS stream");
							try {
								entry.messages.receive(frame, item.ws);
							} catch (error) {
								// 单条浏览器 WS 流背压/关闭/分片异常只收敛到该条流，不中断整台设备的 Relay 连接
								const streamId = frame.id!;
								relayLog.warn("relay_ws_stream_error", {
									deviceId: device,
									streamId,
									frameType: frame.type,
									err: error,
								});
								entry.messages.discard(streamId);
								item.ws.terminate();
								clearTimeout(item.timer);
								item.cleanupCap?.();
								entry.streams.delete(streamId);
								sendFrame(ws, { type: "ws_close", id: streamId });
							}
						} else if (frame.type === "ws_close") item.ws?.close();
					} catch {
						ws.terminate();
					}
				});
				ws.on("close", () => drop(device, entry));
				void Promise.resolve()
					.then(() => options.onDeviceConnect?.(device))
					.catch((cause) => {
						relayLog.warn("relay_device_connect_hook_failed", { deviceId: device, err: cause });
						console.warn("[DeviceRelay] Queued task recovery failed", cause);
					});
				ws.on("error", (error) => {
					relayLog.warn("relay_device_socket_error", { deviceId: device, generation: gen, err: error });
					ws.terminate();
				});
			});
		} catch (error) {
			relayLog.warn("relay_upgrade_failed", {
				deviceId: /^[a-z0-9][a-z0-9-]{0,62}$/.test(device) ? device : undefined,
				err: error,
			});
			socket.destroy();
		} finally {
			authenticating--;
		}
	}
	const upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		void upgrade(req, socket, head);
	};
	options.server.on("upgrade", upgradeListener);
	let heartbeatTick = 0;
	const heartbeat = setInterval(() => {
		const now = Date.now();
		heartbeatTick++;
		for (const [ws, valid] of nativeSockets)
			void valid().then(
				(ok) => {
					if (!ok) {
						relayLog.warn("relay_native_session_rejected", { reason: "session_invalid" });
						ws.terminate();
					}
				},
				(error) => {
					relayLog.warn("relay_native_session_check_failed", { err: error });
					ws.terminate();
				},
			);
		for (const map of [tickets, sessions]) for (const [key, value] of map) if (value.expiresAt <= now) map.delete(key);
		// 先执行活跃权益巡检（不依赖 activeCapabilities 非空），避免先清 cap 导致设备 WS 漏收 tunnel_entitlement_changed
		if (tunnelLinks && heartbeatTick % 4 === 0) {
			const onlineManaged: Array<{ deviceId: string; ownerScope: string }> = [];
			for (const [devId, entry] of devices) {
				if (entry.managedOwnerScope && entry.ws.readyState === WebSocket.OPEN) {
					onlineManaged.push({ deviceId: devId, ownerScope: entry.managedOwnerScope });
				}
			}
			void tunnelLinks
				.sweepActiveEntitlements(onlineManaged)
				.then((expiredList) => {
					for (const item of expiredList) {
						const entry = devices.get(item.deviceId);
						if (!entry || entry.ws.readyState !== WebSocket.OPEN) continue;
						sendFrame(entry.ws, {
							type: "tunnel_entitlement_changed",
							status: "expired",
							reason: item.reason,
						});
						entry.ws.close(4003, "entitlement_expired");
					}
				})
				.catch((error) => {
					relayLog.warn("tunnel_entitlement_sweep_failed", { err: error });
				});
		}
		for (const [key, value] of Array.from(capabilities)) {
			const hasActiveStreams = (capabilityStreams.get(key)?.size ?? 0) > 0;
			// 已建立 P2P 直连会话时数据不走中继流，不应触发 90s 中继空闲回收（仍受 expiresAt 与 isGrantActive 约束）
			const tunnelIdleExpired =
				isTunnelScope(value.scope) &&
				!hasActiveStreams &&
				!value.browserSession &&
				value.lastActivityAt !== undefined &&
				now - value.lastActivityAt >= TUNNEL_CAPABILITY_IDLE_MS;
			if (value.expiresAt <= now || value.isGrantActive?.() === false || tunnelIdleExpired) {
				revokeCapabilityToken(key);
			}
		}
		for (const [deviceId, entry] of devices) {
			const missed = missedPongs.get(entry.ws) ?? 0;
			if (missed >= heartbeatConfig.missedLimit) {
				relayLog.warn("relay_heartbeat_timeout", { deviceId, generation: entry.generation, missedPongs: missed });
				entry.ws.terminate();
				continue;
			}
			missedPongs.set(entry.ws, missed + 1);
			entry.ws.ping();
		}
	}, heartbeatConfig.intervalMs);
	heartbeat.unref();
	return {
		async createNativeCapability(request: NativeCapabilityRequest): Promise<string | null> {
			const grant = await this.renewNativeCapability(request);
			return grant ? grant.serverUrl : null;
		},
		async renewNativeCapability(request: NativeCapabilityRenewRequest): Promise<NativeCapabilityGrant | null> {
			const { deviceId, accountId, nativeOrigin: origin, isSessionActive, previousToken } = request;
			const generation = revision;
			if (!nativeOrigin(origin) || !isSessionActive() || !(await options.ownsDevice(accountId, deviceId))) return null;
			const now = Date.now();
			for (const [key, grant] of capabilities)
				if (grant.expiresAt <= now || (grant.isSessionActive && !grant.isSessionActive())) capabilities.delete(key);
			const prevGrant = previousToken ? capabilities.get(previousToken) : undefined;
			const prevOwned = Boolean(
				prevGrant &&
				prevGrant.deviceId === deviceId &&
				prevGrant.accountId === accountId &&
				prevGrant.nativeOrigin === origin,
			);
			// 若容量已满但旧 token 归属当前同一会话，先回收旧槽位避免自身阻塞续期
			if (capabilities.size >= RELAY_LIMITS.sessions && prevOwned && previousToken) {
				capabilities.delete(previousToken);
			}
			if (
				closed ||
				generation !== revision ||
				!devices.has(deviceId) ||
				!isSessionActive() ||
				capabilities.size >= RELAY_LIMITS.sessions
			)
				return null;
			const expiresAt = now + 8 * 60 * 60_000;
			const token = randomBytes(32).toString("hex");
			capabilities.set(token, {
				deviceId,
				accountId,
				expiresAt,
				nativeOrigin: origin,
				isSessionActive,
			});
			// 旧 token 保留 60 秒短宽限期让在途 HTTP/WS 请求平滑收尾，随后自动过期
			if (prevOwned && prevGrant && previousToken && capabilities.get(previousToken) === prevGrant) {
				prevGrant.expiresAt = Math.min(prevGrant.expiresAt, now + 60_000);
			}
			return {
				serverUrl: hub.origin + capabilityBase(deviceId, token).replace(/\/$/, ""),
				expiresAt,
			};
		},
		async answerInteraction(deviceId: string, answer: import("../protocol.js").DeviceTaskInteractionAnswer) {
			const entry = devices.get(deviceId);
			if (
				!entry ||
				entry.ws.readyState !== WebSocket.OPEN ||
				entry.tasks.get(answer.taskId)?.attemptId !== answer.attemptId
			)
				return false;
			if (interactionAcks.size >= 128) return false;
			const id = randomUUID();
			return new Promise<boolean>((resolve) => {
				const finish = (ok: boolean) => {
					if (!interactionAcks.delete(id)) return;
					clearTimeout(timer);
					resolve(ok);
				};
				const timer = setTimeout(() => finish(false), 5000);
				timer.unref();
				interactionAcks.set(id, { ws: entry.ws, finish });
				if (!sendFrame(entry.ws, { type: "task_interaction_answer", id, answer })) finish(false);
			});
		},
		cancelTask(deviceId: string, taskId: string, attemptId: string): Promise<{ stopped: boolean }> {
			const entry = devices.get(deviceId);
			if (
				!entry ||
				entry.ws.readyState !== WebSocket.OPEN ||
				entry.tasks.get(taskId)?.attemptId !== attemptId ||
				entry.cancellations.size >= RELAY_LIMITS.cancellations
			)
				return Promise.resolve({ stopped: false });
			const id = randomUUID();
			return new Promise((resolve) => {
				const finish = (stopped: boolean) => {
					if (!entry.cancellations.delete(id)) return;
					clearTimeout(timer);
					if (stopped && entry.tasks.get(taskId)?.attemptId === attemptId) entry.tasks.delete(taskId);
					resolve({ stopped });
				};
				const timer = setTimeout(() => finish(false), 10_000);
				timer.unref();
				entry.cancellations.set(id, { taskId, attemptId, finish });
				if (!sendFrame(entry.ws, { type: "task_cancel", id, taskId, attemptId })) finish(false);
			});
		},
		steerTask(deviceId: string, taskId: string, attemptId: string, text: string): Promise<{ steered: boolean }> {
			const entry = devices.get(deviceId);
			if (
				!entry ||
				entry.ws.readyState !== WebSocket.OPEN ||
				entry.tasks.get(taskId)?.attemptId !== attemptId ||
				entry.steerings.size >= RELAY_LIMITS.steerings
			)
				return Promise.resolve({ steered: false });
			const id = randomUUID();
			return new Promise((resolve) => {
				const finish = (steered: boolean) => {
					if (!entry.steerings.delete(id)) return;
					clearTimeout(timer);
					resolve({ steered });
				};
				const timer = setTimeout(() => finish(false), 10_000);
				timer.unref();
				entry.steerings.set(id, { taskId, attemptId, finish });
				if (!sendFrame(entry.ws, { type: "task_steer", id, taskId, attemptId, text })) finish(false);
			});
		},
		callDevice(id: string, action: DeviceCommand, payload: unknown, options?: { signal?: AbortSignal }) {
			const entry = devices.get(id);
			return entry ? entry.rpc.call(action, payload, options) : Promise.reject(new Error("Device offline"));
		},
		handleRequest,
		handleOpen,
		handleAliasOpen: (req: IncomingMessage, res: ServerResponse, id: string) => handleOpen(req, res, id, true),
		handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
			if (!deviceId(req)) {
				socket.destroy();
				return;
			}
			void upgrade(req, socket, head);
		},
		isDeviceRequest: (req: IncomingMessage) =>
			!!deviceId(req) || !!(domain && req.headers.host?.toLowerCase().endsWith(`.${domain}`)),
		isOnline: (id: string) => devices.get(id)?.ws.readyState === WebSocket.OPEN,
		getDeviceGeneration: (id: string) => devices.get(id)?.generation,
		sendTask(id: string, task: any) {
			const entry = devices.get(id);
			if (
				!entry ||
				typeof task?.id !== "string" ||
				typeof task.attemptId !== "string" ||
				typeof task.botId !== "string" ||
				!task.botId ||
				task.deviceId !== id ||
				!Number.isSafeInteger(task.botRevision) ||
				task.botRevision < 1 ||
				entry.tasks.has(task.id) ||
				entry.tasks.size >= RELAY_LIMITS.streams
			)
				return false;
			entry.tasks.set(task.id, {
				attemptId: task.attemptId,
				botId: task.botId,
				hasLease: typeof task.leaseToken === "string" && !!task.leaseToken,
				leaseToken: task.leaseToken,
				leaseGeneration: task.leaseGeneration,
			});
			if (!sendFrame(entry.ws, { type: "task", task })) {
				entry.tasks.delete(task.id);
				return false;
			}
			return true;
		},
		revokeCapability: revokeCapabilityToken,
		revokeTunnelLink: revokeTunnelCapabilities,
		pushTunnelRoutes,
		revoke(id: string) {
			revision++;
			for (const map of [tickets, sessions]) for (const [key, value] of map) if (value.deviceId === id) map.delete(key);
			for (const [key, value] of Array.from(capabilities)) {
				if (value.deviceId === id) revokeCapabilityToken(key);
			}
			const entry = devices.get(id);
			if (entry) {
				drop(id, entry, { isRevoke: true });
				entry.ws.terminate();
			}
		},
		close() {
			closed = true;
			clearInterval(heartbeat);
			options.server.off("upgrade", upgradeListener);
			for (const [id, entry] of devices) {
				drop(id, entry);
				entry.ws.terminate();
			}
			tickets.clear();
			sessions.clear();
			for (const key of Array.from(capabilities.keys())) revokeCapabilityToken(key);
			capabilityStreams.clear();
			wss.close();
			browserWss.close();
		},
	};
}
export type DeviceRelay = ReturnType<typeof createDeviceRelay>;
