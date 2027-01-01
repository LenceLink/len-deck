import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import { createLogger } from "../logger.js";
import { openVersionedDoc, StorageBlockedError } from "../versioned-doc.js";
import { createDeviceConnector, type DeviceConnector } from "./connector.js";
import { loopback } from "./relay.js";
import {
	DEFAULT_TUNNEL_RELAY_URL,
	deriveManagedDeviceId,
	type TunnelEntitlementSummary,
} from "./tunnel-entitlement.js";
import type { TunnelLinkPublicView, TunnelPasscodeMode } from "./tunnel-links.js";
import { normalizeTunnelAccessMode, parseTunnelAccessMode, type TunnelAccessMode } from "./tunnel-access.js";

const log = createLogger("remote-tunnel");

export type TunnelRouteKind = "unknown" | "relay" | "lan" | "p2p" | "turn";
export type TunnelConnectionState = "disabled" | "connecting" | "connected" | "reconnecting" | "error";

export interface RemoteAccessTunnelLinkView {
	id: string;
	mode: "fixed" | "temporary";
	/** 权限档位：full（完整控制）或 readonly（只读旁观） */
	accessMode: TunnelAccessMode;
	/** 明文访问链接（仅本机受鉴权接口返回；绝不从无依据处伪造） */
	url?: string;
	/** 本机展示/复制用访问口令（仅本机受鉴权接口返回，随机/自定义口令时存在，绝不落日志） */
	passcode?: string;
	hasPasscode: boolean;
	maxConcurrent: number;
	activeSessions: number;
	createdAt: number;
	expiresAt?: number;
	status: "active" | "paused_expired" | "revoked" | "expired";
	statusReason?: string;
}

export interface RemoteAccessEntitlementView {
	plan: "free" | "licensed";
	status: "active" | "expired" | "suspended";
	expiresAt?: number;
	maxConcurrent: number;
}

export interface RemoteAccessStatus {
	enabled: boolean;
	relayUrl: string;
	deviceId: string;
	clientKeyId: string;
	connectionState: TunnelConnectionState;
	lastError?: string;
	lastErrorCode?: string;
	route: TunnelRouteKind;
	routeUpdatedAt?: number;
	links: RemoteAccessTunnelLinkView[];
	entitlement?: RemoteAccessEntitlementView;
	relayUrlFromEnv?: boolean;
}

export interface EnableRemoteAccessOptions {
	mode?: "fixed" | "temporary";
	accessMode?: TunnelAccessMode;
	ttlMs?: number;
	passcodeMode?: TunnelPasscodeMode;
	passcode?: string;
	maxConcurrent?: number;
	relayUrl?: string;
}

export interface CreateRemoteAccessLinkOptions {
	mode?: "fixed" | "temporary";
	accessMode?: TunnelAccessMode;
	ttlMs?: number;
	passcodeMode?: TunnelPasscodeMode;
	passcode?: string;
	maxConcurrent?: number;
}

export interface RotateRemoteAccessLinkOptions {
	accessMode?: TunnelAccessMode;
	passcodeMode?: TunnelPasscodeMode;
	passcode?: string;
	maxConcurrent?: number;
	ttlMs?: number;
}

interface PersistedFixedLink {
	id: string;
	token: string;
	url: string;
	accessMode?: TunnelAccessMode;
	passcode?: string;
	hasPasscode: boolean;
	maxConcurrent: number;
	createdAt: number;
}

interface PersistedRemoteTunnelConfig {
	enabled: boolean;
	relayUrl?: string;
	clientKeyId: string;
	clientSecret: string;
	fixedLink?: PersistedFixedLink;
	/** 上次 disable 时中继离线或 stop RPC 失败，下次上线需先补发 stop 清理遗留临时链 */
	pendingStop?: boolean;
}

interface RemoteRpcCreateResult {
	link: TunnelLinkPublicView;
	token?: string;
	url?: string;
	passcode?: string;
	reused?: boolean;
	entitlement?: TunnelEntitlementSummary;
}

interface RemoteRpcListResult {
	links: TunnelLinkPublicView[];
	entitlement?: TunnelEntitlementSummary;
}

/** 从活跃链接的线路分布中选出最优的展示线路（lan > p2p > turn > relay > unknown）。 */
function summarizeBestRoute(links: TunnelLinkPublicView[]): TunnelRouteKind {
	let hasLan = false;
	let hasP2P = false;
	let hasTurn = false;
	let hasRelay = false;
	for (const link of links) {
		if (link.status !== "active" || !link.routes) continue;
		if (link.routes.lan > 0) hasLan = true;
		if (link.routes.p2p > 0) hasP2P = true;
		if (link.routes.turn > 0) hasTurn = true;
		if (link.routes.hub > 0) hasRelay = true;
	}
	if (hasLan) return "lan";
	if (hasP2P) return "p2p";
	if (hasTurn) return "turn";
	if (hasRelay) return "relay";
	return "unknown";
}

function projectEntitlementView(
	raw?: TunnelEntitlementSummary | Record<string, unknown>,
): RemoteAccessEntitlementView | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const summary = raw as Partial<TunnelEntitlementSummary> & {
		allowed?: boolean;
		reason?: string;
		plan?: string;
	};
	let status: RemoteAccessEntitlementView["status"];
	if (summary.status === "active") status = "active";
	else if (summary.status === "expired") status = "expired";
	else if (summary.status === "revoked" || summary.status === "unactivated") status = "suspended";
	else if (typeof summary.allowed === "boolean") {
		status = summary.allowed ? "active" : summary.reason === "license_expired" ? "expired" : "suspended";
	} else {
		status = "suspended";
	}
	const plan: RemoteAccessEntitlementView["plan"] =
		summary.mode === "licensed" || summary.plan === "monthly" || summary.plan === "custom" ? "licensed" : "free";
	return {
		plan,
		status,
		...(typeof summary.expiresAt === "number" ? { expiresAt: summary.expiresAt } : {}),
		maxConcurrent: summary.limits?.maxSessionsPerLink ?? 4,
	};
}

