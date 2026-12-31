/** 单插件激活默认超时（毫秒）：防止坏插件挂起阻塞整个 loadGeneration 队列 */
export const DEFAULT_PLUGIN_ACTIVATE_TIMEOUT_MS = 15_000;

/** Node setTimeout 上限（32 位有符号整数最大值），防止 TimeoutOverflowWarning 被钳成 1ms */
const MAX_TIMEOUT_MS = 2_147_483_647;

function clampTimeoutMs(ms: number): number {
	return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(ms)));
}

/**
 * 解析单插件激活超时时长：优先实例级覆写，其次环境变量 PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS，默认 15s。
 */
export function resolvePluginActivateTimeoutMs(overrideMs?: number): number {
	if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
		return clampTimeoutMs(overrideMs);
	}
	const raw = process.env.PI_WEB_PLUGIN_ACTIVATE_TIMEOUT_MS?.trim();
	if (raw) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return clampTimeoutMs(parsed);
	}
	return DEFAULT_PLUGIN_ACTIVATE_TIMEOUT_MS;
}

export class PluginActivateTimeoutError extends Error {
	readonly pluginId: string;
	readonly timeoutMs: number;

	constructor(pluginId: string, timeoutMs: number) {
		super(`plugin "${pluginId}" activate timed out after ${timeoutMs}ms`);
		this.name = "PluginActivateTimeoutError";
		this.pluginId = pluginId;
		this.timeoutMs = timeoutMs;
	}
}

/**
 * 为单插件激活（含模块 import 与 activate() 调用）增加硬超时保护：
 * - 正常完成或失败时立即清理定时器，不留悬挂句柄；
 * - 超时时抛出 PluginActivateTimeoutError，并为仍在后台运行的原始 Promise 挂载兜底回调，
 *   防止 unhandledRejection 并在迟到完成时通过 onLateResolve 回收清理函数。
 */
export async function runPluginActivationWithTimeout<T>(opts: {
	pluginId: string;
	timeoutMs: number;
	run: () => Promise<T>;
	onLateResolve?: (value: T) => void;
}): Promise<T> {
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const task = Promise.resolve().then(() => opts.run());
	// 挂载观察者：即使超时后原 Promise 迟到 reject 也不会产生 unhandledRejection；
	// 迟到 resolve 时把返回值交给调用方（如回收插件返回的 deactivate 清理函数）。
	void task.then(
		(val) => {
			if (timedOut) {
				try {
					opts.onLateResolve?.(val);
				} catch {}
			}
		},
		() => {},
	);
	const timeoutPromise = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			reject(new PluginActivateTimeoutError(opts.pluginId, opts.timeoutMs));
		}, opts.timeoutMs);
		timer.unref?.();
	});
	try {
		return await Promise.race([task, timeoutPromise]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}
