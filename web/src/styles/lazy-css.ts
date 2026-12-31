/**
 * 懒加载弹窗的按需样式加载器。
 * 在 AppModals 的 React.lazy 工厂中与组件 chunk 并行加载对应域样式，
 * 既避免首屏 index.css 膨胀，也避免在存量大型组件顶部叠加静态样式 import。
 */

export function ensureSettingsStyles(): Promise<unknown> {
	return Promise.all([
		import("./settings.css"),
		import("./settings-prompt-tools.css"),
		import("./settings-market.css"),
		import("./plugins.css"),
		import("./model-management.css"),
		import("./scheduler.css"),
		import("./device-center.css"),
	]);
}

export function ensureModelManagementStyles(): Promise<unknown> {
	return Promise.all([
		import("./model-management.css"),
		import("./settings.css"),
		import("./settings-prompt-tools.css"),
	]);
}

export function ensureQuickAskStyles(): Promise<unknown> {
	return import("./quick-ask.css");
}