function projectLinkView(item: TunnelLinkPublicView, url?: string, passcode?: string): RemoteAccessTunnelLinkView {
	const mode = item.ttlMode === "follow_entitlement" ? "fixed" : "temporary";
	const expired = item.fixedExpiresAt !== undefined && item.fixedExpiresAt <= Date.now();
	const status: RemoteAccessTunnelLinkView["status"] =
		item.status === "revoked" ? "revoked" : expired ? "expired" : item.status;
	return {
		id: item.id,
		mode,
		accessMode: normalizeTunnelAccessMode(item.accessMode),
		...(url ? { url } : {}),
		...(item.hasPasscode && passcode ? { passcode } : {}),
		hasPasscode: item.hasPasscode,
		maxConcurrent: item.maxSessions,
		activeSessions: item.activeSessions,
		createdAt: item.createdAt,
		...(item.fixedExpiresAt !== undefined ? { expiresAt: item.fixedExpiresAt } : {}),
		status,
	};
}

export class RemoteTunnelError extends Error {
	readonly statusCode: number;
	readonly errorCode: string;

	constructor(statusCode: number, errorCode: string, message: string) {
		super(message);
		this.name = "RemoteTunnelError";
		this.statusCode = statusCode;
		this.errorCode = errorCode;
	}
}

/** 校验并规范化托管中继 URL：生产只允许 https origin，回环地址允许 http 便于本机测试。 */
export function normalizeRelayUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return DEFAULT_TUNNEL_RELAY_URL;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new RemoteTunnelError(400, "invalid_relay_url", "Invalid relay URL");
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) {
		throw new RemoteTunnelError(
			400,
			"invalid_relay_url",
			"Relay URL must be a plain origin without credentials or query",
		);
	}
	if (parsed.pathname !== "/" && parsed.pathname !== "") {
		throw new RemoteTunnelError(400, "invalid_relay_url", "Relay URL must not contain a path");
	}
	if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback(parsed.hostname))) {
		throw new RemoteTunnelError(
			400,
			"invalid_relay_url",
			"Relay URL must use https (http is only allowed on loopback)",
		);
	}
	return parsed.origin;
}

function maskClientKeyId(id: string): string {
	if (!id) return "";
	if (id.length <= 12) return id;
	return `${id.slice(0, 8)}...${id.slice(-4)}`;
}

function parsePersistedFixedLink(raw: unknown): PersistedFixedLink | undefined | null {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	if (
		typeof obj.id !== "string" ||
		!obj.id ||
		typeof obj.token !== "string" ||
		!obj.token ||
		typeof obj.url !== "string" ||
		!obj.url ||
		typeof obj.hasPasscode !== "boolean" ||
		typeof obj.maxConcurrent !== "number" ||
		typeof obj.createdAt !== "number"
	) {
		return null;
	}
	if (obj.passcode !== undefined && typeof obj.passcode !== "string") return null;
	if (obj.accessMode !== undefined && obj.accessMode !== "full" && obj.accessMode !== "readonly") return null;
	return {
		id: obj.id,
		token: obj.token,
		url: obj.url,
		...(obj.accessMode ? { accessMode: obj.accessMode } : {}),
		...(typeof obj.passcode === "string" && obj.passcode ? { passcode: obj.passcode } : {}),
		hasPasscode: obj.hasPasscode,
		maxConcurrent: obj.maxConcurrent,
		createdAt: obj.createdAt,
	};
}

function mapRpcError(error: unknown): RemoteTunnelError {
	if (error instanceof RemoteTunnelError) return error;
	const err = error as Error & { code?: string };
	const code = typeof err?.code === "string" && err.code ? err.code : "tunnel_rpc_failed";
	const normalized = code.toLowerCase();
	const message = err instanceof Error ? err.message : String(error);
	if (
		normalized === "license_expired" ||
		normalized === "activation_required" ||
		normalized === "license_revoked" ||
		normalized === "device_limit_exceeded" ||
		normalized === "paused_expired" ||
		normalized === "entitlement_expired" ||
		normalized === "entitlement_suspended"
	) {
		return new RemoteTunnelError(403, code, message);
	}
	if (normalized === "quota_exceeded" || normalized === "entitlement_quota_exceeded") {
		return new RemoteTunnelError(429, code, message);
	}
	if (normalized === "already_revoked") {
		return new RemoteTunnelError(409, code, message);
	}
	if (normalized === "invalid_input" || normalized === "fixed_link_cannot_revoke") {
		return new RemoteTunnelError(400, code, message);
	}
	if (normalized === "not_found" || /not found/i.test(message)) {
		return new RemoteTunnelError(404, code, message);
	}
	if (/not connected|disconnected|closed/i.test(message)) {
		return new RemoteTunnelError(503, "tunnel_disconnected", message);
	}
	if (/timed out/i.test(message)) {
		return new RemoteTunnelError(504, "tunnel_timeout", message);
	}
	return new RemoteTunnelError(502, code, message);
}

export interface RemoteTunnelManagerOptions {
	dataDir: string;
	localOrigin: string;
	localAuthToken?: string;
	/** 仅在进程内有效的回环转发凭证，用于跳过严格 ALLOW_HOSTS 拦截。 */
	internalLoopbackToken?: string;
	/** 允许单测覆盖环境变量读取 */
	envRelayUrl?: string;
	/** 等待首次握手连上的最大时长（默认 10s） */
	connectTimeoutMs?: number;
}

