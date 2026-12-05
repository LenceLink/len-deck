import type { IncomingMessage } from "node:http";
import { httpHostAllowed } from "../host-guard.js";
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
}

/**
 * 生成 WebSocket / 插件代理 upgrade 的来源校验器。
 * 顺序与原内联实现一致：Host 白名单 → ALLOW_HOSTS → Origin 精确匹配 → 移动端授权 → 同源 → 拒绝 "null"。
 */
export function createOriginGuard(options: OriginGuardOptions): (req: IncomingMessage) => boolean {
	const { allowHosts, allowOrigins, hasAuthToken, mobileOriginOptions } = options;
	return (req: IncomingMessage): boolean => {
		const hostHeader = req.headers.host ?? "";
		if (!httpHostAllowed(hostHeader, { allowHosts: [...allowHosts], hasAuthToken: hasAuthToken() })) {
			return false;
		}
		const host = parseAuthority(hostHeader.toLowerCase());
		if (allowHosts.length > 0 && !allowHosts.includes(host.hostname)) {
			return false;
		}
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
