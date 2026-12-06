import { Fragment } from "react";
import { FiChevronDown, FiChevronRight, FiFile, FiFolder } from "react-icons/fi";
import type { SearchTreeNode } from "./right-panel-utils";

/** 文件搜索结果的树形渲染（目录可折叠，命中节点淡化未命中层级） */
export function SearchTreeRows({
	nodes,
	depth,
	collapsed,
	onToggle,
	onOpenDir,
	onOpenFile,
}: {
	nodes: SearchTreeNode[];
	depth: number;
	collapsed: readonly string[];
	onToggle: (path: string) => void;
	onOpenDir: (path: string) => void;
	onOpenFile: (path: string, name: string) => void;
}) {
	return (
		<>
			{nodes.map((n) => (
				<Fragment key={n.path || n.name}>
					{n.type === "dir" ? (
						<div className="file-item dir" style={{ paddingLeft: 4 + depth * 12 }}>
							<button
								type="button"
								className="btn"
								style={{ padding: 2, flex: "none" }}
								onClick={() => onToggle(n.path)}
								aria-label={n.path}
							>
								{collapsed.includes(n.path) ? (
									<FiChevronRight aria-hidden="true" />
								) : (
									<FiChevronDown aria-hidden="true" />
								)}
							</button>
							<button type="button" className="file-dir-main" onClick={() => onOpenDir(n.path)} title={n.path}>
								<FiFolder className="file-icon" />
								<span className="file-name" style={n.matched ? undefined : { opacity: 0.65 }}>
									{n.name}
								</span>
							</button>
						</div>
					) : (
						<button
							type="button"
							className="file-item"
							style={{ paddingLeft: 8 + depth * 12 }}
							onClick={() => onOpenFile(n.path, n.name)}
							title={n.path}
						>
							<FiFile className="file-icon" />
							<span className="file-name">{n.name}</span>
						</button>
					)}
					{n.type === "dir" && !collapsed.includes(n.path) && (
						<SearchTreeRows
							nodes={n.children}
							depth={depth + 1}
							collapsed={collapsed}
							onToggle={onToggle}
							onOpenDir={onOpenDir}
							onOpenFile={onOpenFile}
						/>
					)}
				</Fragment>
			))}
		</>
	);
}
