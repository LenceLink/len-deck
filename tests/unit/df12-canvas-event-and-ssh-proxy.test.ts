import { describe, expect, it } from "vitest";
import {
	CanvasConcurrencyPool,
	resolveCanvasMaxConcurrency,
	waitForCanvasTurnComplete,
	type TurnCompleteSubscribable,
} from "../../server/canvas/turn-waiter.js";
import { createScopedPluginSshProxy, PluginSshPermissionError } from "../../server/plugin-ssh-proxy.js";

describe("DF-12 画布事件化等待", () => {
	it("onTurnComplete 事件触发后 < 100ms 立即返回，无需等待 1200ms 轮询", async () => {
		let listener: (() => void) | undefined;
		let streaming = true;
		const cs: TurnCompleteSubscribable = {
			onTurnComplete: (fn) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
		};
		const started = Date.now();
		setTimeout(() => {
			streaming = false;
			listener?.();
		}, 30);
		await waitForCanvasTurnComplete(cs, {
			signal: new AbortController().signal,
			maxWaitMs: 5000,
			fallbackPollMs: 1200,
			checkState: () => ({ isStreaming: streaming }),
		});
		expect(Date.now() - started).toBeLessThan(100);
	});

	it("AbortSignal 触发时立即唤醒中断", async () => {
		const controller = new AbortController();
		const started = Date.now();
		const pending = waitForCanvasTurnComplete(
			{ onTurnComplete: () => () => {} },
			{
				signal: controller.signal,
				maxWaitMs: 60_000,
				fallbackPollMs: 1200,
				checkState: () => ({ isStreaming: true }),
			},
		);
		setTimeout(() => controller.abort(), 30);
		await expect(pending).rejects.toMatchObject({ canvasMessage: { key: "canvas.runtime.error.aborted" } });
		expect(Date.now() - started).toBeLessThan(100);
	});

	it("无 onTurnComplete 时按 fallbackPollMs 轮询并抛出 turnError", async () => {
		let calls = 0;
		await expect(
			waitForCanvasTurnComplete(
				{},
				{
					signal: new AbortController().signal,
					maxWaitMs: 5000,
					fallbackPollMs: 20,
					checkState: () => {
						calls++;
						return { isStreaming: false, turnError: "boom" };
					},
				},
			),
		).rejects.toMatchObject({ canvasMessage: { key: "canvas.runtime.error.engineFailed" } });
		expect(calls).toBe(1);
	});

	it("resolveCanvasMaxConcurrency 默认 2 核上限并钳制 [1,16]", () => {
		expect(resolveCanvasMaxConcurrency({}, 8)).toBe(2);
		expect(resolveCanvasMaxConcurrency({}, 1)).toBe(1);
		expect(resolveCanvasMaxConcurrency({ PI_CANVAS_MAX_CONCURRENCY: "4" }, 8)).toBe(4);
		expect(resolveCanvasMaxConcurrency({ PI_CANVAS_MAX_CONCURRENCY: "99" }, 8)).toBe(16);
		expect(resolveCanvasMaxConcurrency({ PI_CANVAS_MAX_CONCURRENCY: "0" }, 8)).toBe(1);
		expect(resolveCanvasMaxConcurrency({ PI_CANVAS_MAX_CONCURRENCY: "abc" }, 8)).toBe(2);
	});

	it("CanvasConcurrencyPool 同时保证同 workspaceKey 串行与全局并发上限", async () => {
		const pool = new CanvasConcurrencyPool(2);
		let active = 0;
		let maxActive = 0;
		const task = async () => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((r) => setTimeout(r, 25));
			active--;
		};
		await Promise.all([pool.run("ws-a", task), pool.run("ws-b", task), pool.run("ws-c", task), pool.run("ws-d", task)]);
		expect(maxActive).toBe(2);
		expect(active).toBe(0);

		const serial = new CanvasConcurrencyPool(4);
		let inKey = 0;
		let maxInKey = 0;
		const sameKeyTask = async () => {
			inKey++;
			maxInKey = Math.max(maxInKey, inKey);
			await new Promise((r) => setTimeout(r, 15));
			inKey--;
		};
		await Promise.all([
			serial.run("ws-x", sameKeyTask),
			serial.run("ws-x", sameKeyTask),
			serial.run("ws-x", sameKeyTask),
		]);
		expect(maxInKey).toBe(1);
	});

	it("CanvasConcurrencyPool 排队等待可被 AbortSignal 取消", async () => {
		const pool = new CanvasConcurrencyPool(1);
		const release = await pool.acquire("ws-a");
		const controller = new AbortController();
		const pending = pool.acquire("ws-b", controller.signal);
		controller.abort(new Error("stop"));
		await expect(pending).rejects.toThrow("stop");
		release();
	});
});

