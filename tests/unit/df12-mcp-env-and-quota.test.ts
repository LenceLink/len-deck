import { afterEach, describe, expect, it, vi } from "vitest";
import { McpBridge, McpClient, expandEnvVars } from "../../server/mcp-bridge.js";
import {
	buildAllowedBaseEnv,
	buildMcpSpawnEnv,
	expandEnvVarsFrom,
	isSensitiveEnvKey,
} from "../../server/mcp-env-sanitizer.js";
import { resolveMaxMcpClients, resolveMaxTerminals } from "../../server/resource-quotas.js";

const BASE_ENV: Record<string, string> = {
	PATH: "/usr/bin:/bin",
	HOME: "/root",
	USER: "root",
	SHELL: "/bin/bash",
	LANG: "zh_CN.UTF-8",
	LC_ALL: "zh_CN.UTF-8",
	TERM: "xterm-256color",
	TMPDIR: "/tmp",
	HTTPS_PROXY: "http://127.0.0.1:7890",
	NO_PROXY: "localhost",
	NODE_OPTIONS: "--max-old-space-size=4096",
	SYSTEMROOT: "C:\\Windows",
	APPDATA: "C:\\Users\\me\\AppData\\Roaming",
	XDG_CONFIG_HOME: "/root/.config",
	OPENAI_API_KEY: "sk-openai-secret",
	AWS_SECRET_ACCESS_KEY: "aws-secret",
	AWS_ACCESS_KEY_ID: "aws-access",
	GITHUB_TOKEN: "ghp_secret",
	DB_PASSWORD: "db-password",
	PI_WEB_TOKEN: "web-token",
	MY_PRIVATE_KEY: "private-key",
	SESSION_COOKIE: "cookie-value",
	TEST_MCP_KEY: "non-sensitive-key",
	PI_MCP_ENV_ALLOW: "",
	PI_MCP_ENV_PASSTHROUGH: "",
};

const SENSITIVE_KEYS = [
	"OPENAI_API_KEY",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_ACCESS_KEY_ID",
	"GITHUB_TOKEN",
	"DB_PASSWORD",
	"PI_WEB_TOKEN",
	"MY_PRIVATE_KEY",
	"SESSION_COOKIE",
	"STRIPE_SECRET_KEY",
	"JWT_SECRET_KEY",
];

