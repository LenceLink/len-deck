import type { default as rehypeHighlight } from "rehype-highlight";
import { loadExtraHighlightLanguages } from "./code-highlight";

type HighlightPlugin = typeof rehypeHighlight;
type HighlightLanguages = NonNullable<Parameters<HighlightPlugin>[0]>["languages"];
let plugin: HighlightPlugin | undefined;
let mergedLanguages: HighlightLanguages;
let pending: Promise<void> | undefined;
const listeners = new Set<() => void>();

/** rehype-highlight 与 lowlight.common 动态导入入口（经具名静态桥接模块，便于测试替换且可 tree-shake 掉 lowlight.all） */
export const highlightImport = {
	load: () =>
		import("./markdown-highlight-bundle").then((m) => ({
			default: m.rehypeHighlight,
			common: m.common,
		})),
};

/** 已加载则返回插件实例，未加载返回 undefined */
export function getHighlightPlugin() {
	return plugin;
}

/** 已加载则返回合并后的语言字典（common + 补充语言），未加载返回 undefined */
export function getHighlightLanguages() {
	return mergedLanguages;
}

/** 订阅加载状态变化（配合 useSyncExternalStore 使用） */
export function subscribeHighlightPlugin(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** 异步加载 rehype-highlight 与补充语言；重复调用复用同一个 pending Promise，失败时清空 pending 允许重试 */
export function loadHighlightPlugin(): Promise<void> {
	if (plugin) return Promise.resolve();
	if (!pending) {
		pending = Promise.all([highlightImport.load(), loadExtraHighlightLanguages().catch(() => null)]).then(
			([module, extraLangs]) => {
				plugin = module.default;
				const commonLangs = "common" in module ? module.common : undefined;
				if (commonLangs && extraLangs) {
					// rehype-highlight 的 languages 选项会替换默认 common，这里合并二者避免丢失内置语言
					mergedLanguages = { ...commonLangs, ...extraLangs } as HighlightLanguages;
				}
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
