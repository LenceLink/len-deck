import { useEffect } from "react";

/** 定期及窗口重新聚焦时刷新 Git worktree 状态 */
export function useWorktreeRefresh(mainPath: string | undefined, onRefresh: () => void) {
	useEffect(() => {
		const refresh = () => {
			if (document.visibilityState === "visible") onRefresh();
		};
		refresh();
		const timer = window.setInterval(refresh, 30_000);
		window.addEventListener("focus", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [mainPath, onRefresh]);
}