export function createRemoteTunnelManager(options: RemoteTunnelManagerOptions) {
	const connectTimeoutMs = Math.max(1_000, options.connectTimeoutMs ?? 10_000);
	const doc = openVersionedDoc<PersistedRemoteTunnelConfig>({
		file: join(options.dataDir, "remote-tunnel.json"),
		label: "remote-tunnel",
		versions: [1],
		versionKey: "schemaVersion",
		mode: 0o600,
		quarantineDamaged: false,
		empty: () => ({
			enabled: false,
			clientKeyId: "",
			clientSecret: "",
		}),
		parse(raw) {
			if (typeof raw.enabled !== "boolean") return null;
			if (raw.relayUrl !== undefined && typeof raw.relayUrl !== "string") return null;
			if (typeof raw.clientKeyId !== "string" || typeof raw.clientSecret !== "string") return null;
			if (raw.pendingStop !== undefined && typeof raw.pendingStop !== "boolean") return null;
			const fixedLink = parsePersistedFixedLink(raw.fixedLink);
			if (fixedLink === null) return null;
			return {
				enabled: raw.enabled,
				...(raw.relayUrl ? { relayUrl: raw.relayUrl } : {}),
				clientKeyId: raw.clientKeyId,
				clientSecret: raw.clientSecret,
				...(fixedLink ? { fixedLink } : {}),
				...(raw.pendingStop ? { pendingStop: true } : {}),
			};
		},
		serialize(value) {
			return {
				enabled: value.enabled,
				...(value.relayUrl ? { relayUrl: value.relayUrl } : {}),
				clientKeyId: value.clientKeyId,
				clientSecret: value.clientSecret,
				...(value.fixedLink ? { fixedLink: value.fixedLink } : {}),
				...(value.pendingStop ? { pendingStop: true } : {}),
			};
		},
	});

	let connector: DeviceConnector | undefined;
	let activeRelayUrl: string | undefined;
	let connectionState: TunnelConnectionState = "disabled";
	let lastError: string | undefined;
	let lastErrorCode: string | undefined;
	let route: TunnelRouteKind = "unknown";
	let routeUpdatedAt: number | undefined;
	let entitlement: RemoteAccessEntitlementView | undefined;
	let remoteLinksCache: TunnelLinkPublicView[] = [];
	/** 临时链明文 URL 与口令仅存内存，重启或过期/吊销后自然清除 */
	const ephemeralUrls = new Map<string, { url: string; passcode?: string; expiresAt?: number }>();
	let closed = false;

	/** 等待当前连接就绪或收到握手错误的监听集合 */
	const connectWaiters = new Set<{
		resolve: () => void;
		reject: (err: RemoteTunnelError) => void;
		timer: NodeJS.Timeout;
	}>();

	function settleConnectWaiters(error?: RemoteTunnelError) {
		for (const waiter of [...connectWaiters]) {
			connectWaiters.delete(waiter);
			clearTimeout(waiter.timer);
			if (error) waiter.reject(error);
			else waiter.resolve();
		}
	}

	function resolveEnvRelayUrl(): string | undefined {
		const raw = options.envRelayUrl !== undefined ? options.envRelayUrl : process.env.PI_WEB_TUNNEL_RELAY_URL;
		if (!raw || !raw.trim()) return undefined;
		return normalizeRelayUrl(raw);
	}

	function effectiveRelayUrl(cfg: PersistedRemoteTunnelConfig): { url: string; fromEnv: boolean } {
		const fromEnv = resolveEnvRelayUrl();
		if (fromEnv) return { url: fromEnv, fromEnv: true };
		if (cfg.relayUrl) {
			try {
				return { url: normalizeRelayUrl(cfg.relayUrl), fromEnv: false };
			} catch {
				return { url: DEFAULT_TUNNEL_RELAY_URL, fromEnv: false };
			}
		}
		return { url: DEFAULT_TUNNEL_RELAY_URL, fromEnv: false };
	}

	function ensureIdentity(cfg: PersistedRemoteTunnelConfig): { cfg: PersistedRemoteTunnelConfig; changed: boolean } {
		if (cfg.clientKeyId && cfg.clientSecret) return { cfg, changed: false };
		return {
			cfg: {
				...cfg,
				clientKeyId: cfg.clientKeyId || randomBytes(16).toString("hex"),
				clientSecret: cfg.clientSecret || randomBytes(32).toString("base64url"),
			},
			changed: true,
		};
	}

	function stopConnector() {
		const prev = connector;
		connector = undefined;
		activeRelayUrl = undefined;
		if (prev) prev.close();
		settleConnectWaiters(new RemoteTunnelError(503, "tunnel_disabled", "Remote access disabled"));
	}

	function ensureConnector(cfg: PersistedRemoteTunnelConfig, relayUrl: string): DeviceConnector {
		if (connector && activeRelayUrl === relayUrl) return connector;
		stopConnector();
		const deviceId = deriveManagedDeviceId(cfg.clientKeyId);
		connectionState = "connecting";
		lastError = undefined;
		lastErrorCode = undefined;
		activeRelayUrl = relayUrl;

		const created = createDeviceConnector({
			mode: "managed-tunnel",
			hubUrl: relayUrl,
			deviceId,
			clientKeyId: cfg.clientKeyId,
			credential: cfg.clientSecret,
			localOrigin: options.localOrigin,
			localAuthToken: options.localAuthToken,
			internalLoopbackToken: options.internalLoopbackToken,
			onConnect: () => {
				if (connector !== created) return;
				connectionState = "connected";
				lastError = undefined;
				lastErrorCode = undefined;
				log.info("remote_tunnel_connected", { relayUrl, deviceId });
				settleConnectWaiters();
			},
			onDisconnect: () => {
				if (connector !== created) return;
				if (!closed && connectionState !== "disabled") {
					connectionState = "reconnecting";
				}
				route = "unknown";
				routeUpdatedAt = undefined;
			},
			onConnectError: (info) => {
				if (connector !== created) return;
				connectionState = "error";
				lastError = info.message || "Connection rejected by relay";
				lastErrorCode = info.errorCode || (info.statusCode ? `HTTP_${info.statusCode}` : "CONNECT_REJECTED");
				log.warn("remote_tunnel_connect_rejected", {
					relayUrl,
					deviceId,
					statusCode: info.statusCode,
					errorCode: lastErrorCode,
				});
				const statusCode = info.statusCode && info.statusCode >= 400 ? info.statusCode : 502;
				settleConnectWaiters(new RemoteTunnelError(statusCode, lastErrorCode, lastError));
			},
			onTunnelMessage: (frame) => {
				if (connector !== created) return;
				if (frame.type === "tunnel_ready") {
					if (Array.isArray(frame.links)) {
						remoteLinksCache = frame.links as TunnelLinkPublicView[];
						const best = summarizeBestRoute(remoteLinksCache);
						route = best;
						routeUpdatedAt = best === "unknown" ? undefined : Date.now();
					}
					if (frame.entitlement && typeof frame.entitlement === "object") {
						entitlement = projectEntitlementView(frame.entitlement as TunnelEntitlementSummary);
					}
					return;
				}
				if (frame.type === "tunnel_route_update") {
					if (Array.isArray(frame.links)) {
						remoteLinksCache = frame.links as TunnelLinkPublicView[];
						const best = summarizeBestRoute(remoteLinksCache);
						route = best;
						routeUpdatedAt = best === "unknown" ? undefined : Date.now();
					}
					return;
				}
				if (frame.type === "tunnel_entitlement_changed") {
					const nextStatus = frame.status;
					if (nextStatus === "active" || nextStatus === "expired" || nextStatus === "suspended") {
						entitlement = {
							plan: entitlement?.plan ?? "free",
							status: nextStatus,
							...(typeof frame.expiresAt === "number" ? { expiresAt: frame.expiresAt } : {}),
							maxConcurrent: entitlement?.maxConcurrent ?? 4,
						};
						if (nextStatus !== "active") {
							route = "unknown";
							routeUpdatedAt = undefined;
						}
					}
					return;
				}
				if (frame.type === "tunnel_link_revoked") {
					const linkId = typeof frame.linkId === "string" ? frame.linkId : "";
					if (frame.all === true) {
						ephemeralUrls.clear();
						route = "unknown";
						routeUpdatedAt = undefined;
					} else if (linkId) {
						ephemeralUrls.delete(linkId);
					}
				}
			},
		});
		connector = created;
		return created;
	}

	function waitUntilConnected(target: DeviceConnector, timeoutMs = connectTimeoutMs): Promise<void> {
		if (target.isOnline()) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const waiter = {
				resolve: () => resolve(),
				reject: (err: RemoteTunnelError) => reject(err),
				timer: setTimeout(() => {
					connectWaiters.delete(waiter);
					reject(
						new RemoteTunnelError(
							504,
							lastErrorCode || "tunnel_connect_timeout",
							lastError || "Timed out connecting to managed tunnel relay",
						),
					);
				}, timeoutMs),
			};
			waiter.timer.unref();
			connectWaiters.add(waiter);
		});
	}

	function pruneEphemeralUrls(now = Date.now()) {
		for (const [id, entry] of ephemeralUrls) {
			if (entry.expiresAt !== undefined && entry.expiresAt <= now) ephemeralUrls.delete(id);
		}
	}

	function mergeLinks(cfg: PersistedRemoteTunnelConfig, items: TunnelLinkPublicView[]): RemoteAccessTunnelLinkView[] {
		pruneEphemeralUrls();
		const activeIds = new Set<string>();
		const views: RemoteAccessTunnelLinkView[] = [];
		for (const item of items) {
			const expired = item.fixedExpiresAt !== undefined && item.fixedExpiresAt <= Date.now();
			if (item.status === "revoked" || expired) {
				ephemeralUrls.delete(item.id);
				continue;
			}
			activeIds.add(item.id);
			let url: string | undefined;
			let passcode: string | undefined;
			if (cfg.fixedLink && cfg.fixedLink.id === item.id) {
				url = cfg.fixedLink.url;
				passcode = cfg.fixedLink.passcode;
			} else {
				const eph = ephemeralUrls.get(item.id);
				url = eph?.url;
				passcode = eph?.passcode;
			}
			views.push(projectLinkView(item, url, passcode));
		}
		for (const id of [...ephemeralUrls.keys()]) {
			if (!activeIds.has(id)) ephemeralUrls.delete(id);
		}
		// 固定链接始终置前，同类按创建时间降序
		views.sort((a, b) => {
			const aFixed = a.mode === "fixed" ? 0 : 1;
			const bFixed = b.mode === "fixed" ? 0 : 1;
			if (aFixed !== bFixed) return aFixed - bFixed;
			return b.createdAt - a.createdAt;
		});
		return views;
	}

	function buildStatus(cfg: PersistedRemoteTunnelConfig, links: TunnelLinkPublicView[]): RemoteAccessStatus {
		const { url: relayUrl, fromEnv } = effectiveRelayUrl(cfg);
		const deviceId = cfg.clientKeyId ? deriveManagedDeviceId(cfg.clientKeyId) : "";
		const state: TunnelConnectionState = !cfg.enabled
			? "disabled"
			: connector?.isOnline()
				? "connected"
				: connectionState;
		return {
			enabled: cfg.enabled,
			relayUrl,
			deviceId,
			clientKeyId: maskClientKeyId(cfg.clientKeyId),
			connectionState: state,
			...(lastError ? { lastError } : {}),
			...(lastErrorCode ? { lastErrorCode } : {}),
			route: state === "connected" ? route : "unknown",
			...(state === "connected" && routeUpdatedAt ? { routeUpdatedAt } : {}),
			links: cfg.enabled ? mergeLinks(cfg, links) : [],
			...(entitlement ? { entitlement } : {}),
			relayUrlFromEnv: fromEnv,
		};
	}

	async function syncRemoteLinks(target: DeviceConnector, timeoutMs = 4_000): Promise<TunnelLinkPublicView[]> {
		const result = await target.sendTunnelRpc<RemoteRpcListResult>("list", {}, timeoutMs);
		if (result && Array.isArray(result.links)) {
			remoteLinksCache = result.links;
			const best = summarizeBestRoute(remoteLinksCache);
			route = best;
			if (best !== "unknown") routeUpdatedAt = Date.now();
		}
		if (result?.entitlement) {
			entitlement = projectEntitlementView(result.entitlement);
		}
		return remoteLinksCache;
	}

	async function startIfEnabled(): Promise<void> {
		if (closed) return;
		try {
			const cfg = await doc.readAsync();
			if (doc.state === "foreign" || doc.state === "damaged") {
				log.warn("remote_tunnel_storage_blocked", { state: doc.state, reason: doc.blockedReason });
				return;
			}
			if (!cfg.enabled || !cfg.clientKeyId || !cfg.clientSecret) return;
			const { url } = effectiveRelayUrl(cfg);
			log.info("remote_tunnel_autostart", { relayUrl: url, deviceId: deriveManagedDeviceId(cfg.clientKeyId) });
			ensureConnector(cfg, url);
		} catch (error) {
			log.warn("remote_tunnel_autostart_failed", { err: error });
		}
	}

	async function getStatus(): Promise<RemoteAccessStatus> {
		const cfg = await doc.assertWritableAsync();
		if (cfg.enabled && cfg.clientKeyId && cfg.clientSecret) {
			const { url } = effectiveRelayUrl(cfg);
			const active = ensureConnector(cfg, url);
			if (active.isOnline()) {
				try {
					await syncRemoteLinks(active, 3_000);
				} catch (error) {
					log.debug("remote_tunnel_status_sync_degraded", { err: error });
				}
			}
		}
		return buildStatus(cfg, remoteLinksCache);
	}

	async function enable(
		input: EnableRemoteAccessOptions = {},
	): Promise<RemoteAccessStatus & { link?: RemoteAccessTunnelLinkView }> {
		const prevCfg = await doc.assertWritableAsync();
		let cfg = prevCfg;
		const envRelay = resolveEnvRelayUrl();
		let relayChanged = false;
		let candidateRelayUrl: string | undefined;
		if (input.relayUrl !== undefined) {
			const nextRelay = normalizeRelayUrl(input.relayUrl);
			if (envRelay && nextRelay !== envRelay) {
				throw new RemoteTunnelError(400, "relay_url_locked_by_env", "Relay URL is locked by PI_WEB_TUNNEL_RELAY_URL");
			}
			const prevRelay = cfg.relayUrl ? normalizeRelayUrl(cfg.relayUrl) : DEFAULT_TUNNEL_RELAY_URL;
			if (nextRelay !== prevRelay) {
				relayChanged = true;
				candidateRelayUrl = nextRelay;
			}
		}

		const ensured = ensureIdentity(cfg);
		cfg = ensured.cfg;
		if (ensured.changed) {
			// 先持久化设备身份（不改动 relayUrl 与 fixedLink），确保切换失败时旧固定链凭据完整保留
			await doc.write(cfg);
		}

		const targetRelayUrl = candidateRelayUrl ?? effectiveRelayUrl(cfg).url;
		if (relayChanged) stopConnector();
		const active = ensureConnector(cfg, targetRelayUrl);
		try {
			await waitUntilConnected(active);
		} catch (error) {
			if (relayChanged) {
				stopConnector();
				if (prevCfg.enabled) {
					ensureConnector(cfg, effectiveRelayUrl(prevCfg).url);
				}
			}
			throw error;
		}

		// 试连成功后再提交新 relayUrl、清空旧中继的 fixedLink 并标记 enabled: true
		if (relayChanged) {
			cfg = {
				...cfg,
				relayUrl: candidateRelayUrl === DEFAULT_TUNNEL_RELAY_URL ? undefined : candidateRelayUrl,
				fixedLink: undefined,
				pendingStop: undefined,
			};
			ephemeralUrls.clear();
			remoteLinksCache = [];
		}
		cfg = { ...cfg, enabled: true };
		await doc.write(cfg);

		// 若上次 disable 时中继离线导致 stop 未送达，上线后先清理遗留临时链
		if (cfg.pendingStop) {
			try {
				await active.sendTunnelRpc("stop", {}, 3_000);
				cfg = { ...cfg, pendingStop: undefined };
				await doc.write(cfg);
			} catch (error) {
				log.warn("remote_tunnel_replay_stop_failed", { err: error });
			}
		}

		let links = await syncRemoteLinks(active);
		const requestedMode = input.mode ?? "fixed";
		let createdOrMatched: RemoteAccessTunnelLinkView | undefined;

		if (requestedMode === "fixed") {
			// 调用 create（reuseFixed: true）：若已有固定链（含 paused_by_owner）中继会自动恢复/复用，避免重开丢原链接
			const created = await createLinkOnConnector(active, cfg, {
				mode: "fixed",
				accessMode: input.accessMode,
				passcodeMode: input.passcodeMode,
				passcode: input.passcode,
				maxConcurrent: input.maxConcurrent,
			});
			cfg = created.cfg;
			links = await syncRemoteLinks(active);
			createdOrMatched = created.link;
		} else {
			const created = await createLinkOnConnector(active, cfg, {
				mode: "temporary",
				accessMode: input.accessMode,
				ttlMs: input.ttlMs,
				passcodeMode: input.passcodeMode,
				passcode: input.passcode,
				maxConcurrent: input.maxConcurrent,
			});
			cfg = created.cfg;
			links = await syncRemoteLinks(active);
			createdOrMatched = created.link;
		}

		const status = buildStatus(cfg, links);
		return {
			...status,
			...(createdOrMatched ? { link: createdOrMatched } : {}),
		};
	}

	async function createLinkOnConnector(
		active: DeviceConnector,
		cfg: PersistedRemoteTunnelConfig,
		input: CreateRemoteAccessLinkOptions,
	): Promise<{ cfg: PersistedRemoteTunnelConfig; link: RemoteAccessTunnelLinkView }> {
		const isFixed = (input.mode ?? "temporary") === "fixed";
		// 安全基线：未显式指定免口令且未传自定义口令时，默认由中继生成 6 位随机访问码
		const effectivePasscodeMode: TunnelPasscodeMode =
			input.passcodeMode ?? (input.passcode !== undefined ? (input.passcode.trim() ? "custom" : "none") : "random");
		const trimmedPasscode = typeof input.passcode === "string" ? input.passcode.trim() : "";
		let created: RemoteRpcCreateResult;
		try {
			created = await active.sendTunnelRpc<RemoteRpcCreateResult>("create", {
				ttlMode: isFixed ? "follow_entitlement" : "fixed_duration",
				...(input.accessMode !== undefined ? { accessMode: normalizeTunnelAccessMode(input.accessMode) } : {}),
				...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
				passcodeMode: effectivePasscodeMode,
				...(effectivePasscodeMode === "custom" ? { passcode: trimmedPasscode } : {}),
				...(input.maxConcurrent !== undefined ? { maxSessions: input.maxConcurrent } : {}),
				reuseFixed: isFixed,
			});
		} catch (error) {
			throw mapRpcError(error);
		}
		if (created.entitlement) entitlement = projectEntitlementView(created.entitlement);

		const resolvedPasscode =
			effectivePasscodeMode === "none"
				? undefined
				: (created.passcode ?? (effectivePasscodeMode === "custom" && trimmedPasscode ? trimmedPasscode : undefined));

		let nextCfg = cfg;
		let resolvedUrl = created.url;
		let finalPasscode = resolvedPasscode;
		if (created.link.ttlMode === "follow_entitlement") {
			if (created.token && created.url) {
				nextCfg = {
					...cfg,
					fixedLink: {
						id: created.link.id,
						token: created.token,
						url: created.url,
						accessMode: normalizeTunnelAccessMode(created.link.accessMode),
						...(resolvedPasscode ? { passcode: resolvedPasscode } : {}),
						hasPasscode: created.link.hasPasscode,
						maxConcurrent: created.link.maxSessions,
						createdAt: created.link.createdAt,
					},
				};
				await doc.write(nextCfg);
			} else if (cfg.fixedLink && cfg.fixedLink.id === created.link.id) {
				resolvedUrl = cfg.fixedLink.url;
				finalPasscode =
					effectivePasscodeMode === "none"
						? undefined
						: (resolvedPasscode ?? (created.link.hasPasscode ? cfg.fixedLink.passcode : undefined));
				const nextAccessMode = normalizeTunnelAccessMode(created.link.accessMode);
				if (
					cfg.fixedLink.hasPasscode !== created.link.hasPasscode ||
					cfg.fixedLink.passcode !== finalPasscode ||
					cfg.fixedLink.maxConcurrent !== created.link.maxSessions ||
					normalizeTunnelAccessMode(cfg.fixedLink.accessMode) !== nextAccessMode
				) {
					nextCfg = {
						...cfg,
						fixedLink: {
							...cfg.fixedLink,
							accessMode: nextAccessMode,
							hasPasscode: created.link.hasPasscode,
							maxConcurrent: created.link.maxSessions,
							...(finalPasscode ? { passcode: finalPasscode } : { passcode: undefined }),
						},
					};
					await doc.write(nextCfg);
				}
			}
		} else if (created.url) {
			ephemeralUrls.set(created.link.id, {
				url: created.url,
				...(finalPasscode ? { passcode: finalPasscode } : {}),
				expiresAt: created.link.fixedExpiresAt,
			});
		}
		return {
			cfg: nextCfg,
			link: projectLinkView(created.link, resolvedUrl, finalPasscode),
		};
	}

	async function disable(): Promise<RemoteAccessStatus> {
		let cfg = await doc.assertWritableAsync();
		let stopDelivered = false;
		if (connector?.isOnline()) {
			try {
				await connector.sendTunnelRpc("stop", {}, 3_000);
				stopDelivered = true;
			} catch (error) {
				log.warn("remote_tunnel_stop_rpc_failed", { err: error });
			}
		}
		// 若离线或 stop RPC 未确认送达，记录 pendingStop 以便下次上线先清理 Hub 遗留临时链
		cfg = { ...cfg, enabled: false, ...(stopDelivered ? { pendingStop: undefined } : { pendingStop: true }) };
		await doc.write(cfg);
		connectionState = "disabled";
		lastError = undefined;
		lastErrorCode = undefined;
		route = "unknown";
		routeUpdatedAt = undefined;
		remoteLinksCache = [];
		ephemeralUrls.clear();
		stopConnector();
		log.info("remote_tunnel_disabled", {
			deviceId: cfg.clientKeyId ? deriveManagedDeviceId(cfg.clientKeyId) : "",
			stopDelivered,
		});
		return buildStatus(cfg, []);
	}

	async function createLink(
		input: CreateRemoteAccessLinkOptions,
	): Promise<{ link: RemoteAccessTunnelLinkView; status: RemoteAccessStatus }> {
		let cfg = await doc.assertWritableAsync();
		const ensured = ensureIdentity(cfg);
		cfg = { ...ensured.cfg, enabled: true };
		await doc.write(cfg);

		const { url: relayUrl } = effectiveRelayUrl(cfg);
		const active = ensureConnector(cfg, relayUrl);
		await waitUntilConnected(active);

		const created = await createLinkOnConnector(active, cfg, input);
		const links = await syncRemoteLinks(active);
		return {
			link: created.link,
			status: buildStatus(created.cfg, links),
		};
	}

	async function rotateLink(
		id: string,
		input: RotateRemoteAccessLinkOptions = {},
	): Promise<{ link: RemoteAccessTunnelLinkView; status: RemoteAccessStatus }> {
		if (!id || id.length > 128) throw new RemoteTunnelError(400, "invalid_link_id", "Invalid link id");
		let cfg = await doc.assertWritableAsync();
		if (!cfg.enabled || !connector) {
			throw new RemoteTunnelError(409, "tunnel_disabled", "Remote access is not enabled");
		}
		await waitUntilConnected(connector);

		let rotated: RemoteRpcCreateResult;
		try {
			rotated = await connector.sendTunnelRpc<RemoteRpcCreateResult>("rotate", {
				linkId: id,
				...(input.accessMode !== undefined ? { accessMode: input.accessMode } : {}),
				...(input.passcodeMode !== undefined ? { passcodeMode: input.passcodeMode } : {}),
				...(input.passcode !== undefined ? { passcode: input.passcode } : {}),
				...(input.maxConcurrent !== undefined ? { maxSessions: input.maxConcurrent } : {}),
				...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
			});
		} catch (error) {
			throw mapRpcError(error);
		}
		// 本机双保险：同步吊销旧链接上的所有直连 P2P 会话
		connector.revokeBrowserP2P(id);
		const prevEphemeral = ephemeralUrls.get(id);
		ephemeralUrls.delete(id);
		if (rotated.entitlement) entitlement = projectEntitlementView(rotated.entitlement);

		const inheritedPasscode =
			input.passcodeMode === "none" || input.passcode === ""
				? undefined
				: (rotated.passcode ??
					(typeof input.passcode === "string" && input.passcode.trim()
						? input.passcode.trim()
						: rotated.link.hasPasscode
							? cfg.fixedLink?.id === id
								? cfg.fixedLink.passcode
								: prevEphemeral?.passcode
							: undefined));

		if (rotated.link.ttlMode === "follow_entitlement" && rotated.token && rotated.url) {
			cfg = {
				...cfg,
				fixedLink: {
					id: rotated.link.id,
					token: rotated.token,
					url: rotated.url,
					accessMode: normalizeTunnelAccessMode(rotated.link.accessMode),
					...(inheritedPasscode ? { passcode: inheritedPasscode } : {}),
					hasPasscode: rotated.link.hasPasscode,
					maxConcurrent: rotated.link.maxSessions,
					createdAt: rotated.link.createdAt,
				},
			};
			await doc.write(cfg);
		} else if (rotated.url) {
			ephemeralUrls.set(rotated.link.id, {
				url: rotated.url,
				...(inheritedPasscode ? { passcode: inheritedPasscode } : {}),
				expiresAt: rotated.link.fixedExpiresAt,
			});
		}

		const links = await syncRemoteLinks(connector);
		return {
			link: projectLinkView(rotated.link, rotated.url, inheritedPasscode),
			status: buildStatus(cfg, links),
		};
	}

	async function revokeLink(id: string): Promise<{ revoked: boolean; status: RemoteAccessStatus }> {
		if (!id || id.length > 128) throw new RemoteTunnelError(400, "invalid_link_id", "Invalid link id");
		let cfg = await doc.assertWritableAsync();
		if (!cfg.enabled || !connector) {
			throw new RemoteTunnelError(409, "tunnel_disabled", "Remote access is not enabled");
		}
		const cachedLink = remoteLinksCache.find((item) => item.id === id);
		if (cfg.fixedLink?.id === id || cachedLink?.ttlMode === "follow_entitlement") {
			throw new RemoteTunnelError(
				400,
				"fixed_link_cannot_revoke",
				"Fixed link cannot be revoked; use rotate or disable remote access instead",
			);
		}
		await waitUntilConnected(connector);

		let result: { revoked: boolean };
		try {
			result = await connector.sendTunnelRpc<{ revoked: boolean }>("revoke", { linkId: id });
		} catch (error) {
			throw mapRpcError(error);
		}
		connector.revokeBrowserP2P(id);
		ephemeralUrls.delete(id);

		if (cfg.fixedLink?.id === id) {
			cfg = { ...cfg, fixedLink: undefined };
			await doc.write(cfg);
		}
		const links = await syncRemoteLinks(connector);
		return {
			revoked: Boolean(result?.revoked),
			status: buildStatus(cfg, links),
		};
	}

	async function updateConfig(input: { relayUrl?: string }): Promise<RemoteAccessStatus> {
		let cfg = await doc.assertWritableAsync();
		if (resolveEnvRelayUrl()) {
			throw new RemoteTunnelError(400, "relay_url_locked_by_env", "Relay URL is locked by PI_WEB_TUNNEL_RELAY_URL");
		}
		const nextRelay = normalizeRelayUrl(input.relayUrl ?? "");
		const prevRelay = cfg.relayUrl ? normalizeRelayUrl(cfg.relayUrl) : DEFAULT_TUNNEL_RELAY_URL;
		const changed = nextRelay !== prevRelay;
		if (changed) {
			cfg = {
				...cfg,
				relayUrl: nextRelay === DEFAULT_TUNNEL_RELAY_URL ? undefined : nextRelay,
				fixedLink: undefined,
			};
			await doc.write(cfg);
			ephemeralUrls.clear();
			remoteLinksCache = [];
			route = "unknown";
			routeUpdatedAt = undefined;
			if (cfg.enabled && cfg.clientKeyId && cfg.clientSecret) {
				stopConnector();
				ensureConnector(cfg, nextRelay);
			}
		}
		return buildStatus(cfg, remoteLinksCache);
	}

	function close() {
		closed = true;
		stopConnector();
	}

	return {
		startIfEnabled,
		getStatus,
		enable,
		disable,
		createLink,
		rotateLink,
		revokeLink,
		updateConfig,
		close,
	};
}

