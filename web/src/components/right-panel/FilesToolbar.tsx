import type { Dispatch, SetStateAction } from "react";
import {
	FiChevronDown,
	FiChevronRight,
	FiEye,
	FiEyeOff,
	FiFolder,
	FiHardDrive,
	FiHome,
	FiMonitor,
	FiRefreshCw,
	FiSearch,
	FiX,
} from "react-icons/fi";
import { useT } from "../../i18n";
import { HintTip, TipButton } from "../HintTip";
import { MACHINE_ROOT } from "./right-panel-utils";

/** 文件面板顶部工具栏与路径/搜索行（纯展示，状态与回调由 RightPanel 注入） */
export function FilesToolbar({
	currentPath,
	homeDir,
	desktopDir,
	showHiddenFiles,
	setShowHiddenFiles,
	pathSearching,
	setPathSearching,
	fileFilter,
	setFileFilter,
	refreshList,
	request,
	workspaceRoots,
	rootsOpen,
	setRootsOpen,
	removeWorkspaceRoot,
	cwd,
	fullPathTitle,
	shownPathSegs,
}: {
	currentPath: string;
	homeDir: string;
	desktopDir: string;
	showHiddenFiles: boolean;
	setShowHiddenFiles: Dispatch<SetStateAction<boolean>>;
	pathSearching: boolean;
	setPathSearching: Dispatch<SetStateAction<boolean>>;
	fileFilter: string;
	setFileFilter: Dispatch<SetStateAction<string>>;
	refreshList: () => void;
	request: (path: string, opts?: { silent?: boolean }) => void;
	workspaceRoots: string[];
	rootsOpen: boolean;
	setRootsOpen: Dispatch<SetStateAction<boolean>>;
	removeWorkspaceRoot: (root: string) => void;
	cwd: string;
	fullPathTitle: string;
	shownPathSegs: ({ label: string; path: string } | null)[];
}) {
	const t = useT();
	return (
		<>
			<div className="panel-crumbs files-toolbar">
				<TipButton
					className={`crumb ${currentPath === MACHINE_ROOT ? "active" : ""}`}
					tip={t("computer")}
					onClick={() => request(MACHINE_ROOT)}
				>
					<FiHardDrive />
				</TipButton>
				{homeDir !== "" && (
					<TipButton
						className={`crumb ${currentPath === homeDir || currentPath.startsWith(`${homeDir}/`) ? "active" : ""}`}
						tip={t("homeDir")}
						onClick={() => request(homeDir)}
					>
						<FiHome />
					</TipButton>
				)}
				{desktopDir !== "" && (
					<TipButton
						className={`crumb ${currentPath === desktopDir || currentPath.startsWith(`${desktopDir}/`) ? "active" : ""}`}
						tip={t("desktopDir")}
						onClick={() => request(desktopDir)}
					>
						<FiMonitor />
					</TipButton>
				)}
				<TipButton
					className={`crumb ${showHiddenFiles ? "active" : ""}`}
					tip={showHiddenFiles ? t("filesHideHidden") : t("filesShowHidden")}
					aria-pressed={showHiddenFiles}
					onClick={() => setShowHiddenFiles((v) => !v)}
				>
					{showHiddenFiles ? <FiEye /> : <FiEyeOff />}
				</TipButton>
				<TipButton
					className={`crumb ${pathSearching ? "active" : ""}`}
					tip={t("filesFilterPlaceholder")}
					aria-pressed={pathSearching}
					onClick={() => {
						if (pathSearching) setFileFilter("");
						setPathSearching((v) => !v);
					}}
				>
					<FiSearch />
				</TipButton>
				<HintTip text={t("filesHelp")} />
				<TipButton className="crumb" tip={t("fileRefresh")} aria-label={t("fileRefresh")} onClick={refreshList}>
					<FiRefreshCw />
				</TipButton>
				<TipButton
					className={`crumb ${currentPath === "" ? "active" : ""}`}
					tip={t("jumpToProjectDir")}
					aria-label={t("jumpToProjectDir")}
					onClick={() => request("")}
				>
					<FiFolder />
				</TipButton>
				{workspaceRoots.length > 0 && (
					<div className="root-picker">
						<button
							type="button"
							className="crumb root-picker-trigger"
							aria-haspopup="menu"
							aria-expanded={rootsOpen}
							title={t("workspaceRoots")}
							onClick={() => setRootsOpen((v) => !v)}
						>
							<FiFolder />
							<span className="root-picker-label">{t("workspaceRoots")}</span>
							<span className="set-count">{workspaceRoots.length + 1}</span>
							<FiChevronDown aria-hidden="true" />
						</button>
						{rootsOpen && (
							<div className="root-picker-menu" role="menu">
								<div className="root-picker-row">
									<button
										type="button"
										role="menuitem"
										className={currentPath === "" ? "root-picker-item active" : "root-picker-item"}
										title={cwd}
										onClick={() => {
											setRootsOpen(false);
											request("");
										}}
									>
										{t("rootDir")}
										<span className="root-picker-path">{cwd}</span>
									</button>
								</div>
								{workspaceRoots.map((r) => (
									<div className="root-picker-row" key={r}>
										<button
											type="button"
											role="menuitem"
											className={currentPath === r ? "root-picker-item active" : "root-picker-item"}
											title={r}
											onClick={() => {
												setRootsOpen(false);
												request(r);
											}}
										>
											<span className="root-picker-path">{r}</span>
										</button>
										<button
											type="button"
											className="root-picker-remove"
											title={t("removeWorkspaceRoot")}
											aria-label={t("removeWorkspaceRoot")}
											onClick={() => removeWorkspaceRoot(r)}
										>
											<FiX />
										</button>
									</div>
								))}
								<div className="root-picker-hint">{t("workspaceRootsHint")}</div>
							</div>
						)}
					</div>
				)}
			</div>
			<div className="panel-crumbs files-pathrow" style={{ flexWrap: "nowrap" }}>
				{pathSearching ? (
					<span
						className="crumb file-filter-wrap"
						style={{ flex: 1, display: "inline-flex", alignItems: "center", gap: 6 }}
					>
						<FiSearch aria-hidden="true" />
						<input
							className="file-filter-input"
							autoFocus
							value={fileFilter}
							onChange={(e) => setFileFilter(e.target.value)}
							placeholder={t("filesFilterPlaceholder")}
							aria-label={t("filesFilterPlaceholder")}
							onKeyDown={(e) => {
								if (e.key === "Escape") {
									setFileFilter("");
									setPathSearching(false);
								}
							}}
							style={{
								flex: 1,
								minWidth: 0,
								background: "transparent",
								border: "none",
								outline: "none",
								color: "inherit",
							}}
						/>
						<button
							type="button"
							className="btn"
							style={{ padding: 2 }}
							onClick={() => {
								if (fileFilter !== "") setFileFilter("");
								else setPathSearching(false);
							}}
							aria-label={t("close")}
							title={t("close")}
						>
							<FiX aria-hidden="true" />
						</button>
					</span>
				) : (
					<>
						<span
							className="file-path-text"
							title={fullPathTitle}
							style={{
								flex: 1,
								minWidth: 0,
								overflow: "hidden",
								textOverflow: "ellipsis",
								whiteSpace: "nowrap",
							}}
						>
							{shownPathSegs.map((s, i) =>
								s === null ? (
									<span key="ellipsis" className="crumb-seg" style={{ margin: "0 2px" }}>
										…<FiChevronRight aria-hidden="true" />
									</span>
								) : (
									<span key={s.path || "root"} className="crumb-seg">
										{i > 0 && <FiChevronRight aria-hidden="true" />}
										<button
											type="button"
											className={`crumb ${s.path === currentPath ? "active" : ""}`}
											onClick={() => request(s.path)}
											title={s.path || fullPathTitle}
										>
											{s.label}
										</button>
									</span>
								),
							)}
						</span>
					</>
				)}
			</div>
		</>
	);
}
