import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ProjectSummary } from "../../types";
import { normalizeSessionPathKey } from "../../chat/chat-storage";
import { focusTreeItem } from "./tree-nav";

export interface LeftTreeKeyDownContext {
	stableProjects: ProjectSummary[];
	expandedProjects: ReadonlySet<string>;
	moveProject: (from: string, to: string, after: boolean) => void;
	toggleProjectExpand: (projectPath: string) => void;
}

/** 左栏项目树键盘导航（原 LeftPanel 内联处理，纯结构抽离）。 */
export function handleLeftTreeKeyDown(
	e: ReactKeyboardEvent<HTMLDivElement>,
	{ stableProjects, expandedProjects, moveProject, toggleProjectExpand }: LeftTreeKeyDownContext,
): void {
	const el = e.target as HTMLElement;
	if (!el.hasAttribute("data-lp-nav")) return;
	const projectPath = el.getAttribute("data-project-path");
	switch (e.key) {
		case "ArrowDown":
		case "ArrowUp": {
			e.preventDefault();
			if (e.altKey && projectPath) {
				const order = stableProjects.map((p) => p.path);
				const i = order.indexOf(projectPath);
				const j = e.key === "ArrowDown" ? i + 1 : i - 1;
				if (i < 0 || j < 0 || j >= order.length) return;
				moveProject(projectPath, order[j]!, e.key === "ArrowDown");
				requestAnimationFrame(() => {
					const tree = el.closest('[role="tree"]') ?? document;
					for (const h of tree.querySelectorAll<HTMLElement>("[data-project-path]")) {
						if (h.getAttribute("data-project-path") === projectPath) h.focus();
					}
				});
				return;
			}
			focusTreeItem(el, e.key === "ArrowDown" ? 1 : -1);
			return;
		}
		case "Home":
		case "End":
			e.preventDefault();
			focusTreeItem(el, e.key === "Home" ? "first" : "last");
			return;
		case "ArrowRight":
			if (projectPath && !expandedProjects.has(normalizeSessionPathKey(projectPath))) {
				e.preventDefault();
				toggleProjectExpand(projectPath);
			}
			return;
		case "ArrowLeft":
			e.preventDefault();
			if (projectPath) {
				if (expandedProjects.has(normalizeSessionPathKey(projectPath))) toggleProjectExpand(projectPath);
			} else {
				el.closest(".lp-project-node")?.querySelector<HTMLElement>("[data-project-path]")?.focus();
			}
			return;
	}
}
