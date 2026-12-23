import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerFilePreviewRoutes } from "../../server/routes/file-preview-routes.js";

/**
 * 文件预览路由的沙箱响应头必须由真实路由注册器提供。
 *
 * 旧测试从 server/index.ts 截取源码再用 `new Function` 执行，路由抽取后直接失效；
 * 这里改为调用生产 `registerFilePreviewRoutes`，覆盖 /api/file、/api/attachment/:hash、
 * /api/preview 三条入口的 CSP、nosniff、Range/HEAD/304 与 allowJs 分支。
 */
const tempRoot = mkdtempSync(join(tmpdir(), "pi-preview-security-"));
const app = express();
registerFilePreviewRoutes(app, {
	defaultCwd: tempRoot,
	getClientRoot: () => undefined,
	getRemoteSshService: () => ({}) as never,
	resolveWorkspacePath: (root, rel) => ({ abs: join(root, rel) }),
});
writeFileSync(join(tempRoot, "a.xml"), "<root/>", "utf8");
writeFileSync(join(tempRoot, "a.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8");
const server = createServer(app);
let base = "";

beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("server address unavailable");
	base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
	rmSync(tempRoot, { recursive: true, force: true });
});

const PATHS = [
	"/api/file?path=a.xml",
	"/api/attachment/hash",
	"/api/preview/client/a.svg",
	"/api/preview/client/a.xhtml",
	"/api/preview/client/a.xml",
	"/api/preview/client/a.unknown",
];

describe("inline file policy", () => {
	it.each(PATHS)("isolates all MIME types at %s", async (path) => {
		const requests: RequestInit[] = [
			{},
			{ method: "HEAD" },
			{ headers: { Range: "bytes=0-9" } },
			{ headers: { "If-None-Match": '"v1"' } },
		];
		for (const opts of requests) {
			const res = await fetch(base + path, opts);
			expect(res.headers.get("content-security-policy")).toBe("sandbox");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		}
		const res = await fetch(base + path + (path.includes("?") ? "&" : "?") + "allowJs=1");
		expect(res.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("applies the policy before the route handlers (404 still carries the headers)", async () => {
		const res = await fetch(`${base}/api/file?path=missing.xml`);
		expect(res.status).toBe(404);
		expect(res.headers.get("content-security-policy")).toBe("sandbox");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it("never emits allow-same-origin for inline documents", async () => {
		const res = await fetch(`${base}/api/preview/client/a.svg?allowJs=1`);
		const csp = res.headers.get("content-security-policy") ?? "";
		expect(csp).not.toContain("allow-same-origin");
	});

	it("allows bg task logs under the magpie isolated brain dir", async () => {
		// 双路路由模型的任务日志落在 ~/.gemini-magpie/antigravity-cli/brain 下，白名单必须放行
		const fakeHome = mkdtempSync(join(tmpdir(), "pi-bg-log-home-"));
		const taskDir = join(fakeHome, ".gemini-magpie", "antigravity-cli", "brain", "sid1", ".system_generated", "tasks");
		mkdirSync(taskDir, { recursive: true });
		const logFile = join(taskDir, "task-451.log");
		writeFileSync(logFile, "line1\nline2\n", "utf8");
		const prevHome = process.env.HOME;
		process.env.HOME = fakeHome;
		try {
			const res = await fetch(`${base}/api/bg-task-log?path=${encodeURIComponent(logFile)}&lines=60`);
			expect(res.status).toBe(200);
			const data = (await res.json()) as { exists: boolean; lines: string[] };
			expect(data.exists).toBe(true);
			expect(data.lines).toEqual(["line1", "line2"]);
			const byTaskId = await fetch(`${base}/api/bg-task-log?taskId=${encodeURIComponent("sid1/task-451")}&lines=60`);
			expect(byTaskId.status).toBe(200);
			const byIdData = (await byTaskId.json()) as { exists: boolean; lines: string[] };
			expect(byIdData.lines).toEqual(["line1", "line2"]);
		} finally {
			process.env.HOME = prevHome;
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});
});
