import type { default as rehypeHighlight } from "rehype-highlight";

type HighlightPlugin = typeof rehypeHighlight;
let plugin: HighlightPlugin | undefined;
let pending: Promise<void> | undefined;
const listeners = new Set<() => void>();

/** rehype-highlight 模块动态导入入口（便于测试替换） */
export const highlightImport = {
	load: () => import("rehype-highlight"),
};

/** 已加载则返回插件实例，未加载返回 undefined */
export function getHighlightPlugin() {
	return plugin;
}

/** 订阅加载状态变化（配合 useSyncExternalStore 使用） */
export function subscribeHighlightPlugin(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** 异步加载 rehype-highlight；重复调用复用同一个 pending Promise，失败时清空 pending 允许重试 */
export function loadHighlightPlugin(): Promise<void> {
	if (plugin) return Promise.resolve();
	if (!pending) {
		pending = highlightImport.load().then(
			(module) => {
				plugin = module.default;
				pending = undefined;
				for (const listener of listeners) listener();
			},
			() => {
				pending = undefined;
			},
		);
	}
	return pending;
}
