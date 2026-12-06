/** 左栏会话树键盘导航纯函数（无 hooks、无 React 依赖），供 LeftPanel 使用 */

/** 从事件目标出发，收集同一 `[role="tree"]` 内可见且可聚焦的导航项（跳过折叠区与 disabled 项） */
export function treeNavItems(from: HTMLElement): HTMLElement[] {
	const tree = from.closest<HTMLElement>('[role="tree"]');
	if (!tree) return [];
	return [...tree.querySelectorAll<HTMLElement>("[data-lp-nav]")].filter(
		(el) => !el.closest(".lp-history-collapsible.collapsed") && !(el as HTMLButtonElement).disabled,
	);
}

/** 按方向 / 首尾把焦点移到相邻导航项；当前项不在列表内时正方向落到首项、负方向落到末项 */
export function focusTreeItem(from: HTMLElement, delta: number | "first" | "last"): void {
	const items = treeNavItems(from);
	if (items.length === 0) return;
	const idx = items.indexOf(from);
	const next =
		delta === "first"
			? 0
			: delta === "last"
				? items.length - 1
				: idx < 0
					? delta > 0
						? 0
						: items.length - 1
					: Math.min(items.length - 1, Math.max(0, idx + delta));
	items[next]?.focus();
}

/** 从工作区路径取末段作为项目显示名（兼容 `/` 与 `\`） */
export function projectNameOf(path: string): string {
	return path.split(/[\\/]/).pop() || path;
}