describe("DF-12 MCP 环境净化", () => {
	it("isSensitiveEnvKey 命中敏感键模式且不误伤普通业务键", () => {
		for (const key of SENSITIVE_KEYS) {
			expect(isSensitiveEnvKey(key), key).toBe(true);
		}
		for (const key of ["PATH", "HOME", "HTTPS_PROXY", "SYSTEMROOT", "LANG", "TEST_MCP_KEY", "NODE_OPTIONS"]) {
			expect(isSensitiveEnvKey(key), key).toBe(false);
		}
	});

	it("补充敏感键模式覆盖 CREDENTIALS/AUTHORIZATION/PAT/ENCRYPTION|SIGNING|MASTER KEY", () => {
		for (const key of [
			"GOOGLE_APPLICATION_CREDENTIALS",
			"HTTP_AUTHORIZATION",
			"GITHUB_PAT",
			"ENCRYPTION_KEY",
			"SIGNING_KEY",
			"MASTER_KEY",
			"FOO_SIGNING_KEY",
		]) {
			expect(isSensitiveEnvKey(key), key).toBe(true);
		}
		for (const key of ["COMPAT", "AUTHOR", "PATH", "TEST_MCP_KEY"]) {
			expect(isSensitiveEnvKey(key), key).toBe(false);
		}
	});

	it("buildMcpSpawnEnv 默认剔除敏感键，同时保留系统/代理/Windows 变量", () => {
		const env = buildMcpSpawnEnv(undefined, BASE_ENV);
		for (const key of SENSITIVE_KEYS) {
			expect(env, key).not.toHaveProperty(key);
		}
		for (const key of [
			"PATH",
			"HOME",
			"USER",
			"SHELL",
			"LANG",
			"LC_ALL",
			"TERM",
			"TMPDIR",
			"HTTPS_PROXY",
			"NO_PROXY",
			"NODE_OPTIONS",
			"SYSTEMROOT",
			"APPDATA",
			"XDG_CONFIG_HOME",
			"TEST_MCP_KEY",
		]) {
			expect(env[key], key).toBe(BASE_ENV[key]);
		}
	});

	it("buildMcpSpawnEnv 合并 spec.env：字面值保留，占位符只按允许集合展开", () => {
		const env = buildMcpSpawnEnv(
			{
				EXPLICIT_TOKEN: "literal-token",
				COMPOSED: "key=${TEST_MCP_KEY};leak=${OPENAI_API_KEY};missing=${NOT_EXIST}",
			},
			BASE_ENV,
		);
		expect(env.EXPLICIT_TOKEN).toBe("literal-token");
		expect(env.COMPOSED).toBe("key=non-sensitive-key;leak=;missing=");
	});

	it("expandEnvVarsFrom 拒绝未放行的敏感变量、允许非敏感变量", () => {
		const allowed = buildAllowedBaseEnv(BASE_ENV);
		expect(expandEnvVarsFrom("${OPENAI_API_KEY}", allowed)).toBe("");
		expect(expandEnvVarsFrom("${PI_WEB_TOKEN}", allowed)).toBe("");
		expect(expandEnvVarsFrom("${GITHUB_TOKEN}", allowed)).toBe("");
		expect(expandEnvVarsFrom("${TEST_MCP_KEY}", allowed)).toBe("non-sensitive-key");
		expect(expandEnvVarsFrom("${PATH}", allowed)).toBe("/usr/bin:/bin");
	});

	it("PI_MCP_ENV_ALLOW 白名单显式放行指定敏感键", () => {
		const base = { ...BASE_ENV, PI_MCP_ENV_ALLOW: "OPENAI_API_KEY, pi_web_token" };
		const allowed = buildAllowedBaseEnv(base);
		expect(allowed.OPENAI_API_KEY).toBe("sk-openai-secret");
		expect(allowed.PI_WEB_TOKEN).toBe("web-token");
		expect(allowed).not.toHaveProperty("GITHUB_TOKEN");
		expect(allowed).not.toHaveProperty("DB_PASSWORD");
		expect(expandEnvVarsFrom("${OPENAI_API_KEY}/${GITHUB_TOKEN}", allowed)).toBe("sk-openai-secret/");
		const env = buildMcpSpawnEnv({ A: "${OPENAI_API_KEY}", B: "${GITHUB_TOKEN}" }, base);
		expect(env.A).toBe("sk-openai-secret");
		expect(env.B).toBe("");
	});

	it("PI_MCP_ENV_PASSTHROUGH=1 灰度回退原样透传全部环境变量", () => {
		const base = { ...BASE_ENV, PI_MCP_ENV_PASSTHROUGH: "1" };
		const allowed = buildAllowedBaseEnv(base);
		for (const key of SENSITIVE_KEYS) {
			expect(allowed[key], key).toBe(BASE_ENV[key]);
		}
		const env = buildMcpSpawnEnv({ A: "${OPENAI_API_KEY}" }, base);
		expect(env.A).toBe("sk-openai-secret");
	});
});

