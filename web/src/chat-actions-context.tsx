import { createContext, useContext, type ReactNode } from "react";
import type { AppSendContext } from "./app-globals";
import type { ClientMessage } from "./types";
import type { UiSlotEntry } from "./ui-slots";
import type { UiSlotActionTarget } from "./hooks/useAppUiSlots";

/**
 * 跨 TopBar / MessageList / AppModals 共享的稳定动作回调集合。
 *
 * 只允许放引用稳定的动作函数（发送、打开弹窗、切换面板等），
 * 严禁放入高频变化的 chat state，否则会导致整棵消费树无谓重渲染。
 */
export interface ChatActions {
	/** 发送一条客户端消息 */
	send: (msg: ClientMessage, context?: AppSendContext) => boolean | void | Promise<void>;
	/** UI 槽位动作统一出口 */
	onUiAction: (item: UiSlotEntry, value?: string, target?: UiSlotActionTarget) => void;
	/** 打开设置弹窗（当前 SettingsInitialSection 仅支持 "plugins" | undefined，其余值归默认分区） */
	onOpenSettings: (section?: string) => void;
	/** 打开插件管理 */
	onManagePlugins: () => void;
	/** 打开后台任务列表 */
	onOpenBgTasks: () => void;
	/** 打开全局搜索 */
	onOpenGlobalSearch: () => void;
	/** 打开项目选择器 */
	onOpenProjectPicker: () => void;
	/** 打开图标编辑面板 */
	onOpenIconEdit: () => void;
	/** 切换左侧 / 右侧面板 */
	onOpenPanel: (side: "left" | "right" | null) => void;
	/** 切换禅模式 */
	onToggleZenMode: () => void;
	/** 打开新建沙箱弹窗 */
	onOpenSandboxModal: () => void;
	/** 打开新建 CLI 对话弹窗 */
	onCreateCli: (cwd?: string) => void;
	/** 打开文件预览 */
	openFile: (path: string, name: string, startLine?: number, endLine?: number) => void;
	/** 打开终端抽屉 */
	openTerminalDrawer: () => void;
}

const ChatActionsContext = createContext<ChatActions | null>(null);

/** 向子树注入稳定动作集合；未包裹时消费方自动回退到 props。 */
export function ChatActionsProvider({ actions, children }: { actions: ChatActions; children: ReactNode }) {
	return <ChatActionsContext.Provider value={actions}>{children}</ChatActionsContext.Provider>;
}

/**
 * 读取稳定动作集合。
 *
 * 未包裹 Provider 时返回 null（绝不抛错），保证独立渲染 TopBar / MessageList / AppModals
 * 的既有单测可以继续仅通过 props 驱动。
 */
export function useChatActions(): ChatActions | null {
	return useContext(ChatActionsContext);
}
