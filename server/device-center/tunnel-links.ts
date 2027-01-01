import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLogger } from "../logger.js";
import { armDelay } from "../plugin-schedule.js";
import { hashPassword, HubFailureRateLimiter, verifyPassword } from "./hub-auth.js";
import { normalizeTunnelAccessMode, type TunnelAccessMode } from "./tunnel-access.js";
import {
	AllowAllEntitlementGate,
	type TunnelEntitlementDecision,
	type TunnelEntitlementGate,
	type TunnelEntitlementReason,
} from "./tunnel-entitlement.js";

const tunnelLog = createLogger("tunnel-links");

export type TunnelLinkTtlMode = "follow_entitlement" | "fixed_duration";
export type TunnelLinkStatus = "active" | "paused_expired" | "revoked";
export type TunnelRouteKind = "hub" | "lan" | "p2p" | "turn";

export const TUNNEL_ROUTE_KINDS = new Set<TunnelRouteKind>(["hub", "lan", "p2p", "turn"]);

/** 单个 capability 最长有效期（8 小时）；同时受链接与权益截止时间夹紧。 */
export const MAX_CAPABILITY_TTL_MS = 8 * 60 * 60_000;
/** 归档清理周期（12 小时，经 armDelay 分片永不触发 setTimeout 溢出）。 */
const ARCHIVE_CLEANUP_INTERVAL_MS = 12 * 60 * 60_000;
/** 已撤销链接保留 30 天后归档删除。 */
const REVOKED_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** 到期冻结链接保留 120 天以支持续费自动复活，超期后清理。 */
const PAUSED_RETENTION_MS = 120 * 24 * 60 * 60_000;
/** 默认单条临时链接有效期（2 小时）。 */
export const DEFAULT_FIXED_TTL_MS = 2 * 60 * 60_000;
/** 默认单条链接允许的最大并发访客数。 */
export const DEFAULT_MAX_SESSIONS = 4;

export interface TunnelLinkRecord {
	/** 稳定内部 ID（用于日志、本机状态关联、级联吊销，绝不等于访问 token） */
	id: string;
	/** SHA-256(linkToken) 的 hex；Hub 永不保存明文 linkToken */
	tokenHash: string;
	/** 归属路由设备 ID：t-<24hex> */
	deviceId: string;
	/** 内部归属主体：managed:<clientKeyId> */
	ownerScope: string;
	/** 生命周期模式：follow_entitlement（固定专属链接）或 fixed_duration（临时分享链接） */
	ttlMode: TunnelLinkTtlMode;
	/** 权限档位：full（完整控制）或 readonly（只读旁观） */
	accessMode: TunnelAccessMode;
	/** 仅 fixed_duration 时生效的固定截止时间戳（ms） */
	fixedExpiresAt?: number;
	/** 口令加盐哈希（scrypt），免口令时为 undefined */
	passcodeHash?: string;
	/** 允许同时活跃的访客 capability 上限（1..16） */
	maxSessions: number;
	/** 持久化基础状态；到期冻结在读取与鉴权时结合权益实时派生 */
	status: TunnelLinkStatus;
	createdAt: number;
	pausedAt?: number;
	revokedAt?: number;
	/** 名下当前活跃的 capability token 集合（运行态内存） */
	activeCapabilities: Set<string>;
}

/** 面向机主本机展示的安全视图（绝不暴露 tokenHash 或 passcodeHash）。 */
export interface TunnelLinkPublicView {
	id: string;
	deviceId: string;
	ttlMode: TunnelLinkTtlMode;
	accessMode: TunnelAccessMode;
	status: TunnelLinkStatus;
	hasPasscode: boolean;
	maxSessions: number;
	fixedExpiresAt?: number;
	createdAt: number;
	pausedAt?: number;
	revokedAt?: number;
	activeSessions: number;
	routes: Record<TunnelRouteKind, number>;
}

export type TunnelPasscodeMode = "random" | "custom" | "none";

export interface CreateTunnelLinkInput {
	ownerScope: string;
	deviceId: string;
	ttlMode?: TunnelLinkTtlMode;
	accessMode?: TunnelAccessMode;
	ttlMs?: number;
	/** 口令模式：random（生成 6 位随机访问码）/ custom（使用 passcode）/ none（免口令）；不传时兼容由 passcode 决定 */
	passcodeMode?: TunnelPasscodeMode;
	passcode?: string;
	maxSessions?: number;
	/** 固定专属链接模式下：若已存在未撤销固定链，是否直接复用/恢复而非报错（默认 true） */
	reuseFixed?: boolean;
}

export interface CreateTunnelLinkResult {
	ok: true;
	link: TunnelLinkPublicView;
	/** 仅新建/轮换时返回一次性明文 token；复用既有固定链时为 undefined（本机从 0600 配置读取） */
	token?: string;
	/** 仅新建/轮换且生成或更新随机访问码时返回一次性明文口令（中继侧只落盘 scrypt 哈希） */
	passcode?: string;
	reused: boolean;
	entitlement: TunnelEntitlementDecision;
}

export interface TunnelLinkErrorResult {
	ok: false;
	error: TunnelEntitlementReason | "not_found" | "invalid_input" | "already_revoked";
	message: string;
	expiresAt?: number;
}

export interface TunnelInspectResult {
	state: "ready" | "paused_expired" | "paused_by_owner" | "revoked" | "offline" | "not_found";
	linkId?: string;
	deviceId?: string;
	accessMode?: TunnelAccessMode;
	requiresPasscode?: boolean;
	expiresAt?: number;
}

export type TunnelRedeemResult =
	| {
			ok: true;
			linkId: string;
			deviceId: string;
			ownerScope: string;
			ttlMode: TunnelLinkTtlMode;
			accessMode: TunnelAccessMode;
			/** 在同步临界区内预占的 capability token（防并发 TOCTOU 突破 maxSessions） */
			capabilityToken: string;
			capabilityExpiresAt: number;
			maxP2PLifetimeMs?: number;
			entitlement: TunnelEntitlementDecision;
	  }
	| {
			ok: false;
			status: number;
			reason:
				| "not_found"
				| "revoked"
				| "paused_expired"
				| "paused_by_owner"
				| "offline"
				| "passcode_required"
				| "passcode_invalid"
				| "rate_limited"
				| "session_limit";
			message: string;
			accessMode?: TunnelAccessMode;
			retryAfterMs?: number;
	  };

