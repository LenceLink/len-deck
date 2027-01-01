import { describe, expect, it } from "vitest";
import {
	isPluginWorkerSandboxEnabled,
	mergePluginSandboxResourceLimits,
	PLUGIN_SANDBOX_KV_MAX_ENTRY_BYTES,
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

	it("resourceLimits 局部覆盖保留默认堆上限并忽略非法值", () => {
		expect(mergePluginSandboxResourceLimits()).toEqual({
			maxOldGenerationSizeMb: 64,
			maxYoungGenerationSizeMb: 16,
		});
		expect(mergePluginSandboxResourceLimits({})).toEqual({
			maxOldGenerationSizeMb: 64,
			maxYoungGenerationSizeMb: 16,
		});
		expect(mergePluginSandboxResourceLimits({ stackSizeMb: 2 })).toEqual({
			maxOldGenerationSizeMb: 64,
			maxYoungGenerationSizeMb: 16,
			stackSizeMb: 2,
		});
		expect(mergePluginSandboxResourceLimits({ maxOldGenerationSizeMb: -8, maxYoungGenerationSizeMb: 0 })).toEqual({
			maxOldGenerationSizeMb: 64,
			maxYoungGenerationSizeMb: 16,
		});
		expect(mergePluginSandboxResourceLimits({ maxOldGenerationSizeMb: Number.NaN })).toEqual({
			maxOldGenerationSizeMb: 64,
			maxYoungGenerationSizeMb: 16,
		});
	});

	it("正常加载纯 JS 插件并完成异步工具调用与授权 KV 读写", async () => {
		const kvStore = new Map<string, unknown>([["demo-pure-js:greeting", "hello"]]);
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
			expect(kvStore.get("demo-pure-js:lastUser")).toBe("LenDeck");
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

	it("KV 按 pluginId 命名空间隔离且单条/单插件超配额明确拒绝", async () => {
		const sharedKvStore = new Map<string, unknown>([
			["plugin-a:secret", "A-secret"],
			["plugin-b:secret", "B-secret"],
		]);
		const kvPluginCode = `
			module.exports = async function activate(ctx) {
				ctx.registerTool({
					name: "kvGet",
					async execute(params) {
						return await ctx.kvGet(params.key);
					},
				});
				ctx.registerTool({
					name: "kvSet",
					async execute(params) {
						await ctx.kvSet(params.key, params.value);
						return true;
					},
				});
			};
		`;
		let hostA: PluginWorkerSandboxHost | undefined;
		let hostB: PluginWorkerSandboxHost | undefined;
		try {
			hostA = await PluginWorkerSandboxHost.create({
				pluginId: "plugin-a",
				allowedPermissions: ["kv:read", "kv:write"],
				kvStore: sharedKvStore,
				code: kvPluginCode,
			});
			hostB = await PluginWorkerSandboxHost.create({
				pluginId: "plugin-b",
				allowedPermissions: ["kv:read", "kv:write"],
				kvStore: sharedKvStore,
				code: kvPluginCode,
			});
			expect(await hostA.invokeTool("kvGet", { key: "secret" })).toBe("A-secret");
			expect(await hostB.invokeTool("kvGet", { key: "secret" })).toBe("B-secret");
			expect(await hostA.invokeTool("kvGet", { key: "plugin-b:secret" })).toBeNull();
			await hostA.invokeTool("kvSet", { key: "shared", value: "from-a" });
			expect(sharedKvStore.get("plugin-a:shared")).toBe("from-a");
			expect(sharedKvStore.has("plugin-b:shared")).toBe(false);
			expect(await hostB.invokeTool("kvGet", { key: "shared" })).toBeNull();
		} finally {
			await hostA?.dispose();
			await hostB?.dispose();
		}

		const quotaStore = new Map<string, unknown>();
		const chunk = "x".repeat(60_000);
		for (let i = 0; i < 8; i++) quotaStore.set(`quota-plugin:chunk-${i}`, chunk);
		const quotaHost = await PluginWorkerSandboxHost.create({
			pluginId: "quota-plugin",
			allowedPermissions: ["kv:write"],
			kvStore: quotaStore,
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "write",
						async execute(params) {
							await ctx.kvSet(params.key, params.value);
							return true;
						},
					});
				};
			`,
		});
		try {
			const huge = "y".repeat(PLUGIN_SANDBOX_KV_MAX_ENTRY_BYTES + 1);
			await expect(quotaHost.invokeTool("write", { key: "huge", value: huge })).rejects.toMatchObject({
				code: "PLUGIN_SANDBOX_KV_QUOTA_EXCEEDED",
			});
			expect(quotaStore.has("quota-plugin:huge")).toBe(false);
			await expect(quotaHost.invokeTool("write", { key: "extra", value: "z".repeat(50_000) })).rejects.toMatchObject({
				code: "PLUGIN_SANDBOX_KV_QUOTA_EXCEEDED",
			});
			expect(quotaStore.has("quota-plugin:extra")).toBe(false);
		} finally {
			await quotaHost.dispose();
		}
	});

	it("工具错误安全透传 message 与 code，且 throwing getter 不会击穿错误处理", async () => {
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "error-plugin",
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "fail",
						async execute() {
							const err = new Error("tool boom");
							err.code = "E_TOOL_BOOM";
							throw err;
						},
					});
					ctx.registerTool({
						name: "weird",
						async execute() {
							throw {
								get message() { throw new Error("getter message"); },
								get code() { throw new Error("getter code"); },
							};
						},
					});
				};
			`,
		});
		try {
			const err = (await host.invokeTool("fail", {}).catch((e) => e)) as Error & { code?: string };
			expect(err).toBeInstanceOf(Error);
			expect(err.message).toBe("tool boom");
			expect(err.code).toBe("E_TOOL_BOOM");
			await expect(host.invokeTool("weird", {})).rejects.toThrow("Sandboxed tool invocation failed");
		} finally {
			await host.dispose();
		}
	});

	it("dispose 后拒绝工具调用并清空工具清单，重复 dispose 幂等", async () => {
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "dispose-plugin",
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "echo",
						execute(params) { return params; },
					});
				};
			`,
		});
		try {
			expect(await host.invokeTool("echo", { ok: true })).toEqual({ ok: true });
			await host.dispose();
			expect(host.isDisposed()).toBe(true);
			expect(host.getTools()).toEqual([]);
			await expect(host.invokeTool("echo", {})).rejects.toThrow(/disposed/);
			await host.dispose();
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
		try {
			const start = Date.now();
			await expect(host.invokeTool("spin", {}, 150)).rejects.toBeInstanceOf(PluginSandboxTimeoutError);
			expect(Date.now() - start).toBeLessThan(3000);
			expect(host.isDisposed()).toBe(true);
		} finally {
			await host.dispose();
		}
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
			try {
				expect(await host.invokeTool("ver", {})).toBe(i);
			} finally {
				await host.dispose();
			}
			expect(host.isDisposed()).toBe(true);
		}
	});

	it("全部宿主 realm 逃逸向量被阻断，桥接符号已删除且无 Function/eval 动态代码生成逃逸", async () => {
		const host = await PluginWorkerSandboxHost.create({
			pluginId: "escape-guard-plugin",
			allowedPermissions: [],
			code: `
				module.exports = async function activate(ctx) {
					ctx.registerTool({
						name: "probe",
						async execute(params) {
							console.log("unprivileged log should not crash worker");
							const canEscape = (fn) => {
								try {
									const result = fn("return process")();
									return !!(result && typeof result === "object" && typeof result.pid === "number");
								} catch {
									return false;
								}
							};
							return {
								consoleLog: canEscape(console.log.constructor),
								ctxLog: canEscape(ctx.log.constructor),
								ctxCtor: canEscape(ctx.constructor.constructor),
								moduleCtor: canEscape(module.constructor.constructor),
								paramsCtor: canEscape(params.constructor.constructor),
								globalCtor: canEscape(globalThis.constructor.constructor),
								objectCtor: canEscape(({}).constructor.constructor),
								bridgeDeleted: typeof globalThis.__df14Bridge === "undefined",
								processHidden: typeof process === "undefined",
							};
						},
					});
				};
			`,
		});
		try {
			expect(await host.invokeTool("probe", {})).toEqual({
				consoleLog: false,
				ctxLog: false,
				ctxCtor: false,
				moduleCtor: false,
				paramsCtor: false,
				globalCtor: false,
				objectCtor: false,
				bridgeDeleted: true,
				processHidden: true,
			});
		} finally {
			await host.dispose();
		}
	});
});