export type RemoteTunnelManager = ReturnType<typeof createRemoteTunnelManager>;

export interface InstallRemoteAccessRoutesOptions {
	manager: RemoteTunnelManager;
	authorize: (req: Request) => boolean;
	allowOrigins?: readonly string[] | ReadonlySet<string>;
}

function originAllowed(req: Request, allowOrigins?: readonly string[] | ReadonlySet<string>): boolean {
	const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
	if (!originHeader) {
		const fetchSite =
			typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].toLowerCase() : "";
		return fetchSite !== "cross-site";
	}
	if (allowOrigins) {
		if (allowOrigins instanceof Set) {
			if (allowOrigins.has(originHeader)) return true;
		} else if (Array.isArray(allowOrigins) && allowOrigins.includes(originHeader)) {
			return true;
		}
	}
	const host = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
	if (!host) return false;
	try {
		const parsed = new URL(originHeader);
		return parsed.host.toLowerCase() === host.toLowerCase();
	} catch {
		return false;
	}
}

function sendRouteError(res: Response, error: unknown) {
	if (error instanceof StorageBlockedError) {
		res.status(503).json({ error: "storage_blocked", message: error.message });
		return;
	}
	if (error instanceof RemoteTunnelError) {
		res.status(error.statusCode).json({ error: error.errorCode, message: error.message });
		return;
	}
	const message = error instanceof Error ? error.message : String(error);
	res.status(500).json({ error: "internal_error", message });
}

