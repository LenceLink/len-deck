import type { ReactNode } from "react";
import type { UiSlotEntry } from "../ui-slots";
import type { ChatState } from "../chat/chat-types";

export type ViewName =
	"chat" | "native-cli" | "terminal" | "git" | "canvas" | "devices" | "worktrees" | `plugin:${string}`;

export interface BarItemTheme {
	id: string;
	name: string;
	builtin: boolean;
	nameEn?: string;
	group?: "classic" | "builtin";
	scheme?: "dark" | "light";
}

export interface BarItemProps {
	entry: UiSlotEntry;
	bar: "top" | "bottom" | "left" | "right";
	chat: ChatState;
	view?: ViewName;
	/** 终端 / 源码管理是开关式面板：高亮跟着"开着没有"走（两者可以同时打开）。 */
	termOpen?: boolean;
	gitOpen?: boolean;
	plugins?: { id: string; name?: string; error?: string; icon?: string; iconSvg?: string }[];
	onViewChange?: (view: ViewName) => void;
	onOpenPanel?: (side: "left" | "right") => void;
	onOpenSettings?: (initialSection?: string) => void;
	onOpenGlobalSearch?: () => void;
	onOpenBgTasks?: () => void;
	onOpenProjectPicker?: () => void;
	onOpenPluginMenu?: (el: HTMLElement) => void;
	isPluginMenuOpen?: boolean;
	onOpenRemoteAccess?: (el: HTMLElement) => void;
	isRemoteAccessOpen?: boolean;
	isProjectPickerOpen?: boolean;
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	uiContextEntries?: UiSlotEntry[];
	zenMode?: boolean;
	onToggleZenMode?: () => void;
	onOpenSandboxModal?: () => void;
	onCreateCli?: (cwd?: string) => void;
	dropdownProps?: {
		theme?: string | null;
		themes?: BarItemTheme[];
		onThemeChange?: (themeId: string | null) => void;
		reloadThemes?: () => void;
		onLocaleModalOpen?: () => void;
		renderUpdateBody?: () => ReactNode;
		renderAllUpdatesBody?: () => ReactNode;
		updatesCount?: number;
		managed?: boolean;
		appVersion?: string;
	};
}

/**
 * `entry` / `bar` 之外的宿主回调集合。
 *
 * 顶栏、左右停靠栏必须共享同一份：历史上各渲染点手抄 props，漏传的回调会在
 * `onClick={() => cb?.()}` 处静默变成空操作（沙箱 / 打开项目按钮在侧栏点不动就是这个原因）。
 */
export type BarHostProps = Omit<BarItemProps, "entry" | "bar">;

/** 语言码 → 两字母缩写。与 `i18n.tsx` 的同名函数不同（那里 `zh` → `中文`），这里只服务底栏 chip 文本。 */
export function localeShort(code: string): string {
	if (code === "zh-TW") return "TW";
	if (code.startsWith("zh")) return "ZH";
	if (code.startsWith("ja")) return "JA";
	if (code.startsWith("ko")) return "KO";
	if (code.startsWith("fr")) return "FR";
	if (code.startsWith("de")) return "DE";
	if (code.startsWith("es")) return "ES";
	if (code.startsWith("ru")) return "RU";
	if (code.startsWith("pt")) return "PT";
	if (code.startsWith("it")) return "IT";
	return "EN";
}
