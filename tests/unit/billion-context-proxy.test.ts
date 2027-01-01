import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	configureBillionContextManager,
	DEFAULT_EXTERNAL_BILI_PORTS,
	ensureBillionContextProxyReady,
	getBillionContextProxyState,
	resolveAgyProxyEnv,
} from "../../server/domains/billion-context-proxy.js";
import { getBiliAdminBaseUrl } from "../../server/universal/agy/agy-session-sync.js";

async function allocateUnusedPort(): Promise<number> {
	const srv = net.createServer();
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
	const port = (srv.address() as AddressInfo).port;
	await new Promise<void>((resolve) => srv.close(() => resolve()));
	return port;
}

describe("billion-context-proxy external reuse and admin URL sync", () => {
	const origEnv = {
		PI_WEB_BILI_URL: process.env.PI_WEB_BILI_URL,
		PI_WEB_BILI_PORT: process.env.PI_WEB_BILI_PORT,
		PI_BILI_URL: process.env.PI_BILI_URL,
		CLOUD_CODE_URL: process.env.CLOUD_CODE_URL,
	};

	afterEach(() => {
		configureBillionContextManager({ isEnabled: () => false });
		for (const [k, v] of Object.entries(origEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	it("includes 18787, 18788, and 8787 in default external probe order", () => {
		expect([...DEFAULT_EXTERNAL_BILI_PORTS]).toEqual([18787, 18788, 8787]);
	});

	it("reuses external bili via probeBiliStats and syncs getBiliAdminBaseUrl to active port", async () => {
		delete process.env.PI_WEB_BILI_URL;
		delete process.env.PI_BILI_URL;

		const server = http.createServer((req, res) => {
			if (req.url === "/__bili/stats") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ sessions: [] }));
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const port = (server.address() as AddressInfo).port;
		process.env.PI_WEB_BILI_PORT = String(port);

		try {
			const endpoint = await ensureBillionContextProxyReady();
			expect(endpoint.port).toBe(port);
			expect(getBillionContextProxyState().reused).toBe(true);
			expect(getBillionContextProxyState().port).toBe(port);
			expect(getBiliAdminBaseUrl()).toBe(`http://127.0.0.1:${port}`);

			process.env.PI_BILI_URL = "http://127.0.0.1:19999/";
			expect(getBiliAdminBaseUrl()).toBe("http://127.0.0.1:19999");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("throws instead of spawning a local bili process when external bili is unreachable", async () => {
		delete process.env.PI_WEB_BILI_URL;
		delete process.env.PI_WEB_BILI_PORT;
		const deadPort = await allocateUnusedPort();

		await expect(ensureBillionContextProxyReady({ probePorts: [deadPort] })).rejects.toThrow(
			/未探测到运行中的外部 bili 代理/,
		);
		const state = getBillionContextProxyState();
		expect(state.running).toBe(false);
		expect(state.pid).toBeNull();
		expect(state.port).toBe(0);
	});

	it("skips probing and returns direct env when billion-context switch is disabled", async () => {
		const deadPort = await allocateUnusedPort();
		process.env.PI_WEB_BILI_URL = `http://127.0.0.1:${deadPort}`;
		configureBillionContextManager({ isEnabled: () => false });

		const res = await resolveAgyProxyEnv();
		expect(res.enabled).toBe(false);
		expect(res.proxyKey).toBe("");

		configureBillionContextManager({ isEnabled: () => true });
		await expect(resolveAgyProxyEnv()).rejects.toThrow(/未探测到运行中的外部 bili 代理/);
	});

	it("prefers /__bili/health and handles /__bili/stats payloads larger than 64KB", async () => {
		delete process.env.PI_WEB_BILI_URL;
		delete process.env.PI_WEB_BILI_PORT;

		const healthServer = http.createServer((req, res) => {
			if (req.url === "/__bili/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.1.216", pid: 12345 }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => healthServer.listen(0, "127.0.0.1", () => resolve()));
		const healthPort = (healthServer.address() as AddressInfo).port;
		try {
			const endpoint = await ensureBillionContextProxyReady({ probePorts: [healthPort] });
			expect(endpoint.port).toBe(healthPort);
		} finally {
			await new Promise<void>((resolve) => healthServer.close(() => resolve()));
		}

		// 验证回退到 /__bili/stats 时，超过 64KB（~110KB）的合法 JSON 不会被截断误判
		const largePayload = JSON.stringify({
			sessions: Array.from({ length: 1200 }, (_, i) => ({
				id: `sess-${i}`,
				note: "x".repeat(64),
			})),
		});
		expect(Buffer.byteLength(largePayload, "utf-8")).toBeGreaterThan(65536);

		const statsServer = http.createServer((req, res) => {
			if (req.url === "/__bili/stats") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(largePayload);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => statsServer.listen(0, "127.0.0.1", () => resolve()));
		const statsPort = (statsServer.address() as AddressInfo).port;
		try {
			const endpoint = await ensureBillionContextProxyReady({ probePorts: [statsPort] });
			expect(endpoint.port).toBe(statsPort);
		} finally {
			await new Promise<void>((resolve) => statsServer.close(() => resolve()));
		}
	});

	it("开关关闭时移除父进程继承的 CLOUD_CODE_URL，确保 agy 直连上游", async () => {
		process.env.CLOUD_CODE_URL = "http://127.0.0.1:18788/bili/https://daily-cloudcode-pa.googleapis.com";
		configureBillionContextManager({ isEnabled: () => false });
		const res = await resolveAgyProxyEnv();
		expect(res.enabled).toBe(false);
		expect(res.proxyKey).toBe("");
		expect(res.env.CLOUD_CODE_URL).toBeUndefined();
	});

	it("探活超时时短暂退避重试一次，应对 bili 短暂事件循环阻塞", async () => {
		delete process.env.PI_WEB_BILI_URL;
		delete process.env.PI_WEB_BILI_PORT;

		let healthCount = 0;
		const server = http.createServer((req, res) => {
			if (req.url === "/__bili/health") {
				healthCount += 1;
				if (healthCount === 1) {
					// 首次故意挂起触发超时
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.1.999", pid: 12345 }));
				return;
			}
			if (req.url === "/__bili/stats") {
				// 首次回退 stats 同样挂起触发超时
				return;
			}
			res.writeHead(404);
			res.end();
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const port = (server.address() as AddressInfo).port;
		try {
			const endpoint = await ensureBillionContextProxyReady({
				probePorts: [port],
				probeTimeoutMs: 50,
				retryDelayMs: 20,
			});
			expect(endpoint.port).toBe(port);
			expect(healthCount).toBe(2);
		} finally {
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
