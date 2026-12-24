import type { ChangeEvent, Dispatch, MouseEvent, RefObject, SetStateAction } from "react";
import { FiCheck, FiClipboard, FiCopy, FiDownload, FiFile, FiFolder, FiLink, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import { visibleTreeEntries } from "../../file-tree-hidden";
import type { FileListing } from "../../types";
import { FileTransferDialog, type FileTransferRequest } from "../FileTransferDialog";
import { SearchTreeRows } from "./SearchTreeRows";
import type { AttachMode, FileMenuCtx, FileUploadProgress, SearchTreeNode } from "./right-panel-utils";

/** 文件面板主体内容（上传进度、创建行、文件树、搜索结果、传输弹窗等），纯展示由 RightPanel 注入状态 */
export function FileBrowserBody({
	fileInput,
	uploadPicked,
	fileUploads,
	setFileUploads,
	transfer,
	setTransfer,
	refreshList,
	creating,
	createDraft,
	setCreateDraft,
	submitCreate,
	setCreating,
	loading,
	files,
	currentPath,
	fileFilterQuery,
	fileFilter,
	showHiddenFiles,
	clipboard,
	renamingPath,
	renameDraft,
	setRenameDraft,
	setRenamingPath,
	submitRename,
	copiedKey,
	highlightedPath,
	openDir,
	onPreview,
	openFileMenu,
	onAttach,
	copyText,
	absPathOf,
	downloadEntry,
	searchTree,
	collapsedSearchDirs,
	toggleSearchDir,
	request,
	goUp,
}: {
	fileInput: RefObject<HTMLInputElement | null>;
	uploadPicked: (e: ChangeEvent<HTMLInputElement>) => void;
	fileUploads: FileUploadProgress[];
	setFileUploads: Dispatch<SetStateAction<FileUploadProgress[]>>;
	transfer: FileTransferRequest | null;
	setTransfer: Dispatch<SetStateAction<FileTransferRequest | null>>;
	refreshList: () => void;
	creating: { dir: string; kind: "file" | "dir" } | null;
	createDraft: string;
	setCreateDraft: Dispatch<SetStateAction<string>>;
	submitCreate: () => void;
	setCreating: Dispatch<SetStateAction<{ dir: string; kind: "file" | "dir" } | null>>;
	loading: boolean;
	files: FileListing | null;
	currentPath: string;
	fileFilterQuery: string;
	fileFilter: string;
	showHiddenFiles: boolean;
	clipboard: { src: string; cut: boolean } | null;
	renamingPath: string | null;
	renameDraft: string;
	setRenameDraft: Dispatch<SetStateAction<string>>;
	setRenamingPath: Dispatch<SetStateAction<string | null>>;
	submitRename: () => void;
	copiedKey: string | null;
	highlightedPath?: string | null;
	openDir: (path: string) => void;
	onPreview: (path: string, name: string) => void;
	openFileMenu: (e: MouseEvent, target: FileMenuCtx["target"]) => void;
	onAttach: (path: string, name: string, mode: AttachMode, isDir?: boolean) => void;
	copyText: (text: string, key: string) => void;
	absPathOf: (p: string) => string;
	downloadEntry: (path: string, name: string) => void;
	searchTree: SearchTreeNode[];
	collapsedSearchDirs: string[];
	toggleSearchDir: (path: string) => void;
	request: (path: string, opts?: { silent?: boolean }) => void;
	goUp: () => void;
}) {
	const t = useT();
	const renderNameInput = (
		value: string,
		setValue: (v: string) => void,
		onSubmit: () => void,
		onCancel: () => void,
	) => (
		<input
			autoFocus
			className="session-rename-input"
			value={value}
			placeholder={t("fileNamePlaceholder")}
			onClick={(ev) => ev.stopPropagation()}
			onChange={(ev) => setValue(ev.target.value)}
			onKeyDown={(ev) => {
				ev.stopPropagation();
				if (ev.key === "Enter" && !ev.nativeEvent.isComposing) onSubmit();
				else if (ev.key === "Escape") onCancel();
			}}
			onBlur={onCancel}
		/>
	);
	return (
		<>
			<input ref={fileInput} type="file" multiple hidden onChange={uploadPicked} />
			{fileUploads.length > 0 && (
				<div style={{ minWidth: 0, maxWidth: "100%", padding: "4px 8px" }}>
					{fileUploads.map((upload) => {
						const status =
							upload.phase === "reading"
								? t("fileUploadReading", { name: upload.name, percent: upload.percent })
								: upload.phase === "waiting"
									? t("fileUploadWaiting", { name: upload.name })
									: upload.phase === "success"
										? t("fileUploadConfirmed")
										: upload.phase === "unknown"
											? t("fileUploadOutcomeUnknown")
											: t("fileUploadFailed", { error: upload.error || upload.name });
						return (
							<div key={upload.id} style={{ minWidth: 0, maxWidth: "100%", padding: "3px 0", fontSize: 12 }}>
								<div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0, maxWidth: "100%" }}>
									<span
										title={`${upload.dir}/${upload.name}`}
										style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}
									>
										{upload.name}
									</span>
									{upload.phase !== "reading" && (
										<button
											type="button"
											className="btn"
											aria-label={`${t("fileUploadDismiss")}: ${upload.name}`}
											title={t("fileUploadDismiss")}
											onClick={() => setFileUploads((rows) => rows.filter((row) => row.id !== upload.id))}
											style={{ flex: "none", padding: 2 }}
										>
											<FiX aria-hidden="true" />
										</button>
									)}
								</div>
								{upload.phase === "reading" && (
									<progress
										max={100}
										value={upload.percent}
										aria-label={t("fileUploadReading", { name: upload.name, percent: upload.percent })}
										style={{ width: "100%", height: 4, display: "block" }}
									/>
								)}
								<div
									role="status"
									aria-live="polite"
									aria-atomic="true"
									style={{
										overflowWrap: "anywhere",
										wordBreak: "break-word",
										color: upload.phase === "error" ? "var(--err-text)" : "var(--text-dim)",
									}}
								>
									{status}
								</div>
							</div>
						);
					})}
				</div>
			)}
			{transfer && <FileTransferDialog request={transfer} onClose={() => setTransfer(null)} onComplete={refreshList} />}
			{creating && (
				<div className="file-item dir">
					{creating.kind === "dir" ? <FiFolder className="file-icon" /> : <FiFile className="file-icon" />}
					{renderNameInput(createDraft, setCreateDraft, submitCreate, () => setCreating(null))}
				</div>
			)}
			{loading && <div className="panel-empty">{t("loading")}</div>}
			{!loading && files && files.path === currentPath && (
				<>
					{fileFilterQuery === "" && files.parent != null && (
						<button type="button" className="file-item dir" onClick={goUp}>
							<FiFolder className="file-icon" />
							<span className="file-name">..</span>
						</button>
					)}
					{visibleTreeEntries(files.entries, showHiddenFiles)
						.filter(
							(e) =>
								fileFilterQuery === "" &&
								(fileFilter.trim() === "" || e.name.toLowerCase().includes(fileFilter.trim().toLowerCase())),
						)
						.map((e) =>
							e.type === "dir" ? (
								<div
									key={e.path}
									className={`file-item dir${clipboard?.cut && clipboard.src === e.path ? " cut" : ""}${
										highlightedPath === e.path ? " reveal-highlight" : ""
									}`}
									data-type="dir"
									data-path={e.path}
									onClick={(ev) => {
										if (renamingPath === e.path) return;
										if ((ev.target as HTMLElement).closest(".file-attach")) return;
										openDir(e.path);
									}}
									onContextMenu={(ev) => openFileMenu(ev, { id: e.path, kind: "dir", label: e.name })}
								>
									{renamingPath === e.path ? (
										renderNameInput(renameDraft, setRenameDraft, submitRename, () => setRenamingPath(null))
									) : (
										<button
											type="button"
											className="file-dir-main"
											onClick={(ev) => {
												ev.stopPropagation();
												openDir(e.path);
											}}
										>
											<FiFolder className="file-icon" />
											<span className="file-name">{e.name}</span>
										</button>
									)}
									<button
										type="button"
										className="file-attach ref"
										data-tip={t("linkFolderTip")}
										aria-label={t("linkFolderTip")}
										onClick={(ev) => {
											ev.stopPropagation();
											onAttach(absPathOf(e.path), e.name, "reference", true);
										}}
									>
										<FiLink />
									</button>
									<button
										type="button"
										className={`file-attach copy${copiedKey === `name:${e.path}` ? " copied" : ""}`}
										data-tip={t("copyName")}
										aria-label={t("copyName")}
										onClick={(ev) => {
											ev.stopPropagation();
											copyText(e.name, `name:${e.path}`);
										}}
									>
										{copiedKey === `name:${e.path}` ? <FiCheck /> : <FiCopy />}
									</button>
									<button
										type="button"
										className={`file-attach copy${copiedKey === `path:${e.path}` ? " copied" : ""}`}
										data-tip={t("copyPath")}
										aria-label={t("copyPath")}
										onClick={(ev) => {
											ev.stopPropagation();
											copyText(absPathOf(e.path), `path:${e.path}`);
										}}
									>
										{copiedKey === `path:${e.path}` ? <FiCheck /> : <FiClipboard />}
									</button>
								</div>
							) : (
								<div
									key={e.path}
									className={`file-item file${clipboard?.cut && clipboard.src === e.path ? " cut" : ""}${
										highlightedPath === e.path ? " reveal-highlight" : ""
									}`}
									data-type="file"
									data-path={e.path}
									onClick={(ev) => {
										if (renamingPath === e.path) return;
										if ((ev.target as HTMLElement).closest(".file-attach")) return;
										onPreview(e.path, e.name);
									}}
									onContextMenu={(ev) => openFileMenu(ev, { id: e.path, kind: "file", label: e.name })}
								>
									{renamingPath === e.path ? (
										renderNameInput(renameDraft, setRenameDraft, submitRename, () => setRenamingPath(null))
									) : (
										<button
											type="button"
											className="file-name"
											title={`${e.path} — ${t("previewFile")}`}
											onClick={(ev) => {
												ev.stopPropagation();
												onPreview(e.path, e.name);
											}}
										>
											<FiFile className="file-icon" />
											<span className="file-name-text">{e.name}</span>
										</button>
									)}
									<button
										type="button"
										className="file-attach download"
										data-tip={t("downloadFile")}
										onClick={(ev) => {
											ev.stopPropagation();
											downloadEntry(e.path, e.name);
										}}
									>
										<FiDownload />
									</button>
									<button
										type="button"
										className="file-attach ref"
										data-tip={t("referenceTip")}
										aria-label={t("referenceTip")}
										onClick={(ev) => {
											ev.stopPropagation();
											onAttach(absPathOf(e.path), e.name, "reference");
										}}
									>
										<FiLink />
									</button>
									<button
										type="button"
										className={`file-attach copy${copiedKey === `name:${e.path}` ? " copied" : ""}`}
										data-tip={t("copyName")}
										aria-label={t("copyName")}
										onClick={(ev) => {
											ev.stopPropagation();
											copyText(e.name, `name:${e.path}`);
										}}
									>
										{copiedKey === `name:${e.path}` ? <FiCheck /> : <FiCopy />}
									</button>
									<button
										type="button"
										className={`file-attach copy${copiedKey === `path:${e.path}` ? " copied" : ""}`}
										data-tip={t("copyPath")}
										aria-label={t("copyPath")}
										onClick={(ev) => {
											ev.stopPropagation();
											copyText(absPathOf(e.path), `path:${e.path}`);
										}}
									>
										{copiedKey === `path:${e.path}` ? <FiCheck /> : <FiClipboard />}
									</button>
								</div>
							),
						)}
					{fileFilterQuery !== "" &&
						(searchTree.length > 0 ? (
							<SearchTreeRows
								nodes={searchTree}
								depth={0}
								collapsed={collapsedSearchDirs}
								onToggle={toggleSearchDir}
								onOpenDir={openDir}
								onOpenFile={onPreview}
							/>
						) : (
							<div className="panel-empty">{t("searchNoResults")}</div>
						))}
					{fileFilterQuery === "" && files.truncated && (
						<div className="panel-empty files-truncated">{t("filesTruncated")}</div>
					)}
				</>
			)}
			{!loading && (!files || files.path !== currentPath) && (
				<div className="panel-empty">
					<button type="button" className="btn" onClick={() => request(currentPath)}>
						{t("fileRefresh")}
					</button>
				</div>
			)}
		</>
	);
}
