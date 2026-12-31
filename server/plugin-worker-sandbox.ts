/**
 * DF-14：第三方纯 JS 插件最小能力子集 Worker 线程沙箱 Spike 原型。
 *
 * 设计定位：
 * - 默认关闭（需显式 `PI_PLUGIN_WORKER_SANDBOX=1` 启用），绝不影响既有宿主内插件运行；
 * - 面向纯 JS 插件 SDK v2 最小异步能力子集（工具注册 / 异步调用 / 受控宿主 RPC）；
 * - 使用 Node `worker_threads` + `resourceLimits` + `worker.terminate()` 提供 CPU 死循环硬止损与越权 fail-closed 边界。
 */
import { Worker, type ResourceLimits } from "node:worker_threads";

/** 默认单次调用/激活硬超时（毫秒） */
export const PLUGIN_WORKER_SANDBOX_DEFAULT_TIMEOUT_MS = 15_000;

/** Worker 沙箱支持的最小宿主权限集合 */
export type PluginSandboxPermission = "log" | "kv:read" | "kv:write";

/** 沙箱插件声明的工具元数据 */
export interface SandboxedToolMeta {
	name: string;
	description?: string;
	parameters?: Record<string, unknown>;
}

/** 沙箱创建选项 */
export interface PluginWorkerSandboxOptions {
	pluginId: string;
	/** 纯 JS 插件源码（导出 async function activate(ctx) 或给 module.exports / globalThis.__pluginActivate 赋值） */
	code: string;
	/** 允许该插件调用的宿主能力白名单，默认空数组（全拒接） */
	allowedPermissions?: readonly PluginSandboxPermission[];
	/** 激活阶段超时（毫秒） */
	activateTimeoutMs?: number;
	/** 工具调用默认超时（毫秒） */
	invokeTimeoutMs?: number;
	/** V8 堆内存上限，默认 64MB */
	resourceLimits?: ResourceLimits;
	/** 可选 KV 存取宿主回调（仅在授予 kv:read / kv:write 权限时允许调用） */
	kvStore?: Map<string, unknown>;
	/** 可选日志接收回调（仅在授予 log 权限时允许调用） */
	onLog?: (level: string, message: string) => void;
}

/** 沙箱权限越权错误 */
export class PluginSandboxPermissionError extends Error {
	readonly code = "PLUGIN_SANDBOX_PERMISSION_DENIED";
	readonly pluginId: string;
	readonly permission: string;

	constructor(pluginId: string, permission: string) {
		super(`Plugin "${pluginId}" lacks sandbox permission "${permission}"`);
		this.name = "PluginSandboxPermissionError";
		this.pluginId = pluginId;
		this.permission = permission;
	}
}

/** 沙箱超时并强制终止错误 */
export class PluginSandboxTimeoutError extends Error {
	readonly code = "PLUGIN_SANDBOX_TIMEOUT";
	readonly pluginId: string;
	readonly phase: "activate" | "invoke";
	readonly timeoutMs: number;

	constructor(pluginId: string, phase: "activate" | "invoke", timeoutMs: number) {
		super(`Plugin "${pluginId}" timed out during ${phase} after ${timeoutMs}ms and was terminated`);
		this.name = "PluginSandboxTimeoutError";
		this.pluginId = pluginId;
		this.phase = phase;
		this.timeoutMs = timeoutMs;
	}
}

/** 判断 Worker 沙箱特性开关是否启用（默认关闭，仅显式置 1/true 开启） */
export function isPluginWorkerSandboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_PLUGIN_WORKER_SANDBOX?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

