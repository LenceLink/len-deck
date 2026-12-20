import { useCallback, useEffect, useRef } from "react";
import { focusComposer } from "../composer-bridge";
import type { ViewName } from "../components/BarItem.types";
import type { ClientMessage } from "../types";
import { useWorktreeRefresh } from "./useWorktreeRefresh";

export interface UseAppWorktreeSyncOptions {
	/** 主 worktree 路径，变化时重新挂载定时刷新 */
	mainPath: string | undefined;
	/** 当前会话 cwd */
	cwd: string | undefined;
	/** 当前 worktree 路径 */
	currentPath: string | undefined;
	/** 当前主视图 */
	view: ViewName;
	/** 协议消息发送通道 */
	send: (msg: ClientMessage) => void;
	/** 切换主视图 */
	setView: (view: ViewName) => void;
}

/**
 * 承接 App 的 worktree 定时刷新与切换落地检测：
 * 切到 worktrees 视图后等待 cwd / currentPath 落到目标路径再切回 chat。
 */
export function useAppWorktreeSync({ mainPath, cwd, currentPath, view, send, setView }: UseAppWorktreeSyncOptions) {
	const refreshWorktrees = useCallback(() => send({ type: "refresh_worktrees" }), [send]);
	useWorktreeRefresh(mainPath, refreshWorktrees);
	const pendingWorktreeSwitch = useRef<{ source: string; target: string } | null>(null);
	useEffect(() => {
		const pending = pendingWorktreeSwitch.current;
		if (!pending || !cwd) return;
		if (view !== "worktrees") {
			pendingWorktreeSwitch.current = null;
			return;
		}
		if (cwd === pending.target || currentPath === pending.target) {
			pendingWorktreeSwitch.current = null;
			setView("chat");
			focusComposer();
		} else if (cwd !== pending.source) {
			pendingWorktreeSwitch.current = null;
		}
	}, [cwd, currentPath, view, setView]);
	return { refreshWorktrees, pendingWorktreeSwitch };
}
