import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	configureBillionContextManager,
	DEFAULT_EXTERNAL_BILI_PORTS,
	ensureBillionContextProxyReady,
	getBillionContextProxyState,
	resolveAgyProxyEnv,
} from "../../server/universal/billion-context-proxy.js";
import { getBiliAdminBaseUrl } from "../../server/universal/agy-session-sync.js";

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
});
