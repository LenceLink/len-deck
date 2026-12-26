import { useCallback, useEffect, useState } from "react";
import { isImeComposingKey } from "../ime-guard";
import { useEscapeKey } from "../shortcut-stack";
import { matchAndRunAppCommand } from "./app-command-registry";

/** 输入控件 / 终端隐藏 textarea 内不触发全局快捷键（Ctrl+K 除外，由调用处决定）。 */
function isEditableShortcutTarget(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	if (!el) return false;
	if (el.isContentEditable) return true;
	if (el.classList?.contains("xterm-helper-textarea")) return true;
	const tag = el.tagName;
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export interface UseAppShortcutsOptions {
	view: string;
	setView: (v: any) => void;
	drawer: "left" | "right" | null;
	setDrawer: (d: "left" | "right" | null) => void;
	termDrawerOpen: boolean;
	gitDrawerOpen: boolean;
	openTerminalDrawer: () => void;
	openGitDrawer: () => void;
	closeDrawer: (kind: "terminal" | "git") => void;
}

/**
 * 统一管理 App 顶层全局快捷键（Ctrl+K 搜索、Alt+Z/Ctrl+Shift+F 禅模式、终端/Git 抽屉与 Esc 退出）。
 */
export function useAppShortcuts({
	view,
	setView,
	drawer,
	setDrawer,
	termDrawerOpen,
	gitDrawerOpen,
	openTerminalDrawer,
	openGitDrawer,
	closeDrawer,
}: UseAppShortcutsOptions) {
	const [zenMode, setZenMode] = useState<boolean>(() => {
		try {
			return localStorage.getItem("pi_zen_mode") === "1";
		} catch {
			return false;
		}
	});

	useEffect(() => {
		try {
			if (zenMode) {
				localStorage.setItem("pi_zen_mode", "1");
			} else {
				localStorage.removeItem("pi_zen_mode");
			}
		} catch {}
	}, [zenMode]);

	const toggleZenMode = useCallback(() => {
		setZenMode((prev) => {
			const next = !prev;
			if (next && view !== "chat") {
				setView("chat");
			}
			return next;
		});
	}, [view, setView]);

	useEscapeKey(() => {
		if (zenMode) {
			setZenMode(false);
			return true;
		}
		return false;
	}, zenMode);

	// 手机端子抽屉是主导航：返回键/ESC 逐层退出的第一层就是它。
	useEscapeKey(() => {
		if (!drawer) return false;
		setDrawer(null);
		return true;
	}, drawer !== null);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			// 输入法组合期间不拦截按键，避免中文候选确认键误触全局命令
			if (isImeComposingKey(e)) return;
			const target = e.target as HTMLElement | null;
			if (isEditableShortcutTarget(target)) {
				// 输入框 / 终端里打字不误触全局快捷键；仅普通输入框保留 Ctrl+K 搜索入口，xterm 内交还终端
				const inTerminal = Boolean(target?.closest?.(".xterm"));
				const isSearchKey = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k";
				if (inTerminal || !isSearchKey) return;
			}
			const matched = matchAndRunAppCommand(e, {
				termDrawerOpen,
				gitDrawerOpen,
				toggleZenMode,
				openTerminalDrawer,
				openGitDrawer,
				closeDrawer,
			});
			if (matched) e.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [toggleZenMode, termDrawerOpen, gitDrawerOpen, openTerminalDrawer, openGitDrawer, closeDrawer]);

	return { zenMode, setZenMode, toggleZenMode };
}
