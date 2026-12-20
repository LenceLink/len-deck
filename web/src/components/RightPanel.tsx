import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { appConfirm } from "./AppDialog";
import { FiChevronRight, FiMaximize2, FiX } from "react-icons/fi";
import type { ClientMessage, FileListing, FileSearchResult, UiPluginInfo } from "../types";
import { useT } from "../i18n";
import { useAppField } from "../app-globals";
import { downloadFile, DOWNLOAD_FILE_NOT_FOUND } from "../download";
import type { FileTransferRequest } from "./FileTransferDialog";
import { isExtractableArchive } from "../file-transfer";
import { applySashDrag, parseWeights } from "../panel-sash";
import { visibleTreeEntries } from "../file-tree-hidden";
import type { UiSlotEntry } from "../ui-slots";
import { contextMenuItems, openContextMenu } from "../context-menu-state";
import { openQuickAsk, type QuickAskReferenceSource } from "../quick-ask";
import { SlotTabs, type SlotTab } from "./SlotTabs";
import { copyTextToClipboard } from "../use-copy-feedback";
import { randomUuid } from "../uuid";
import { isRemoteWorkspaceUri, parseRemoteWorkspaceUri } from "../remote-ssh-client";
import { DesktopPreview } from "./desktop-preview";
import {
	DEFAULT_RP_WEIGHTS,
	EMPTY_PLUGINS,
	FILES_TAB_ID,
	LS_FILES_SHOW_HIDDEN,
	LS_RP_SIZES,
	MACHINE_ROOT,
	NOOP_SEND,
	RP_MIN_FILES_PX,
	RP_MIN_WIDGETS_PX,
	SCM_TAB_ID,
	isAbsoluteWire,
	isProtectedRoot,
	parentWireOf,
	splitTopPx,
	type AttachMode,
	type FileMenuCtx,
	type FileUploadProgress,
	type RpWeights,
	type SearchTreeNode,
} from "./right-panel/right-panel-utils";
import { FilesToolbar } from "./right-panel/FilesToolbar";
import { FileBrowserBody } from "./right-panel/FileBrowserBody";
import { findRevealEntryPath, resolveRevealTarget, type RevealTarget } from "./right-panel/file-reveal";

interface RightPanelProps {
	desktopVisible?: boolean;
	/** 文件面板当前是否处于打开状态（移动端右侧抽屉或桌面端未折叠） */
	panelOpen?: boolean;
	files: FileListing | null;
	fileChanged: { path: string } | null;
	widgets: { key: string; lines: string[] }[];
	panelSend: (msg: ClientMessage) => boolean;
	fileSearch?: { reqId: number; ok: boolean; results: FileSearchResult[]; truncated?: boolean } | null;
	onAttach: (path: string, name: string, mode: AttachMode, isDir?: boolean) => void;
	onPreview: (path: string, name: string) => void;
	/** 从文件预览跳转并在右侧文件列表中定位高亮目标文件 */
	revealRequest?: { path: string; seq: number } | null;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	collapsible?: boolean;
	onToggleCollapse?: () => void;
	/** 移动端抽屉：传入后在面板顶部渲染显式关闭按钮 */
	onCloseDrawer?: () => void;

	uiRightPanelTabs?: UiSlotEntry[];
	uiContextFile?: UiSlotEntry[];
	/** 源码管理面板：作为右栏的一个标签渲染（App 侧懒加载 ScmPanel 后传进来）。 */
	scmTab?: ReactNode;
	/** 当前选中的标签 id（files / scm / 插件 id），用来把顶栏 Git 高亮对上。 */
	onActiveTabChange?: (id: string) => void;
	quickAskReferenceMenus?: boolean;
	plugins?: UiPluginInfo[];
	pluginsEpoch?: number;
	send?: (msg: { type: "plugin_message"; pluginId: string; payload: unknown }) => void;
}