describe("DF-12 插件侧权限裁剪 SSH Proxy", () => {
	it("默认允许只读，拒绝写入与执行", async () => {
		const calls: string[] = [];
		const service = {
			listHosts: () => {
				calls.push("listHosts");
				return [{ id: "h1" }];
			},
			getHostStatus: (id: string) => {
				calls.push(`status:${id}`);
				return { id, connected: true };
			},
			sftpStat: async (uri: string, path: string) => ({
				uri,
				path,
				isDirectory: false,
				isFile: true,
				size: 1,
				mtime: 0,
			}),
			sftpReadFile: async (_uri: string, path: string) => ({ data: Buffer.from(path), size: path.length }),
			sftpWriteFile: async (_uri: string, _path: string, _data: string) => {
				calls.push("write");
			},
			exec: async (cmd: string) => {
				calls.push(`exec:${cmd}`);
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const proxy = createScopedPluginSshProxy(service);
		expect(proxy.listHosts()).toEqual([{ id: "h1" }]);
		expect(proxy.getHostStatus("h1").connected).toBe(true);
		await expect(proxy.sftpReadFile("ssh://u@h1:22/a", "/a")).resolves.toMatchObject({ size: 2 });
		expect(() => proxy.sftpWriteFile("ssh://u@h1:22/a", "/a", "x")).toThrow(PluginSshPermissionError);
		expect(() => proxy.exec("ls")).toThrow(PluginSshPermissionError);
		expect(calls).not.toContain("write");
	});

	it("支持 allowedHostIds 白名单并拦截越权主机", async () => {
		const service = {
			listHosts: () => ["good.example", "bad.example"],
			getHostStatus: (id: string) => ({ id, connected: true }),
			sftpReadFile: async (uri: string) => ({ data: Buffer.from(uri), size: uri.length }),
		};
		const proxy = createScopedPluginSshProxy(service, { allowedHostIds: ["good.example"] });
		expect(proxy.getHostStatus("good.example").id).toBe("good.example");
		await expect(proxy.sftpReadFile("ssh://u@good.example:22/x")).resolves.toBeTruthy();
		expect(() => proxy.getHostStatus("bad.example")).toThrow(PluginSshPermissionError);
		expect(() => proxy.sftpReadFile("ssh://u@bad.example:22/x")).toThrow(PluginSshPermissionError);
		// 显式传空数组 allowedHostIds: [] 必须 fail-closed，拒绝所有绑定主机的操作
		const emptyWhitelist = createScopedPluginSshProxy(service, { allowedHostIds: [] });
		expect(() => emptyWhitelist.getHostStatus("good.example")).toThrow(PluginSshPermissionError);
	});

	it("显式 allowWrite / allowExec 放开后允许对应操作", async () => {
		const service = {
			sftpWriteFile: async (_uri: string, _path: string, _data: string) => "ok",
			exec: async (cmd: string) => cmd,
		};
		const proxy = createScopedPluginSshProxy(service, { allowWrite: true, allowExec: true });
		await expect(proxy.sftpWriteFile("ssh://u@h:22/a", "/a", "x")).resolves.toBe("ok");
		await expect(proxy.exec("echo hi")).resolves.toBe("echo hi");
	});

	it("门面不泄露非白名单属性、私有字段与 symbol", () => {
		const secretSymbol = Symbol("secret");
		const service = {
			listHosts: () => [],
			getHostStatus: (id: string) => ({ id }),
			connections: new Map([["c1", {}]]),
			credentialCache: new Map([["h1", {}]]),
			secretKey: "top-secret",
			inflightConnects: new Map(),
			getOrConnectHost: () => ({}),
			[secretSymbol]: () => "leak",
		};
		const proxy = createScopedPluginSshProxy(service) as unknown as Record<PropertyKey, unknown>;
		expect(proxy.connections).toBeUndefined();
		expect(proxy.credentialCache).toBeUndefined();
		expect(proxy.secretKey).toBeUndefined();
		expect(proxy.inflightConnects).toBeUndefined();
		expect(proxy.getOrConnectHost).toBeUndefined();
		expect(proxy[secretSymbol]).toBeUndefined();
		expect(Object.getOwnPropertySymbols(proxy)).toEqual([]);
		expect(Object.keys(proxy).sort()).toEqual(["getHostStatus", "listHosts"]);
	});

	it("allowedHostIds 校验对象参数里的全部非空候选字段，禁止夹带未授权主机", async () => {
		const calls: string[] = [];
		const service = {
			saveProfile: async (name: string, params: { host: string; profileName?: string }) => {
				calls.push(`${name}:${params.host}`);
			},
		};
		const proxy = createScopedPluginSshProxy(service, { allowWrite: true, allowedHostIds: ["good.example"] });
		// name 在白名单但 params.host 越权，必须拒绝
		expect(() => proxy.saveProfile("good.example", { host: "bad.example" })).toThrow(PluginSshPermissionError);
		// params.profileName 越权，同样拒绝
		expect(() => proxy.saveProfile("good.example", { host: "good.example", profileName: "bad" })).toThrow(
			PluginSshPermissionError,
		);
		// 全部候选字段都在白名单内才放行
		await proxy.saveProfile("good.example", { host: "good.example" });
		expect(calls).toEqual(["good.example:good.example"]);
	});
});
