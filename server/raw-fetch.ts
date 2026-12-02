import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 保留进程启动初期未被第三方插件（如 billion-context）劫持的原始 globalThis.fetch，
 * 并通过 AsyncLocalStorage 为无状态单轮接口（如 quick-ask / 思考翻译）提供并发安全的直连上下文。
 */
const bypassFetchStore = new AsyncLocalStorage<boolean>();
let installed = false;
let originalFetch: typeof globalThis.fetch = globalThis.fetch;
let currentFetch: typeof globalThis.fetch = globalThis.fetch;

/** 在服务启动最早期安装一次，捕获原生 fetch 并允许后续扩展正常覆写 currentFetch */
export function installRawFetchGuard(): void {
	if (installed) return;
	installed = true;
	originalFetch = globalThis.fetch;
	currentFetch = globalThis.fetch;

	Object.defineProperty(globalThis, "fetch", {
		// 生产运行时锁定 configurable: false，防止第三方拦截器（如 bili fetch-chain）
		// 通过 Object.defineProperty 覆盖掉本模块的 getter/setter；单测环境下保留可配以兼容 vi.spyOn。
		configurable: Boolean(process.env.VITEST),
		enumerable: true,
		get() {
			return bypassFetchStore.getStore() ? originalFetch : currentFetch;
		},
		set(next: typeof globalThis.fetch) {
			currentFetch = next;
		},
	});
}

/** 在当前异步调用链中临时还原使用未被劫持的原生 fetch */
export function runWithRawFetch<T>(fn: () => T): T {
	return bypassFetchStore.run(true, fn);
}

/** 获取启动时捕获的原始 fetch（供测试或直接调用） */
export function getOriginalFetch(): typeof globalThis.fetch {
	return originalFetch;
}

// 模块首次加载即安装，确保早于任何 Pi 扩展对 globalThis.fetch 的劫持
installRawFetchGuard();
