/**
 * 中继路径归一化、请求头清洗与基础作用域路径校验（唯一叶子单源）。
 *
 * 抽离自 relay.ts，避免 relay.ts 与 tunnel-access.ts / browser-peer-gateway.ts 之间产生循环依赖。
 */

const BLOCKED_HEADERS =
	/^(host|cookie|authorization|proxy-.*|origin|referer|forwarded|x-forwarded-.*|x-pi-internal-.*|connection|upgrade|keep-alive|transfer-encoding|te|trailer|sec-websocket-.*|set-cookie)$/i;

/**
 * 中继访问作用域：
 * - account 为已登录设备中心账号（白名单设备中心接口）；
 * - tunnel_owner 为机主固定专属远程访问链接（follow_entitlement），保留防反控/防自毁边界并开放全部设备中心能力；
 * - tunnel 为临时分享远程访问链接（fixed_duration），禁止横向访问与枚举其他设备。
 */
export type RelayAccessScope = "account" | "tunnel" | "tunnel_owner";

/** 判断作用域是否属于托管远程访问隧道（含固定专属链接与临时分享链接）。 */
export function isTunnelScope(scope?: RelayAccessScope): scope is "tunnel" | "tunnel_owner" {
	return scope === "tunnel" || scope === "tunnel_owner";
}

/** 清洗透传请求/响应头：剥离逐跳头、鉴权凭据头与带换行的非法值。 */
export function cleanHeaders(headers: Record<string, unknown>): Record<string, string> {
	const result: Record<string, string> = {};
	const connection = String(headers.connection || "")
		.toLowerCase()
		.split(",")
		.map((x) => x.trim());
	for (const [key, value] of Object.entries(headers))
		if (
			!BLOCKED_HEADERS.test(key) &&
			!connection.includes(key.toLowerCase()) &&
			typeof value === "string" &&
			!/[\r\n]/.test(value)
		)
			result[key.toLowerCase()] = value;
	return result;
}

/**
 * 对中继路径做防绕过解码与路径归一化（最多 8 次 decodeURIComponent + URL 路径折叠 + 转小写）。
 * 任何非法前缀、残余 `%`、控制字符、反斜杠或解码失败均返回 null（fail-closed）。
 */
export function normalizeRelayPath(path: unknown): string | null {
	if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\r\n\\]/.test(path)) {
		return null;
	}
	try {
		let decoded = path.split("?")[0];
		for (let i = 0; i < 8; i++) {
			const next = decodeURIComponent(decoded);
			if (next === decoded) break;
			decoded = next;
		}
		if (/%|[\\\x00-\x20]/.test(decoded) || !decoded.startsWith("/") || decoded.startsWith("//")) return null;
		const parsed = new URL(decoded, "http://local");
		if (parsed.origin !== "http://local") return null;
		return parsed.pathname.toLowerCase();
	} catch {
		return null;
	}
}

/** 校验远端中继/P2P 转发路径是否处于当前作用域允许范围内。 */
export function safePath(path: unknown, method = "GET", scope: RelayAccessScope = "account"): path is string {
	const normalized = normalizeRelayPath(path);
	if (!normalized) return false;
	if (normalized === "/api/device-desktop/local" || normalized.startsWith("/api/device-desktop/local/")) return false;
	// 严禁任何远端代理（含账号远控与穿透访客）反控本机远程访问开关与链接配置
	if (normalized === "/api/remote-access" || normalized.startsWith("/api/remote-access/")) return false;
	if (normalized === "/api/device-center" || normalized.startsWith("/api/device-center/")) {
		// 临时分享链接作用域彻底禁止访问设备中心接口，防横向枚举机主其他设备、群组与 Bot
		if (scope === "tunnel") return false;
		// 机主固定专属链接（follow_entitlement）开放全部设备中心能力（含本机 bot-panel/drafts/local-bots/rooms/devices）
		if (scope === "tunnel_owner") return true;
		if (method === "GET") {
			return /^\/api\/device-center\/(chat-status|devices|bots|rooms(?:\/[^/]+(?:\/(?:events|interactions|conversations(?:\/[^/]+)?))?)?)$/.test(
				normalized,
			);
		}
		if (method === "POST")
			return /^\/api\/device-center\/rooms(?:\/[^/]+\/(messages|rename|members|clear|delete|interactions|conversations(?:\/[^/]+\/(messages|stop|deliveries|reviews))?))?$/.test(
				normalized,
			);
		return false;
	}
	return !["/devices", "/setup", "/api/setup"].some(
		(prefix) => normalized === prefix || normalized.startsWith(prefix + "/"),
	);
}
