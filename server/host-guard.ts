import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** 仅用于同一进程内回环转发（P2P/LAN/中继隧道/任务执行器）跳过严格 ALLOW_HOSTS 校验的内部请求头。 */
export const INTERNAL_LOOPBACK_HEADER = "x-pi-internal-loopback";

function digestToken(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}

export function hostWithoutPort(authority: string): string {
	let a = authority.trim().toLowerCase();
	if (a.startsWith("[")) {
		const end = a.indexOf("]");
		if (end === -1) return "";
		return a.slice(1, end);
	}
	const colon = a.lastIndexOf(":");
	if (colon !== -1 && a.indexOf(":") === colon) a = a.slice(0, colon);
	return a;
}

function isIpv4Literal(host: string): number[] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const p of parts) {
		if (!/^\d{1,3}$/.test(p)) return null;
		const n = Number(p);
		if (n > 255) return null;
		octets.push(n);
	}
	return octets;
}

function unwrapIpv4Mapped(host: string): string {
	const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
	return m ? m[1] : host;
}

export function isLoopbackHost(host: string): boolean {
	if (host === "localhost" || host.endsWith(".localhost")) return true;
	const h = unwrapIpv4Mapped(host);
	if (h.includes(":")) return h === "::1";
	const o = isIpv4Literal(h);
	return o !== null && o[0] === 127;
}

export function isPrivateLanHost(host: string): boolean {
	const h = unwrapIpv4Mapped(host);
	if (h.includes(":")) {
		return /^fe[89ab]/.test(h) || /^f[cd]/.test(h);
	}
	const o = isIpv4Literal(h);
	if (!o) return false;
	const [a, b] = o;
	if (a === 10) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 169 && b === 254) return true;
	return false;
}

/** 校验 TCP 对端地址是否为本机回环（兼容 IPv4-mapped IPv6）。 */
export function isLoopbackRemote(address: string | undefined): boolean {
	if (!address) return false;
	const normalized = hostWithoutPort(address);
	return Boolean(normalized) && isLoopbackHost(normalized);
}

/**
 * 校验请求是否由当前进程内的回环转发器发起（P2P/LAN/中继隧道/执行器）。
 * 必须同时满足：对端为回环、Host 为回环、内部请求头命中进程内随机令牌。
 */
export function isInternalLoopbackRequest(req: IncomingMessage, token: string | undefined): boolean {
	if (!token) return false;
	const header = req.headers[INTERNAL_LOOPBACK_HEADER];
	if (typeof header !== "string" || !header) return false;
	if (!isLoopbackRemote(req.socket?.remoteAddress)) return false;
	const host = hostWithoutPort(String(req.headers.host ?? ""));
	if (!host || !isLoopbackHost(host)) return false;
	return timingSafeEqual(digestToken(header), digestToken(token));
}

export function httpHostAllowed(
	hostHeader: string,
	opts: { allowHosts: readonly string[]; hasAuthToken: boolean },
): boolean {
	if (opts.hasAuthToken) return true;
	const host = hostWithoutPort(hostHeader);
	if (!host) return false;
	if (opts.allowHosts.length > 0) return opts.allowHosts.some((entry) => hostWithoutPort(entry) === host);
	return isLoopbackHost(host) || isPrivateLanHost(host);
}