export interface TunnelLinkManagerOptions {
	/** SQLite 数据库所在目录；测试可传 dbPath: ":memory:" */
	dataDir?: string;
	/** 显式数据库路径（含 ":memory:"），优先于 dataDir */
	dbPath?: string;
	entitlementGate?: TunnelEntitlementGate;
	now?: () => number;
	/** 撤销/暂停/到期时回调，通知中继立即关闭指定 capability 名下所有活跃流与 WS */
	onRevokeCapabilities?: (linkId: string, deviceId: string, capabilities: string[], reason: string) => void;
	/** 线路分布变更时回调，通知本机刷新活跃访客状态 */
	onRoutesChanged?: (deviceId: string, linkId: string) => void;
}

interface SqlRow {
	id: string;
	token_hash: string;
	device_id: string;
	owner_scope: string;
	ttl_mode: string;
	access_mode?: string | null;
	fixed_expires_at: number | null;
	passcode_hash: string | null;
	max_sessions: number;
	status: string;
	created_at: number;
	paused_at: number | null;
	revoked_at: number | null;
}

export function hashTunnelToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function generateLinkToken(): string {
	return randomBytes(32).toString("base64url");
}

function generateRandomPasscode(): string {
	return String(randomInt(100_000, 1_000_000));
}

function hashClientSecret(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}

function clampSessions(requested: number | undefined, limit: number): number {
	const raw = Number.isInteger(requested) ? Number(requested) : DEFAULT_MAX_SESSIONS;
	return Math.max(1, Math.min(raw, Math.max(1, Math.min(limit, 16))));
}

function normalizePasscode(passcode: unknown): string | undefined {
	if (passcode === undefined || passcode === null) return undefined;
	if (typeof passcode !== "string") return undefined;
	const trimmed = passcode.trim();
	if (!trimmed) return undefined;
	if (trimmed.length > 64 || /[\r\n\0]/.test(trimmed)) {
		throw new Error("Invalid passcode format");
	}
	return trimmed;
}

export class TunnelLinkManager {
	private readonly db: DatabaseSync;
	private readonly gate: TunnelEntitlementGate;
	private readonly now: () => number;
	private readonly onRevokeCapabilities?: TunnelLinkManagerOptions["onRevokeCapabilities"];
	private readonly onRoutesChanged?: TunnelLinkManagerOptions["onRoutesChanged"];
	private readonly passcodeLimiter = new HubFailureRateLimiter(8, 60_000, 2048);
	/** 同步占位在飞口令校验，防止并发请求在 await verifyPassword 前绕过限速并放大 scrypt 消耗 */
	private readonly inFlightPasscodeKeys = new Set<string>();
	private static readonly MAX_GLOBAL_INFLIGHT_PASSCODE_CHECKS = 16;

	private readonly byId = new Map<string, TunnelLinkRecord>();
	private readonly byTokenHash = new Map<string, TunnelLinkRecord>();
	private readonly byDevice = new Map<string, Set<string>>();
	private readonly capToLink = new Map<string, string>();
	private readonly capRoutes = new Map<string, { route: TunnelRouteKind; updatedAt: number }>();
	/** 内存态权益到期缓存，供热路径同步 O(1) 校验（无每次请求查库开销）。 */
	private readonly ownerEntitlementCache = new Map<string, { allowed: boolean; expiresAt?: number }>();

	private cleanupTimer: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(options: TunnelLinkManagerOptions = {}) {
		this.gate = options.entitlementGate ?? new AllowAllEntitlementGate();
		this.now = options.now ?? (() => Date.now());
		this.onRevokeCapabilities = options.onRevokeCapabilities;
		this.onRoutesChanged = options.onRoutesChanged;

		const dbPath = options.dbPath ?? join(options.dataDir ?? ".", "tunnel.db");
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath);
		if (dbPath !== ":memory:") {
			this.db.exec("PRAGMA journal_mode = WAL;");
			this.db.exec("PRAGMA synchronous = NORMAL;");
		}
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS tunnel_links (
				id TEXT PRIMARY KEY,
				token_hash TEXT NOT NULL UNIQUE,
				device_id TEXT NOT NULL,
				owner_scope TEXT NOT NULL,
				ttl_mode TEXT NOT NULL,
				access_mode TEXT NOT NULL DEFAULT 'full',
				fixed_expires_at INTEGER,
				passcode_hash TEXT,
				max_sessions INTEGER NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				paused_at INTEGER,
				revoked_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS idx_tunnel_links_device ON tunnel_links(device_id);
			CREATE INDEX IF NOT EXISTS idx_tunnel_links_owner ON tunnel_links(owner_scope);
			CREATE TABLE IF NOT EXISTS tunnel_clients (
				client_key_id TEXT PRIMARY KEY,
				secret_hash TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL
			);
		`);
		// 幂等列迁移：兼容 Phase 1 已建数据库无 access_mode 列的情况
		const columns = this.db.prepare("PRAGMA table_info(tunnel_links)").all() as Array<{ name?: string }>;
		if (!columns.some((col) => col.name === "access_mode")) {
			this.db.exec("ALTER TABLE tunnel_links ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'full';");
		}
		this.loadFromDb();
		this.scheduleCleanup(this.now() + ARCHIVE_CLEANUP_INTERVAL_MS);
	}

	/**
	 * 校验或首次绑定托管客户端密钥（TOFU）：
	 * 同一 clientKeyId 首次连接时登记其 secret 的 SHA-256 哈希，后续重连必须恒定时间匹配，防止 clientKeyId 泄露导致设备被抢占。
	 */
	verifyOrRegisterClientSecret(clientKeyId: string, clientSecret: string | undefined): boolean {
		if (!clientSecret || clientSecret.length < 16 || clientSecret.length > 256) return false;
		const incomingHash = hashClientSecret(clientSecret);
		const now = this.now();
		const row = this.db.prepare("SELECT secret_hash FROM tunnel_clients WHERE client_key_id = ?").get(clientKeyId) as
			{ secret_hash?: string } | undefined;
		if (!row?.secret_hash) {
			this.db
				.prepare(
					"INSERT INTO tunnel_clients (client_key_id, secret_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?)",
				)
				.run(clientKeyId, incomingHash, now, now);
			return true;
		}
		const expectedBuf = Buffer.from(row.secret_hash, "hex");
		const actualBuf = Buffer.from(incomingHash, "hex");
		if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
			return false;
		}
		this.db.prepare("UPDATE tunnel_clients SET last_seen_at = ? WHERE client_key_id = ?").run(now, clientKeyId);
		return true;
	}

	/** 清理离线且无活跃链接的权益缓存，防止长期运行内存无界增长。 */
	evictOwnerEntitlementCache(ownerScope: string): void {
		for (const record of this.byId.values()) {
			if (record.ownerScope === ownerScope && record.activeCapabilities.size > 0) return;
		}
		this.ownerEntitlementCache.delete(ownerScope);
	}

	private loadFromDb(): void {
		const rows = this.db.prepare("SELECT * FROM tunnel_links").all() as unknown as SqlRow[];
		for (const row of rows) {
			const record: TunnelLinkRecord = {
				id: row.id,
				tokenHash: row.token_hash,
				deviceId: row.device_id,
				ownerScope: row.owner_scope,
				ttlMode: row.ttl_mode === "fixed_duration" ? "fixed_duration" : "follow_entitlement",
				accessMode: normalizeTunnelAccessMode(row.access_mode),
				fixedExpiresAt: row.fixed_expires_at ?? undefined,
				passcodeHash: row.passcode_hash ?? undefined,
				maxSessions: row.max_sessions,
				status: row.status === "revoked" ? "revoked" : row.status === "paused_expired" ? "paused_expired" : "active",
				createdAt: row.created_at,
				pausedAt: row.paused_at ?? undefined,
				revokedAt: row.revoked_at ?? undefined,
				activeCapabilities: new Set(),
			};
			this.indexRecord(record);
		}
	}

	private indexRecord(record: TunnelLinkRecord): void {
		this.byId.set(record.id, record);
		this.byTokenHash.set(record.tokenHash, record);
		let set = this.byDevice.get(record.deviceId);
		if (!set) {
			set = new Set();
			this.byDevice.set(record.deviceId, set);
		}
		set.add(record.id);
	}

	private insertRecordSql(record: TunnelLinkRecord): void {
		this.db
			.prepare(
				`INSERT INTO tunnel_links (
					id, token_hash, device_id, owner_scope, ttl_mode, access_mode, fixed_expires_at,
					passcode_hash, max_sessions, status, created_at, paused_at, revoked_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				record.id,
				record.tokenHash,
				record.deviceId,
				record.ownerScope,
				record.ttlMode,
				record.accessMode,
				record.fixedExpiresAt ?? null,
				record.passcodeHash ?? null,
				record.maxSessions,
				record.status,
				record.createdAt,
				record.pausedAt ?? null,
				record.revokedAt ?? null,
			);
	}