export const RightPanel = memo(function RightPanel({
	desktopVisible = true,
	panelOpen,
	files,
	fileSearch,
	fileChanged,
	widgets,
	panelSend,
	onAttach,
	onPreview,
	revealRequest,
	onNotice,
	collapsible,
	onToggleCollapse,
	onCloseDrawer,
	uiRightPanelTabs,
	uiContextFile,
	scmTab,
	onActiveTabChange,
	quickAskReferenceMenus = true,
	plugins,
	pluginsEpoch,
	send,
}: RightPanelProps) {
	const t = useT();
	const pluginList = plugins ?? EMPTY_PLUGINS;
	const cwd = useAppField("cwd");
	const workspaceRoots = useAppField("workspaceRoots");
	const homeDir = useAppField("homeDir");
	const desktopDir = useAppField("desktopDir");
	const [currentPath, setCurrentPath] = useState<string>("");
	const [expandedWidget, setExpandedWidget] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);

	const panelRef = useRef<HTMLElement>(null);
	const splitRef = useRef<HTMLDivElement>(null);
	const [rpWeights, setRpWeights] = useState<RpWeights>(() => {
		try {
			return parseWeights(localStorage.getItem(LS_RP_SIZES), DEFAULT_RP_WEIGHTS);
		} catch {
			return { ...DEFAULT_RP_WEIGHTS };
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem(LS_RP_SIZES, JSON.stringify(rpWeights));
		} catch {}
	}, [rpWeights]);

	const [showHiddenFiles, setShowHiddenFiles] = useState(() => {
		try {
			return localStorage.getItem(LS_FILES_SHOW_HIDDEN) === "1";
		} catch {
			return false;
		}
	});
	const [fileFilter, setFileFilter] = useState("");
	const [pathSearching, setPathSearching] = useState(false);
	const fileSearchReqRef = useRef(0);
	const [collapsedSearchDirs, setCollapsedSearchDirs] = useState<string[]>([]);
	const fileFilterQuery = fileFilter.trim();
	useEffect(() => {
		if (fileFilterQuery === "") return;
		const timer = setTimeout(() => {
			fileSearchReqRef.current += 1;
			panelSend({ type: "search_files", reqId: fileSearchReqRef.current, query: fileFilterQuery, scope: currentPath });
		}, 300);
		return () => clearTimeout(timer);
	}, [fileFilterQuery, currentPath, panelSend]);
	const scopedSearchResults = (
		fileFilterQuery !== "" && fileSearch && fileSearch.reqId === fileSearchReqRef.current ? fileSearch.results : []
	).filter(
		(r) =>
			r.path !== currentPath &&
			(currentPath === "" || currentPath === "@root" || r.path === currentPath || r.path.startsWith(`${currentPath}/`)),
	);
	useEffect(() => {
		setCollapsedSearchDirs([]);
	}, [fileFilterQuery, currentPath]);
	const searchTree = useMemo(() => {
		if (fileFilterQuery === "") return [];
		const root: SearchTreeNode = { name: "", path: "", type: "dir", matched: false, children: [] };
		const scopePrefix = currentPath !== "" && currentPath !== "@root" ? `${currentPath}/` : "";
		const q = fileFilterQuery.toLowerCase();
		const insertPath = (fullPath: string, leafType: "file" | "dir") => {
			const rel =
				scopePrefix !== "" && fullPath.startsWith(scopePrefix) ? fullPath.slice(scopePrefix.length) : fullPath;
			const parts = rel.split("/").filter(Boolean);
			if (parts.length === 0) return;
			let node = root;
			let acc = scopePrefix === "" ? "" : scopePrefix.slice(0, -1);
			parts.forEach((part, i) => {
				const last = i === parts.length - 1;
				acc = acc === "" ? part : `${acc}/${part}`;
				let child = node.children.find((c) => c.name === part);
				if (!child) {
					child = { name: part, path: acc, type: last ? leafType : "dir", matched: false, children: [] };
					node.children.push(child);
				} else if (last && leafType === "dir") {
					child.type = "dir";
				}
				if (last) child.matched = true;
				node = child;
			});
		};
		if (files && files.path === currentPath) {
			for (const e of visibleTreeEntries(files.entries, showHiddenFiles)) {
				if (e.type === "file" && e.name.toLowerCase().includes(q)) insertPath(e.path, e.type);
			}
		}
		for (const r of scopedSearchResults) {
			insertPath(r.path, r.type);
		}

		const sortNodes = (n: SearchTreeNode) => {
			n.children.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
			n.children.forEach(sortNodes);
		};
		sortNodes(root);
		return root.children;
	}, [scopedSearchResults, currentPath, files, showHiddenFiles, fileFilterQuery]);
	const toggleSearchDir = useCallback((path: string) => {
		setCollapsedSearchDirs((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
	}, []);
	useEffect(() => {
		try {
			localStorage.setItem(LS_FILES_SHOW_HIDDEN, showHiddenFiles ? "1" : "0");
		} catch {}
	}, [showHiddenFiles]);
	const hasWidgets = widgets.some((w) => w.lines.length > 0);
	const onSashDown = useCallback(
		(e: React.PointerEvent<HTMLDivElement>) => {
			e.preventDefault();
			const panel = panelRef.current;
			if (!panel) return;
			const target = e.currentTarget;
			const startY = e.clientY;
			const start = { above: rpWeights.files, below: rpWeights.widgets };
			const available = Math.max(120, panel.clientHeight - splitTopPx(panel, splitRef.current));
			target.classList.add("dragging");
			document.body.classList.add("rp-resizing");
			const onMove = (ev: PointerEvent) => {
				const { above, below } = applySashDrag({
					start,
					deltaPx: ev.clientY - startY,
					availablePx: available,
					totalWeight: start.above + start.below,
					minAbovePx: RP_MIN_FILES_PX,
					minBelowPx: RP_MIN_WIDGETS_PX,
				});
				setRpWeights({ files: above, widgets: below });
			};
			const onUp = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onUp);
				target.classList.remove("dragging");
				document.body.classList.remove("rp-resizing");
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
			window.addEventListener("pointercancel", onUp);
		},
		[rpWeights.files, rpWeights.widgets],
	);

	const bodyRef = useRef<HTMLDivElement | null>(null);
	const bodyScrollRef = useRef(0);
	const attachBody = useCallback((el: HTMLDivElement | null) => {
		bodyRef.current = el;
		if (el) el.scrollTop = bodyScrollRef.current;
	}, []);

	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => {
		return () => {
			if (copyTimer.current) clearTimeout(copyTimer.current);
		};
	}, []);

	const markCopied = useCallback((key: string) => {
		setCopiedKey(key);
		if (copyTimer.current) clearTimeout(copyTimer.current);
		copyTimer.current = setTimeout(() => setCopiedKey(null), 1200);
	}, []);

	const copyText = useCallback(
		(text: string, key: string) => {
			if (!text) return;
			void copyTextToClipboard(text).then((ok) => {
				if (ok) markCopied(key);
				else onNotice("error", t("slashCopyFailed"));
			});
		},
		[markCopied, onNotice, t],
	);

	const absPathOf = useCallback(
		(p: string): string => {
			if (!p) return cwd;
			if (/^[A-Za-z]:$/.test(p)) return `${p}/`;
			if (p.startsWith("/") || /^[A-Za-z]:([/]|$)/.test(p)) return p;
			const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
			return root ? `${root}/${p}` : p;
		},
		[cwd],
	);

	const transferAbsPathOf = useCallback(
		(p: string): string => {
			if (isRemoteWorkspaceUri(cwd)) {
				const parsed = parseRemoteWorkspaceUri(cwd);
				const root = parsed ? parsed.remotePath : "/";
				if (!p) return root;
				if (p.startsWith("/")) return p;
				const cleanRoot = root.replace(/\/+$/, "") || "/";
				return cleanRoot === "/" ? `/${p}` : `${cleanRoot}/${p}`;
			}
			return absPathOf(p);
		},
		[cwd, absPathOf],
	);

	const toProjectPath = useCallback(
		(p: string): string | null => {
			if (!p || p === MACHINE_ROOT) return null;
			if (p.startsWith("/") || /^[A-Za-z]:([/]|$)/.test(p)) return p;
			const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
			return `${root}/${p}`;
		},
		[cwd],
	);

	const workspaceUploadMaxMb = useAppField("workspaceUploadMaxMb");
	const WS_UPLOAD_MAX_BYTES = workspaceUploadMaxMb * 1024 * 1024;
	const [fileUploads, setFileUploads] = useState<FileUploadProgress[]>([]);
	const connectionStatus = useAppField("status");
	useEffect(() => {
		if (connectionStatus === "open") return;
		setFileUploads((rows) =>
			rows.some((row) => row.phase === "waiting")
				? rows.map((row) => (row.phase === "waiting" ? { ...row, phase: "unknown" } : row))
				: rows,
		);
	}, [connectionStatus]);
	const uploadReaders = useRef(new Map<string, FileReader>());
	useEffect(() => {
		const onResult = (event: Event) => {
			const result = (event as CustomEvent<unknown>).detail;
			if (!result || typeof result !== "object") return;
			const { uploadId, ok, error } = result as Record<string, unknown>;
			if (typeof uploadId !== "string" || typeof ok !== "boolean") return;
			setFileUploads((rows) =>
				rows.map((row) =>
					row.id === uploadId && (row.phase === "waiting" || row.phase === "unknown")
						? { ...row, phase: ok ? "success" : "error", error: typeof error === "string" ? error : undefined }
						: row,
				),
			);
		};
		window.addEventListener("pi:file-upload-result", onResult);
		const readers = uploadReaders.current;
		return () => {
			window.removeEventListener("pi:file-upload-result", onResult);
			for (const reader of readers.values()) {
				reader.onload = reader.onprogress = reader.onerror = reader.onabort = null;
				reader.abort();
			}
			readers.clear();
		};
	}, []);
	const uploadFilesTo = useCallback(
		(dir: string, files: File[]) => {
			for (const f of files) {
				if (f.size > WS_UPLOAD_MAX_BYTES) {
					onNotice("warning", t("fileTooLarge", { name: f.name, size: WS_UPLOAD_MAX_BYTES / 1024 / 1024 }));
					continue;
				}
				const id = randomUuid();
				const update = (patch: Partial<FileUploadProgress>) =>
					setFileUploads((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
				setFileUploads((rows) => [...rows, { id, name: f.name, dir, phase: "reading", percent: 0 }]);
				const fr = new FileReader();
				uploadReaders.current.set(id, fr);
				const readFailed = () => {
					uploadReaders.current.delete(id);
					update({ phase: "error", error: t("fileUploadReadFailed", { name: f.name }) });
				};
				fr.onprogress = (event) => {
					if (event.lengthComputable && event.total > 0) {
						update({ percent: Math.min(100, Math.floor((event.loaded / event.total) * 100)) });
					}
				};
				fr.onerror = readFailed;
				fr.onabort = readFailed;
				fr.onload = () => {
					uploadReaders.current.delete(id);
					if (typeof fr.result !== "string" || !fr.result.includes(",")) {
						readFailed();
						return;
					}
					const b64 = fr.result.slice(fr.result.indexOf(",") + 1);
					update({ phase: "waiting", percent: 100 });
					try {
						if (panelSend({ type: "upload_file", dirPath: dir, name: f.name, data: b64, uploadId: id })) return;
					} catch {}
					update({ phase: "error", error: t("fileUploadSendFailed", { name: f.name }) });
				};
				try {
					fr.readAsDataURL(f);
				} catch {
					readFailed();
				}
			}
		},
		[panelSend, onNotice, t, WS_UPLOAD_MAX_BYTES],
	);

	const fileMenuRef = useRef<FileMenuCtx | null>(null);
	const [transfer, setTransfer] = useState<FileTransferRequest | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);

	const openAsProject = useCallback(() => {
		const p = fileMenuRef.current?.project;
		if (p) panelSend({ type: "set_cwd", path: p.path });
	}, [panelSend]);

	const pickFiles = useCallback(() => {
		if (fileInput.current) fileInput.current.value = "";
		fileInput.current?.click();
	}, []);

	const [clipboard, setClipboard] = useState<{ src: string; cut: boolean } | null>(null);
	const [renamingPath, setRenamingPath] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [creating, setCreating] = useState<{ dir: string; kind: "file" | "dir" } | null>(null);
	const [createDraft, setCreateDraft] = useState("");

	const downloadEntry = useCallback(
		(path: string, name: string) => {
			void downloadFile(path, name).then((r) => {
				if (r.ok || r.cancelled) return;
				onNotice(
					"error",
					t("downloadFailed", {
						error: r.error === DOWNLOAD_FILE_NOT_FOUND ? t("fileNotFoundShort") : r.error,
					}),
				);
			});
		},
		[onNotice, t],
	);

	const startRename = useCallback(() => {
		const tg = fileMenuRef.current?.target;
		if (!tg || tg.kind === "list" || isProtectedRoot(tg.id)) return;
		setCreating(null);
		setRenameDraft(tg.label);
		setRenamingPath(tg.id);
	}, []);

	const submitRename = useCallback(() => {
		if (!renamingPath) return;
		const name = renameDraft.trim();
		setRenamingPath(null);
		if (name) panelSend({ type: "file_rename", path: renamingPath, newName: name });
	}, [renamingPath, renameDraft, panelSend]);

	const startCreate = useCallback(
		(kind: "file" | "dir") => {
			const dir = fileMenuRef.current?.dir ?? currentPath;
			setRenamingPath(null);
			setCreateDraft("");
			setCreating({ dir, kind });
		},
		[currentPath],
	);

	const submitCreate = useCallback(() => {
		if (!creating) return;
		const name = createDraft.trim();
		setCreating(null);
		if (name) panelSend({ type: "file_create", dir: creating.dir, name, kind: creating.kind });
	}, [creating, createDraft, panelSend]);

	const deleteTarget = useCallback(async () => {
		const tg = fileMenuRef.current?.target;
		if (!tg || tg.kind === "list" || isProtectedRoot(tg.id)) return;
		if (!(await appConfirm(t("fileDeleteConfirm", { name: tg.label }), { danger: true }))) return;
		if (clipboard?.src === tg.id) setClipboard(null);
		if (renamingPath === tg.id) setRenamingPath(null);
		panelSend({ type: "file_delete", path: tg.id });
	}, [panelSend, t, clipboard, renamingPath]);

	const duplicateTarget = useCallback(() => {
		const tg = fileMenuRef.current?.target;
		if (!tg || tg.kind === "list" || isProtectedRoot(tg.id)) return;
		panelSend({ type: "file_copy", src: tg.id, destDir: parentWireOf(tg.id) });
	}, [panelSend]);

	const markClipboard = useCallback((cut: boolean) => {
		const tg = fileMenuRef.current?.target;
		if (!tg || tg.kind === "list" || isProtectedRoot(tg.id)) return;
		setClipboard({ src: tg.id, cut });
	}, []);

	const pasteClipboard = useCallback(() => {
		if (!clipboard) return;
		const destDir = fileMenuRef.current?.dir ?? currentPath;
		if (clipboard.cut) {
			panelSend({ type: "file_copy", src: clipboard.src, destDir, move: true });
			setClipboard(null);
		} else {
			panelSend({ type: "file_copy", src: clipboard.src, destDir });
		}
	}, [clipboard, panelSend, currentPath]);

	const refreshList = useCallback(() => {
		panelSend({ type: "list_files", path: currentPath === "" ? undefined : currentPath });
	}, [panelSend, currentPath]);

	const [rootsOpen, setRootsOpen] = useState(false);
	useEffect(() => {
		if (!rootsOpen) return;
		const onDown = (e: MouseEvent) => {
			if ((e.target as Element | null)?.closest(".root-picker")) return;
			setRootsOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setRootsOpen(false);
		};
		window.addEventListener("mousedown", onDown, true);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("mousedown", onDown, true);
			window.removeEventListener("keydown", onKey);
		};
	}, [rootsOpen]);

	const setRoots = useCallback(
		(next: string[]) => {
			panelSend({ type: "set_workspace_roots", roots: next });
		},
		[panelSend],
	);

	const addWorkspaceRoot = useCallback(() => {
		const dir = fileMenuRef.current?.target;
		if (!dir || dir.kind !== "dir") return;
		const abs = toProjectPath(dir.id);
		if (!abs || workspaceRoots.includes(abs)) return;
		setRoots([...workspaceRoots, abs]);
	}, [workspaceRoots, toProjectPath, setRoots]);

	const uploadPicked = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			uploadFilesTo(fileMenuRef.current?.dir ?? currentPath, Array.from(e.target.files ?? []));
		},
		[uploadFilesTo, currentPath],
	);

	const dispatchHostFileEntry = useCallback(
		(entry: UiSlotEntry) => {
			const tg = fileMenuRef.current?.target;
			switch (entry.id) {
				case "host:file-compress":
				case "host:file-extract":
				case "host:file-compress-download":
				case "host:file-upload-folder": {
					if (!tg) break;
					const action =
						entry.id === "host:file-compress"
							? "compress"
							: entry.id === "host:file-extract"
								? "extract"
								: entry.id === "host:file-compress-download"
									? "download"
									: "upload";
					setTransfer({
						action,
						path: transferAbsPathOf(tg.id),
						dir: transferAbsPathOf(
							action === "upload" ? (fileMenuRef.current?.dir ?? currentPath) : parentWireOf(tg.id),
						),
					});
					break;
				}
				case "host:file-open-project":
					openAsProject();
					break;
				case "host:file-upload":
					pickFiles();
					break;
				case "host:file-add-root":
					addWorkspaceRoot();
					break;
				case "host:file-open":
					if (tg?.kind === "file") onPreview(tg.id, tg.label);
					break;
				case "host:file-enter":
					if (tg?.kind === "dir") openDir(tg.id);
					break;
				case "host:file-download":
					if (tg?.kind === "file") downloadEntry(tg.id, tg.label);
					break;
				case "host:file-reveal":
					if (tg) panelSend({ type: "file_reveal", path: tg.id });
					break;
				case "host:file-open-default":
					if (tg?.kind === "file") panelSend({ type: "file_open_default", path: tg.id });
					break;
				case "host:file-attach-ref":
					if (tg?.kind === "file") onAttach(tg.id, tg.label, "reference");
					break;
				case "host:file-attach-folder":
					if (tg?.kind === "dir") onAttach(tg.id, tg.label, "reference", true);
					break;
				case "host:file-new-file":
					startCreate("file");
					break;
				case "host:file-new-dir":
					startCreate("dir");
					break;
				case "host:file-paste":
					pasteClipboard();
					break;
				case "host:file-rename":
					startRename();
					break;
				case "host:file-duplicate":
					duplicateTarget();
					break;
				case "host:file-cut":
					markClipboard(true);
					break;
				case "host:file-copy":
					markClipboard(false);
					break;
				case "host:file-copy-name":
					if (tg && tg.kind !== "list") copyText(tg.label, `name:${tg.id}`);
					break;
				case "host:file-copy-path":
					if (tg && tg.kind !== "list") copyText(absPathOf(tg.id), `path:${tg.id}`);
					break;
				case "host:file-copy-rel":
					if (tg && tg.kind !== "list") copyText(tg.id, `rel:${tg.id}`);
					break;
				case "host:file-refresh":
					refreshList();
					break;
				case "host:file-delete":
					deleteTarget();
					break;
			}
		},
		[
			openAsProject,
			currentPath,
			pickFiles,
			addWorkspaceRoot,
			onPreview,
			onAttach,
			copyText,
			absPathOf,
			downloadEntry,
			startCreate,
			pasteClipboard,
			startRename,
			duplicateTarget,
			markClipboard,
			refreshList,
			deleteTarget,
		],
	);

	const openFileMenu = useCallback(
		(e: React.MouseEvent, target: FileMenuCtx["target"]) => {
			const projectPath = target.kind === "dir" ? toProjectPath(target.id) : null;
			const ctx: FileMenuCtx = {
				target,
				dir: target.kind === "dir" ? target.id : currentPath,
				project: projectPath ? { path: projectPath, name: target.label } : null,
			};
			const kind = target.kind;
			const isFile = kind === "file";
			const isDir = kind === "dir";
			const isList = kind === "list";
			const protectedRoot = !isList && isProtectedRoot(target.id);
			const absolute = !isList && isAbsoluteWire(target.id);
			const onMachineRoot = currentPath === MACHINE_ROOT;
			const reference: QuickAskReferenceSource | undefined =
				!isList && target.id !== MACHINE_ROOT && (cwd || absolute)
					? { kind: isDir ? "directory" : "file", path: absPathOf(target.id), cwd }
					: undefined;
			const entries = (uiContextFile ?? []).map((entry) => {
				if (entry.source !== "host") return entry;
				switch (entry.id) {
					case "host:file-quick-ask":
						return quickAskReferenceMenus && reference ? entry : { ...entry, hidden: true };
					case "host:file-upload-folder":
						return !onMachineRoot ? entry : { ...entry, hidden: true };
					case "host:file-compress":
					case "host:file-compress-download":
						return !isList && !protectedRoot ? entry : { ...entry, hidden: true };
					case "host:file-extract":
						return isFile && isExtractableArchive(target.label) ? entry : { ...entry, hidden: true };
					case "host:file-upload":
						if (onMachineRoot) return { ...entry, hidden: true };
						return { ...entry, label: ctx.dir === currentPath ? t("uploadToCurrentDir") : t("uploadToFolder") };
					case "host:file-open-project":
						return projectPath ? entry : { ...entry, hidden: true };
					case "host:file-add-root": {
						const addable = Boolean(projectPath) && projectPath !== cwd && !workspaceRoots.includes(projectPath!);
						return addable ? entry : { ...entry, hidden: true };
					}
					case "host:file-open":
					case "host:file-download":
					case "host:file-open-default":
					case "host:file-attach-ref":
						return isFile ? entry : { ...entry, hidden: true };
					case "host:file-reveal":
						return !onMachineRoot && target.id !== MACHINE_ROOT ? entry : { ...entry, hidden: true };
					case "host:file-enter":
					case "host:file-attach-folder":
						return isDir ? entry : { ...entry, hidden: true };
					case "host:file-new-file":
					case "host:file-new-dir":
						return !isFile && !onMachineRoot ? entry : { ...entry, hidden: true };
					case "host:file-paste":
						return !isFile && !onMachineRoot && clipboard ? entry : { ...entry, hidden: true };
					case "host:file-rename":
					case "host:file-duplicate":
					case "host:file-cut":
					case "host:file-copy":
					case "host:file-delete":
						return !isList && !protectedRoot ? entry : { ...entry, hidden: true };
					case "host:file-copy-name":
					case "host:file-copy-path":
						return !isList ? entry : { ...entry, hidden: true };
					case "host:file-copy-rel":
						return !isList && !absolute ? entry : { ...entry, hidden: true };
					case "host:file-refresh":
						return isList ? entry : { ...entry, hidden: true };
					default:
						return entry;
				}
			});
			if (contextMenuItems(entries).length === 0) return;
			e.preventDefault();
			e.stopPropagation();
			fileMenuRef.current = ctx;
			openContextMenu({
				x: e.clientX,
				y: e.clientY,
				slot: "contextmenu.file",
				target,
				entries,
				onHostAction: (entry) => {
					if (entry.id === "host:file-quick-ask") {
						if (reference) openQuickAsk({ reference });
						return;
					}
					dispatchHostFileEntry(entry);
				},
			});
		},
		[
			uiContextFile,
			quickAskReferenceMenus,
			currentPath,
			toProjectPath,
			absPathOf,
			t,
			dispatchHostFileEntry,
			cwd,
			workspaceRoots,
			clipboard,
		],
	);

	const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

	const clearDropHl = useCallback(() => {
		bodyRef.current?.querySelectorAll(".file-item.drop-target").forEach((el) => el.classList.remove("drop-target"));
		bodyRef.current?.classList.remove("drop-root");
	}, []);

	const setDropHl = useCallback(
		(dir: string | null) => {
			clearDropHl();
			if (dir == null) return;
			const row = bodyRef.current?.querySelector(`.file-item[data-path="${CSS.escape(dir)}"]`);
			if (row) row.classList.add("drop-target");
			else bodyRef.current?.classList.add("drop-root");
		},
		[clearDropHl],
	);

	const dropDirFor = (target: EventTarget | null): string => {
		const el = target instanceof Element ? (target.closest(".file-item") as HTMLElement | null) : null;
		if (el?.dataset.type === "dir") return el.dataset.path ?? currentPath;
		return currentPath;
	};

	const clearAppDrop = useCallback(() => {
		const appEl = document.querySelector(".app");
		if (appEl) appEl.dispatchEvent(new DragEvent("dragleave", { bubbles: true }));
	}, []);

	const AUTO_REFRESH_MS = 10_000;
	// 文件列表加载超时保护（8 秒），避免网络抖动或丢包导致一直卡在 loading
	const LIST_LOADING_TIMEOUT_MS = 8_000;
	const isPanelOpen = panelOpen ?? desktopVisible;

	const reqSeq = useRef(0);

	const lastCwd = useRef<string | undefined>(undefined);
	const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const request = useCallback(
		(path: string, opts?: { silent?: boolean }) => {
			const seq = ++reqSeq.current;
			if (loadingTimerRef.current) {
				clearTimeout(loadingTimerRef.current);
				loadingTimerRef.current = null;
			}
			setCurrentPath(path);
			if (!opts?.silent) setLoading(true);
			const ok = panelSend({
				type: "list_files",
				path: path === "" ? undefined : path,
			});
			if (!ok) {
				if (reqSeq.current === seq) setLoading(false);
			} else if (!opts?.silent) {
				loadingTimerRef.current = setTimeout(() => {
					loadingTimerRef.current = null;
					if (reqSeq.current === seq) setLoading(false);
				}, LIST_LOADING_TIMEOUT_MS);
			}
		},
		[panelSend],
	);

	// 卸载时清理超时定时器
	useEffect(() => {
		return () => {
			if (loadingTimerRef.current) clearTimeout(loadingTimerRef.current);
		};
	}, []);

	// 监听服务端 open_path_result(dir) 派发的 pi-open-dir 事件，自动切换到目标目录
	useEffect(() => {
		const onOpenDir = (ev: Event) => {
			const path = (ev as CustomEvent<{ path?: string }>).detail?.path;
			if (typeof path === "string" && path) {
				window.dispatchEvent(
					new CustomEvent("pi:select-slot-tab", { detail: { group: "rightpanel", id: FILES_TAB_ID } }),
				);
				request(path);
			}
		};
		window.addEventListener("pi-open-dir", onOpenDir);
		return () => window.removeEventListener("pi-open-dir", onOpenDir);
	}, [request]);

	const removeWorkspaceRoot = useCallback(
		(root: string) => {
			const next = workspaceRoots.filter((x) => x !== root);
			setRoots(next);
			if (currentPath === root || currentPath.startsWith(`${root}/`)) request("");
		},
		[workspaceRoots, setRoots, currentPath, request],
	);

	const prevPanelOpenRef = useRef(isPanelOpen);
	const mismatchKeyRef = useRef<string | null>(null);

	useEffect(() => {
		if (files && files.path === currentPath) {
			mismatchKeyRef.current = null;
			if (loadingTimerRef.current) {
				clearTimeout(loadingTimerRef.current);
				loadingTimerRef.current = null;
			}
			setLoading(false);
		}
	}, [files, currentPath]);

	// 切换工作目录的那一轮 render 中 currentPath 仍指向旧项目，用它作为守卫避免拿旧相对路径请求新 cwd
	const cwdChanged = lastCwd.current !== undefined && lastCwd.current !== cwd;

	// 面板由关变开时主动刷新当前目录，避免移动端抽屉打开后出现旧列表或空白
	useEffect(() => {
		const prev = prevPanelOpenRef.current;
		prevPanelOpenRef.current = isPanelOpen;
		if (!prev && isPanelOpen) {
			if (cwdChanged) return;
			request(currentPath, { silent: Boolean(files && files.path === currentPath) });
		}
	}, [isPanelOpen, cwdChanged, currentPath, files, request]);

	// 面板打开且非 loading 时，若返回目录与当前路径不匹配（或为空），自动补发一次刷新（防重复循环）
	useEffect(() => {
		if (cwdChanged || !isPanelOpen || loading || (files && files.path === currentPath)) return;
		const key = `${cwd}|${currentPath}|${files?.path ?? "null"}`;
		if (mismatchKeyRef.current !== key) {
			mismatchKeyRef.current = key;
			request(currentPath, { silent: false });
		}
	}, [cwdChanged, isPanelOpen, loading, files, cwd, currentPath, request]);

	// 工作目录变了：立即拉一次新目录的文件列表（避免只清空 currentPath 导致空白列表）。
	// 只依赖 `cwd`：以前这个分支和 10s 轮询挤在同一个 effect 里，任何 `currentPath` 变化都会重置定时器，
	// 而且 cwd 变化那一轮 `return` 掉，轮询要等到下一次无关变更才重新装上。
	useEffect(() => {
		const isInitialMount = lastCwd.current === undefined;
		lastCwd.current = cwd;
		mismatchKeyRef.current = null;
		request("", { silent: isInitialMount });
	}, [cwd, request]);

	const [highlightedPath, setHighlightedPath] = useState<string | null>(null);
	const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const highlightRafRef = useRef<number | null>(null);
	const lastRevealSeqRef = useRef<number>(0);
	const pendingRevealRef = useRef<(RevealTarget & { seq: number }) | null>(null);

	useEffect(() => {
		return () => {
			if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
			if (highlightRafRef.current != null) cancelAnimationFrame(highlightRafRef.current);
		};
	}, []);

	/** 将目标条目滚动到文件列表可视区域中部并触发短暂高亮 */
	const highlightAndScrollTo = useCallback((entryPath: string) => {
		if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
		if (highlightRafRef.current != null) cancelAnimationFrame(highlightRafRef.current);
		// 先清空再在下一帧赋值，确保连续定位同一文件时能重新播放高亮动画
		setHighlightedPath(null);
		highlightRafRef.current = requestAnimationFrame(() => {
			highlightRafRef.current = null;
			setHighlightedPath(entryPath);
			const container = bodyRef.current;
			const row = container?.querySelector<HTMLElement>(`.file-item[data-path="${CSS.escape(entryPath)}"]`);
			if (container && row) {
				const containerRect = container.getBoundingClientRect();
				const rowRect = row.getBoundingClientRect();
				const nextTop = Math.max(
					0,
					container.scrollTop + rowRect.top - containerRect.top - (container.clientHeight - rowRect.height) / 2,
				);
				container.scrollTop = nextTop;
				bodyScrollRef.current = nextTop;
			}
			highlightTimerRef.current = setTimeout(() => {
				highlightTimerRef.current = null;
				setHighlightedPath(null);
			}, 2200);
		});
	}, []);

	// 响应预览窗「在文件列表中定位」请求（写在 cwd effect 之后，确保首次挂载时不被初始 request("") 覆盖）
	useEffect(() => {
		if (!revealRequest || revealRequest.seq === lastRevealSeqRef.current) return;
		lastRevealSeqRef.current = revealRequest.seq;
		const target = resolveRevealTarget(revealRequest.path, cwd);
		if (!target) return;
		window.dispatchEvent(new CustomEvent("pi:select-slot-tab", { detail: { group: "rightpanel", id: FILES_TAB_ID } }));
		setFileFilter("");
		setPathSearching(false);
		if (target.isHidden) setShowHiddenFiles(true);
		pendingRevealRef.current = { ...target, seq: revealRequest.seq };
		if (files && files.path === target.dirPath && currentPath === target.dirPath && !loading) {
			const visible = visibleTreeEntries(files.entries, target.isHidden ? true : showHiddenFiles);
			const matched = findRevealEntryPath(visible, target);
			pendingRevealRef.current = null;
			if (matched) {
				highlightAndScrollTo(matched);
			} else {
				onNotice(
					"info",
					files.truncated
						? t("revealFileTruncated", { name: target.baseName })
						: t("revealFileNotFound", { name: target.baseName }),
				);
			}
			return;
		}
		request(target.dirPath);
	}, [revealRequest, cwd, files, currentPath, loading, showHiddenFiles, highlightAndScrollTo, onNotice, request, t]);

	// 目标目录列表返回后完成滚动定位与高亮
	useEffect(() => {
		const pending = pendingRevealRef.current;
		if (!pending || loading || !files || files.path !== pending.dirPath || currentPath !== pending.dirPath) return;
		pendingRevealRef.current = null;
		const visible = visibleTreeEntries(files.entries, pending.isHidden ? true : showHiddenFiles);
		const matched = findRevealEntryPath(visible, pending);
		if (matched) {
			highlightAndScrollTo(matched);
		} else {
			onNotice(
				"info",
				files.truncated
					? t("revealFileTruncated", { name: pending.baseName })
					: t("revealFileNotFound", { name: pending.baseName }),
			);
		}
	}, [files, loading, currentPath, showHiddenFiles, highlightAndScrollTo, onNotice, t]);

	// 自动轮询：定时器只装一次，最新的 `request` / `currentPath` 从 ref 读，
	// 无关状态（流式快照、搜索、选中行…）变化不再重置 10s 周期、也不再顺带多打一次请求。
	const pollRef = useRef({ request, path: currentPath });
	pollRef.current = { request, path: cwdChanged ? "" : currentPath };
	useEffect(() => {
		const timer = setInterval(() => {
			if (document.visibilityState === "hidden") return;
			const { request: poll, path } = pollRef.current;
			poll(path, { silent: true });
		}, AUTO_REFRESH_MS);
		return () => clearInterval(timer);
	}, []);
	useEffect(() => {
		if (cwdChanged) return;
		if (fileChanged && fileChanged.path === currentPath) request(currentPath, { silent: true });
	}, [cwdChanged, fileChanged, currentPath, request]);

	const openDir = (path: string) => request(path);
	useEffect(() => {
		const onOpenFolder = (e: Event) => {
			const detail = (e as CustomEvent).detail;
			if (!detail || typeof detail.path !== "string") return;
			window.dispatchEvent(
				new CustomEvent("pi:select-slot-tab", { detail: { group: "rightpanel", id: FILES_TAB_ID } }),
			);
			request(detail.path);
		};
		window.addEventListener("pi:open-folder", onOpenFolder);
		return () => window.removeEventListener("pi:open-folder", onOpenFolder);
	}, [request]);
	const goUp = () => {
		if (files?.parent !== null && files?.parent !== undefined) {
			request(files.parent);
		}
	};

	const crumbs = (() => {
		if (currentPath === "" || currentPath === MACHINE_ROOT) return [];
		const parts = currentPath.split("/").filter((c) => Boolean(c) && c !== MACHINE_ROOT);
		if (currentPath.startsWith("/")) {
			return [
				{ label: "/", path: "/" },
				...parts.map((p, i) => ({
					label: p,
					path: "/" + parts.slice(0, i + 1).join("/"),
				})),
			];
		}
		return parts.map((_p, i) => ({ label: parts[i], path: parts.slice(0, i + 1).join("/") }));
	})();
	const pathSegs =
		currentPath.startsWith("/") || currentPath === MACHINE_ROOT
			? crumbs
			: [{ label: t("rootDir"), path: "" }, ...crumbs];
	const shownPathSegs: ((typeof pathSegs)[number] | null)[] = pathSegs;
	const fullPathTitle = currentPath === "" ? cwd || t("rootDir") : currentPath;

	const pluginTabs: SlotTab[] = [];
	for (const entry of uiRightPanelTabs ?? []) {
		if (entry.source === "host" || entry.hidden || entry.kind === "divider") continue;
		const plugin = pluginList.find((p) => p.id === entry.source.slice("plugin:".length));
		if (!plugin) continue;
		pluginTabs.push({
			id: entry.id,
			label: entry.label,
			icon: entry.icon,
			...(entry.iconSvg ? { iconSvg: entry.iconSvg } : {}),
			hint: entry.hint,
			pluginPage: { plugin, entry },
		});
	}

	const filesTabHidden = (uiRightPanelTabs ?? []).some((e) => e.id === "host:right-files" && e.hidden);
	const scmTabHidden = (uiRightPanelTabs ?? []).some((e) => e.id === "host:right-scm" && e.hidden);
	const orderTabs = (tabs: SlotTab[]): SlotTab[] => {
		const visible = (uiRightPanelTabs ?? []).filter((e) => !e.hidden);
		if (visible.length === 0) return tabs;
		const rank = new Map(visible.map((e, i) => [e.id, i] as const));
		const hostId: Record<string, string> = { [FILES_TAB_ID]: "host:right-files", [SCM_TAB_ID]: "host:right-scm" };
		const key = (id: string) => rank.get(hostId[id] ?? id) ?? 1e9;
		return [...tabs].sort((a, b) => key(a.id) - key(b.id));
	};

	return (
		<aside className="panel panel-right" ref={panelRef}>
			{onCloseDrawer && (
				<div className="panel-mobile-head">
					<button
						type="button"
						className="panel-mobile-close"
						title={t("close")}
						aria-label={t("close")}
						onClick={onCloseDrawer}
					>
						<FiX />
					</button>
				</div>
			)}
			{collapsible && onToggleCollapse && (
				<button type="button" className="panel-collapse-btn" title={t("collapsePanel")} onClick={onToggleCollapse}>
					<FiChevronRight />
				</button>
			)}
			<DesktopPreview visible={desktopVisible} />
			<div
				ref={splitRef}
				style={{
					display: "flex",
					flexDirection: "column",
					flex: hasWidgets ? `${rpWeights.files} 1 0` : "1 1 0",
					minHeight: hasWidgets ? RP_MIN_FILES_PX : 0,
				}}
			>
				<SlotTabs
					storageKey="rightpanel"
					epoch={pluginsEpoch ?? 0}
					send={send ?? NOOP_SEND}
					onActiveChange={onActiveTabChange}
					tabs={orderTabs([
						...(filesTabHidden
							? []
							: [
									{
										id: FILES_TAB_ID,
										label: t("openFiles"),
										element: (
											<>
												<FilesToolbar
													currentPath={currentPath}
													homeDir={homeDir}
													desktopDir={desktopDir}
													showHiddenFiles={showHiddenFiles}
													setShowHiddenFiles={setShowHiddenFiles}
													pathSearching={pathSearching}
													setPathSearching={setPathSearching}
													fileFilter={fileFilter}
													setFileFilter={setFileFilter}
													refreshList={refreshList}
													request={request}
													workspaceRoots={workspaceRoots}
													rootsOpen={rootsOpen}
													setRootsOpen={setRootsOpen}
													removeWorkspaceRoot={removeWorkspaceRoot}
													cwd={cwd}
													fullPathTitle={fullPathTitle}
													shownPathSegs={shownPathSegs}
												/>
												<div
													ref={attachBody}
													className="panel-body"
													onScroll={(e) => {
														bodyScrollRef.current = e.currentTarget.scrollTop;
													}}
													onContextMenu={(e) =>
														openFileMenu(e, {
															id: currentPath,
															kind: "list",
															label:
																currentPath === ""
																	? t("rootDir")
																	: currentPath === MACHINE_ROOT
																		? t("computer")
																		: currentPath,
														})
													}
													onDragOver={(e) => {
														if (!isFileDrag(e)) return;
														e.preventDefault();
														e.stopPropagation();
														e.dataTransfer.dropEffect = "copy";
														clearAppDrop();
														setDropHl(dropDirFor(e.target));
													}}
													onDragLeave={(e) => {
														if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget as Node)) return;
														clearDropHl();
													}}
													onDrop={(e) => {
														clearDropHl();
														if (!isFileDrag(e)) return;
														e.preventDefault();
														e.stopPropagation();
														clearAppDrop();
														const files = Array.from(e.dataTransfer?.files ?? []);
														if (files.length === 0) {
															onNotice("warning", t("foldersNotSupported"));
															return;
														}
														uploadFilesTo(dropDirFor(e.target), files);
													}}
													onDragEnd={clearDropHl}
												>
													<FileBrowserBody
														fileInput={fileInput}
														uploadPicked={uploadPicked}
														fileUploads={fileUploads}
														setFileUploads={setFileUploads}
														transfer={transfer}
														setTransfer={setTransfer}
														refreshList={refreshList}
														creating={creating}
														createDraft={createDraft}
														setCreateDraft={setCreateDraft}
														submitCreate={submitCreate}
														setCreating={setCreating}
														loading={loading}
														files={files}
														currentPath={currentPath}
														fileFilterQuery={fileFilterQuery}
														fileFilter={fileFilter}
														showHiddenFiles={showHiddenFiles}
														clipboard={clipboard}
														renamingPath={renamingPath}
														renameDraft={renameDraft}
														setRenameDraft={setRenameDraft}
														setRenamingPath={setRenamingPath}
														submitRename={submitRename}
														copiedKey={copiedKey}
														highlightedPath={highlightedPath}
														openDir={openDir}
														onPreview={onPreview}
														openFileMenu={openFileMenu}
														onAttach={onAttach}
														copyText={copyText}
														absPathOf={absPathOf}
														downloadEntry={downloadEntry}
														searchTree={searchTree}
														collapsedSearchDirs={collapsedSearchDirs}
														toggleSearchDir={toggleSearchDir}
														request={request}
														goUp={goUp}
													/>
												</div>
											</>
										),
									},
								]),
						...(scmTab && !scmTabHidden ? [{ id: SCM_TAB_ID, label: t("scmTitle"), element: scmTab }] : []),
						...pluginTabs,
					])}
				/>
			</div>
			{hasWidgets && (
				<div
					className="rp-sash"
					onPointerDown={onSashDown}
					onDoubleClick={() => setRpWeights({ ...DEFAULT_RP_WEIGHTS })}
					title={t("dragToResize")}
				/>
			)}
			{hasWidgets && (
				<div className="panel-widgets" style={{ flexGrow: rpWeights.widgets, minHeight: RP_MIN_WIDGETS_PX }}>
					{widgets
						.filter((w) => w.lines.length > 0)
						.map((w) => (
							<div key={w.key} className="widget">
								<button
									type="button"
									className="widget-title widget-title-btn"
									title={t("widgetExpand")}
									onClick={() => setExpandedWidget(w.key)}
								>
									<span>{w.key}</span>
									<FiMaximize2 />
								</button>
								<pre className="widget-lines">{w.lines.join("\n")}</pre>
							</div>
						))}
				</div>
			)}
			{expandedWidget &&
				(() => {
					const w = widgets.find((x) => x.key === expandedWidget);
					if (!w) return null;
					return (
						<div className="modal-backdrop" onClick={() => setExpandedWidget(null)}>
							<div className="widget-expand" onClick={(e) => e.stopPropagation()}>
								<div className="widget-expand-head">
									<span className="widget-expand-title">{w.key}</span>
									<button type="button" className="btn" title={t("close")} onClick={() => setExpandedWidget(null)}>
										<FiX />
									</button>
								</div>
								<pre className="widget-expand-lines">{w.lines.join("\n")}</pre>
							</div>
						</div>
					);
				})()}
		</aside>
	);
});
