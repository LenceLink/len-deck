import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { startManagedTunnelRelay } from "../../server/device-center/main.js";
import {
	createRemoteTunnelManager,
	installRemoteAccessRoutes,
	normalizeRelayUrl,
} from "../../server/device-center/remote-tunnel.js";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (cleanups.length > 0) {
		try {
			await cleanups.pop()?.();
		} catch {}
	}
	while (dirs.length > 0) {
		const dir = dirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

let nextPort = 19600 + Math.floor(Math.random() * 300);

async function startManagedRelay() {
	const relayDir = tempDir("len-e2e-relay-");
	const port = nextPort++;
	const publicUrl = `http://127.0.0.1:${port}`;
	const instance = await startManagedTunnelRelay({
		publicUrl,
		port,
		host: "127.0.0.1",
		dataDir: relayDir,
		version: "test",
	});
	cleanups.push(() => instance.close());
	return { publicUrl, instance };
}

async function startLocalLenApp(opts: {
	relayUrl: string;
	dataDir?: string;
	authToken?: string;
	envRelayUrl?: string;
}) {
	const dataDir = opts.dataDir ?? tempDir("len-e2e-local-");
	const app = express();
	app.use(express.json());
	app.get("/api/hello", (_req, res) => {
		res.json({ ok: true, from: "local-len" });
	});
	app.get("/api/device-center/probe", (_req, res) => {
		res.json({ secret: "should-not-leak" });
	});

	let manager!: ReturnType<typeof createRemoteTunnelManager>;
	const server = http.createServer(app);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	const localOrigin = `http://127.0.0.1:${port}`;

	manager = createRemoteTunnelManager({
		dataDir,
		localOrigin,
		localAuthToken: opts.authToken,
		envRelayUrl: opts.envRelayUrl ?? opts.relayUrl,
		connectTimeoutMs: 5_000,
	});
	installRemoteAccessRoutes(app, {
		manager,
		authorize: (req) => !opts.authToken || req.headers.authorization === `Bearer ${opts.authToken}`,
	});
	cleanups.push(async () => {
		manager.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { localOrigin, dataDir, manager, server };
}

describe("remote-tunnel 本机端到端与鉴权/存储完整性", () => {
	it("normalizeRelayUrl 仅允许 https origin 或回环 http origin", () => {
		expect(normalizeRelayUrl("")).toBe("https://link.lence.top");
		expect(normalizeRelayUrl("https://link.lence.top/")).toBe("https://link.lence.top");
		expect(normalizeRelayUrl("http://127.0.0.1:8790")).toBe("http://127.0.0.1:8790");
		expect(() => normalizeRelayUrl("http://example.com")).toThrow(/https/i);
		expect(() => normalizeRelayUrl("https://link.lence.top/subpath")).toThrow(/path/i);
		expect(() => normalizeRelayUrl("https://user:pass@link.lence.top")).toThrow(/origin/i);
	});

	it("全链路：开启 → 0600 落盘 → 访客访问与双层屏蔽 → 线路同步 → 轮换 → 重启恢复 → 关闭", async () => {
		const { publicUrl } = await startManagedRelay();
		const authToken = "local-secret-token";
		const local1 = await startLocalLenApp({ relayUrl: publicUrl, authToken });
		const authHeader = {
			authorization: `Bearer ${authToken}`,
			"content-type": "application/json",
		};

		// 1. 未鉴权返回 401，跨源写返回 403
		const unauth = await fetch(`${local1.localOrigin}/api/remote-access/status`);
		expect(unauth.status).toBe(401);
		const crossOrigin = await fetch(`${local1.localOrigin}/api/remote-access/enable`, {
			method: "POST",
			headers: { ...authHeader, origin: "https://evil.example.com" },
			body: JSON.stringify({ relayUrl: publicUrl }),
		});
		expect(crossOrigin.status).toBe(403);

		// 2. 开启远程访问并默认生成固定链 + 6 位随机访问码（且免费权益正常为 active）
		const enableRes = await fetch(`${local1.localOrigin}/api/remote-access/enable`, {
			method: "POST",
			headers: authHeader,
			body: JSON.stringify({ relayUrl: publicUrl, mode: "fixed" }),
		});
		expect(enableRes.status).toBe(200);
		const enabledBody = (await enableRes.json()) as {
			enabled: boolean;
			connectionState: string;
			clientKeyId: string;
			entitlement?: { plan: string; status: string };
			link?: { id: string; url?: string; passcode?: string; hasPasscode: boolean; mode: string };
			links: Array<{ id: string; url?: string; passcode?: string }>;
		};
		expect(enabledBody.enabled).toBe(true);
		expect(enabledBody.connectionState).toBe("connected");
		expect(enabledBody.entitlement?.plan).toBe("free");
		expect(enabledBody.entitlement?.status).toBe("active");
		expect(enabledBody.link?.mode).toBe("fixed");
		expect(enabledBody.link?.url).toMatch(new RegExp(`^${publicUrl}/t/`));
		expect(enabledBody.link?.hasPasscode).toBe(true);
		expect(enabledBody.link?.passcode).toMatch(/^\d{6}$/);

		// 验证配置文件 0600 权限（POSIX）且状态接口不泄漏 clientSecret
		const configPath = join(local1.dataDir, "remote-tunnel.json");
		const persistedRaw = JSON.parse(readFileSync(configPath, "utf8")) as {
			clientSecret: string;
			fixedLink?: { url: string; passcode?: string };
		};
		expect(persistedRaw.clientSecret.length).toBeGreaterThan(20);
		expect(persistedRaw.fixedLink?.passcode).toBe(enabledBody.link?.passcode);
		expect(JSON.stringify(enabledBody)).not.toContain(persistedRaw.clientSecret);
		if (process.platform !== "win32") {
			expect(statSync(configPath).mode & 0o777).toBe(0o600);
		}

		// 3. 访客通过固定链接：无口令 401，带 6 位随机访问码兑换 capability 并访问本机业务接口
		const fixedUrl = enabledBody.link!.url!;
		const fixedPasscode = enabledBody.link!.passcode!;
		const noPassRes = await fetch(fixedUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "",
		});
		expect(noPassRes.status).toBe(401);

		const redeemRes = await fetch(fixedUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: `passcode=${encodeURIComponent(fixedPasscode)}`,
		});
		expect(redeemRes.status).toBe(200);
		const wrapperHtml = await redeemRes.text();
		expect(wrapperHtml).not.toContain("__desktop_open");
		expect(wrapperHtml).toContain("__tunnel_close");
		const capMatch = wrapperHtml.match(/\/device\/t-[a-f0-9]{24}\/__relay\/[a-f0-9]{64}\//);
		expect(capMatch).toBeTruthy();
		const capLocation = capMatch![0];

		const helloRes = await fetch(`${publicUrl}${capLocation}api/hello`);
		expect(helloRes.status).toBe(200);
		expect(await helloRes.json()).toEqual({ ok: true, from: "local-len" });

		// 4. 访客尝试访问本机远程管理与设备中心接口必须被阻断（403 且带精确错误码）
		const blockedRemote = await fetch(`${publicUrl}${capLocation}api/remote-access/status`);
		expect(blockedRemote.status).toBe(403);
		const blockedRemoteBody = (await blockedRemote.json()) as { error: string; code: string };
		expect(blockedRemoteBody.code).toBe("remote_access_local_only");
		const blockedDc = await fetch(`${publicUrl}${capLocation}api/device-center/probe`);
		expect(blockedDc.status).toBe(403);

		// 5. 访客上报线路 p2p → 本机 status 实时反映
		const routeRes = await fetch(`${publicUrl}${capLocation}__tunnel_route`, {
			method: "POST",
			headers: { origin: publicUrl, "content-type": "application/json" },
			body: JSON.stringify({ route: "p2p" }),
		});
		expect(routeRes.status).toBe(204);
		await new Promise((resolve) => setTimeout(resolve, 40));
		const statusAfterRoute = (await (
			await fetch(`${local1.localOrigin}/api/remote-access/status`, { headers: authHeader })
		).json()) as { route: string };
		expect(statusAfterRoute.route).toBe("p2p");

		// 6. 轮换链接：旧链永久失效，新链可用且落盘更新
		const oldId = enabledBody.link!.id;
		const rotateRes = await fetch(`${local1.localOrigin}/api/remote-access/links/${oldId}/rotate`, {
			method: "POST",
			headers: authHeader,
			body: JSON.stringify({}),
		});
		expect(rotateRes.status).toBe(200);
		const rotatedBody = (await rotateRes.json()) as { link: { id: string; url: string } };
		expect(rotatedBody.link.url).not.toBe(fixedUrl);
		const oldAfterRotate = await fetch(fixedUrl);
		expect(oldAfterRotate.status).toBe(410);

		// 7. 模拟重启：关闭旧 manager，在同一 dataDir 重建并 startIfEnabled，原固定链 URL 自动恢复
		local1.manager.close();
		await new Promise<void>((resolve) => local1.server.close(() => resolve()));

		const local2 = await startLocalLenApp({ relayUrl: publicUrl, dataDir: local1.dataDir, authToken });
		await local2.manager.startIfEnabled();
		const restoredStatus = await (async () => {
			let last: { connectionState: string; links: Array<{ id: string; url?: string; passcode?: string }> } | undefined;
			for (let i = 0; i < 40; i++) {
				const res = await fetch(`${local2.localOrigin}/api/remote-access/status`, { headers: authHeader });
				last = (await res.json()) as {
					connectionState: string;
					links: Array<{ id: string; url?: string; passcode?: string }>;
				};
				if (last.connectionState === "connected" && last.links.length > 0) break;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			return last;
		})();
		expect(restoredStatus?.connectionState).toBe("connected");
		expect(restoredStatus?.links[0]?.id).toBe(rotatedBody.link.id);
		expect(restoredStatus?.links[0]?.url).toBe(rotatedBody.link.url);
		expect(restoredStatus?.links[0]?.passcode).toBe(fixedPasscode);

		// 8. 关闭远程访问
		const disableRes = await fetch(`${local2.localOrigin}/api/remote-access/disable`, {
			method: "POST",
			headers: authHeader,
		});
		expect(disableRes.status).toBe(200);
		const disabledBody = (await disableRes.json()) as { enabled: boolean; connectionState: string };
		expect(disabledBody.enabled).toBe(false);
		expect(disabledBody.connectionState).toBe("disabled");
	});

	it("存储防损坏：未知未来版本 remote-tunnel.json 返回 503 storage_blocked 且原文件不被覆盖", async () => {
		const { publicUrl } = await startManagedRelay();
		const dataDir = tempDir("len-e2e-foreign-");
		const file = join(dataDir, "remote-tunnel.json");
		const foreignContent = JSON.stringify({ schemaVersion: 99, enabled: true, futureField: "keep-me" });
		writeFileSync(file, foreignContent, "utf8");

		const local = await startLocalLenApp({ relayUrl: publicUrl, dataDir });
		const res = await fetch(`${local.localOrigin}/api/remote-access/status`);
		expect(res.status).toBe(503);
		const body = (await res.json()) as { error: string };
		expect(body.error).toBe("storage_blocked");
		// 确认原文件毫发无损
		expect(readFileSync(file, "utf8")).toBe(foreignContent);
	});

	it("禁止通过 PUT /api/remote-access/config 或 POST /api/remote-access/enable 修改中继地址，均返回 403 relay_url_locked", async () => {
		const { publicUrl } = await startManagedRelay();
		const local = await startLocalLenApp({ relayUrl: publicUrl, envRelayUrl: "" });
		const putRes = await fetch(`${local.localOrigin}/api/remote-access/config`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ relayUrl: "https://other.example.com" }),
		});
		expect(putRes.status).toBe(403);
		expect(((await putRes.json()) as { error: string }).error).toBe("relay_url_locked");

		const enableRes = await fetch(`${local.localOrigin}/api/remote-access/enable`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ relayUrl: "https://other.example.com" }),
		});
		expect(enableRes.status).toBe(403);
		expect(((await enableRes.json()) as { error: string }).error).toBe("relay_url_locked");
	});

	it("固定链接 DELETE /api/remote-access/links/:id 返回 400 fixed_link_cannot_revoke，临时链接可正常撤销", async () => {
		const { publicUrl } = await startManagedRelay();
		const local = await startLocalLenApp({ relayUrl: publicUrl });

		const enableRes = await fetch(`${local.localOrigin}/api/remote-access/enable`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "fixed", passcodeMode: "none" }),
		});
		expect(enableRes.status).toBe(200);
		const enabled = (await enableRes.json()) as { link?: { id: string } };
		const fixedId = enabled.link!.id;

		// 固定链接禁止撤销
		const revokeFixedRes = await fetch(`${local.localOrigin}/api/remote-access/links/${fixedId}`, {
			method: "DELETE",
		});
		expect(revokeFixedRes.status).toBe(400);
		expect(((await revokeFixedRes.json()) as { error: string }).error).toBe("fixed_link_cannot_revoke");

		// 新建临时链接并撤销应成功
		const createTempRes = await fetch(`${local.localOrigin}/api/remote-access/links`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "temporary", ttlMs: 3600_000, passcodeMode: "none" }),
		});
		expect(createTempRes.status).toBe(201);
		const temp = (await createTempRes.json()) as { link: { id: string } };

		const revokeTempRes = await fetch(`${local.localOrigin}/api/remote-access/links/${temp.link.id}`, {
			method: "DELETE",
		});
		expect(revokeTempRes.status).toBe(200);
		expect(((await revokeTempRes.json()) as { revoked: boolean }).revoked).toBe(true);
	});
});
