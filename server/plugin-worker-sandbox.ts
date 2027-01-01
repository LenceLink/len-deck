/**
 * DF-14：第三方纯 JS 插件最小能力子集 Worker 线程沙箱 Spike 原型。
 *
 * 安全边界（重要）：
 * - worker_threads + vm 仅作为「轻量纯 JS 插件原型（spike）」，不是面向完全不可信第三方代码的生产级隔离；
 * - 生产化承载完全不可信第三方插件必须使用独立子进程 + Node Permission Model / OS 沙箱（seccomp、容器、独立低权限用户等）；
 * - 本原型内绝不向 vm.Context 注入任何插件可直接拿到引用的宿主 realm 函数或对象（console.log / setTimeout / ctx /
 *   module / exports / params 等全部在 vm 自身 realm 内构造）；
 * - 宿主与 vm 之间只通过一次性私有闭包桥接传递纯字符串 JSON，桥接符号注入后立即从 globalThis 删除，
 *   vm 内 codeGeneration: { strings: false, wasm: false } 锁死 Function 构造器，阻断逃逸到 Worker 主 realm。
 *
 * 设计定位：
 * - 默认关闭（需显式 `PI_PLUGIN_WORKER_SANDBOX=1` 启用），绝不影响既有宿主内插件运行；
 * - 面向纯 JS 插件 SDK v2 最小异步能力子集（工具注册 / 异步调用 / 受控宿主 RPC）；
 * - 使用 Node `worker_threads` + `resourceLimits` + `worker.terminate()` 提供 CPU 死循环硬止损与越权 fail-closed 边界。
 */
import { Worker, type ResourceLimits } from "node:worker_threads";

/** 默认单次调用/激活硬超时（毫秒） */
export const PLUGIN_WORKER_SANDBOX_DEFAULT_TIMEOUT_MS = 15_000;

/** 沙箱 KV 单条值最大字节数（64 KiB） */
export const PLUGIN_SANDBOX_KV_MAX_ENTRY_BYTES = 64 * 1024;

/** 沙箱 KV 单插件命名空间总容量上限（512 KiB） */
export const PLUGIN_SANDBOX_KV_MAX_PLUGIN_BYTES = 512 * 1024;

/** 默认 V8 堆上限：任何局部覆盖都必须保留这两个默认值 */
const DEFAULT_RESOURCE_LIMITS: ResourceLimits = {
	maxOldGenerationSizeMb: 64,
	maxYoungGenerationSizeMb: 16,
};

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

/** 沙箱 KV 超出单条或单插件容量配额错误 */
export class PluginSandboxQuotaError extends Error {
	readonly code = "PLUGIN_SANDBOX_KV_QUOTA_EXCEEDED";
	readonly pluginId: string;

	constructor(pluginId: string, message: string) {
		super(`Plugin "${pluginId}" sandbox KV quota exceeded: ${message}`);
		this.name = "PluginSandboxQuotaError";
		this.pluginId = pluginId;
	}
}

/** 判断 Worker 沙箱特性开关是否启用（默认关闭，仅显式置 1/true 开启） */
export function isPluginWorkerSandboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.PI_PLUGIN_WORKER_SANDBOX?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

/**
 * 合并 resourceLimits 覆盖项：仅合入合法正数，保证传入 {} 或局部字段时默认堆上限依然生效。
 */
export function mergePluginSandboxResourceLimits(overrides?: ResourceLimits): ResourceLimits {
	const merged: Record<string, unknown> = { ...DEFAULT_RESOURCE_LIMITS };
	if (overrides && typeof overrides === "object") {
		for (const [key, value] of Object.entries(overrides)) {
			if (typeof value === "number" && Number.isFinite(value) && value > 0) {
				merged[key] = value;
			}
		}
	}
	return merged as ResourceLimits;
}

/** 安全提取错误 message，防止 throwing getter 让错误处理路径二次崩溃 */
function safeErrorMessage(value: unknown, fallback: string): string {
	try {
		if (typeof value === "string") return value || fallback;
		if (value && typeof value === "object") {
			const message = (value as { message?: unknown }).message;
			if (typeof message === "string" && message) return message;
		}
		const text = String(value);
		return text || fallback;
	} catch {
		return fallback;
	}
}

