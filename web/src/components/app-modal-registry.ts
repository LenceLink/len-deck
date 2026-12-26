import type { AppModalState } from "../hooks/useAppModalState";

export interface AppModalConditionContext {
	modals: AppModalState;
	sharedReadOnly: boolean;
	isNativeCliConversation: boolean;
	isDesktopShell: boolean;
	chatReady: boolean;
	piConfigured?: boolean;
	hasTuiOverlay: boolean;
	hasOpenModalEntry: boolean;
	hasPluginDirPicker: boolean;
	hasPluginModelPicker: boolean;
}

export type AppModalId =
	| "pi-setup"
	| "model-config"
	| "settings"
	| "bg-tasks"
	| "tool-info"
	| "tool-inspector"
	| "rollback"
	| "tui-overlay"
	| "plugin-modal"
	| "global-search"
	| "plugin-dir-picker"
	| "plugin-model-picker"
	| "device-group-create";

export interface AppModalRegistryItem {
	id: AppModalId;
	/** 是否使用 Suspense 包裹懒加载组件 */
	suspense?: boolean;
	/** 是否仅在激活时挂载（false 表示常驻自管开关，如 DeferredMount/内置 store 弹窗） */
	isOpen: (ctx: AppModalConditionContext) => boolean;
}

/**
 * App 顶层弹窗注册表：
 * 统一声明各弹窗的打开条件与挂载顺序，供 AppModals 遍历调度，避免条件 JSX 分散堆叠。
 */
export const APP_MODAL_REGISTRY: readonly AppModalRegistryItem[] = [
	{
		id: "pi-setup",
		suspense: true,
		isOpen: (ctx) =>
			ctx.chatReady &&
			ctx.piConfigured === false &&
			!ctx.isNativeCliConversation &&
			!ctx.modals.setupDismissed &&
			!ctx.modals.manageModelsOpen &&
			!ctx.isDesktopShell,
	},
	{
		id: "model-config",
		suspense: true,
		// 全局模型配置属宿主级设置，不受单会话只读观战拦截
		isOpen: (ctx) => ctx.modals.manageModelsOpen,
	},
	{
		id: "settings",
		suspense: true,
		// 全局设置属宿主级设置，只读观战其他会话时仍应允许正常打开
		isOpen: (ctx) => ctx.modals.settingsOpen,
	},
	{
		id: "bg-tasks",
		suspense: true,
		isOpen: (ctx) => ctx.modals.bgTasksOpen,
	},
	{
		id: "tool-info",
		suspense: true,
		isOpen: () => true,
	},
	{
		id: "tool-inspector",
		suspense: true,
		isOpen: () => true,
	},
	{
		id: "rollback",
		suspense: true,
		isOpen: () => true,
	},
	{
		id: "tui-overlay",
		suspense: true,
		isOpen: (ctx) => ctx.hasTuiOverlay,
	},
	{
		id: "plugin-modal",
		suspense: true,
		isOpen: (ctx) => ctx.hasOpenModalEntry,
	},
	{
		id: "global-search",
		suspense: false,
		isOpen: () => true,
	},
	{
		id: "plugin-dir-picker",
		suspense: true,
		isOpen: (ctx) => ctx.hasPluginDirPicker,
	},
	{
		id: "plugin-model-picker",
		suspense: true,
		isOpen: (ctx) => ctx.hasPluginModelPicker,
	},
	{
		id: "device-group-create",
		suspense: true,
		isOpen: (ctx) => ctx.modals.deviceGroupCreateOpen,
	},
];

export function resolveVisibleModalItems(
	ctx: AppModalConditionContext,
	registry: readonly AppModalRegistryItem[] = APP_MODAL_REGISTRY,
): AppModalRegistryItem[] {
	return registry.filter((item) => item.isOpen(ctx));
}
