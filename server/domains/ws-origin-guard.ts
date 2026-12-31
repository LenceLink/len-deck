import type { IncomingMessage } from "node:http";
import { hostWithoutPort, httpHostAllowed, isInternalLoopbackRequest } from "../host-guard.js";
import { mobileOriginAuthorized, type MobileOriginOptions } from "../mobile-origin.js";

/** 拆出 "host:port" 权威串；解析失败时返回空串，由调用方按不匹配处理 */
export function parseAuthority(a: string): { hostname: string; port: string } {
	try {
		const u = new URL(`http://${a}`);
		return { hostname: u.hostname.toLowerCase(), port: u.port || "80" };
	} catch {
		return { hostname: "", port: "" };
	}
}

export interface OriginGuardOptions {
	allowHosts: readonly string[];
	allowOrigins: readonly string[];
	/** 口令是否已配置：读实时值，避免运行期改口令后守卫仍用旧快照 */
	hasAuthToken: () => boolean;
	mobileOriginOptions: MobileOriginOptions;
	/** 仅在进程内有效的回环转发凭证；命中时仅豁免 Host/ALLOW_HOSTS，不跳过 Origin 同源校验。 */
	internalLoopbackToken?: string;
}

/**
 * 生成 WebSocket / 插件代理 upgrade 的来源校验器。
 * 顺序与原内联实现一致：内部回环凭证可豁免 Host 白名单 → Host 白名单 → ALLOW_HOSTS → Origin 精确匹配 → 移动端授权 → 同源 → 拒绝 "null"。
 */
export function createOriginGuard(options: OriginGuardOptions): (req: IncomingMessage) => boolean {
	const { allowHosts, allowOrigins, hasAuthToken, mobileOriginOptions, internalLoopbackToken } = options;
	// 仅在比较时统一剥离端口与 IPv6 方括号，避免改动原始 ALLOW_HOSTS 存储影响 /setup 回显与 restartRequired 判定
	const normalizedAllowHosts = allowHosts.map((entry) => hostWithoutPort(entry)).filter(Boolean);
	return (req: IncomingMessage): boolean => {
		const hostHeader = req.headers.host ?? "";
		const isInternal = isInternalLoopbackRequest(req, internalLoopbackToken);
		if (!isInternal) {
			if (!httpHostAllowed(hostHeader, { allowHosts: normalizedAllowHosts, hasAuthToken: hasAuthToken() })) {
				return false;
			}
			const hostName = hostWithoutPort(hostHeader);
			if (normalizedAllowHosts.length > 0 && !normalizedAllowHosts.includes(hostName)) {
				return false;
			}
		}
		const host = parseAuthority(hostHeader.toLowerCase());
		const origin = req.headers.origin;
		if (!origin) return true;
		const o = origin.toLowerCase();
		if (allowOrigins.includes(o)) return true;
		if (mobileOriginAuthorized(req, mobileOriginOptions)) return true;
		if (o === "null") return false;
		const ori = parseAuthority(o.replace(/^[a-z]+:\/\//, ""));
		if (ori.hostname === host.hostname && ori.port === host.port) return true;
		return false;
	};
}
