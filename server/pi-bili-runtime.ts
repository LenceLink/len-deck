/**
 * Pi 引擎与 billion-context 代理相关的顶层运行时辅助：
 * 思考档位解析 / 对齐，以及把 Pi 引擎的 `modelRuntime.streamSimple` 包装成经 bili 代理转发。
 * 全部为无状态逻辑（用 WeakSet / WeakMap 记忆已包装的 runtime 与逐轮统计），无 ClientSession 耦合。
 */
import {
	buildBiliModelProxyUrl,
	ensureBillionContextProxyReady,
	isBillionContextEnabled,
} from "./domains/billion-context-proxy.js";
import { calculateSupportedThinkingLevels } from "./domains/thinking-levels.js";

const PI_THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * 结合上游模型元数据中的 thinkingLevelMap 解析 Pi 引擎可用思考档位：
 * - 若有下发 thinkingLevelMap，则严格按映射枚举过滤/开放；
 * - 若未下发，则回退到 Pi SDK 默认列表。
 */
export function resolvePiAvailableThinkingLevels(
	model: { reasoning?: boolean } | undefined,
	sdkLevels: string[],
	thinkingLevelMap?: Record<string, string | null>,
): string[] {
	if (!model) return sdkLevels;
	if (thinkingLevelMap && typeof thinkingLevelMap === "object") {
		return calculateSupportedThinkingLevels({ reasoning: model.reasoning, thinkingLevelMap });
	}
	return sdkLevels;
}

/**
 * 将请求或当前的思考档位对齐到当前模型实际支持的枚举集合内：
 * - 已在集合内则原样返回；
 * - 否则优先向上对齐到最低不低于请求的可用档（与网关 floored 语义一致），无更高档则向下取最高可用档。
 */
export function clampThinkingLevelToAvailable(level: string, available: string[]): string {
	if (available.length === 0 || available.includes(level)) return level;
	const availSet = new Set(available);
	const reqIdx = PI_THINKING_ORDER.indexOf(level as (typeof PI_THINKING_ORDER)[number]);
	if (reqIdx === -1) return available[0];
	for (let i = reqIdx + 1; i < PI_THINKING_ORDER.length; i++) {
		if (availSet.has(PI_THINKING_ORDER[i])) return PI_THINKING_ORDER[i];
	}
	for (let i = reqIdx - 1; i >= 0; i--) {
		if (availSet.has(PI_THINKING_ORDER[i])) return PI_THINKING_ORDER[i];
	}
	return available[0];
}

const biliWrappedRuntimes = new WeakSet<object>();
/** 逐轮生成耗时统计（按 conversation 对象记忆，随对象回收）。 */
export const piTurnGenState = new WeakMap<object, { stepGenStartAt?: number; turnGenAccumMs: number }>();

/**
 * 将异步获取底层流的过程包装为同步返回对象，保留 `.result()` 与 `AsyncIterable` 消费契约，
 * 避免 `async streamSimple()` 返回 Promise 导致 SDK 的 `this.streamSimple(...).result()` 报错。
 */
function wrapDeferredStream(getStream: () => Promise<unknown>) {
	const streamPromise = getStream();
	return {
		async result() {
			const stream = (await streamPromise) as { result?: () => Promise<unknown> };
			if (stream && typeof stream.result === "function") {
				return stream.result();
			}
			let finalResult: unknown;
			for await (const event of stream as AsyncIterable<{ type?: string; message?: unknown; error?: unknown }>) {
				if (event?.type === "done") finalResult = event.message;
				else if (event?.type === "error") finalResult = event.error;
			}
			return finalResult;
		},
		async *[Symbol.asyncIterator]() {
			const stream = (await streamPromise) as AsyncIterable<unknown>;
			yield* stream;
		},
	};
}

/**
 * 包装 Pi 引擎的 modelRuntime.streamSimple：
 * 当开启 billion-context 时，将带 http(s) baseUrl 的模型请求经本地 bili 代理转发（/bili/<protocol>/<baseUrl>）。
 * 注意：必须同步返回带 `.result()` / `[Symbol.asyncIterator]()` 的流对象，不能直接把 `rt.streamSimple` 设为 `async` 函数。
 */
export function wrapPiModelRuntimeWithBili(modelRuntime: unknown): void {
	if (!modelRuntime || typeof modelRuntime !== "object") return;
	if (biliWrappedRuntimes.has(modelRuntime)) return;
	const rt = modelRuntime as {
		streamSimple?: (model: unknown, context: unknown, options: unknown) => unknown;
	};
	if (typeof rt.streamSimple !== "function") return;
	biliWrappedRuntimes.add(modelRuntime);
	const origStreamSimple = rt.streamSimple.bind(rt);
	rt.streamSimple = (model: unknown, context: unknown, options: unknown) => {
		if (isBillionContextEnabled() && model && typeof model === "object") {
			const m = model as { api?: string; baseUrl?: string };
			const baseUrl = typeof m.baseUrl === "string" ? m.baseUrl.trim() : "";
			if (baseUrl && !baseUrl.includes("/bili/") && (baseUrl.startsWith("http://") || baseUrl.startsWith("https://"))) {
				return wrapDeferredStream(async () => {
					try {
						const endpoint = await ensureBillionContextProxyReady();
						const proxiedUrl = buildBiliModelProxyUrl(endpoint.port, m.api, baseUrl);
						if (proxiedUrl && proxiedUrl !== baseUrl) {
							return await origStreamSimple({ ...m, baseUrl: proxiedUrl }, context, options);
						}
					} catch (err) {
						console.warn(
							`[pi-bili] 探测 bili 代理失败，已回退直连：${err instanceof Error ? err.message : String(err)}`,
						);
					}
					return await origStreamSimple(model, context, options);
				});
			}
		}
		return origStreamSimple(model, context, options);
	};
}
