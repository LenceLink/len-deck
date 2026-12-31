import { lazy, Suspense } from "react";
import { useT } from "../i18n";
import { MACHINE_ROOT, browseQuery, joinProjectPath, isValidProjectName, parentOf } from "./directory-browser-utils.js";

export { MACHINE_ROOT, browseQuery, joinProjectPath, isValidProjectName, parentOf };

// 目录选择弹层按需加载：仅在首次打开时拉取 DirectoryBrowser 及其远程 SSH/图标依赖，避免拖入首屏静态图。
const DirectoryBrowser = lazy(() => import("./DirectoryBrowser.js").then((m) => ({ default: m.DirectoryBrowser })));

interface ProjectPickerProps {
	portalContainer?: HTMLElement;
	localOnly?: boolean;
	initialTab?: "local" | "remote";
	open: boolean;
	currentCwd: string;
	pathCompletions: { name: string; path: string; type: "dir" | "file" }[];
	workspaceRoots: string[];
	onClose: () => void;
	onSelectDirectory: (path: string) => void;
	onCreateProject?: (path: string) => void;
	mode?: "folder" | "project";
}

export function ProjectPicker({
	open,
	currentCwd,
	pathCompletions,
	workspaceRoots,
	onClose,
	onSelectDirectory,
	onCreateProject,
	mode = "project",
	localOnly,
	initialTab,
	portalContainer,
}: ProjectPickerProps) {
	const t = useT();
	if (!open) return null;

	return (
		<Suspense fallback={null}>
			<DirectoryBrowser
				portalContainer={portalContainer}
				localOnly={localOnly}
				initialTab={initialTab}
				currentCwd={currentCwd}
				pathCompletions={pathCompletions}
				workspaceRoots={workspaceRoots}
				onClose={onClose}
				onSelectDirectory={(p) => {
					onSelectDirectory(p);
					onClose();
				}}
				onCreateProject={onCreateProject}
				mode={mode}
				className="project-picker"
				backdropClassName="project-picker-backdrop"
				role="dialog"
				ariaLabel={t("projectPickerTitle")}
			/>
		</Suspense>
	);
}
