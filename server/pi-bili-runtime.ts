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
import { calculateSupportedThinkingLevels, clampThinkingLevelToAvailable } from "./domains/thinking-levels.js";

export { clampThinkingLevelToAvailable };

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
 * 在请求经本地 bili 代理转发时，将 Pi SDK 的 `options.sessionId` 注入为 `x-session-id` 请求头，
 * 供 bili 按真实会话 UUID 建账与记日志，避免多目录会话退化撞车到同一 `pfa-*` 指纹。
 * 仅在命中 bili 代理分支时调用（直连与回退直连不注入）；不原地修改原对象，也不覆盖已有头。
 */
function withBiliSessionHeader(options: unknown): unknown {
	if (!options || typeof options !== "object") return options;
	const opts = options as { sessionId?: unknown; headers?: Record<string, string> };
	const sessionId = typeof opts.sessionId === "string" ? opts.sessionId.trim() : "";
	if (!sessionId) return options;
	const existingHeaders =
		opts.headers && typeof opts.headers === "object" && !Array.isArray(opts.headers) ? opts.headers : undefined;
	if (existingHeaders) {
		for (const key of Object.keys(existingHeaders)) {
			if (key.toLowerCase() === "x-session-id") {
				return options;
			}
		}
	}
	return {
		...opts,
		headers: {
			...existingHeaders,
			"x-session-id": sessionId,
		},
	};
}

/**
 * 包装 Pi 引擎的 modelRuntime.streamSimple：
 * 当开启 billion-context 时，将带 http(s) baseUrl 的模型请求经本地 bili 代理转发（/bili/<protocol>/<baseUrl>），
 * 并把 `options.sessionId` 透传为 `x-session-id` 请求头。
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
							return await origStreamSimple({ ...m, baseUrl: proxiedUrl }, context, withBiliSessionHeader(options));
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
