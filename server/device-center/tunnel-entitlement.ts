import { createHash } from "node:crypto";

/** 默认官方托管中继地址；客户端可通过 PI_WEB_TUNNEL_RELAY_URL 或本地配置 relayUrl 单项覆盖。 */
export const DEFAULT_TUNNEL_RELAY_URL = "https://link.lence.top";

/** 托管隧道 clientKeyId 格式约束（高熵随机标识，避免注入与过长 key）。 */
export const MANAGED_CLIENT_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * 托管隧道权益拒绝原因（含未来商业化激活码扩展预留枚举）。
 */
export type TunnelEntitlementReason =
	"ok" | "activation_required" | "license_expired" | "license_revoked" | "device_limit_exceeded" | "quota_exceeded";

/** 单隧道运行配额限制。 */
export interface TunnelEntitlementLimits {
	/** 允许创建的单条临时链接最大有效期（ms） */
	maxLinkTtlMs: number;
	/** 单条链接允许的最大并发访客数 */
	maxSessionsPerLink: number;
	/** 单设备允许同时存活的链接数 */
	maxActiveLinks: number;
	/** 公网中继单隧道带宽上限（bytes/sec，undefined 表示不限） */
	relayRateBytesPerSec?: number;
	/** 是否允许下发自建 TURN 中继凭据 */
	allowTurn: boolean;
}

/** 权益门禁单次裁决结果。 */
export interface TunnelEntitlementDecision {
	allowed: boolean;
	reason: TunnelEntitlementReason;
	/** 权益权威到期时间戳（ms）；免费/白名单/内部永久码为 undefined */
	expiresAt?: number;
	/** 面向本机 UI 展示的权益方案标识 */
	plan?: "free" | "whitelist" | "monthly" | "custom";
	limits: TunnelEntitlementLimits;
}

/** 面向前端展示的权益状态摘要（与 /api/remote-access/status 契约一致）。 */
export interface TunnelEntitlementSummary {
	mode: "free" | "licensed";
	status: "active" | "unactivated" | "expired" | "revoked";
	expiresAt?: number;
	maskedCode?: string;
	limits?: TunnelEntitlementLimits;
}

/**
 * 隧道权益门禁单源接口。
 * Phase 1 默认注入 AllowAllEntitlementGate；
 * 未来商业化激活码落地时仅需替换为 LicenseEntitlementGate，传输层与 UI 协议零重构。
 */
export interface TunnelEntitlementGate {
	/** 1. 本机连接托管中继握手时校验 */
	checkConnect(input: {
		clientKeyId: string;
		licenseToken?: string;
		remoteAddress?: string;
	}): Promise<TunnelEntitlementDecision>;

	/** 2. 本机申请生成新链接时校验（决定是否放行及封顶配额） */
	checkCreateLink(input: {
		ownerScope: string;
		deviceId: string;
		requestedTtlMs: number;
	}): Promise<TunnelEntitlementDecision>;

	/** 3. 访客兑换链接、发起 P2P 信令、运行期周期巡检时实时复核 */
	checkRuntime(input: {
		ownerScope: string;
		deviceId: string;
		tunnelLinkId: string;
	}): Promise<TunnelEntitlementDecision>;
}

/** 默认免费配额：单临时链接最长 7 天、单链最多 16 并发、单设备最多 8 条活跃链接。 */
export const DEFAULT_TUNNEL_LIMITS: TunnelEntitlementLimits = {
	maxLinkTtlMs: 7 * 24 * 60 * 60_000,
	maxSessionsPerLink: 16,
	maxActiveLinks: 8,
	allowTurn: true,
};

/** 校验 clientKeyId 是否满足合法格式。 */
export function isValidManagedClientKey(value: unknown): value is string {
	return typeof value === "string" && MANAGED_CLIENT_KEY_PATTERN.test(value);
}

/**
 * 由 clientKeyId 确定性派生合法路由 deviceId（t-<24位十六进制>）。
 * 长度固定 26，严格满足 path-portal / connector / relay 的 /^[a-z0-9][a-z0-9-]{0,62}$/ 约束。
 */
export function deriveManagedDeviceId(clientKeyId: string): string {
	if (!isValidManagedClientKey(clientKeyId)) {
		throw new Error("Invalid managed clientKeyId");
	}
	const digest = createHash("sha256").update(clientKeyId).digest("hex").slice(0, 24);
	return `t-${digest}`;
}

/** 由 clientKeyId 生成托管隧道内部归属主体（绝不拼入 URL 路径）。 */
export function managedOwnerScope(clientKeyId: string): string {
	if (!isValidManagedClientKey(clientKeyId)) {
		throw new Error("Invalid managed clientKeyId");
	}
	return `managed:${clientKeyId}`;
}

/** 将门禁裁决转换为面向本机状态接口的权益摘要。 */
export function decisionToEntitlementSummary(
	decision: TunnelEntitlementDecision,
	maskedCode?: string,
): TunnelEntitlementSummary {
	const mode: "free" | "licensed" = decision.plan === "monthly" || decision.plan === "custom" ? "licensed" : "free";
	let status: TunnelEntitlementSummary["status"] = "active";
	if (!decision.allowed) {
		if (decision.reason === "license_expired") status = "expired";
		else if (decision.reason === "license_revoked") status = "revoked";
		else status = "unactivated";
	}
	return {
		mode,
		status,
		...(decision.expiresAt !== undefined ? { expiresAt: decision.expiresAt } : {}),
		...(maskedCode ? { maskedCode } : {}),
		limits: { ...decision.limits },
	};
}

/** Phase 1 默认空实现：允许全部连接与链接创建，供免费公网中继或私有部署直接使用。 */
export class AllowAllEntitlementGate implements TunnelEntitlementGate {
	private readonly limits: TunnelEntitlementLimits;

	constructor(limits?: Partial<TunnelEntitlementLimits>) {
		this.limits = { ...DEFAULT_TUNNEL_LIMITS, ...limits };
	}

	private ok(): TunnelEntitlementDecision {
		return {
			allowed: true,
			reason: "ok",
			plan: "free",
			limits: { ...this.limits },
		};
	}

	async checkConnect(): Promise<TunnelEntitlementDecision> {
		return this.ok();
	}

	async checkCreateLink(): Promise<TunnelEntitlementDecision> {
		return this.ok();
	}

	async checkRuntime(): Promise<TunnelEntitlementDecision> {
		return this.ok();
	}
}
