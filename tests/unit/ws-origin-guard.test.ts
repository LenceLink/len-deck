import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { createOriginGuard, parseAuthority } from "../../server/domains/ws-origin-guard.js";

function req(headers: Record<string, string | undefined>): IncomingMessage {
	return { headers } as IncomingMessage;
}

const mobileOptions = {
	tokenConfigured: () => false,
	authorize: () => false,
};

function guard(overrides: Partial<Parameters<typeof createOriginGuard>[0]> = {}) {
	return createOriginGuard({
		allowHosts: [],
		allowOrigins: [],
		hasAuthToken: () => false,
		mobileOriginOptions: mobileOptions,
		...overrides,
	});
}

describe("parseAuthority", () => {
	it("解析 host:port、IPv4、IPv6，并统一小写", () => {
		expect(parseAuthority("Example.COM:8080")).toEqual({ hostname: "example.com", port: "8080" });
		expect(parseAuthority("127.0.0.1")).toEqual({ hostname: "127.0.0.1", port: "80" });
		expect(parseAuthority("[::1]:9000")).toEqual({ hostname: "[::1]", port: "9000" });
	});

	it("非法输入返回空串", () => {
		expect(parseAuthority("bad host:%%%")).toEqual({ hostname: "", port: "" });
	});
});

describe("createOriginGuard", () => {
	it("无 token 时只放行 loopback / 私网 Host", () => {
		expect(guard()(req({ host: "127.0.0.1:8787" }))).toBe(true);
		expect(guard()(req({ host: "192.168.1.2:8787" }))).toBe(true);
		expect(guard()(req({ host: "public.example.com" }))).toBe(false);
	});

	it("配置 token 后 Host 检查交给后续 token 鉴权，不再按 hostname 拦截", () => {
		expect(guard({ hasAuthToken: () => true })(req({ host: "public.example.com" }))).toBe(true);
	});

	it("allowHosts 只放行列出的 hostname，且兼容 host:port 与 IPv6 方括号", () => {
		const g = guard({ allowHosts: ["example.com:8787", "[::1]:8787"] });
		expect(g(req({ host: "example.com:8787" }))).toBe(true);
		expect(g(req({ host: "example.com:9000" }))).toBe(true);
		expect(g(req({ host: "[::1]:8787" }))).toBe(true);
		expect(g(req({ host: "127.0.0.1:8787" }))).toBe(false);
		expect(g(req({ host: "other.com:8787" }))).toBe(false);
	});

	it("内部回环凭证仅豁免 Host/ALLOW_HOSTS，不放宽非回环来源或 Origin 同源校验", () => {
		const token = "internal-secret-token";
		const g = guard({
			allowHosts: ["example.com"],
			hasAuthToken: () => true,
			internalLoopbackToken: token,
		});
		const loopbackReq = (headers: Record<string, string | undefined>, remoteAddress = "127.0.0.1") =>
			({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;
		// 内部回环转发（P2P/LAN/中继隧道/执行器）命中令牌且同源 → 放行
		expect(
			g(
				loopbackReq({
					host: "127.0.0.1:8787",
					origin: "http://127.0.0.1:8787",
					"x-pi-internal-loopback": token,
				}),
			),
		).toBe(true);
		// 未带凭证的回环请求（例如本机反代）仍受严格 allowHosts 约束
		expect(g(loopbackReq({ host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" }))).toBe(false);
		// 伪造公网远端即使携带令牌也不放行
		expect(
			g(
				loopbackReq(
					{ host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "x-pi-internal-loopback": token },
					"203.0.113.10",
				),
			),
		).toBe(false);
		// 跨站 Origin 即使命中内部回环凭证仍被拒绝
		expect(
			g(
				loopbackReq({
					host: "127.0.0.1:8787",
					origin: "https://evil.example.com",
					"x-pi-internal-loopback": token,
				}),
			),
		).toBe(false);
	});

	it("无 Origin 直接放行；allowOrigins 精确匹配", () => {
		expect(guard()(req({ host: "127.0.0.1:8787" }))).toBe(true);
		const g = guard({ allowOrigins: ["https://app.example.com"] });
		expect(g(req({ host: "127.0.0.1:8787", origin: "https://app.example.com" }))).toBe(true);
		expect(g(req({ host: "127.0.0.1:8787", origin: "https://evil.example.com" }))).toBe(false);
	});

	it("同源（hostname + port 相同）放行，不同端口拒绝", () => {
		const g = guard();
		expect(g(req({ host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" }))).toBe(true);
		expect(g(req({ host: "127.0.0.1:8787", origin: "http://127.0.0.1:8788" }))).toBe(false);
	});

	it("明确拒绝 Origin: null，避免 file:// / opaque origin 绕过", () => {
		expect(guard()(req({ host: "127.0.0.1:8787", origin: "null" }))).toBe(false);
	});

	it("移动端授权回调只在 mobileOriginOptions 命中时生效", () => {
		const g = guard({
			mobileOriginOptions: { tokenConfigured: () => true, authorize: () => true },
		});
		expect(g(req({ host: "127.0.0.1:8787", origin: "capacitor://localhost" }))).toBe(true);
		expect(g(req({ host: "127.0.0.1:8787", origin: "https://evil.example.com" }))).toBe(false);
	});
});
