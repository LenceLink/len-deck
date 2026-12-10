import type { MessageKey } from "../i18n/catalog";
import { appModalActions } from "./useAppModalState";

export interface AppCommandContext {
	termDrawerOpen: boolean;
	gitDrawerOpen: boolean;
	toggleZenMode: () => void;
	openTerminalDrawer: () => void;
	openGitDrawer: () => void;
	closeDrawer: (kind: "terminal" | "git") => void;
}

export interface ShortcutKeyLike {
	key: string;
	ctrlKey: boolean;
	metaKey: boolean;
	shiftKey: boolean;
	altKey: boolean;
}

export interface AppShortcutCommand {
	id: string;
	/** 快捷键说明的字典 key（不存文案本体：注册表是模块级常量，语言在渲染时才确定） */
	descriptionKey: MessageKey;
	matches: (e: ShortcutKeyLike) => boolean;
	run: (ctx: AppCommandContext) => void;
}

/**
 * 全局快捷键命令注册表：
 * 新增全局快捷键只需在此声明条目，由 useAppShortcuts 单一监听器统一调度。
 */
export const APP_SHORTCUT_COMMANDS: readonly AppShortcutCommand[] = [
	{
		id: "toggle-global-search",
		descriptionKey: "cmdToggleGlobalSearch",
		matches: (e) => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k",
		run: () => appModalActions.setGlobalSearchOpen((v) => !v),
	},
	{
		id: "toggle-zen-mode",
		descriptionKey: "cmdToggleZenMode",
		matches: (e) =>
			(e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "z") ||
			((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f"),
		run: (ctx) => ctx.toggleZenMode(),
	},
	{
		id: "toggle-terminal-drawer",
		descriptionKey: "cmdToggleTerminalDrawer",
		matches: (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "`" || e.key === "~"),
		run: (ctx) => {
			if (ctx.termDrawerOpen) ctx.closeDrawer("terminal");
			else ctx.openTerminalDrawer();
		},
	},
	{
		id: "toggle-git-drawer",
		descriptionKey: "cmdToggleGitDrawer",
		matches: (e) => (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "g",
		run: (ctx) => {
			if (ctx.gitDrawerOpen) ctx.closeDrawer("git");
			else ctx.openGitDrawer();
		},
	},
];

export function matchAndRunAppCommand(
	e: ShortcutKeyLike,
	ctx: AppCommandContext,
	commands: readonly AppShortcutCommand[] = APP_SHORTCUT_COMMANDS,
): AppShortcutCommand | null {
	for (const cmd of commands) {
		if (!cmd.matches(e)) continue;
		cmd.run(ctx);
		return cmd;
	}
	return null;
}
