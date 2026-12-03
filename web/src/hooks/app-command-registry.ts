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
	description: string;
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
		description: "打开/关闭全局搜索 (Ctrl/Cmd+K)",
		matches: (e) => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k",
		run: () => appModalActions.setGlobalSearchOpen((v) => !v),
	},
	{
		id: "toggle-zen-mode",
		description: "切换禅模式 (Alt+Z / Ctrl+Shift+F)",
		matches: (e) =>
			(e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "z") ||
			((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f"),
		run: (ctx) => ctx.toggleZenMode(),
	},
	{
		id: "toggle-terminal-drawer",
		description: "打开/关闭终端抽屉 (Ctrl/Cmd+`)",
		matches: (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "`" || e.key === "~"),
		run: (ctx) => {
			if (ctx.termDrawerOpen) ctx.closeDrawer("terminal");
			else ctx.openTerminalDrawer();
		},
	},
	{
		id: "toggle-git-drawer",
		description: "打开/关闭 Git 抽屉 (Ctrl/Cmd+Shift+G)",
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