export function installRemoteAccessRoutes(app: Express, options: InstallRemoteAccessRoutesOptions) {
	const requireAuth = (req: Request, res: Response, write: boolean): boolean => {
		if (!options.authorize(req)) {
			res.status(401).json({ error: "unauthorized", message: "Authentication required" });
			return false;
		}
		if (write && !originAllowed(req, options.allowOrigins)) {
			res.status(403).json({ error: "forbidden_origin", message: "Cross-origin write rejected" });
			return false;
		}
		return true;
	};

	app.get("/api/remote-access/status", async (req, res) => {
		if (!requireAuth(req, res, false)) return;
		try {
			res.json(await options.manager.getStatus());
		} catch (error) {
			sendRouteError(res, error);
		}
	});

	const parsePasscodeMode = (raw: unknown): TunnelPasscodeMode | undefined =>
		raw === "random" || raw === "custom" || raw === "none" ? raw : undefined;

	const requireAccessMode = (raw: unknown, allowUndefined = true): TunnelAccessMode | undefined => {
		if (allowUndefined && raw === undefined) return undefined;
		const parsed = parseTunnelAccessMode(raw);
		if (!parsed)
			throw new RemoteTunnelError(400, "invalid_access_mode", "Invalid accessMode (expected full or readonly)");
		return parsed;
	};

	app.post("/api/remote-access/enable", async (req, res) => {
		if (!requireAuth(req, res, true)) return;
		try {
			const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
			const mode = body.mode === "temporary" ? "temporary" : body.mode === "fixed" ? "fixed" : undefined;
			const accessMode = requireAccessMode(body.accessMode);
			const ttlMs = typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;
			const passcodeMode = parsePasscodeMode(body.passcodeMode);
			const passcode = typeof body.passcode === "string" ? body.passcode : undefined;
			const maxConcurrent =
				typeof body.maxConcurrent === "number" && Number.isFinite(body.maxConcurrent) ? body.maxConcurrent : undefined;
			const relayUrl = typeof body.relayUrl === "string" ? body.relayUrl : undefined;
			res.json(
				await options.manager.enable({ mode, accessMode, ttlMs, passcodeMode, passcode, maxConcurrent, relayUrl }),
			);
		} catch (error) {
			sendRouteError(res, error);
		}
	});

	app.post("/api/remote-access/disable", async (req, res) => {
		if (!requireAuth(req, res, true)) return;
		try {
			res.json(await options.manager.disable());
		} catch (error) {
			sendRouteError(res, error);
		}
	});

	app.post("/api/remote-access/links", async (req, res) => {
		if (!requireAuth(req, res, true)) return;
		try {
			const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
			const mode = body.mode === "fixed" ? "fixed" : "temporary";
			const accessMode = requireAccessMode(body.accessMode);
			const ttlMs = typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;
			const passcodeMode = parsePasscodeMode(body.passcodeMode);
			const passcode = typeof body.passcode === "string" ? body.passcode : undefined;
			const maxConcurrent =
				typeof body.maxConcurrent === "number" && Number.isFinite(body.maxConcurrent) ? body.maxConcurrent : undefined;
			res
				.status(201)
				.json(await options.manager.createLink({ mode, accessMode, ttlMs, passcodeMode, passcode, maxConcurrent }));
		} catch (error) {
			sendRouteError(res, error);
		}
	});

	app.post("/api/remote-access/links/:id/rotate", async (req, res) => {
		if (!requireAuth(req, res, true)) return;
		try {
			const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
			const accessMode = requireAccessMode(body.accessMode);
			const passcodeMode = parsePasscodeMode(body.passcodeMode);
			const passcode = typeof body.passcode === "string" ? body.passcode : undefined;
			const maxConcurrent =
				typeof body.maxConcurrent === "number" && Number.isFinite(body.maxConcurrent) ? body.maxConcurrent : undefined;
			const ttlMs = typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;
			res.json(
				await options.manager.rotateLink(String(req.params.id ?? ""), {
					accessMode,
					passcodeMode,
					passcode,
					maxConcurrent,
					ttlMs,
				}),
			);
		} catch (error) {
			sendRouteError(res, error);
		}
	});

	app.delete("/api/remote-access/links/:id", async (req, res) => {
		if (!requireAuth(req, res, true)) return;
		try {
			res.json(await options.manager.revokeLink(String(req.params.id ?? "")));
		} catch (error) {
			sendRouteError(res, error);
		}
	});

	app.put("/api/remote-access/config", async (req, res) => {
		if (!requireAuth(req, res, true)) return;
		try {
			const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
			const relayUrl = typeof body.relayUrl === "string" ? body.relayUrl : "";
			res.json(await options.manager.updateConfig({ relayUrl }));
		} catch (error) {
			sendRouteError(res, error);
		}
	});
}
