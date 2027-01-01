/**
 * 远程访问（一键内网穿透）前端 API 与状态派生单源。
 *
 * 所有请求必须走 `requestJson`（统一 URL 拼接、口令与失败回执），禁止裸 fetch。
 * 类型字段与后端 `/api/remote-access/*` 契约保持一致，不要擅自改名。
 */
import { ApiError, requestJson } from "./api-client";

export type TunnelRouteKind = "unknown" | "relay" | "lan" | "p2p" | "turn";
export type TunnelConnectionState = "disabled" | "connecting" | "connected" | "reconnecting" | "error";

export type TunnelPasscodeMode = "random" | "custom" | "none";
/** 访客链接权限档位：full 为完整控制，readonly 为只读旁观（中继与 P2P 网关双层强制校验）。 */
export type TunnelAccessMode = "full" | "readonly";

export interface RemoteAccessTunnelLinkView {
	id: string;
	mode: "fixed" | "temporary";
	accessMode?: TunnelAccessMode;
	url?: string;
	passcode?: string;
	hasPasscode: boolean;
	maxConcurrent: number;
	activeSessions: number;
	createdAt: number;
	expiresAt?: number;
	status: "active" | "paused_expired" | "revoked" | "expired";
	statusReason?: string;
}

export interface RemoteAccessEntitlementSummary {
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
	entitlement?: RemoteAccessEntitlementSummary;
	relayUrlFromEnv?: boolean;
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

export interface EnableRemoteAccessOptions {
	mode?: "fixed" | "temporary";
	accessMode?: TunnelAccessMode;
	ttlMs?: number;
	passcodeMode?: TunnelPasscodeMode;
	passcode?: string;
	maxConcurrent?: number;
	relayUrl?: string;
}

const REMOTE_ACCESS_BASE = "/api/remote-access";

/** 查询远程访问当前状态（连接态、线路、链接列表与权益摘要）。 */
export function fetchRemoteAccessStatus(): Promise<RemoteAccessStatus> {
	return requestJson<RemoteAccessStatus>(`${REMOTE_ACCESS_BASE}/status`);
}

/** 开启远程访问（可带模式 / 有效期 / 口令 / 中继地址）。 */
export function enableRemoteAccess(
	body: EnableRemoteAccessOptions = {},
): Promise<RemoteAccessStatus & { link?: RemoteAccessTunnelLinkView }> {
	return requestJson<RemoteAccessStatus & { link?: RemoteAccessTunnelLinkView }>(`${REMOTE_ACCESS_BASE}/enable`, {
		method: "POST",
		body,
	});
}

/** 关闭远程访问（断开隧道并踢出当前访客）。 */
export function disableRemoteAccess(): Promise<RemoteAccessStatus> {
	return requestJson<RemoteAccessStatus>(`${REMOTE_ACCESS_BASE}/disable`, { method: "POST" });
}

/** 新建一条访问链接（固定或临时分享链接）。 */
export function createRemoteAccessLink(
	body: CreateRemoteAccessLinkOptions,
): Promise<{ link: RemoteAccessTunnelLinkView; status: RemoteAccessStatus }> {
	return requestJson<{ link: RemoteAccessTunnelLinkView; status: RemoteAccessStatus }>(`${REMOTE_ACCESS_BASE}/links`, {
		method: "POST",
		body,
	});
}

/** 重新生成指定链接：旧链接永久作废并踢出已连接访客。 */
export function rotateRemoteAccessLink(
	id: string,
	body?: RotateRemoteAccessLinkOptions,
): Promise<{ link: RemoteAccessTunnelLinkView; status: RemoteAccessStatus }> {
	return requestJson<{ link: RemoteAccessTunnelLinkView; status: RemoteAccessStatus }>(
		`${REMOTE_ACCESS_BASE}/links/${encodeURIComponent(id)}/rotate`,
		{ method: "POST", ...(body !== undefined ? { body } : {}) },
	);
}

/** 撤销指定链接并立即断开其名下访客。 */
export function revokeRemoteAccessLink(id: string): Promise<{ revoked: boolean; status: RemoteAccessStatus }> {
	return requestJson<{ revoked: boolean; status: RemoteAccessStatus }>(
		`${REMOTE_ACCESS_BASE}/links/${encodeURIComponent(id)}`,
		{ method: "DELETE" },
	);
}

/** 更新远程访问配置（目前仅支持自定义托管中继地址；空串表示恢复默认）。 */
export function updateRemoteAccessConfig(body: { relayUrl?: string }): Promise<RemoteAccessStatus> {
	return requestJson<RemoteAccessStatus>(`${REMOTE_ACCESS_BASE}/config`, { method: "PUT", body });
}

/**
 * 是否为访客隧道访问受限（仅本机可用）错误。
 * 精准识别服务端返回的 `remote_access_local_only`，避免将 CSRF（`forbidden_origin`）或权益拒绝（403）误判为访客受限。
 */
export function isRemoteAccessForbiddenError(error: unknown, allowGeneric403 = false): boolean {
	if (error instanceof ApiError) {
		if (error.status !== 403) return false;
		const bodyError =
			error.body && typeof error.body === "object" && "error" in error.body
				? String((error.body as { error?: unknown }).error ?? "")
				: "";
		const code = (error.code || bodyError).toLowerCase();
		if (code === "remote_access_local_only") return true;
		return allowGeneric403 && code === "";
	}
	if (typeof error === "object" && error !== null && "status" in error) {
		const record = error as { status?: unknown; code?: unknown };
		if (record.status !== 403) return false;
		const code = typeof record.code === "string" ? record.code.toLowerCase() : "";
		if (code === "remote_access_local_only") return true;
		return allowGeneric403 && code === "";
	}
	return false;
}

/** 提取可展示的错误文本（无消息时返回空串，由调用方回落默认文案）。 */
export function remoteAccessErrorMessage(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	if (typeof error === "string") return error;
	return "";
}

/**
 * 选出主访问链接：优先「有效且带 URL 的固定链」，其次「有效且带 URL 的任意链」，
 * 再次固定链 / 任意带 URL 链，最后回落列表首项。
 */
export function findPrimaryRemoteAccessLink(
	status: Pick<RemoteAccessStatus, "links"> | null | undefined,
): RemoteAccessTunnelLinkView | undefined {
	const links = status?.links ?? [];
	if (links.length === 0) return undefined;
	const withUrl = links.filter((link) => typeof link.url === "string" && link.url.length > 0);
	return (
		withUrl.find((link) => link.status === "active" && link.mode === "fixed") ??
		withUrl.find((link) => link.status === "active") ??
		withUrl.find((link) => link.mode === "fixed") ??
		withUrl[0] ??
		links.find((link) => link.status === "active" && link.mode === "fixed") ??
		links.find((link) => link.status === "active") ??
		links[0]
	);
}

/** 连接状态对应的文案 key。 */
export function remoteAccessConnectionLabelKey(
	state: TunnelConnectionState,
):
	| "remoteAccessConnectionConnected"
	| "remoteAccessConnectionConnecting"
	| "remoteAccessConnectionReconnecting"
	| "remoteAccessConnectionError"
	| "remoteAccessConnectionDisabled" {
	switch (state) {
		case "connected":
			return "remoteAccessConnectionConnected";
		case "connecting":
			return "remoteAccessConnectionConnecting";
		case "reconnecting":
			return "remoteAccessConnectionReconnecting";
		case "error":
			return "remoteAccessConnectionError";
		default:
			return "remoteAccessConnectionDisabled";
	}
}

/** 连接状态点色调（对应 styles.css 中的语义色变量）。 */
export function remoteAccessConnectionTone(state: TunnelConnectionState): "ok" | "busy" | "warn" | "error" {
	switch (state) {
		case "connected":
			return "ok";
		case "connecting":
		case "reconnecting":
			return "busy";
		case "error":
			return "error";
		default:
			return "warn";
	}
}

/** 当前线路徽章文案 key（unknown 表示尚未有访客建立链路）。 */
export function remoteAccessRouteLabelKey(
	route: TunnelRouteKind,
):
	| "remoteAccessRouteLan"
	| "remoteAccessRouteP2p"
	| "remoteAccessRouteTurn"
	| "remoteAccessRouteRelay"
	| "remoteAccessRouteWaiting" {
	switch (route) {
		case "lan":
			return "remoteAccessRouteLan";
		case "p2p":
			return "remoteAccessRouteP2p";
		case "turn":
			return "remoteAccessRouteTurn";
		case "relay":
			return "remoteAccessRouteRelay";
		default:
			return "remoteAccessRouteWaiting";
	}
}

/** 当前线路徽章色调。 */
export function remoteAccessRouteTone(route: TunnelRouteKind): "ok" | "accent" | "warn" | "muted" {
	switch (route) {
		case "lan":
			return "ok";
		case "p2p":
			return "accent";
		case "turn":
			return "warn";
		case "relay":
			return "muted";
		default:
			return "muted";
	}
}

/** 链接权限档位文案 key（缺省按完整控制显示，兼容旧版数据）。 */
export function remoteAccessAccessModeLabelKey(
	mode?: TunnelAccessMode,
): "remoteAccessAccessModeReadonly" | "remoteAccessAccessModeFull" {
	return mode === "readonly" ? "remoteAccessAccessModeReadonly" : "remoteAccessAccessModeFull";
}

/** 链接权限档位徽章色调：只读使用醒目的 warn，完整控制使用 muted。 */
export function remoteAccessAccessModeTone(mode?: TunnelAccessMode): "warn" | "muted" {
	return mode === "readonly" ? "warn" : "muted";
}

/** 链接状态对应的文案 key。 */
export function remoteAccessLinkStatusLabelKey(
	status: RemoteAccessTunnelLinkView["status"],
):
	| "remoteAccessStatusActive"
	| "remoteAccessStatusPausedExpired"
	| "remoteAccessStatusRevoked"
	| "remoteAccessStatusExpired" {
	switch (status) {
		case "active":
			return "remoteAccessStatusActive";
		case "paused_expired":
			return "remoteAccessStatusPausedExpired";
		case "revoked":
			return "remoteAccessStatusRevoked";
		default:
			return "remoteAccessStatusExpired";
	}
}

/** 链接是否处于权益过期导致的暂停态。 */
export function isRemoteAccessLinkPausedExpired(
	link: Pick<RemoteAccessTunnelLinkView, "status"> | null | undefined,
): boolean {
	return link?.status === "paused_expired";
}

/** 仅未撤销的临时链接允许手动撤销；固定链接应通过「重新生成链接」轮换或关闭远程访问。 */
export function canRevokeRemoteAccessLink(
	link: Pick<RemoteAccessTunnelLinkView, "mode" | "status"> | null | undefined,
): boolean {
	return Boolean(link && link.mode !== "fixed" && link.status !== "revoked");
}

/** 访问链接列表排序：固定链接始终置前，同类按创建时间降序（新生成的排前面）。 */
export function sortRemoteAccessLinks<T extends Pick<RemoteAccessTunnelLinkView, "mode" | "createdAt">>(
	links: readonly T[],
): T[] {
	return [...links].sort((a, b) => {
		const aFixed = a.mode === "fixed" ? 0 : 1;
		const bFixed = b.mode === "fixed" ? 0 : 1;
		if (aFixed !== bFixed) return aFixed - bFixed;
		return b.createdAt - a.createdAt;
	});
}

/** 权益是否已过期或受限。 */
export function isRemoteAccessEntitlementRestricted(
	status: Pick<RemoteAccessStatus, "entitlement"> | null | undefined,
): boolean {
	const state = status?.entitlement?.status;
	return state === "expired" || state === "suspended";
}

/** 所有链接的活跃访客总数。 */
export function totalRemoteAccessSessions(status: Pick<RemoteAccessStatus, "links"> | null | undefined): number {
	return (status?.links ?? []).reduce(
		(sum, link) => sum + (Number.isFinite(link.activeSessions) ? Math.max(0, link.activeSessions) : 0),
		0,
	);
}

/** 把时间戳格式化为本地可读时间；缺失或非法值返回空串。 */
export function formatRemoteAccessTime(timestamp: number | undefined): string {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "";
	return new Date(timestamp).toLocaleString();
}