interface PendingRpc {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** Worker 线程内自举脚本：纯异步 RPC 协议，不暴露 Node fs/child_process 等宿主句柄 */
const WORKER_BOOTSTRAP_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const tools = new Map();
let hostSeq = 0;
const pendingHost = new Map();

function callHost(capability, payload) {
	const reqId = ++hostSeq;
	return new Promise((resolve, reject) => {
		pendingHost.set(reqId, { resolve, reject });
		parentPort.postMessage({ kind: "host_call", reqId, capability, payload });
	});
}

const ctx = Object.freeze({
	pluginId: workerData.pluginId,
	registerTool(def) {
		if (!def || typeof def.name !== "string" || !def.name.trim() || typeof def.execute !== "function") {
			throw new Error("registerTool requires { name, execute }");
		}
		tools.set(def.name, def);
	},
	log(level, message) {
		return callHost("log", { level: String(level), message: String(message) });
	},
	kvGet(key) {
		return callHost("kv:read", { key: String(key) });
	},
	kvSet(key, value) {
		return callHost("kv:write", { key: String(key), value });
	},
	requestCapability(capability, payload) {
		return callHost(String(capability), payload);
	},
});

async function bootstrap() {
	try {
		const sandbox = {
			console: Object.freeze({
				log: (...args) => void ctx.log("info", args.join(" ")).catch(() => {}),
				warn: (...args) => void ctx.log("warn", args.join(" ")).catch(() => {}),
				error: (...args) => void ctx.log("error", args.join(" ")).catch(() => {}),
			}),
			setTimeout,
			clearTimeout,
			exports: {},
			module: { exports: {} },
		};
		sandbox.globalThis = sandbox;
		const vmCtx = vm.createContext(sandbox, {
			codeGeneration: { strings: false, wasm: false },
		});
		const script = new vm.Script(workerData.code, { filename: "sandbox-plugin:" + workerData.pluginId });
		script.runInContext(vmCtx);
		const activate =
			typeof sandbox.module.exports === "function"
				? sandbox.module.exports
				: typeof sandbox.module.exports?.activate === "function"
					? sandbox.module.exports.activate
					: typeof sandbox.exports?.activate === "function"
						? sandbox.exports.activate
						: typeof sandbox.activate === "function"
							? sandbox.activate
							: null;
		if (!activate) {
			throw new Error("Plugin must export activate(ctx)");
		}
		await activate(ctx);
		const list = [];
		for (const def of tools.values()) {
			list.push({
				name: def.name,
				...(def.description ? { description: String(def.description) } : {}),
				...(def.parameters && typeof def.parameters === "object" ? { parameters: def.parameters } : {}),
			});
		}
		parentPort.postMessage({ kind: "ready", tools: list });
	} catch (err) {
		parentPort.postMessage({ kind: "ready_error", error: err && err.message ? err.message : String(err) });
	}
}

parentPort.on("message", async (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.kind === "host_reply") {
		const pending = pendingHost.get(msg.reqId);
		if (!pending) return;
		pendingHost.delete(msg.reqId);
		if (msg.ok) pending.resolve(msg.result);
		else {
			const err = new Error(msg.error || "Host capability denied");
			if (msg.code) err.code = msg.code;
			pending.reject(err);
		}
		return;
	}
	if (msg.kind === "invoke_tool") {
		const def = tools.get(msg.name);
		if (!def) {
			parentPort.postMessage({ kind: "invoke_reply", reqId: msg.reqId, ok: false, error: "Unknown tool: " + msg.name });
			return;
		}
		try {
			const result = await def.execute(msg.params);
			parentPort.postMessage({ kind: "invoke_reply", reqId: msg.reqId, ok: true, result });
		} catch (err) {
			parentPort.postMessage({
				kind: "invoke_reply",
				reqId: msg.reqId,
				ok: false,
				error: err && err.message ? err.message : String(err),
				...(err && err.code ? { code: err.code } : {}),
			});
		}
	}
});

