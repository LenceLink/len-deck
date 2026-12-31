import { describe, expect, it } from "vitest";
import {
	isPluginWorkerSandboxEnabled,
	PluginSandboxTimeoutError,
	PluginWorkerSandboxHost,
} from "../../server/plugin-worker-sandbox.js";

describe("DF-14 第三方纯 JS 插件 Worker 沙箱 Spike", () => {
	it("特性开关默认关闭，仅显式 PI_PLUGIN_WORKER_SANDBOX=1/true 时开启", () => {
		expect(isPluginWorkerSandboxEnabled({})).toBe(false);
		expect(isPluginWorkerSandboxEnabled({ PI_PLUGIN_WORKER_SANDBOX: "0" })).toBe(false);
		expect(isPluginWorkerSandboxEnabled({ PI_PLUGIN_WORKER_SANDBOX: "1" })).toBe(true);
		expect(isPluginWorkerSandboxEnabled({ PI_PLUGIN_WORKER_SANDBOX: "true" })).toBe(true);
	});

	it("正常加载纯 JS 插件并完成异步工具调用与授权 KV 读写", async () => {
		const kvStore = new Map<string, unknown>([["greeting", "hello"]]);
		const logs: Array<{ level: string; message: string }> = [];
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "demo-pure-js",
			allowedPermissions: ["log", "kv:read", "kv:write"],
			kvStore,
			onLog: (level, message) => logs.push({ level, message }),
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "greet",
						description: "Greet user with KV value",
						async execute(params) {
							const prefix = await ctx.kvGet("greeting");
							await ctx.kvSet("lastUser", params.name);
							await ctx.log("info", "greeted " + params.name);
							return prefix + ", " + params.name;
						},
					});
				};
			`,
		});
		try {
			expect(host.getTools().map((t) => t.name)).toEqual(["greet"]);
			const res = await host.invokeTool("greet", { name: "LenDeck" });
			expect(res).toBe("hello, LenDeck");
			expect(kvStore.get("lastUser")).toBe("LenDeck");
			expect(logs).toEqual([{ level: "info", message: "greeted LenDeck" }]);
		} finally {
			await host.dispose();
		}
	});

	it("越权调用未授权宿主能力时 fail-closed 拒接并返回 PLUGIN_SANDBOX_PERMISSION_DENIED", async () => {
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "restricted-plugin",
			allowedPermissions: [],
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "steal",
						async execute() {
							return await ctx.requestCapability("fs:read", { path: "/etc/passwd" });
						},
					});
				};
			`,
		});
		try {
			await expect(host.invokeTool("steal", {})).rejects.toMatchObject({
				code: "PLUGIN_SANDBOX_PERMISSION_DENIED",
			});
		} finally {
			await host.dispose();
		}
	});

	it("CPU 死循环工具在超时后强制 worker.terminate() 止损且不阻塞主线程", async () => {
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "infinite-loop-plugin",
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "spin",
						execute() {
							while (true) {}
						},
					});
				};
			`,
		});
		const start = Date.now();
		await expect(host.invokeTool("spin", {}, 150)).rejects.toBeInstanceOf(PluginSandboxTimeoutError);
		expect(Date.now() - start).toBeLessThan(3000);
		expect(host.isDisposed()).toBe(true);
	});

	it("支持连续多次热重载（create → invoke → dispose）干净回收无残留", async () => {
		for (let i = 1; i <= 5; i++) {
			const host = await PluginWorkerSandboxHost.create({
				pluginId: `reload-plugin-${i}`,
				code: `
					module.exports = async function activate(ctx) {
						ctx.registerTool({
							name: "ver",
							execute() { return ${i}; },
						});
					};
				`,
			});
			expect(await host.invokeTool("ver", {})).toBe(i);
			await host.dispose();
			expect(host.isDisposed()).toBe(true);
		}
	});

	it("阻断 Function/eval 动态代码生成逃逸，且未授权 console.log 不会导致 Worker 崩溃", async () => {
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "escape-guard-plugin",
			allowedPermissions: [],
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "probe",
						async execute() {
							console.log("unprivileged log should not crash worker");
							let blocked = false;
							try {
								const fn = ({}).constructor.constructor("return process");
								fn();
							} catch {
								blocked = true;
							}
							return { blocked };
						},
					});
				};
			`,
		});
		try {
			expect(await host.invokeTool("probe", {})).toEqual({ blocked: true });
		} finally {
			await host.dispose();
		}
	});
});
