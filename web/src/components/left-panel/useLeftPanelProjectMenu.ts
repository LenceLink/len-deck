import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, MouseEvent as ReactMouseEvent, SetStateAction } from "react";
import { clearCachedProject, clearLastCwdIfMatches, normalizeSessionPathKey } from "../../chat/chat-storage";
import { focusComposer } from "../../composer-bridge";
import { contextMenuItems, openContextMenu } from "../../context-menu-state";
import type { Translate } from "../../i18n";
import type { EngineId, ProjectSummary } from "../../types";
import { createHostSlotEntry, type UiSlotEntry } from "../../ui-slots";
import { isEditableTarget } from "./left-panel-utils";
import { handleProjectMenuTrigger, projectNameOf } from "./tree-nav";

type ProjectMenuSend = (
	msg:
		| { type: "new_chat"; cwd?: string }
		| { type: "set_cwd"; path: string }
		| { type: "remove_project"; path: string }
		| { type: "destroy_sandbox"; path: string }
		| { type: "delete_session"; path: string; cwd?: string; engine?: EngineId },
) => boolean;

export interface UseLeftPanelProjectMenuParams {
	cwd: string;
	expandedProjects: ReadonlySet<string>;
	setExpandedProjects: Dispatch<SetStateAction<Set<string>>>;
	stableProjects: ProjectSummary[];
	moveProject: (fromPath: string, toPath: string, after: boolean) => void;
	toggleProjectExpand: (projectPath: string) => void;
	markProjectDismissed: (projectPath: string) => void;
	panelSend: ProjectMenuSend;
	t: Translate;
	uiContextProject?: UiSlotEntry[];
}

/**
 * 左栏项目行右键 / 触屏长按菜单（原 LeftPanel 内联逻辑原样抽离）。
 */
export function useLeftPanelProjectMenu({
	cwd,
	expandedProjects,
	setExpandedProjects,
	stableProjects,
	moveProject,
	toggleProjectExpand,
	markProjectDismissed,
	panelSend,
	t,
	uiContextProject,
}: UseLeftPanelProjectMenuParams) {
	const projectLongPressTimerRef = useRef<number | null>(null);
	const projectLongPressStartRef = useRef<{ x: number; y: number } | null>(null);
	const projectLongPressOpenedAtRef = useRef(0);
	const clearProjectLongPress = useCallback(() => {
		if (projectLongPressTimerRef.current !== null) {
			window.clearTimeout(projectLongPressTimerRef.current);
			projectLongPressTimerRef.current = null;
		}
		projectLongPressStartRef.current = null;
	}, []);
	useEffect(() => clearProjectLongPress, [clearProjectLongPress]);

	const openProjectMenuAt = useCallback(
		(x: number, y: number, project: ProjectSummary) => {
			const pNorm = normalizeSessionPathKey(project.path);
			const isActive = normalizeSessionPathKey(cwd) === pNorm;
			const isExpanded = expandedProjects.has(pNorm);
			const sbx = project.sandbox;
			const projIdx = stableProjects.findIndex((item) => normalizeSessionPathKey(item.path) === pNorm);
			const canMoveUp = projIdx > 0;
			const canMoveDown = projIdx >= 0 && projIdx < stableProjects.length - 1;
			const hostEntries: UiSlotEntry[] = [
				createHostSlotEntry({
					id: "host:project-new-chat",
					slot: "contextmenu.project",
					label: t("newChat"),
					order: 10,
				}),
				...(!isActive
					? [
							createHostSlotEntry({
								id: "host:project-switch",
								slot: "contextmenu.project",
								label: t("openProject"),
								order: 15,
							}),
						]
					: []),
				createHostSlotEntry({
					id: "host:project-toggle",
					slot: "contextmenu.project",
					label: isExpanded ? t("collapseSection") : t("expandSection"),
					order: 20,
				}),
				...(canMoveUp
					? [
							createHostSlotEntry({
								id: "host:project-move-up",
								slot: "contextmenu.project",
								label: t("promptMoveUp"),
								order: 23,
							}),
						]
					: []),
				...(canMoveDown
					? [
							createHostSlotEntry({
								id: "host:project-move-down",
								slot: "contextmenu.project",
								label: t("promptMoveDown"),
								order: 24,
							}),
						]
					: []),
				createHostSlotEntry({
					id: "host:project-copy-path",
					slot: "contextmenu.project",
					label: t("copyPath"),
					order: 25,
				}),
				createHostSlotEntry({
					id: "host:project-remove",
					slot: "contextmenu.project",
					label: sbx ? t("sandboxActionDestroy") : t("deleteProject"),
					order: 30,
				}),
			];
			const entries = [...hostEntries, ...(uiContextProject ?? [])];
			if (contextMenuItems(entries).length === 0) return;
			openContextMenu({
				x,
				y,
				slot: "contextmenu.project",
				target: { id: project.path, kind: "project", label: sbx ? sbx.name : projectNameOf(project.path) },
				entries,
				onHostAction: (entry) => {
					if (entry.id === "host:project-new-chat") {
						panelSend({ type: "new_chat", cwd: project.path });
						focusComposer();
						return;
					}
					if (entry.id === "host:project-switch") {
						panelSend({ type: "set_cwd", path: project.path });
						setExpandedProjects((prev) => {
							if (prev.has(pNorm)) return prev;
							const next = new Set(prev);
							next.add(pNorm);
							return next;
						});
						return;
					}
					if (entry.id === "host:project-toggle") {
						toggleProjectExpand(project.path);
						return;
					}
					if (entry.id === "host:project-move-up" && projIdx > 0) {
						moveProject(project.path, stableProjects[projIdx - 1].path, false);
						return;
					}
					if (entry.id === "host:project-move-down" && projIdx >= 0 && projIdx < stableProjects.length - 1) {
						moveProject(project.path, stableProjects[projIdx + 1].path, true);
						return;
					}
					if (entry.id === "host:project-copy-path") {
						// 剪贴板在无权限/非安全上下文下可能拒绝，属预期静默降级
						navigator.clipboard?.writeText(project.path).catch(() => undefined);
						return;
					}
					if (entry.id === "host:project-remove") {
						clearLastCwdIfMatches(project.path);
						clearCachedProject(project.path);
						if (!sbx) markProjectDismissed(project.path);
						panelSend(
							sbx ? { type: "destroy_sandbox", path: project.path } : { type: "remove_project", path: project.path },
						);
					}
				},
			});
		},
		[
			cwd,
			expandedProjects,
			markProjectDismissed,
			moveProject,
			panelSend,
			stableProjects,
			t,
			toggleProjectExpand,
			uiContextProject,
		],
	);

	const openProjectMenu = useCallback(
		(e: ReactMouseEvent, project: ProjectSummary) =>
			handleProjectMenuTrigger(e, project, {
				isEditableTarget,
				isRecentLongPress: () => Date.now() - projectLongPressOpenedAtRef.current < 600,
				openAt: openProjectMenuAt,
			}),
		[openProjectMenuAt],
	);

	return {
		projectLongPressTimerRef,
		projectLongPressStartRef,
		projectLongPressOpenedAtRef,
		clearProjectLongPress,
		openProjectMenuAt,
		openProjectMenu,
	};
}