void bootstrap();
`;

/** 单个纯 JS 插件的 Worker 线程隔离宿主 */
export class PluginWorkerSandboxHost {
	readonly pluginId: string;
	private readonly allowedPermissions: ReadonlySet<string>;
	private readonly invokeTimeoutMs: number;
	private readonly kvStore: Map<string, unknown>;
	private readonly onLog?: (level: string, message: string) => void;
	private worker: Worker | null = null;
	private tools: SandboxedToolMeta[] = [];
	private pending = new Map<number, PendingRpc>();
	private reqSeq = 0;
	private disposed = false;

	private constructor(opts: PluginWorkerSandboxOptions) {
		this.pluginId = opts.pluginId;
		this.allowedPermissions = new Set(opts.allowedPermissions ?? []);
		this.invokeTimeoutMs = opts.invokeTimeoutMs ?? PLUGIN_WORKER_SANDBOX_DEFAULT_TIMEOUT_MS;
		this.kvStore = opts.kvStore ?? new Map();
		this.onLog = opts.onLog;
	}

	/** 启动并激活隔离 Worker 插件；若激活死循环或超时则强制 terminate */
	static async create(opts: PluginWorkerSandboxOptions): Promise<PluginWorkerSandboxHost> {
		const host = new PluginWorkerSandboxHost(opts);
		await host.start(
			opts.code,
			opts.activateTimeoutMs ?? PLUGIN_WORKER_SANDBOX_DEFAULT_TIMEOUT_MS,
			opts.resourceLimits,
		);
		return host;
	}

	getTools(): readonly SandboxedToolMeta[] {
		return this.tools;
	}

	isDisposed(): boolean {
		return this.disposed;
	}

	private async start(code: string, activateTimeoutMs: number, resourceLimits?: ResourceLimits): Promise<void> {
		const worker = new Worker(WORKER_BOOTSTRAP_SCRIPT, {
			eval: true,
			workerData: { pluginId: this.pluginId, code },
			resourceLimits: resourceLimits ?? { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
		});
		this.worker = worker;

		await new Promise<void>((resolveReady, rejectReady) => {
			let settled = false;
			const finish = (err?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) rejectReady(err);
				else resolveReady();
			};

			const timer = setTimeout(() => {
				const err = new PluginSandboxTimeoutError(this.pluginId, "activate", activateTimeoutMs);
				void this.dispose();
				finish(err);
			}, activateTimeoutMs);
			timer.unref?.();

			worker.on("message", (msg: any) => {
				if (!msg || typeof msg !== "object") return;
				if (msg.kind === "ready") {
					this.tools = Array.isArray(msg.tools) ? msg.tools : [];
					finish();
					return;
				}
				if (msg.kind === "ready_error") {
					void this.dispose();
					finish(new Error(msg.error || `Plugin "${this.pluginId}" activation failed`));
					return;
				}
				if (msg.kind === "host_call") {
					this.handleHostCall(worker, msg.reqId, String(msg.capability ?? ""), msg.payload);
					return;
				}
				if (msg.kind === "invoke_reply") {
					const entry = this.pending.get(msg.reqId);
					if (!entry) return;
					this.pending.delete(msg.reqId);
					clearTimeout(entry.timer);
					if (msg.ok) {
						entry.resolve(msg.result);
					} else {
						const err = new Error(msg.error || "Sandboxed tool invocation failed");
						if (msg.code) (err as any).code = msg.code;
						entry.reject(err);
					}
				}
			});

			worker.on("error", (rawErr) => {
				const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
				this.rejectAllPending(err);
				finish(err);
			});

			worker.on("exit", (exitCode) => {
				this.disposed = true;
				this.worker = null;
				const err = new Error(`Plugin "${this.pluginId}" worker exited with code ${exitCode}`);
				this.rejectAllPending(err);
				if (!settled) finish(err);
			});
		});
	}

	private handleHostCall(worker: Worker, reqId: number, capability: string, payload: any): void {
		// 越权 fail-closed：未列入白名单的任何宿主能力一律拒绝
		if (!this.allowedPermissions.has(capability)) {
			const denied = new PluginSandboxPermissionError(this.pluginId, capability);
			worker.postMessage({
				kind: "host_reply",
				reqId,
				ok: false,
				code: denied.code,
				error: denied.message,
			});
			return;
		}
		try {
			if (capability === "log") {
				this.onLog?.(String(payload?.level ?? "info"), String(payload?.message ?? ""));
				worker.postMessage({ kind: "host_reply", reqId, ok: true, result: true });
				return;
			}
			if (capability === "kv:read") {
				const val = this.kvStore.get(String(payload?.key ?? ""));
				worker.postMessage({ kind: "host_reply", reqId, ok: true, result: val });
				return;
			}
			if (capability === "kv:write") {
				this.kvStore.set(String(payload?.key ?? ""), payload?.value);
				worker.postMessage({ kind: "host_reply", reqId, ok: true, result: true });
				return;
			}
			const denied = new PluginSandboxPermissionError(this.pluginId, capability);
			worker.postMessage({ kind: "host_reply", reqId, ok: false, code: denied.code, error: denied.message });
		} catch (err) {
			worker.postMessage({
				kind: "host_reply",
				reqId,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	/** 异步调用沙箱内注册的工具；超时时强制 terminate Worker 止损 */
	async invokeTool(name: string, params?: unknown, timeoutMs = this.invokeTimeoutMs): Promise<unknown> {
		if (this.disposed || !this.worker) {
			throw new Error(`Plugin "${this.pluginId}" sandbox is disposed`);
		}
		const reqId = ++this.reqSeq;
		return new Promise<unknown>((resolveFn, rejectFn) => {
			const timer = setTimeout(() => {
				this.pending.delete(reqId);
				const err = new PluginSandboxTimeoutError(this.pluginId, "invoke", timeoutMs);
				void this.dispose();
				rejectFn(err);
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(reqId, { resolve: resolveFn, reject: rejectFn, timer });
			try {
				this.worker!.postMessage({ kind: "invoke_tool", reqId, name, params });
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(reqId);
				rejectFn(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private rejectAllPending(err: Error): void {
		for (const [, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(err);
		}
		this.pending.clear();
	}

	/** 终止 Worker 线程并清理全部挂起 RPC，支持热重载回收堆内存 */
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.rejectAllPending(new Error(`Plugin "${this.pluginId}" sandbox disposed`));
		const worker = this.worker;
		this.worker = null;
		this.tools = [];
		if (worker) {
			try {
				await worker.terminate();
			} catch {}
		}
	}
}
