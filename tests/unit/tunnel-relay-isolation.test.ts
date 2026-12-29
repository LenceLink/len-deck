import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startManagedTunnelRelay } from "../../server/device-center/main.js";
import { parseFrame, safePath, sendFrame } from "../../server/device-center/relay.js";
import {
	DEFAULT_TUNNEL_LIMITS,
	type TunnelEntitlementDecision,
	type TunnelEntitlementGate,
} from "../../server/device-center/tunnel-entitlement.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length) {
		await cleanups.pop()!();
	}
});

function makeTempDir() {
	const dir = mkdtempSync(join(tmpdir(), "len-tunnel-relay-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function waitMessage(ws: WebSocket, predicate: (frame: Record<string, unknown>) => boolean, timeoutMs = 5000) {
	return new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => {
			ws.off("message", onMsg);
			reject(new Error("Timed out waiting for relay frame"));
		}, timeoutMs);
		const onMsg = (raw: Buffer) => {
			const frame = parseFrame(Buffer.from(raw));
			if (predicate(frame)) {
				clearTimeout(timer);
				ws.off("message", onMsg);
				resolve(frame);
			}
		};
		ws.on("message", onMsg);
	});
}

describe("tunnel relay isolation & managed tunnel flow", () => {
	it("safePath 屏蔽 /api/remote-access/* 并在 tunnel 作用域屏蔽 /api/device-center/*", () => {
		expect(safePath("/api/health", "GET", "account")).toBe(true);
		expect(safePath("/api/health", "GET", "tunnel")).toBe(true);

		// 两条作用域都禁止反控本机远程访问配置
		expect(safePath("/api/remote-access/status", "GET", "account")).toBe(false);
		expect(safePath("/api/remote-access/link", "POST", "account")).toBe(false);
		expect(safePath("/api/remote-access/status", "GET", "tunnel")).toBe(false);
		expect(safePath("/api/remote-access/stop", "POST", "tunnel")).toBe(false);

		// 账号作用域允许读设备中心列表，但穿透访客作用域彻底禁止
		expect(safePath("/api/device-center/devices", "GET", "account")).toBe(true);
		expect(safePath("/api/device-center/devices", "GET", "tunnel")).toBe(false);
		expect(safePath("/api/device-center/chat-status", "GET", "tunnel")).toBe(false);
		expect(safePath("/api/device-center/bots", "GET", "tunnel")).toBe(false);
	});

	it("完整端到端：/tunnel-connect → 两段式 /t/<token> 兑换 → 横向越权 403 拦截 → 线路限频 → 轮换精准秒踢活跃 WS", async () => {
		const dir = makeTempDir();
		// 先绑定 port=0 拿到真实端口，再构造匹配 publicUrl 的实例（或先起随机端口：采用 19000+ 随机高端口）
		const port = 19100 + Math.floor(Math.random() * 500);
		const publicUrl = `http://127.0.0.1:${port}`;
		const instance = await startManagedTunnelRelay({
			publicUrl,
			port,
			host: "127.0.0.1",
			dataDir: dir,
			version: "test",
		});
		cleanups.push(() => instance.close());

		const clientKey = "managed-e2e-client-key-0123456789";
		const clientSecret = "managed-e2e-client-secret-0123456789abcdef";
		const deviceWs = new WebSocket(`ws://127.0.0.1:${port}/tunnel-connect`, {
			headers: { "x-len-client-key": clientKey, authorization: `Bearer ${clientSecret}` },
		});
		cleanups.push(() => {
			if (deviceWs.readyState === WebSocket.OPEN) deviceWs.close();
		});

		const readyFrame = (await waitMessage(deviceWs, (f) => f.type === "tunnel_ready")) as {
			deviceId?: string;
			entitlement?: { mode?: string; status?: string };
		};
		expect(typeof readyFrame.deviceId).toBe("string");
		expect(String(readyFrame.deviceId)).toMatch(/^t-[a-f0-9]{24}$/);
		// 回归 P0-3：relay 必须下发 TunnelEntitlementSummary，免费默认状态为 active 而非 undefined/suspended
		expect(readyFrame.entitlement?.mode).toBe("free");
		expect(readyFrame.entitlement?.status).toBe("active");

		// 回归 P1-5：错误 clientSecret 试图抢占已注册 clientKeyId 必须被 401 拒绝
		const hijackWs = new WebSocket(`ws://127.0.0.1:${port}/tunnel-connect`, {
			headers: { "x-len-client-key": clientKey, authorization: "Bearer wrong-client-secret-9876543210" },
		});
		const hijackStatus = await new Promise<number>((resolve, reject) => {
			hijackWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
			hijackWs.once("open", () => reject(new Error("Hijack should not succeed")));
			hijackWs.once("error", () => {});
		});
		expect(hijackStatus).toBe(401);

		// 模拟本机回复 HTTP 与 WS 代理请求
		const revokedFrames: string[] = [];
		const routeUpdates: unknown[] = [];
		deviceWs.on("message", (raw) => {
			const frame = parseFrame(Buffer.from(raw as Buffer));
			if (frame.type === "request" && typeof frame.id === "string") {
				const body = Buffer.from(JSON.stringify({ ok: true, path: frame.path }));
				sendFrame(deviceWs, {
					type: "response",
					id: frame.id,
					status: 200,
					headers: { "content-type": "application/json" },
				});
				sendFrame(deviceWs, { type: "response_body", id: frame.id, data: body.toString("base64") });
				sendFrame(deviceWs, { type: "response_end", id: frame.id });
			} else if (frame.type === "ws_open" && typeof frame.id === "string") {
				sendFrame(deviceWs, { type: "ws_ready", id: frame.id });
			} else if (frame.type === "tunnel_link_revoked" && typeof frame.linkId === "string") {
				revokedFrames.push(frame.linkId);
			} else if (frame.type === "tunnel_route_update") {
				routeUpdates.push(frame.links);
			}
		});

		// 1. 创建固定链 A（带口令）与独立临时链 B（免口令）
		const createA = waitMessage(deviceWs, (f) => f.type === "tunnel_rpc_result" && f.id === "req-a");
		sendFrame(deviceWs, {
			type: "tunnel_rpc",
			id: "req-a",
			action: "create",
			payload: { ttlMode: "follow_entitlement", passcode: "123456" },
		});
		const resA = (await createA) as { ok: boolean; data: { link: { id: string }; token: string; url: string } };
		expect(resA.ok).toBe(true);
		const linkA = resA.data;

		const createB = waitMessage(deviceWs, (f) => f.type === "tunnel_rpc_result" && f.id === "req-b");
		sendFrame(deviceWs, {
			type: "tunnel_rpc",
			id: "req-b",
			action: "create",
			payload: { ttlMode: "fixed_duration", ttlMs: 30 * 60_000 },
		});
		const resB = (await createB) as { ok: boolean; data: { link: { id: string }; token: string; url: string } };
		expect(resB.ok).toBe(true);
		const linkB = resB.data;

		// 2. GET /t/<token> 仅返回口令落地页，不建立活跃 capability
		const getA = await fetch(`${publicUrl}/t/${linkA.token}`);
		expect(getA.status).toBe(200);
		const landingHtml = await getA.text();
		expect(landingHtml).toContain(`method="POST"`);
		expect(landingHtml).toContain(`name="passcode"`);
		expect(instance.tunnelLinks.getLinkById(linkA.link.id)?.activeCapabilities.size).toBe(0);

		// 3. POST 错误口令返回 401；正确口令返回沙箱包装页（不含 Hub 返回链接，不含 __desktop_open）
		const badPost = await fetch(`${publicUrl}/t/${linkA.token}`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "passcode=000000",
		});
		expect(badPost.status).toBe(401);

		const okPostA = await fetch(`${publicUrl}/t/${linkA.token}`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "passcode=123456",
		});
		expect(okPostA.status).toBe(200);
		const wrapperA = await okPostA.text();
		expect(wrapperA).not.toContain('href="/"');
		expect(wrapperA).not.toContain("__desktop_open");
		const capMatchA = wrapperA.match(/\/device\/(t-[a-f0-9]{24})\/__relay\/([a-f0-9]{64})\//);
		expect(capMatchA).toBeTruthy();
		const [, devIdA, capA] = capMatchA!;

		// 兑换链接 B 拿到 capB
		const okPostB = await fetch(`${publicUrl}/t/${linkB.token}`, { method: "POST" });
		expect(okPostB.status).toBe(200);
		const wrapperB = await okPostB.text();
		const capMatchB = wrapperB.match(/\/device\/(t-[a-f0-9]{24})\/__relay\/([a-f0-9]{64})\//);
		expect(capMatchB).toBeTruthy();
		const [, devIdB, capB] = capMatchB!;

		// 4. 正常路径放行，越权端点全部 403 硬拒
		const healthRes = await fetch(`${publicUrl}/device/${devIdA}/__relay/${capA}/api/health`);
		expect(healthRes.status).toBe(200);
		expect(await healthRes.json()).toEqual({ ok: true, path: "/api/health" });

		for (const forbidden of [
			{ path: "/api/remote-access/status", method: "GET" },
			{ path: "/api/device-center/devices", method: "GET" },
			{ path: "/api/device-center/chat-status", method: "GET" },
			{ path: "/__desktop_devices", method: "GET" },
			{ path: `/__desktop_target?device=${devIdA}`, method: "GET" },
			{ path: "/__desktop_open", method: "POST", origin: publicUrl },
		]) {
			const r = await fetch(`${publicUrl}/device/${devIdA}/__relay/${capA}${forbidden.path}`, {
				method: forbidden.method,
				headers: forbidden.origin ? { origin: forbidden.origin } : undefined,
			});
			expect(r.status, `expected 403 for ${forbidden.path}`).toBe(403);
		}

		// 5. /__tunnel_route 枚举校验与 5s 限频
		const badRoute = await fetch(`${publicUrl}/device/${devIdA}/__relay/${capA}/__tunnel_route`, {
			method: "POST",
			headers: { origin: publicUrl, "content-type": "application/json" },
			body: JSON.stringify({ route: "invalid" }),
		});
		expect(badRoute.status).toBe(400);

		const okRoute = await fetch(`${publicUrl}/device/${devIdA}/__relay/${capA}/__tunnel_route`, {
			method: "POST",
			headers: { origin: publicUrl, "content-type": "application/json" },
			body: JSON.stringify({ route: "lan" }),
		});
		expect(okRoute.status).toBe(204);
		expect(routeUpdates.length).toBeGreaterThan(0);

		const rateLimitedRoute = await fetch(`${publicUrl}/device/${devIdA}/__relay/${capA}/__tunnel_route`, {
			method: "POST",
			headers: { origin: publicUrl, "content-type": "application/json" },
			body: JSON.stringify({ route: "p2p" }),
		});
		expect(rateLimitedRoute.status).toBe(429);

		// 6. 同时连上链接 A 与链接 B 的活跃 WS；轮换链接 A 后，WS-A 秒断且 WS-B 完好无损！
		const wsA = new WebSocket(`ws://127.0.0.1:${port}/device/${devIdA}/__relay/${capA}/ws`, {
			headers: { origin: "null" },
		});
		const wsB = new WebSocket(`ws://127.0.0.1:${port}/device/${devIdB}/__relay/${capB}/ws`, {
			headers: { origin: "null" },
		});
		cleanups.push(() => {
			if (wsA.readyState === WebSocket.OPEN) wsA.close();
			if (wsB.readyState === WebSocket.OPEN) wsB.close();
		});
		await Promise.all([
			new Promise<void>((r) => wsA.once("open", () => r())),
			new Promise<void>((r) => wsB.once("open", () => r())),
		]);
		const wsAClosed = new Promise<boolean>((resolve) => {
			wsA.once("close", () => resolve(true));
		});
		let wsBClosed = false;
		wsB.once("close", () => {
			wsBClosed = true;
		});

		const rotateReq = waitMessage(deviceWs, (f) => f.type === "tunnel_rpc_result" && f.id === "req-rot");
		sendFrame(deviceWs, {
			type: "tunnel_rpc",
			id: "req-rot",
			action: "rotate",
			payload: { linkId: linkA.link.id },
		});
		const rotRes = (await rotateReq) as { ok: boolean; data: { link: { id: string }; token: string } };
		expect(rotRes.ok).toBe(true);
		expect(await wsAClosed).toBe(true);
		expect(revokedFrames).toContain(linkA.link.id);

		// 等一小会确认 WS-B 依然存活，且旧 capA 发 HTTP 请求立刻 403
		await new Promise((r) => setTimeout(r, 80));
		expect(wsBClosed).toBe(false);
		expect(wsB.readyState).toBe(WebSocket.OPEN);

		const oldCapRetry = await fetch(`${publicUrl}/device/${devIdA}/__relay/${capA}/api/health`);
		expect(oldCapRetry.status).toBe(403);

		// 回归 P0-2：包装页发 POST /__tunnel_close 后立即释放 capability 名额
		expect(wrapperA).toContain("__tunnel_close");
		expect(instance.tunnelLinks.getLinkById(linkB.link.id)?.activeCapabilities.size).toBe(1);
		const closeRes = await fetch(`${publicUrl}/device/${devIdB}/__relay/${capB}/__tunnel_close`, {
			method: "POST",
			headers: { origin: publicUrl },
		});
		expect(closeRes.status).toBe(204);
		expect(instance.tunnelLinks.getLinkById(linkB.link.id)?.activeCapabilities.size).toBe(0);
	});

	it("权益门禁拒绝 /tunnel-connect 时返回结构化 403 JSON 错误码", async () => {
		const dir = makeTempDir();
		const port = 19700 + Math.floor(Math.random() * 200);
		const expiredGate: TunnelEntitlementGate = {
			async checkConnect(): Promise<TunnelEntitlementDecision> {
				return {
					allowed: false,
					reason: "license_expired",
					expiresAt: 1_700_000_000_000,
					plan: "monthly",
					limits: DEFAULT_TUNNEL_LIMITS,
				};
			},
			async checkCreateLink() {
				return this.checkConnect({ clientKeyId: "" });
			},
			async checkRuntime() {
				return this.checkConnect({ clientKeyId: "" });
			},
		};
		const instance = await startManagedTunnelRelay({
			publicUrl: `http://127.0.0.1:${port}`,
			port,
			host: "127.0.0.1",
			dataDir: dir,
			entitlementGate: expiredGate,
		});
		cleanups.push(() => instance.close());

		const ws = new WebSocket(`ws://127.0.0.1:${port}/tunnel-connect`, {
			headers: {
				"x-len-client-key": "expired-client-key-0123456789",
				authorization: "Bearer expired-client-secret-0123456789abcdef",
			},
		});
		const rejected = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			ws.once("unexpected-response", (_req, res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c) => chunks.push(Buffer.from(c)));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
			});
			ws.once("open", () => reject(new Error("Should not open")));
			ws.once("error", () => {});
		});
		expect(rejected.status).toBe(403);
		const parsed = JSON.parse(rejected.body) as { error: string; expiresAt: number };
		expect(parsed.error).toBe("license_expired");
		expect(parsed.expiresAt).toBe(1_700_000_000_000);
	});
});