/** 安全提取错误 code，防止 throwing getter 让错误处理路径二次崩溃 */
function safeErrorCode(value: unknown): string | undefined {
	try {
		if (value && typeof value === "object") {
			const code = (value as { code?: unknown }).code;
			if (typeof code === "string" && code) return code;
			if (typeof code === "number" && Number.isFinite(code)) return String(code);
		}
	} catch {
		// 忽略 throwing getter，视为无 code
	}
	return undefined;
}

/** 统计单个 KV 值的 UTF-8 JSON 字节数；序列化失败返回 0（仅用于既有存量统计） */
function measureKvBytesSafe(value: unknown): number {
	try {
		const serialized = JSON.stringify(value);
		return typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : 0;
	} catch {
		return 0;
	}
}

/** 统计单个 KV 值的 UTF-8 JSON 字节数；序列化失败时抛出，由调用方转成明确拒绝 */
function measureKvBytes(value: unknown): number {
	const serialized = JSON.stringify(value);
	return typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : 0;
}

interface PendingRpc {
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Worker 线程内自举脚本。
 * Worker 主 realm 只负责消息转发与一次性桥接；所有暴露给插件的对象与函数均在 vm 自身 realm 内构造。
 */
const WORKER_BOOTSTRAP_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

let hostSeq = 0;
const pendingHost = new Map();

function safeErrorMessage(value, fallback) {
  try {
    if (typeof value === "string") return value || fallback;
    if (value && typeof value === "object") {
      const message = value.message;
      if (typeof message === "string" && message) return message;
    }
    const text = String(value);
    return text || fallback;
  } catch {
    return fallback;
  }
}

function safeErrorCode(value) {
  try {
    if (value && typeof value === "object") {
      const code = value.code;
      if (typeof code === "string" && code) return code;
      if (typeof code === "number" && Number.isFinite(code)) return String(code);
    }
  } catch {}
  return undefined;
}

function callHost(capability, payload) {
  const reqId = ++hostSeq;
  return new Promise((resolve, reject) => {
    pendingHost.set(reqId, { resolve, reject });
    parentPort.postMessage({ kind: "host_call", reqId, capability, payload });
  });
}

/**
 * 一次性宿主桥接：只接受纯字符串 JSON 参数，始终 resolve 为 JSON 信封字符串。
 * 绝不向 vm 抛出或 reject 宿主对象/错误对象，避免宿主 realm 引用泄漏。
 */
function createBridge() {
  return function bridge(capability, payloadJson) {
    try {
      if (typeof capability !== "string" || typeof payloadJson !== "string") {
        return Promise.resolve(JSON.stringify({ ok: false, error: "Invalid bridge arguments" }));
      }
      let payload;
      try {
        payload = JSON.parse(payloadJson);
      } catch {
        return Promise.resolve(JSON.stringify({ ok: false, error: "Invalid bridge payload" }));
      }
      return callHost(capability, payload).then(
        function (result) {
          try {
            return JSON.stringify({ ok: true, result: result === undefined ? null : result });
          } catch {
            return JSON.stringify({ ok: false, error: "Host result is not JSON-serializable" });
          }
        },
        function (err) {
          const message = safeErrorMessage(err, "Host capability failed");
          const code = safeErrorCode(err);
          return JSON.stringify(code ? { ok: false, error: message, code: code } : { ok: false, error: message });
        },
      );
    } catch {
      return Promise.resolve(JSON.stringify({ ok: false, error: "Host bridge failure" }));
    }
  };
}

/** vm 自身 realm 内的 bootstrap 源码：拿到并立即删除桥接符号，再构造全部插件可见对象 */
const VM_BOOTSTRAP_SOURCE = [
  "(function (pluginId) {",
  "  'use strict';",
  "  var bridge = globalThis.__df14Bridge;",
  "  try { delete globalThis.__df14Bridge; } catch (e) {}",
  "  if (typeof globalThis.__df14Bridge === 'function') { globalThis.__df14Bridge = undefined; }",
  "  if (typeof bridge !== 'function') { throw new Error('Sandbox bridge is unavailable'); }",
  "  var jsonParse = JSON.parse;",
  "  var jsonStringify = JSON.stringify;",
  "  var VMPromise = Promise;",
  "  var promiseResolve = Promise.resolve.bind(Promise);",
  "  var VMError = Error;",
  "  var VMObject = Object;",
  "  var VMString = String;",
  "  var mapGet = Map.prototype.get;",
  "  var mapSet = Map.prototype.set;",
  "  var mapForEach = Map.prototype.forEach;",
  "  var tools = new Map();",
  "  function toText(value) {",
  "    try { return VMString(value); } catch (e) { return ''; }",
  "  }",
  "  function rejected(err) {",
  "    return new VMPromise(function (_resolve, reject) { reject(err); });",
  "  }",
  "  function callHost(capability, payload) {",
  "    var payloadJson;",
  "    try {",
  "      payloadJson = jsonStringify(payload === undefined ? null : payload);",
  "    } catch (e) {",
  "      payloadJson = null;",
  "    }",
  "    if (typeof payloadJson !== 'string') {",
  "      return rejected(new VMError('Payload is not JSON-serializable'));",
  "    }",
  "    return new VMPromise(function (resolve, reject) {",
  "      var hostPromise;",
  "      try {",
  "        hostPromise = bridge(toText(capability), payloadJson);",
  "      } catch (e) {",
  "        reject(new VMError('Host bridge is unavailable'));",
  "        return;",
  "      }",
  "      if (!hostPromise || typeof hostPromise.then !== 'function') {",
  "        reject(new VMError('Host bridge returned an invalid response'));",
  "        return;",
  "      }",
  "      try {",
  "        hostPromise.then(",
  "          function (raw) {",
  "            try {",
  "              var envelope = jsonParse(toText(raw));",
  "              if (envelope && envelope.ok === true) {",
  "                resolve(envelope.result === undefined ? undefined : envelope.result);",
  "                return;",
  "              }",
  "              var message = envelope && typeof envelope.error === 'string' ? envelope.error : 'Host capability failed';",
  "              var err = new VMError(message);",
  "              if (envelope && typeof envelope.code === 'string' && envelope.code) { err.code = envelope.code; }",
  "              reject(err);",
  "            } catch (e) {",
  "              reject(new VMError('Invalid host response'));",
  "            }",
  "          },",
  "          function () { reject(new VMError('Host bridge failure')); },",
  "        );",
  "      } catch (e) {",
  "        reject(new VMError('Host bridge failure'));",
  "      }",
  "    });",
  "  }",
  "  function formatArgs(args) {",
  "    var text = '';",
  "    for (var i = 0; i < args.length; i++) {",
  "      if (i > 0) { text += ' '; }",
  "      var item = args[i];",
  "      if (typeof item === 'string') { text += item; continue; }",
  "      try {",
  "        var serialized = jsonStringify(item);",
  "        text += typeof serialized === 'string' ? serialized : toText(item);",
  "      } catch (e) {",
  "        text += toText(item);",
  "      }",
  "    }",
  "    return text;",
  "  }",
  "  function logToHost(level, message) {",
  "    callHost('log', { level: level, message: message }).then(function () {}, function () {});",
  "  }",
  "  function createConsoleMethod(level) {",
  "    return function () { logToHost(level, formatArgs(arguments)); };",
  "  }",
  "  var consoleObject = VMObject.freeze({",
  "    log: createConsoleMethod('info'),",
  "    warn: createConsoleMethod('warn'),",
  "    error: createConsoleMethod('error'),",
  "  });",
  "  var ctx = VMObject.freeze({",
  "    pluginId: pluginId,",
  "    registerTool: function (def) {",
  "      if (!def || typeof def.name !== 'string' || !def.name.trim() || typeof def.execute !== 'function') {",
  "        throw new VMError('registerTool requires { name, execute }');",
  "      }",
  "      mapSet.call(tools, def.name, def);",
  "    },",
  "    log: function (level, message) {",
  "      return callHost('log', { level: toText(level), message: toText(message) });",
  "    },",
  "    kvGet: function (key) {",
  "      return callHost('kv:read', { key: toText(key) });",
  "    },",
  "    kvSet: function (key, value) {",
  "      return callHost('kv:write', { key: toText(key), value: value });",
  "    },",
  "    requestCapability: function (capability, payload) {",
  "      return callHost(toText(capability), payload);",
  "    },",
  "  });",
  "  var moduleObject = { exports: {} };",
  "  var initialExports = moduleObject.exports;",
  "  globalThis.module = moduleObject;",
  "  globalThis.exports = moduleObject.exports;",
  "  globalThis.console = consoleObject;",
  "  function resolveActivate() {",
  "    var moduleExports = moduleObject.exports;",
  "    if (typeof moduleExports === 'function') return moduleExports;",
  "    if (moduleExports && typeof moduleExports.activate === 'function') return moduleExports.activate;",
  "    if (initialExports && typeof initialExports.activate === 'function') return initialExports.activate;",
  "    if (typeof globalThis.__pluginActivate === 'function') return globalThis.__pluginActivate;",
  "    if (typeof globalThis.activate === 'function') return globalThis.activate;",
  "    return null;",
  "  }",
  "  function activatePlugin() {",
  "    return new VMPromise(function (resolve, reject) {",
  "      var fn;",
  "      try { fn = resolveActivate(); } catch (e) { reject(e); return; }",
  "      if (!fn) { reject(new VMError('Plugin must export activate(ctx)')); return; }",
  "      var result;",
  "      try { result = fn(ctx); } catch (e) { reject(e); return; }",
  "      promiseResolve(result).then(",
  "        function () {",
  "          try {",
  "            var list = [];",
  "            mapForEach.call(tools, function (def, name) {",
  "              var meta = { name: name };",
  "              try { if (def.description) meta.description = VMString(def.description); } catch (e) {}",
  "              try { if (def.parameters && typeof def.parameters === 'object') meta.parameters = def.parameters; } catch (e) {}",
  "              list.push(meta);",
  "            });",
  "            resolve(jsonStringify(list));",
  "          } catch (e) {",
  "            reject(new VMError('Failed to serialize registered tools'));",
  "          }",
  "        },",
  "        function (err) { reject(err); },",
  "      );",
  "    });",
  "  }",
  "  function invokeTool(name, paramsJson) {",
  "    return new VMPromise(function (resolve, reject) {",
  "      var def;",
  "      try { def = mapGet.call(tools, VMString(name)); } catch (e) { reject(new VMError('Invalid tool name')); return; }",
  "      if (!def) { reject(new VMError('Unknown tool: ' + VMString(name))); return; }",
  "      var params;",
  "      try { params = jsonParse(VMString(paramsJson)); } catch (e) { reject(new VMError('Invalid tool params')); return; }",
  "      var result;",
  "      try { result = def.execute(params); } catch (e) { reject(e); return; }",
  "      promiseResolve(result).then(",
  "        function (value) {",
  "          var resultJson;",
  "          try {",
  "            resultJson = jsonStringify(value === undefined ? null : value);",
  "          } catch (e) {",
  "            reject(new VMError('Tool result is not JSON-serializable'));",
  "            return;",
  "          }",
  "          if (typeof resultJson !== 'string') {",
  "            reject(new VMError('Tool result is not JSON-serializable'));",
  "            return;",
  "          }",
  "          resolve(resultJson);",
  "        },",
  "        function (err) { reject(err); },",
  "      );",
  "    });",
  "  }",
  "  return VMObject.freeze({ activate: activatePlugin, invokeTool: invokeTool });",
  "})(__PLUGIN_ID_LITERAL__)",
].join("\\n");

let controller: any = null;

async function bootstrap() {
  try {
    const bridge = createBridge();
    const vmCtx = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });
    vmCtx.__df14Bridge = bridge;
    const pluginIdLiteral = JSON.stringify(String(workerData.pluginId));
    const bootstrapSource = VM_BOOTSTRAP_SOURCE.replace("__PLUGIN_ID_LITERAL__", () => pluginIdLiteral);
    controller = vm.runInContext(bootstrapSource, vmCtx, { filename: "sandbox-bootstrap" });
    const pluginScript = new vm.Script(String(workerData.code), { filename: "sandbox-plugin:" + workerData.pluginId });
    pluginScript.runInContext(vmCtx);
    const toolsJson = await controller.activate();
    const parsed = JSON.parse(String(toolsJson));
    const list = Array.isArray(parsed) ? parsed : [];
    parentPort.postMessage({ kind: "ready", tools: list });
  } catch (err) {
    parentPort.postMessage({
      kind: "ready_error",
      error: safeErrorMessage(err, "Plugin activation failed"),
    });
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
      const err = new Error(safeErrorMessage(msg.error, "Host capability denied"));
      const code = safeErrorCode(msg);
      if (code) err.code = code;
      pending.reject(err);
    }
    return;
  }
  if (msg.kind === "invoke_tool") {
    const reqId = msg.reqId;
    if (!controller) {
      parentPort.postMessage({ kind: "invoke_reply", reqId, ok: false, error: "Sandbox is not ready" });
      return;
    }
    let paramsJson;
    try {
      paramsJson = JSON.stringify(msg.params === undefined ? null : msg.params);
    } catch (err) {
      parentPort.postMessage({
        kind: "invoke_reply",
        reqId,
        ok: false,
        error: safeErrorMessage(err, "Tool params are not JSON-serializable"),
      });
      return;
    }
    if (typeof paramsJson !== "string") paramsJson = "null";
    try {
      const resultJson = await controller.invokeTool(String(msg.name), paramsJson);
      if (typeof resultJson !== "string") {
        throw new Error("Tool result is not JSON-serializable");
      }
      parentPort.postMessage({ kind: "invoke_reply", reqId, ok: true, resultJson });
    } catch (err) {
      const error = safeErrorMessage(err, "Sandboxed tool invocation failed");
      const code = safeErrorCode(err);
      parentPort.postMessage(
        code ? { kind: "invoke_reply", reqId, ok: false, error, code } : { kind: "invoke_reply", reqId, ok: false, error },
      );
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
	private disposing: Promise<void> | null = null;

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
			resourceLimits: mergePluginSandboxResourceLimits(resourceLimits),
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
					// 已 settled 后拒绝重复 ready 消息，避免重复覆盖工具清单
					if (settled) return;
					this.tools = Array.isArray(msg.tools) ? msg.tools : [];
					finish();
					return;
				}
				if (msg.kind === "ready_error") {
					if (settled) return;
					const message = safeErrorMessage(msg.error, `Plugin "${this.pluginId}" activation failed`);
					void this.dispose();
					finish(new Error(message));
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
						if (typeof msg.resultJson !== "string") {
							entry.reject(new Error("Sandboxed tool returned an invalid JSON result"));
							return;
						}
						try {
							entry.resolve(JSON.parse(msg.resultJson));
						} catch (err) {
							entry.reject(new Error(safeErrorMessage(err, "Sandboxed tool returned malformed JSON")));
						}
					} else {
						const err = new Error(safeErrorMessage(msg.error, "Sandboxed tool invocation failed"));
						const code = safeErrorCode(msg);
						if (code) (err as any).code = code;
						entry.reject(err);
					}
				}
			});

			worker.on("error", (rawErr) => {
				// error 事件同步清空工具清单并主动 dispose/terminate，防止遗留半可用状态
				this.tools = [];
				const err = new Error(safeErrorMessage(rawErr, `Plugin "${this.pluginId}" worker crashed`));
				const code = safeErrorCode(rawErr);
				if (code) (err as any).code = code;
				this.rejectAllPending(err);
				finish(err);
				void this.dispose();
			});

			worker.on("exit", (exitCode) => {
				this.disposed = true;
				this.tools = [];
				// dispose 进行中由 dispose 等待 terminate 完成后再清空 worker 引用
				if (!this.disposing && this.worker === worker) {
					this.worker = null;
				}
				const err = new Error(`Plugin "${this.pluginId}" worker exited with code ${exitCode}`);
				this.rejectAllPending(err);
				if (!settled) finish(err);
			});
		});
	}

	private safePost(worker: Worker | null, message: unknown): boolean {
		if (!worker) return false;
		try {
			worker.postMessage(message);
			return true;
		} catch {
			return false;
		}
	}

	private kvStorageKey(key: string): string {
		return `${this.pluginId}:${key}`;
	}

	private handleHostCall(worker: Worker, reqId: number, capability: string, payload: any): void {
		if (this.disposed || this.worker !== worker) return;
		// 越权 fail-closed：未列入白名单的任何宿主能力一律拒绝
		if (!this.allowedPermissions.has(capability)) {
			const denied = new PluginSandboxPermissionError(this.pluginId, capability);
			this.safePost(worker, {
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
				this.safePost(worker, { kind: "host_reply", reqId, ok: true, result: true });
				return;
			}
			if (capability === "kv:read") {
				const key = this.kvStorageKey(String(payload?.key ?? ""));
				const val = this.kvStore.get(key);
				this.safePost(worker, { kind: "host_reply", reqId, ok: true, result: val });
				return;
			}
			if (capability === "kv:write") {
				const rawKey = String(payload?.key ?? "");
				const value = payload?.value;
				const storageKey = this.kvStorageKey(rawKey);
				const valueBytes = measureKvBytes(value);
				if (valueBytes > PLUGIN_SANDBOX_KV_MAX_ENTRY_BYTES) {
					const quota = new PluginSandboxQuotaError(
						this.pluginId,
						`value for key "${rawKey}" is ${valueBytes} bytes, exceeding ${PLUGIN_SANDBOX_KV_MAX_ENTRY_BYTES} bytes`,
					);
					this.safePost(worker, {
						kind: "host_reply",
						reqId,
						ok: false,
						code: quota.code,
						error: quota.message,
					});
					return;
				}
				// 仅统计本插件命名空间下的键，跨插件互不占用配额
				const prefix = `${this.pluginId}:`;
				let totalBytes = 0;
				let previousBytes = 0;
				for (const [storedKey, storedValue] of this.kvStore) {
					if (!storedKey.startsWith(prefix)) continue;
					const bytes = measureKvBytesSafe(storedValue);
					totalBytes += bytes;
					if (storedKey === storageKey) previousBytes = bytes;
				}
				const nextTotalBytes = totalBytes - previousBytes + valueBytes;
				if (nextTotalBytes > PLUGIN_SANDBOX_KV_MAX_PLUGIN_BYTES) {
					const quota = new PluginSandboxQuotaError(
						this.pluginId,
						`plugin KV total would be ${nextTotalBytes} bytes, exceeding ${PLUGIN_SANDBOX_KV_MAX_PLUGIN_BYTES} bytes`,
					);
					this.safePost(worker, {
						kind: "host_reply",
						reqId,
						ok: false,
						code: quota.code,
						error: quota.message,
					});
					return;
				}
				this.kvStore.set(storageKey, value);
				this.safePost(worker, { kind: "host_reply", reqId, ok: true, result: true });
				return;
			}
			const denied = new PluginSandboxPermissionError(this.pluginId, capability);
			this.safePost(worker, { kind: "host_reply", reqId, ok: false, code: denied.code, error: denied.message });
		} catch (err) {
			const error = safeErrorMessage(err, "Host capability failed");
			const code = safeErrorCode(err);
			this.safePost(
				worker,
				code ? { kind: "host_reply", reqId, ok: false, code, error } : { kind: "host_reply", reqId, ok: false, error },
			);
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
			const posted = this.safePost(this.worker, { kind: "invoke_tool", reqId, name, params });
			if (!posted) {
				clearTimeout(timer);
				this.pending.delete(reqId);
				rejectFn(new Error(`Plugin "${this.pluginId}" sandbox is unavailable`));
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
		if (this.disposing) return this.disposing;
		this.disposed = true;
		this.tools = [];
		this.rejectAllPending(new Error(`Plugin "${this.pluginId}" sandbox disposed`));
		const worker = this.worker;
		const disposing = (async () => {
			if (!worker) return;
			try {
				await worker.terminate();
			} catch {
				// worker 可能已退出，dispose 保持幂等
			}
			// 等待 terminate 完成后再清空引用，避免半销毁状态被读取
			if (this.worker === worker) this.worker = null;
		})();
		this.disposing = disposing;
		await disposing;
	}
}