	private updateRecordSql(record: TunnelLinkRecord): void {
		this.db
			.prepare(
				`UPDATE tunnel_links
				 SET access_mode = ?, fixed_expires_at = ?, passcode_hash = ?, max_sessions = ?,
				     status = ?, paused_at = ?, revoked_at = ?
				 WHERE id = ?`,
			)
			.run(
				record.accessMode,
				record.fixedExpiresAt ?? null,
				record.passcodeHash ?? null,
				record.maxSessions,
				record.status,
				record.pausedAt ?? null,
				record.revokedAt ?? null,
				record.id,
			);
	}

	/** 超过 6 小时的归档清理定时器严格走 armDelay 分片，规避 24.8 天 32-bit 溢出。 */
	private scheduleCleanup(targetAtMs: number): void {
		if (this.closed) return;
		if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
		const delay = armDelay(targetAtMs, this.now());
		this.cleanupTimer = setTimeout(() => {
			if (this.closed) return;
			const current = this.now();
			if (current < targetAtMs) {
				this.scheduleCleanup(targetAtMs);
				return;
			}
			this.purgeArchived(current);
			this.scheduleCleanup(current + ARCHIVE_CLEANUP_INTERVAL_MS);
		}, delay);
		this.cleanupTimer.unref();
	}

	/** 清理超过保留期的已撤销/长期冻结记录（不触碰活跃链接）。 */
	purgeArchived(now = this.now()): number {
		let removed = 0;
		const revokedCutoff = now - REVOKED_RETENTION_MS;
		const pausedCutoff = now - PAUSED_RETENTION_MS;
		const toDelete: TunnelLinkRecord[] = [];
		for (const record of this.byId.values()) {
			if (record.activeCapabilities.size > 0) continue;
			if (record.status === "revoked" && (record.revokedAt ?? record.createdAt) < revokedCutoff) {
				toDelete.push(record);
			} else if (record.status === "paused_expired" && (record.pausedAt ?? record.createdAt) < pausedCutoff) {
				toDelete.push(record);
			}
		}
		if (toDelete.length === 0) return 0;
		const delStmt = this.db.prepare("DELETE FROM tunnel_links WHERE id = ?");
		this.db.exec("BEGIN IMMEDIATE");
		try {
			for (const record of toDelete) {
				delStmt.run(record.id);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			tunnelLog.error("tunnel_archive_purge_failed", { error: error instanceof Error ? error.message : String(error) });
			return 0;
		}
		for (const record of toDelete) {
			this.byId.delete(record.id);
			this.byTokenHash.delete(record.tokenHash);
			const set = this.byDevice.get(record.deviceId);
			set?.delete(record.id);
			if (set && set.size === 0) this.byDevice.delete(record.deviceId);
			removed++;
		}
		return removed;
	}

	/** 更新内存态权益缓存，保证热路径同步 O(1) 断言无需查库。 */
	updateOwnerEntitlementCache(ownerScope: string, decision: TunnelEntitlementDecision): void {
		this.ownerEntitlementCache.set(ownerScope, {
			allowed: decision.allowed,
			expiresAt: decision.expiresAt,
		});
	}

	/** 结合实时权益缓存计算有效展示状态（不依赖后台轮询才感知到期）。 */
	private effectiveStatus(record: TunnelLinkRecord, now = this.now()): TunnelLinkStatus {
		if (record.status === "revoked") return "revoked";
		if (record.ttlMode === "fixed_duration" && record.fixedExpiresAt !== undefined && now >= record.fixedExpiresAt) {
			return "revoked";
		}
		const cached = this.ownerEntitlementCache.get(record.ownerScope);
		if (cached) {
			if (!cached.allowed || (cached.expiresAt !== undefined && now >= cached.expiresAt)) {
				return record.ttlMode === "follow_entitlement" ? "paused_expired" : "revoked";
			}
		}
		return record.status;
	}

	toPublicView(record: TunnelLinkRecord, now = this.now()): TunnelLinkPublicView {
		const routes: Record<TunnelRouteKind, number> = { hub: 0, lan: 0, p2p: 0, turn: 0 };
		for (const cap of record.activeCapabilities) {
			const kind = this.capRoutes.get(cap)?.route ?? "hub";
			routes[kind] += 1;
		}
		return {
			id: record.id,
			deviceId: record.deviceId,
			ttlMode: record.ttlMode,
			accessMode: record.accessMode,
			status: this.effectiveStatus(record, now),
			hasPasscode: Boolean(record.passcodeHash),
			maxSessions: record.maxSessions,
			...(record.fixedExpiresAt !== undefined ? { fixedExpiresAt: record.fixedExpiresAt } : {}),
			createdAt: record.createdAt,
			...(record.pausedAt !== undefined ? { pausedAt: record.pausedAt } : {}),
			...(record.revokedAt !== undefined ? { revokedAt: record.revokedAt } : {}),
			activeSessions: record.activeCapabilities.size,
			routes,
		};
	}

	/** 热路径 O(1) 同步断言：判断指定 capability 是否仍合法且归属链接/权益未失效。 */
	isCapabilityActiveSync(capabilityToken: string, now = this.now()): boolean {
		const linkId = this.capToLink.get(capabilityToken);
		if (!linkId) return false;
		const record = this.byId.get(linkId);
		if (!record || !record.activeCapabilities.has(capabilityToken)) return false;
		return this.effectiveStatus(record, now) === "active";
	}

	/** 创建新链接或恢复既有固定专属链接。 */
	async createLink(input: CreateTunnelLinkInput): Promise<CreateTunnelLinkResult | TunnelLinkErrorResult> {
		const now = this.now();
		const ttlMode: TunnelLinkTtlMode = input.ttlMode === "fixed_duration" ? "fixed_duration" : "follow_entitlement";
		const requestedTtlMs =
			ttlMode === "fixed_duration"
				? Number.isFinite(input.ttlMs) && Number(input.ttlMs) > 0
					? Number(input.ttlMs)
					: DEFAULT_FIXED_TTL_MS
				: 0;
		let normalizedPasscode: string | undefined;
		let generatedPasscode: string | undefined;
		const passcodeMode = input.passcodeMode;
		if (passcodeMode === "random") {
			generatedPasscode = generateRandomPasscode();
			normalizedPasscode = generatedPasscode;
		} else if (passcodeMode === "none") {
			normalizedPasscode = undefined;
		} else {
			try {
				normalizedPasscode = normalizePasscode(input.passcode);
			} catch {
				return { ok: false, error: "invalid_input", message: "访问口令格式不合法" };
			}
			if (passcodeMode === "custom" && !normalizedPasscode) {
				return { ok: false, error: "invalid_input", message: "自定义口令不能为空" };
			}
		}

		const decision = await this.gate.checkCreateLink({
			ownerScope: input.ownerScope,
			deviceId: input.deviceId,
			requestedTtlMs,
		});
		this.updateOwnerEntitlementCache(input.ownerScope, decision);
		if (!decision.allowed) {
			return {
				ok: false,
				error: decision.reason,
				message: "当前权益不允许创建远程访问链接",
				expiresAt: decision.expiresAt,
			};
		}

		const maxSessions = clampSessions(input.maxSessions, decision.limits.maxSessionsPerLink);
		const existingIds = this.byDevice.get(input.deviceId) ?? new Set<string>();

		// 固定专属链接：默认优先恢复已存在且未撤销的固定链，保持原 URL 可续费复活
		if (ttlMode === "follow_entitlement" && input.reuseFixed !== false) {
			for (const id of existingIds) {
				const existing = this.byId.get(id);
				if (!existing || existing.ownerScope !== input.ownerScope) continue;
				if (existing.ttlMode !== "follow_entitlement" || existing.status === "revoked") continue;
				let nextPasscodeHash = existing.passcodeHash;
				let returnedPasscode: string | undefined;
				if (passcodeMode === "none") {
					nextPasscodeHash = undefined;
				} else if (passcodeMode === "custom" || (passcodeMode === undefined && input.passcode !== undefined)) {
					nextPasscodeHash = normalizedPasscode ? await hashPassword(normalizedPasscode) : undefined;
				} else if (passcodeMode === "random" && !existing.passcodeHash) {
					// 历史无口令固定链按 random 模式恢复时补齐 6 位随机访问码
					returnedPasscode = generatedPasscode ?? generateRandomPasscode();
					nextPasscodeHash = await hashPassword(returnedPasscode);
				}
				const prevAccessMode = existing.accessMode;
				if (input.accessMode !== undefined) {
					existing.accessMode = normalizeTunnelAccessMode(input.accessMode);
				}
				existing.passcodeHash = nextPasscodeHash;
				// 复用固定链时，未显式传入 maxSessions 保留既有并发上限，仅按当前权益上限夹紧
				existing.maxSessions =
					input.maxSessions !== undefined
						? maxSessions
						: clampSessions(existing.maxSessions, decision.limits.maxSessionsPerLink);
				existing.status = "active";
				existing.pausedAt = undefined;
				this.updateRecordSql(existing);
				// 固定链权限档位变更（尤其是 full → readonly 收紧）时，立即吊销既有活跃能力，防止旧权限会话残留
				if (prevAccessMode !== existing.accessMode) {
					this.clearCapabilitiesForRecord(existing, "access_mode_changed");
				}
				tunnelLog.info("tunnel_link_resumed", {
					linkId: existing.id,
					deviceId: existing.deviceId,
					accessMode: existing.accessMode,
				});
				return {
					ok: true,
					link: this.toPublicView(existing, now),
					...(returnedPasscode ? { passcode: returnedPasscode } : {}),
					reused: true,
					entitlement: decision,
				};
			}
		}

		// 检查活跃链接数量配额
		let activeCount = 0;
		for (const id of existingIds) {
			const item = this.byId.get(id);
			if (item && this.effectiveStatus(item, now) === "active") activeCount++;
		}
		if (activeCount >= decision.limits.maxActiveLinks) {
			return {
				ok: false,
				error: "quota_exceeded",
				message: `已达最大活跃链接数上限（${decision.limits.maxActiveLinks}）`,
			};
		}

		const token = generateLinkToken();
		const passcodeHash = normalizedPasscode ? await hashPassword(normalizedPasscode) : undefined;
		const accessMode = normalizeTunnelAccessMode(input.accessMode);
		const effectiveTtlMs =
			ttlMode === "fixed_duration"
				? Math.max(60_000, Math.min(requestedTtlMs, decision.limits.maxLinkTtlMs))
				: undefined;
		const record: TunnelLinkRecord = {
			id: randomUUID(),
			tokenHash: hashTunnelToken(token),
			deviceId: input.deviceId,
			ownerScope: input.ownerScope,
			ttlMode,
			accessMode,
			fixedExpiresAt: effectiveTtlMs !== undefined ? now + effectiveTtlMs : undefined,
			passcodeHash,
			maxSessions,
			status: "active",
			createdAt: now,
			activeCapabilities: new Set(),
		};
		this.insertRecordSql(record);
		this.indexRecord(record);
		tunnelLog.info("tunnel_link_created", {
			linkId: record.id,
			deviceId: record.deviceId,
			ttlMode: record.ttlMode,
			hasPasscode: Boolean(passcodeHash),
		});
		return {
			ok: true,
			link: this.toPublicView(record, now),
			token,
			...(generatedPasscode ? { passcode: generatedPasscode } : {}),
			reused: false,
			entitlement: decision,
		};
	}

	/**
	 * 重新生成链接：单事务永久作废旧链并签发全新 256-bit 链接，级联断开旧链全部公网与 P2P 会话。
	 */
	async rotateLink(input: {
		ownerScope: string;
		deviceId: string;
		linkId: string;
		accessMode?: TunnelAccessMode;
		passcodeMode?: TunnelPasscodeMode;
		passcode?: string | null;
		maxSessions?: number;
		ttlMs?: number;
	}): Promise<CreateTunnelLinkResult | TunnelLinkErrorResult> {
		const now = this.now();
		const oldRecord = this.byId.get(input.linkId);
		if (!oldRecord || oldRecord.ownerScope !== input.ownerScope || oldRecord.deviceId !== input.deviceId) {
			return { ok: false, error: "not_found", message: "指定的链接不存在" };
		}
		if (oldRecord.status === "revoked") {
			return { ok: false, error: "already_revoked", message: "该链接已永久失效，请重新创建" };
		}

		const remainingFixedMs =
			oldRecord.ttlMode === "fixed_duration"
				? input.ttlMs && Number.isFinite(input.ttlMs) && input.ttlMs > 0
					? input.ttlMs
					: Math.max(60_000, (oldRecord.fixedExpiresAt ?? now + DEFAULT_FIXED_TTL_MS) - now)
				: 0;
		const decision = await this.gate.checkCreateLink({
			ownerScope: input.ownerScope,
			deviceId: input.deviceId,
			requestedTtlMs: remainingFixedMs,
		});
		this.updateOwnerEntitlementCache(input.ownerScope, decision);
		if (!decision.allowed) {
			return {
				ok: false,
				error: decision.reason,
				message: "当前权益不允许重新生成链接",
				expiresAt: decision.expiresAt,
			};
		}

		let nextPasscodeHash = oldRecord.passcodeHash;
		let generatedPasscode: string | undefined;
		if (input.passcodeMode === "random") {
			generatedPasscode = generateRandomPasscode();
			nextPasscodeHash = await hashPassword(generatedPasscode);
		} else if (input.passcodeMode === "none" || input.passcode === null || input.passcode === "") {
			nextPasscodeHash = undefined;
		} else if (typeof input.passcode === "string") {
			try {
				const normalized = normalizePasscode(input.passcode);
				nextPasscodeHash = normalized ? await hashPassword(normalized) : undefined;
			} catch {
				return { ok: false, error: "invalid_input", message: "访问口令格式不合法" };
			}
		} else if (input.passcodeMode === "custom") {
			return { ok: false, error: "invalid_input", message: "自定义口令不能为空" };
		}

		const newToken = generateLinkToken();
		const newRecord: TunnelLinkRecord = {
			id: randomUUID(),
			tokenHash: hashTunnelToken(newToken),
			deviceId: oldRecord.deviceId,
			ownerScope: oldRecord.ownerScope,
			ttlMode: oldRecord.ttlMode,
			accessMode: input.accessMode ? normalizeTunnelAccessMode(input.accessMode) : oldRecord.accessMode,
			fixedExpiresAt:
				oldRecord.ttlMode === "fixed_duration"
					? now + Math.min(remainingFixedMs, decision.limits.maxLinkTtlMs)
					: undefined,
			passcodeHash: nextPasscodeHash,
			maxSessions: clampSessions(input.maxSessions ?? oldRecord.maxSessions, decision.limits.maxSessionsPerLink),
			status: "active",
			createdAt: now,
			activeCapabilities: new Set(),
		};

		const oldCaps = Array.from(oldRecord.activeCapabilities);
		// 单事务保证旧链永久作废与新链创建原子提交
		this.db.exec("BEGIN IMMEDIATE");
		try {
			oldRecord.status = "revoked";
			oldRecord.revokedAt = now;
			this.updateRecordSql(oldRecord);
			this.insertRecordSql(newRecord);
			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			oldRecord.status = "active";
			oldRecord.revokedAt = undefined;
			throw error;
		}

		this.indexRecord(newRecord);
		this.clearCapabilitiesForRecord(oldRecord, "rotated");
		tunnelLog.info("tunnel_link_rotated", {
			oldLinkId: oldRecord.id,
			newLinkId: newRecord.id,
			deviceId: newRecord.deviceId,
			revokedCapabilities: oldCaps.length,
		});
		return {
			ok: true,
			link: this.toPublicView(newRecord, now),
			token: newToken,
			...(generatedPasscode ? { passcode: generatedPasscode } : {}),
			reused: false,
			entitlement: decision,
		};
	}

	/** 永久撤销单条临时链接并级联关闭其全部活跃 capability（固定专属链接不可撤销，仅支持轮换或暂停）。 */
	revokeLink(
		ownerScope: string,
		deviceId: string,
		linkId: string,
	): {
		ok: boolean;
		error?: "not_found" | "fixed_link_cannot_revoke";
		message?: string;
		revokedCapabilities: string[];
	} {
		const record = this.byId.get(linkId);
		if (!record || record.ownerScope !== ownerScope || record.deviceId !== deviceId) {
			return { ok: false, error: "not_found", message: "指定的链接不存在", revokedCapabilities: [] };
		}
		if (record.ttlMode === "follow_entitlement") {
			return {
				ok: false,
				error: "fixed_link_cannot_revoke",
				message: "固定链接不可撤销，请使用重新生成或关闭远程访问",
				revokedCapabilities: [],
			};
		}
		if (record.status !== "revoked") {
			record.status = "revoked";
			record.revokedAt = this.now();
			this.updateRecordSql(record);
		}
		const caps = this.clearCapabilitiesForRecord(record, "revoked");
		tunnelLog.info("tunnel_link_revoked", { linkId, deviceId, revokedCapabilities: caps.length });
		return { ok: true, revokedCapabilities: caps };
	}

	/**
	 * 停止共享（不删除固定专属链接记录，下次开启可恢复原 URL；但立刻关闭全部活跃中转与 P2P 会话）。
	 */
	pauseAllForDevice(
		ownerScope: string,
		deviceId: string,
		reason: "owner_stop" | "entitlement_expired",
	): {
		pausedLinkIds: string[];
		revokedCapabilities: string[];
	} {
		const ids = this.byDevice.get(deviceId);
		if (!ids) return { pausedLinkIds: [], revokedCapabilities: [] };
		const now = this.now();
		const pausedLinkIds: string[] = [];
		const revokedCapabilities: string[] = [];
		for (const id of ids) {
			const record = this.byId.get(id);
			if (!record || record.ownerScope !== ownerScope || record.status === "revoked") continue;
			if (record.ttlMode === "follow_entitlement") {
				record.status = "paused_expired";
				record.pausedAt ??= now;
				this.updateRecordSql(record);
				pausedLinkIds.push(record.id);
			} else if (reason === "owner_stop") {
				// 临时链接在主动停止共享时直接作废
				record.status = "revoked";
				record.revokedAt = now;
				this.updateRecordSql(record);
				pausedLinkIds.push(record.id);
			}
			revokedCapabilities.push(...this.clearCapabilitiesForRecord(record, reason));
		}
		return { pausedLinkIds, revokedCapabilities };
	}

	/** 列出设备下未永久作废的链接（含 active 与 paused_expired，供本机 UI 展示）。 */
	listDeviceLinks(ownerScope: string, deviceId: string): TunnelLinkPublicView[] {
		const ids = this.byDevice.get(deviceId);
		if (!ids) return [];
		const now = this.now();
		const result: TunnelLinkPublicView[] = [];
		for (const id of ids) {
			const record = this.byId.get(id);
			if (!record || record.ownerScope !== ownerScope) continue;
			if (record.status === "revoked") continue;
			const eff = this.effectiveStatus(record, now);
			if (eff === "revoked" && record.ttlMode === "fixed_duration") continue;
			result.push(this.toPublicView(record, now));
		}
		// 固定链接始终排在临时链接前面，同类按创建时间降序
		result.sort((a, b) => {
			const aFixed = a.ttlMode === "follow_entitlement" ? 0 : 1;
			const bFixed = b.ttlMode === "follow_entitlement" ? 0 : 1;
			if (aFixed !== bFixed) return aFixed - bFixed;
			return b.createdAt - a.createdAt;
		});
		return result;
	}

	/** GET /t/<token> 无状态探测：绝不签发 capability，仅返回落地页所需状态，防聊天爬虫误耗。 */
	async inspectToken(linkToken: string, isDeviceOnline: (deviceId: string) => boolean): Promise<TunnelInspectResult> {
		if (!linkToken || linkToken.length > 256) return { state: "not_found" };
		const record = this.byTokenHash.get(hashTunnelToken(linkToken));
		if (!record) return { state: "not_found" };
		const now = this.now();
		if (record.status === "revoked") return { state: "revoked" };
		if (record.ttlMode === "fixed_duration" && record.fixedExpiresAt !== undefined && now >= record.fixedExpiresAt) {
			return { state: "revoked" };
		}

		// 实时派生权益状态，即使机器离线或未到巡检周期也能即时冻结
		const decision = await this.gate.checkRuntime({
			ownerScope: record.ownerScope,
			deviceId: record.deviceId,
			tunnelLinkId: record.id,
		});
		this.updateOwnerEntitlementCache(record.ownerScope, decision);
		if (!decision.allowed || (decision.expiresAt !== undefined && now >= decision.expiresAt)) {
			return {
				state: record.ttlMode === "follow_entitlement" ? "paused_expired" : "revoked",
				expiresAt: decision.expiresAt,
			};
		}

		if (record.status === "paused_expired") {
			return { state: "paused_by_owner" };
		}
		if (!isDeviceOnline(record.deviceId)) {
			return { state: "offline" };
		}
		return {
			state: "ready",
			linkId: record.id,
			deviceId: record.deviceId,
			accessMode: record.accessMode,
			requiresPasscode: Boolean(record.passcodeHash),
			expiresAt: record.fixedExpiresAt ?? decision.expiresAt,
		};
	}

	/** POST /t/<token> 正式兑换校验：口令限速 + 实时权益校验 + 并发配额校验。 */
	async verifyRedeem(input: {
		linkToken: string;
		passcode?: string;
		remoteIp: string;
		isDeviceOnline: (deviceId: string) => boolean;
	}): Promise<TunnelRedeemResult> {
		if (!input.linkToken || input.linkToken.length > 256) {
			return { ok: false, status: 404, reason: "not_found", message: "链接无效或已失效" };
		}
		const record = this.byTokenHash.get(hashTunnelToken(input.linkToken));
		if (!record) {
			return { ok: false, status: 404, reason: "not_found", message: "链接无效或已失效" };
		}
		const now = this.now();
		if (record.status === "revoked") {
			return { ok: false, status: 410, reason: "revoked", message: "链接已失效，请向设备端获取新链接" };
		}
		if (record.ttlMode === "fixed_duration" && record.fixedExpiresAt !== undefined && now >= record.fixedExpiresAt) {
			return { ok: false, status: 410, reason: "revoked", message: "临时链接已过期" };
		}

		const decision = await this.gate.checkRuntime({
			ownerScope: record.ownerScope,
			deviceId: record.deviceId,
			tunnelLinkId: record.id,
		});
		this.updateOwnerEntitlementCache(record.ownerScope, decision);
		if (!decision.allowed || (decision.expiresAt !== undefined && now >= decision.expiresAt)) {
			if (record.ttlMode === "follow_entitlement") {
				return {
					ok: false,
					status: 403,
					reason: "paused_expired",
					message: "远程访问权益已到期，续费激活后本链接将自动恢复",
				};
			}
			return { ok: false, status: 410, reason: "revoked", message: "链接已失效" };
		}

		if (record.status === "paused_expired") {
			return { ok: false, status: 403, reason: "paused_by_owner", message: "设备端已暂停远程访问共享" };
		}

		if (!input.isDeviceOnline(record.deviceId)) {
			return { ok: false, status: 503, reason: "offline", message: "目标设备当前不在线" };
		}

		if (record.passcodeHash) {
			const rateKey = `${input.remoteIp || "unknown"}:${record.id}`;
			const waitMs = this.passcodeLimiter.check(rateKey, now);
			if (waitMs > 0) {
				tunnelLog.warn("tunnel_passcode_rate_limited", { linkId: record.id, retryAfterMs: waitMs });
				return {
					ok: false,
					status: 429,
					reason: "rate_limited",
					message: `口令错误次数过多，请 ${Math.ceil(waitMs / 1000)} 秒后重试`,
					accessMode: record.accessMode,
					retryAfterMs: waitMs,
				};
			}
			const candidate = typeof input.passcode === "string" ? input.passcode.trim() : "";
			if (!candidate) {
				return {
					ok: false,
					status: 401,
					reason: "passcode_required",
					message: "请输入访问口令",
					accessMode: record.accessMode,
				};
			}
			if (
				this.inFlightPasscodeKeys.has(rateKey) ||
				this.inFlightPasscodeKeys.size >= TunnelLinkManager.MAX_GLOBAL_INFLIGHT_PASSCODE_CHECKS
			) {
				tunnelLog.warn("tunnel_passcode_concurrent_limited", { linkId: record.id });
				return {
					ok: false,
					status: 429,
					reason: "rate_limited",
					message: "口令校验过于频繁，请稍后重试",
					accessMode: record.accessMode,
					retryAfterMs: 1000,
				};
			}
			this.inFlightPasscodeKeys.add(rateKey);
			let matched = false;
			try {
				matched = await verifyPassword(candidate, record.passcodeHash);
			} finally {
				this.inFlightPasscodeKeys.delete(rateKey);
			}
			if (!matched) {
				const fail = this.passcodeLimiter.recordFailure(rateKey, this.now());
				tunnelLog.warn("tunnel_passcode_failed", { linkId: record.id, blocked: fail.blocked });
				if (fail.blocked) {
					return {
						ok: false,
						status: 429,
						reason: "rate_limited",
						message: `口令错误次数过多，请 ${Math.ceil(fail.retryAfterMs / 1000)} 秒后重试`,
						accessMode: record.accessMode,
						retryAfterMs: fail.retryAfterMs,
					};
				}
				return {
					ok: false,
					status: 401,
					reason: "passcode_invalid",
					message: "访问口令不正确，请重试",
					accessMode: record.accessMode,
				};
			}
			this.passcodeLimiter.clear(rateKey);
		}

		// 同步临界区复核状态与并发上限，并原子占位 capabilityToken，杜绝并发 POST /t/<token> TOCTOU 突破 maxSessions
		const afterNow = this.now();
		if (record.status !== "active" || !input.isDeviceOnline(record.deviceId)) {
			return { ok: false, status: 503, reason: "offline", message: "目标设备当前不在线或链接已暂停" };
		}
		const effectiveMaxSessions = Math.min(record.maxSessions, decision.limits.maxSessionsPerLink);
		if (record.activeCapabilities.size >= effectiveMaxSessions) {
			return {
				ok: false,
				status: 429,
				reason: "session_limit",
				message: "当前访问人数已达上限，请稍后再试",
			};
		}

		// 计算 capability 有效期：min(8h, 临时链接截止时间, 权益截止时间)
		let capabilityExpiresAt = afterNow + MAX_CAPABILITY_TTL_MS;
		if (record.fixedExpiresAt !== undefined) {
			capabilityExpiresAt = Math.min(capabilityExpiresAt, record.fixedExpiresAt);
		}
		if (decision.expiresAt !== undefined) {
			capabilityExpiresAt = Math.min(capabilityExpiresAt, decision.expiresAt);
		}
		if (capabilityExpiresAt <= afterNow) {
			return { ok: false, status: 410, reason: "revoked", message: "链接已过期" };
		}

		// 计算下发给本机 P2P 的相对寿命上限（严格夹紧，不抬高超出剩余截止时间）
		let hardDeadline: number | undefined;
		if (record.fixedExpiresAt !== undefined) hardDeadline = record.fixedExpiresAt;
		if (decision.expiresAt !== undefined) {
			hardDeadline = hardDeadline !== undefined ? Math.min(hardDeadline, decision.expiresAt) : decision.expiresAt;
		}
		const maxP2PLifetimeMs = hardDeadline !== undefined ? Math.max(1, hardDeadline - afterNow) : undefined;
		const capabilityToken = randomBytes(32).toString("hex");
		record.activeCapabilities.add(capabilityToken);
		this.capToLink.set(capabilityToken, record.id);
		this.capRoutes.set(capabilityToken, { route: "hub", updatedAt: afterNow });
		this.onRoutesChanged?.(record.deviceId, record.id);

		return {
			ok: true,
			linkId: record.id,
			deviceId: record.deviceId,
			ownerScope: record.ownerScope,
			ttlMode: record.ttlMode,
			accessMode: record.accessMode,
			capabilityToken,
			capabilityExpiresAt,
			maxP2PLifetimeMs,
			entitlement: decision,
		};
	}

	/** 绑定已签发的 capability 到对应链接，便于按链接追踪与 O(k) 级联吊销。 */
	registerCapability(linkId: string, capabilityToken: string): boolean {
		const record = this.byId.get(linkId);
		if (!record) return false;
		record.activeCapabilities.add(capabilityToken);
		this.capToLink.set(capabilityToken, linkId);
		this.capRoutes.set(capabilityToken, { route: "hub", updatedAt: this.now() });
		this.onRoutesChanged?.(record.deviceId, record.id);
		return true;
	}

	/** capability 过期或断开时释放计数。 */
	unregisterCapability(capabilityToken: string): void {
		const linkId = this.capToLink.get(capabilityToken);
		if (!linkId) return;
		this.capToLink.delete(capabilityToken);
		this.capRoutes.delete(capabilityToken);
		const record = this.byId.get(linkId);
		if (record) {
			record.activeCapabilities.delete(capabilityToken);
			this.onRoutesChanged?.(record.deviceId, record.id);
		}
	}

	/** 更新单个 capability 的实时传输线路（仅接受 hub/lan/p2p/turn）。 */
	updateCapabilityRoute(
		capabilityToken: string,
		route: TunnelRouteKind,
	): { ok: boolean; deviceId?: string; linkId?: string } {
		if (!TUNNEL_ROUTE_KINDS.has(route)) return { ok: false };
		const linkId = this.capToLink.get(capabilityToken);
		if (!linkId) return { ok: false };
		const record = this.byId.get(linkId);
		if (!record) return { ok: false };
		this.capRoutes.set(capabilityToken, { route, updatedAt: this.now() });
		this.onRoutesChanged?.(record.deviceId, record.id);
		return { ok: true, deviceId: record.deviceId, linkId };
	}

	/** 计算当前链接的 P2P 剩余寿命（ms，无固定/权益期限时返回 undefined）。 */
	async checkRuntimeForCapability(capabilityToken: string): Promise<{
		allowed: boolean;
		linkId?: string;
		deviceId?: string;
		maxP2PLifetimeMs?: number;
		reason?: TunnelEntitlementReason | "revoked";
	}> {
		const linkId = this.capToLink.get(capabilityToken);
		if (!linkId) return { allowed: false, reason: "revoked" };
		const record = this.byId.get(linkId);
		if (!record || record.status !== "active") return { allowed: false, reason: "revoked" };
		const now = this.now();
		if (record.ttlMode === "fixed_duration" && record.fixedExpiresAt !== undefined && now >= record.fixedExpiresAt) {
			return { allowed: false, reason: "revoked" };
		}
		const decision = await this.gate.checkRuntime({
			ownerScope: record.ownerScope,
			deviceId: record.deviceId,
			tunnelLinkId: record.id,
		});
		this.updateOwnerEntitlementCache(record.ownerScope, decision);
		if (!decision.allowed || (decision.expiresAt !== undefined && now >= decision.expiresAt)) {
			this.clearCapabilitiesForRecord(record, "entitlement_expired");
			return { allowed: false, reason: decision.reason };
		}
		let deadline: number | undefined;
		if (record.fixedExpiresAt !== undefined) deadline = record.fixedExpiresAt;
		if (decision.expiresAt !== undefined) {
			deadline = deadline !== undefined ? Math.min(deadline, decision.expiresAt) : decision.expiresAt;
		}
		const maxP2PLifetimeMs = deadline !== undefined ? Math.max(1, deadline - now) : undefined;
		return { allowed: true, linkId: record.id, deviceId: record.deviceId, maxP2PLifetimeMs };
	}

	/**
	 * 供中继周期巡检调用：扫描所有在线托管设备及活跃链接的权益，
	 * 发现到期立即冻结链接、级联清场并返回到期设备列表（不依赖 activeCapabilities 非空，避免心跳先清 cap 导致漏踢设备 WS）。
	 */
	async sweepActiveEntitlements(
		onlineDevices: Array<{ deviceId: string; ownerScope: string }> = [],
	): Promise<Array<{ deviceId: string; ownerScope: string; reason: TunnelEntitlementReason }>> {
		const now = this.now();
		const checkedDevices = new Set<string>();
		const expiredDevices: Array<{ deviceId: string; ownerScope: string; reason: TunnelEntitlementReason }> = [];
		const candidates: Array<{ deviceId: string; ownerScope: string; linkId: string }> = [];

		for (const record of this.byId.values()) {
			if (record.status === "revoked") continue;
			if (record.ttlMode === "fixed_duration" && record.fixedExpiresAt !== undefined && now >= record.fixedExpiresAt) {
				record.status = "revoked";
				record.revokedAt = now;
				this.updateRecordSql(record);
				this.clearCapabilitiesForRecord(record, "fixed_expired");
				continue;
			}
			if (record.activeCapabilities.size > 0 || record.status === "active") {
				candidates.push({ deviceId: record.deviceId, ownerScope: record.ownerScope, linkId: record.id });
			}
		}
		for (const dev of onlineDevices) {
			candidates.push({ deviceId: dev.deviceId, ownerScope: dev.ownerScope, linkId: "" });
		}

		for (const item of candidates) {
			const dedupKey = `${item.ownerScope}:${item.deviceId}`;
			if (checkedDevices.has(dedupKey)) continue;
			checkedDevices.add(dedupKey);
			const decision = await this.gate.checkRuntime({
				ownerScope: item.ownerScope,
				deviceId: item.deviceId,
				tunnelLinkId: item.linkId,
			});
			this.updateOwnerEntitlementCache(item.ownerScope, decision);
			if (!decision.allowed || (decision.expiresAt !== undefined && now >= decision.expiresAt)) {
				this.pauseAllForDevice(item.ownerScope, item.deviceId, "entitlement_expired");
				expiredDevices.push({ deviceId: item.deviceId, ownerScope: item.ownerScope, reason: decision.reason });
			}
		}
		return expiredDevices;
	}

	getLinkById(linkId: string): TunnelLinkRecord | undefined {
		return this.byId.get(linkId);
	}

	private clearCapabilitiesForRecord(record: TunnelLinkRecord, reason: string): string[] {
		const caps = Array.from(record.activeCapabilities);
		if (caps.length === 0) return [];
		record.activeCapabilities.clear();
		for (const cap of caps) {
			this.capToLink.delete(cap);
			this.capRoutes.delete(cap);
		}
		this.onRevokeCapabilities?.(record.id, record.deviceId, caps, reason);
		this.onRoutesChanged?.(record.deviceId, record.id);
		return caps;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
		this.db.close();
	}
}
