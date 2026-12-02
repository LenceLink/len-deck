import { useCallback, useEffect, useState } from "react";
import { useEscapeKey } from "../shortcut-stack";
import { appModalActions } from "./useAppModalState";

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
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "k") return;
			e.preventDefault();
			appModalActions.setGlobalSearchOpen((v) => !v);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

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
			const isAltZ = e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "z";
			const isCtrlShiftF = (e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f";
			if (isAltZ || isCtrlShiftF) {
				e.preventDefault();
				toggleZenMode();
				return;
			}
			// 抽屉开关：Ctrl+` 终端，Ctrl+Shift+G Git（Ctrl+G 被浏览器查找占用）。
			const isTermToggle = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "`" || e.key === "~");
			const isGitToggle = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "g";
			if (isTermToggle) {
				e.preventDefault();
				if (termDrawerOpen) closeDrawer("terminal");
				else openTerminalDrawer();
				return;
			}
			if (isGitToggle) {
				e.preventDefault();
				if (gitDrawerOpen) closeDrawer("git");
				else openGitDrawer();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [toggleZenMode, termDrawerOpen, gitDrawerOpen, openTerminalDrawer, openGitDrawer, closeDrawer]);

	return { zenMode, setZenMode, toggleZenMode };
}