describe("DF-12 expandEnvVars 兼容签名", () => {
	const saved: Record<string, string | undefined> = {};
	const keys = ["DF12_PLAIN_VAR", "OPENAI_API_KEY", "PI_WEB_TOKEN"];
	afterEach(() => {
		for (const key of keys) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it("不传 sourceEnv 时默认走净化后的允许集合", () => {
		for (const key of keys) saved[key] = process.env[key];
		process.env.DF12_PLAIN_VAR = "plain-value";
		process.env.OPENAI_API_KEY = "sk-should-not-leak";
		process.env.PI_WEB_TOKEN = "web-token-should-not-leak";
		expect(expandEnvVars("${DF12_PLAIN_VAR}")).toBe("plain-value");
		expect(expandEnvVars("${OPENAI_API_KEY}")).toBe("");
		expect(expandEnvVars("${PI_WEB_TOKEN}")).toBe("");
	});

	it("传入 sourceEnv 时按该集合展开", () => {
		expect(expandEnvVars("${OPENAI_API_KEY}", { OPENAI_API_KEY: "explicit" })).toBe("explicit");
		expect(expandEnvVars("${MISSING_KEY}", {})).toBe("");
	});
});

describe("DF-12 HTTP MCP headers 环境变量展开净化", () => {
	const keys = ["DF12_HTTP_SECRET", "DF12_HTTP_PLAIN"];
	const saved: Record<string, string | undefined> = {};
	afterEach(() => {
		vi.unstubAllGlobals();
		for (const key of keys) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	it("requestHttp 与 sendHttpNotification 不展开宿主敏感环境变量", async () => {
		for (const key of keys) saved[key] = process.env[key];
		process.env.DF12_HTTP_SECRET = "top-secret";
		process.env.DF12_HTTP_PLAIN = "plain-value";
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		const client = new McpClient(
			"http-srv",
			{
				url: "https://mcp.example.test/rpc",
				headers: {
					authorization: "Bearer static-token",
					"X-Secret": "${DF12_HTTP_SECRET}",
					"X-Plain": "${DF12_HTTP_PLAIN}",
				},
			},
			() => {},
		);
		try {
			const internals = client as unknown as {
				requestHttp: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
				sendHttpNotification: (method: string, params: Record<string, unknown>) => Promise<void>;
			};
			await internals.requestHttp("tools/list", {}, 1000);
			await internals.sendHttpNotification("notifications/x", {});
			for (const call of fetchMock.mock.calls as unknown as Array<[string, { headers: Record<string, string> }]>) {
				expect(call[1].headers["X-Secret"]).toBe("");
				expect(call[1].headers["X-Plain"]).toBe("plain-value");
			}
		} finally {
			client.close();
		}
	});
});

describe("DF-12 MCP reload 配额保护与回退", () => {
	const savedMax = process.env.PI_MAX_MCP_CLIENTS;
	afterEach(() => {
		if (savedMax === undefined) delete process.env.PI_MAX_MCP_CLIENTS;
		else process.env.PI_MAX_MCP_CLIENTS = savedMax;
	});

	const makeClient = (
		name: string,
		lastUsedAt: number,
		spec: Record<string, unknown> = { command: "old" },
		extra: Record<string, unknown> = {},
	) => ({
		name,
		spec,
		isHttp: false,
		isBusy: false,
		isClosed: false,
		lastUsedAt,
		close: vi.fn(),
		getTools: () => [],
		updateSpec: vi.fn(),
		...extra,
	});

	it("reload 期间待替换的 previous 纳入 quotaProtected，不被配额回收误杀", async () => {
		process.env.PI_MAX_MCP_CLIENTS = "4";
		const bridge = new McpBridge("/tmp/df12-mcp-reload", undefined, {
			specOverride: [{ name: "srv", spec: { command: "new" } }],
		});
		const previous = makeClient("srv", 0, { command: "old" });
		const idle1 = makeClient("idle-1", 1, { command: "x" });
		const idle2 = makeClient("idle-2", 2, { command: "x" });
		const idle3 = makeClient("idle-3", 3, { command: "x" });
		(bridge as any).clients = [previous, idle1, idle2, idle3];
		let protectedDuringStart = false;
		(bridge as any).startOne = vi.fn(async () => {
			protectedDuringStart = (bridge as any).quotaProtected.has(previous);
			(bridge as any).enforceClientQuota("srv");
			return null;
		});
		await (bridge as any).reloadOnce();
		expect(protectedDuringStart).toBe(true);
		expect(previous.close).not.toHaveBeenCalled();
		expect(idle1.close).toHaveBeenCalledTimes(1);
		expect((bridge as any).quotaProtected.size).toBe(0);
		bridge.dispose();
	});

	it("启动失败回退前检查 previous 未关闭，已关闭则不回填", async () => {
		const bridge = new McpBridge("/tmp/df12-mcp-reload", undefined, {
			specOverride: [{ name: "srv", spec: { command: "new" } }],
		});
		const previous = makeClient("srv", 0, { command: "old" });
		(bridge as any).clients = [previous];
		(bridge as any).startOne = vi.fn(async () => {
			previous.isClosed = true;
			return null;
		});
		const summary = await (bridge as any).reloadOnce();
		expect(summary.kept).toBe(0);
		expect(summary.failed).toBe(1);
		expect((bridge as any).clients).toEqual([]);
		bridge.dispose();
	});

	it("reload 异常 reject 时 finally 清空 quotaProtected", async () => {
		const bridge = new McpBridge("/tmp/df12-mcp-reload", undefined, {
			specOverride: [{ name: "srv", spec: { command: "new" } }],
		});
		const previous = makeClient("srv", 0, { command: "old" });
		(bridge as any).clients = [previous];
		(bridge as any).startOne = vi.fn(async () => {
			expect((bridge as any).quotaProtected.has(previous)).toBe(true);
			throw new Error("boom");
		});
		await expect((bridge as any).reloadOnce()).rejects.toThrow("boom");
		expect((bridge as any).quotaProtected.size).toBe(0);
		bridge.dispose();
	});
});

describe("DF-12 全局配额解析", () => {
	it("resolveMaxTerminals 默认 16 并钳制到 [2, 128]", () => {
		expect(resolveMaxTerminals({})).toBe(16);
		expect(resolveMaxTerminals({ PI_MAX_TERMINALS: "24" })).toBe(24);
		expect(resolveMaxTerminals({ PI_MAX_TERMINALS: "1" })).toBe(2);
		expect(resolveMaxTerminals({ PI_MAX_TERMINALS: "999" })).toBe(128);
		expect(resolveMaxTerminals({ PI_MAX_TERMINALS: "abc" })).toBe(16);
		expect(resolveMaxTerminals({ PI_MAX_TERMINALS: "" })).toBe(16);
	});

	it("resolveMaxMcpClients 默认 32 并钳制到 [4, 256]", () => {
		expect(resolveMaxMcpClients({})).toBe(32);
		expect(resolveMaxMcpClients({ PI_MAX_MCP_CLIENTS: "48" })).toBe(48);
		expect(resolveMaxMcpClients({ PI_MAX_MCP_CLIENTS: "1" })).toBe(4);
		expect(resolveMaxMcpClients({ PI_MAX_MCP_CLIENTS: "999" })).toBe(256);
		expect(resolveMaxMcpClients({ PI_MAX_MCP_CLIENTS: "xyz" })).toBe(32);
		expect(resolveMaxMcpClients({ PI_MAX_MCP_CLIENTS: "-5" })).toBe(4);
	});
});

describe("DF-12 MCP 客户端配额回收", () => {
	const savedMax = process.env.PI_MAX_MCP_CLIENTS;
	afterEach(() => {
		if (savedMax === undefined) delete process.env.PI_MAX_MCP_CLIENTS;
		else process.env.PI_MAX_MCP_CLIENTS = savedMax;
	});

	it("超限时回收最久未使用的空闲 stdio 客户端，跳过活跃客户端", () => {
		process.env.PI_MAX_MCP_CLIENTS = "4";
		const bridge = new McpBridge("/tmp/df12-mcp-quota", undefined, { specOverride: [] });
		const make = (name: string, lastUsedAt: number, extra: Record<string, unknown> = {}) => ({
			name,
			isHttp: false,
			isBusy: false,
			isClosed: false,
			lastUsedAt,
			close: vi.fn(),
			...extra,
		});
		const busyOldest = make("busy-oldest", 1, { isBusy: true });
		const idleOld = make("idle-old", 2);
		const idleNew = make("idle-new", 3);
		const httpOld = make("http-old", 0, { isHttp: true });
		(bridge as any).clients = [busyOldest, idleOld, idleNew, httpOld];

		(bridge as any).enforceClientQuota("next");

		expect(idleOld.close).toHaveBeenCalledTimes(1);
		expect((bridge as any).clients.map((c: { name: string }) => c.name)).toEqual([
			"busy-oldest",
			"idle-new",
			"http-old",
		]);
		expect(busyOldest.close).not.toHaveBeenCalled();
		expect(httpOld.close).not.toHaveBeenCalled();
		bridge.dispose();
	});

	it("无空闲 stdio 客户端时软限制放行且不关闭任何客户端", () => {
		process.env.PI_MAX_MCP_CLIENTS = "4";
		const bridge = new McpBridge("/tmp/df12-mcp-quota", undefined, { specOverride: [] });
		const make = (name: string) => ({
			name,
			isHttp: false,
			isBusy: true,
			isClosed: false,
			lastUsedAt: 1,
			close: vi.fn(),
		});
		const active = [make("a"), make("b"), make("c"), make("d")];
		(bridge as any).clients = active;

		(bridge as any).enforceClientQuota("next");

		expect((bridge as any).clients).toHaveLength(4);
		for (const c of active) expect(c.close).not.toHaveBeenCalled();
		bridge.dispose();
	});
});
