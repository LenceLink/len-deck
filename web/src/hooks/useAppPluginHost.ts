import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createPluginHostApi, installPluginHostApi } from "../plugin-host";
import {
	ensurePluginViewLoaded,
	subscribeLoadedPluginViews,
	subscribePluginLoadFailed,
	syncPluginViews,
	type LoadedPluginView,
} from "../plugin-loader";
import { setFenceSend, syncFenceRenderers, syncMessageWidgets } from "../plugin-fence";
import { syncFileHandlers } from "../plugin-file-handlers";
import { registerImageOcrInstaller, setImageOcrInstallState } from "../image-ocr-install";
import { listImageOcrProviders, subscribeImageOcrProviders } from "../image-ocr-providers";
import { getLiveMessagesSnapshot } from "../messages-store";
import { setFooterStatus as setFooterStatusStore } from "../footer-status";
import { contextMenuItems, openContextMenu } from "../context-menu-state";
import { isExtractableArchive } from "../file-transfer";
import { openQuickAsk, type QuickAskReferenceSource } from "../quick-ask";
import { randomUuid } from "../uuid";
import type { UiSlotEntry } from "../ui-slots";
import type {
	ConversationSummary,
	ElsewhereRunning,
	ModelInfo,
	ProjectSummary,
	SessionSummary,
	UiPluginInfo,
	UiSettingsState,
	UiState,
} from "../types";
import type { Translate } from "../i18n";
import type { ViewName } from "../components/BarItem.types";
import type { AppSend } from "../app-globals";
import { isEngineId } from "../../../shared/engine-catalog-meta";
import type { EngineId } from "../types";
import type { PluginJobState } from "../chat/chat-state-types";

/** 挂起态及其 ref 的配对：ref 供同步判重 / 读取当前挂起项，state 驱动渲染 */
export type PendingRef<T> = { current: T | null };

/** 插件宿主所需的 chat 快照最小切片（只声明本 hook 实际读到的字段，底层类型来自协议单源） */
export interface PluginHostChatSnapshot {
	ready: boolean;
	engine?: string;
	state: UiState | null;
	sessions: SessionSummary[];
	conversations: ConversationSummary[];
	elsewhere?: ElsewhereRunning[];
	activeConversationId: string;
	projects: ProjectSummary[];
	models: ModelInfo[];
	settings: UiSettingsState | null;
	plugins: UiPluginInfo[];
	pluginsEpoch: number;
	pluginJobs: Record<string, PluginJobState>;
}

/** 插件目录 / 模型选择器的挂起态 */
export type PluginDirPickerState = {
	initialPath?: string;
	resolve: (res: { ok: boolean; path?: string; canceled?: boolean }) => void;
} | null;

export type PluginModelPickerState = {
	currentModelId?: string | null;
	resolve: (res: { ok: boolean; modelId?: string; name?: string; provider?: string; canceled?: boolean }) => void;
} | null;

/** 插件路径授权确认 / 对话框 / 通知的挂起态（state 本体仍归 App.tsx，本 hook 只拿注入的 ref/setter） */
export type PluginPathConfirmState = { path: string; resolve: (ok: boolean) => void } | null;
export type PluginDialogState = {
	kind: "select" | "confirm" | "input";
	title: string;
	options?: { label: string; description?: string }[];
	multi?: boolean;
	placeholder?: string;
	initial?: string;
	resolve: (v: any) => void;
} | null;
export type PluginNotifyState = {
	text: string;
	actions: { id: string; label: string }[];
	resolve: (v: string | null) => void;
} | null;

/** 入参全部由 App.tsx 注入：本 hook 不反向依赖入口组件 */
export interface AppPluginHostParams {
	chat: PluginHostChatSnapshot;
	send: AppSend;
	t: Translate;
	locale: string;
	setView: (view: ViewName) => void;
	/** 已启用插件（App.tsx 按 chat.plugins 过滤后的同源列表） */
	enabledPlugins: UiPluginInfo[];
	/** 插件 UI 插槽表，用于 modal / contextmenu.file 的查找与过滤 */
	uiSlots: Record<string, UiSlotEntry[]>;
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
	pluginPathConfirmRef: PendingRef<Exclude<PluginPathConfirmState, null>>;
	setPluginPathConfirm: Dispatch<SetStateAction<PluginPathConfirmState>>;
	pluginDialogRef: PendingRef<Exclude<PluginDialogState, null>>;
	setPluginDialog: Dispatch<SetStateAction<PluginDialogState>>;
	setPluginDialogSel: Dispatch<SetStateAction<number[]>>;
	setPluginDialogInput: Dispatch<SetStateAction<string>>;
	pluginNotifyRef: PendingRef<Exclude<PluginNotifyState, null>>;
	setPluginNotify: Dispatch<SetStateAction<PluginNotifyState>>;
}

export interface AppPluginHostResult {
	pluginViews: LoadedPluginView[];
	failedPluginViews: string[];
	openModalId: string | null;
	setOpenModalId: Dispatch<SetStateAction<string | null>>;
	openModalEntry: UiSlotEntry | undefined;
	openModalPluginId: string;
	pluginDirPicker: PluginDirPickerState;
	setPluginDirPicker: Dispatch<SetStateAction<PluginDirPickerState>>;
	pluginModelPicker: PluginModelPickerState;
	setPluginModelPicker: Dispatch<SetStateAction<PluginModelPickerState>>;
}

const PLUGIN_PATH_GRANTS_KEY = "pi-web-ui:plugin-path-grants";
const pluginPathGrantsKey = (pluginId?: string) =>
	pluginId ? `${PLUGIN_PATH_GRANTS_KEY}:${pluginId}` : PLUGIN_PATH_GRANTS_KEY;

function parseGrants(raw: string | null): string[] {
	if (raw === null) return [];
	try {
		const arr = JSON.parse(raw) as unknown;
		return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function readPluginPathGrants(pluginId?: string): string[] {
	try {
		const key = pluginPathGrantsKey(pluginId);
		if (localStorage.getItem(key) !== null) return parseGrants(localStorage.getItem(key));
		if (!pluginId) return [];
		const grants = parseGrants(localStorage.getItem(PLUGIN_PATH_GRANTS_KEY));
		localStorage.setItem(key, JSON.stringify(grants));
		return grants;
	} catch {
		return [];
	}
}

function addPluginPathGrant(path: string, pluginId?: string): void {
	try {
		const next = [...new Set([...readPluginPathGrants(pluginId), path])];
		localStorage.setItem(pluginPathGrantsKey(pluginId), JSON.stringify(next));
	} catch {}
}

export function useAppPluginHost({
	chat,
	send,
	t,
	locale,
	setView,
	enabledPlugins,
	uiSlots,
	pushNotice,
	pluginPathConfirmRef,
	setPluginPathConfirm,
	pluginDialogRef,
	setPluginDialog,
	setPluginDialogSel,
	setPluginDialogInput,
	pluginNotifyRef,
	setPluginNotify,
}: AppPluginHostParams): AppPluginHostResult {
	const [pluginViews, setPluginViews] = useState<LoadedPluginView[]>([]);
	useEffect(() => subscribeLoadedPluginViews(setPluginViews), []);
	const [failedPluginViews, setFailedPluginViews] = useState<string[]>([]);
	useEffect(() => subscribePluginLoadFailed(setFailedPluginViews), []);
	const [openModalId, setOpenModalId] = useState<string | null>(null);
	const [pluginDirPicker, setPluginDirPicker] = useState<PluginDirPickerState>(null);
	const [pluginModelPicker, setPluginModelPicker] = useState<PluginModelPickerState>(null);
	const openModalEntry = openModalId
		? uiSlots["modal.dialog"].find((e) => e.id === openModalId && !e.hidden)
		: undefined;
	const openModalPluginId = useMemo(() => {
		if (!openModalEntry || openModalEntry.kind !== "view") return "";
		const view = openModalEntry.view ?? "";
		if (view.startsWith("plugin:")) return view.slice("plugin:".length);
		if (openModalEntry.source.startsWith("plugin:")) return openModalEntry.source.slice("plugin:".length);
		return "";
	}, [openModalEntry]);
	// 快照通过 ref 读取，避免 chat 每次变化都重建宿主 API
	const chatRef = useRef(chat);
	chatRef.current = chat;
	const ocrInstallJobRef = useRef<string | null>(null);
	useEffect(() => {
		if (!openModalEntry || !openModalPluginId) return;
		if (pluginViews.some((v) => v.info.id === openModalPluginId)) return;
		const info = chatRef.current.plugins.find((x) => x.id === openModalPluginId);
		if (!info) return;
		void ensurePluginViewLoaded(info, chatRef.current.pluginsEpoch);
	}, [openModalEntry, openModalPluginId, pluginViews, chat.pluginsEpoch]);
	useEffect(() => {
		setFenceSend(send);
		syncFenceRenderers(enabledPlugins, chat.pluginsEpoch);
		syncMessageWidgets(enabledPlugins, chat.pluginsEpoch);
		syncFileHandlers(enabledPlugins, chat.pluginsEpoch);
		void syncPluginViews(enabledPlugins, chat.pluginsEpoch);
	}, [enabledPlugins, chat.pluginsEpoch, send]);
	// 图像 OCR 安装器：注册给 image-ocr 插件视图 / 设置面板复用
	useEffect(() => {
		registerImageOcrInstaller(() => {
			const c = chatRef.current;
			if (!c.ready) throw new Error(t("imageOcrInstallFailed"));
			const installed = c.plugins.find((plugin) => plugin.id === "image-ocr");
			if (installed?.error) throw new Error(installed.error);
			ocrInstallJobRef.current = null;
			const disabledPlugins = c.settings?.disabledPlugins ?? [];
			const disabled = disabledPlugins.includes("image-ocr");
			if (disabled) {
				send({ type: "set_settings", disabledPlugins: disabledPlugins.filter((id) => id !== "image-ocr") });
			}
			if (installed) {
				if (!disabled) send({ type: "plugins_reload" });
			} else {
				const running = Object.values(c.pluginJobs).find((job) => job.pluginId === "image-ocr" && job.phase !== "done");
				const jobId = running?.jobId ?? randomUuid();
				ocrInstallJobRef.current = jobId;
				if (!running)
					send({
						type: "plugin_job",
						jobId,
						action: "install",
						id: "image-ocr",
						source: "xing-shuyin/pi-web-ui/plugins/image-ocr",
					});
			}
		});
		const unsubscribe = subscribeImageOcrProviders(() => {
			if (listImageOcrProviders().length) setImageOcrInstallState(false);
		});
		const unsubscribeFailures = subscribePluginLoadFailed((ids) => {
			if (ids.includes("image-ocr")) setImageOcrInstallState(false, t("imageOcrInstallFailed"));
		});
		return () => {
			registerImageOcrInstaller(null);
			unsubscribe();
			unsubscribeFailures();
		};
	}, [send, t]);
	// OCR 安装进度：按 job id 跟踪 pluginJobs，完成后清除 busy 并回填错误
	useEffect(() => {
		if (!chat.ready) {
			setImageOcrInstallState(false);
			return;
		}
		const job = ocrInstallJobRef.current ? chat.pluginJobs[ocrInstallJobRef.current] : undefined;
		if (job)
			setImageOcrInstallState(
				job.phase !== "done",
				job.phase === "done" && !job.ok ? job.error || t("imageOcrInstallFailed") : "",
			);
	}, [chat.pluginJobs, chat.ready, t]);
	// 宿主 API：所有闭包读 ref，保证插件拿到的是最新快照且 API 只随 send 重建
	const setViewRef = useRef(setView);
	setViewRef.current = setView;
	const localeRef = useRef(locale);
	localeRef.current = locale;
	const tRef = useRef(t);
	tRef.current = t;
	const uiSlotsRef = useRef(uiSlots);
	uiSlotsRef.current = uiSlots;
	useEffect(() => {
		installPluginHostApi(
			createPluginHostApi({
				send,
				isReady: () => Boolean(chatRef.current.state),
				setView: (v) => setViewRef.current(v as ViewName),
				getCwd: () => chatRef.current.state?.cwd ?? "",
				getEngine: () => {
					const engine = chatRef.current.engine;
					return engine && isEngineId(engine) ? (engine as EngineId) : undefined;
				},
				getWorkspaceRoots: () => chatRef.current.state?.workspaceRoots ?? [],
				listSessions: () => {
					const c = chatRef.current;
					const cwd = c.state?.cwd ?? "";
					return [
						...c.conversations.map((x) => ({
							id: x.id,
							title: x.title,
							cwd: x.cwd || cwd,
							kind: "running" as const,
							isStreaming: x.isStreaming,
						})),
						...(c.elsewhere ?? [])
							.filter((w) => Boolean(w.convId && w.owner))
							.map((w) => ({
								id: JSON.stringify([w.owner, w.convId]),
								conversationId: w.convId!,
								title: w.title,
								cwd: w.cwd || cwd,
								kind: "elsewhere" as const,
								owner: w.owner,
								independent: w.independent,
								isStreaming: w.isStreaming,
							})),
						...c.sessions.map((s) => ({
							id: s.path,
							title: s.displayName || s.name || s.firstMessage?.trim() || s.path,
							cwd,
							kind: "history" as const,
						})),
					];
				},
				getConversationId: () => chatRef.current.state?.conversationId ?? null,
				getLocale: () => localeRef.current,
				getConversationOwner: () => chatRef.current.state?.sharedConversation?.owner ?? null,
				isConversationBlank: () => {
					const snap = getLiveMessagesSnapshot();
					return snap.messages.length === 0 && !snap.streamingMessage;
				},
				listModels: () =>
					chatRef.current.models.map((m) => ({
						id: m.id,
						provider: m.provider,
						name: m.name,
						vision: m.vision,
						reasoning: m.reasoning,
					})),
				getCurrentModelId: () => {
					const m = chatRef.current.state?.model;
					return m ? `${m.provider}/${m.id}` : null;
				},
				listProjects: () => chatRef.current.projects.map((p) => p.path),
				grantedPaths: readPluginPathGrants,
				grantPath: addPluginPathGrant,
				confirm: (opts) =>
					new Promise<boolean>((resolve) => {
						if (pluginPathConfirmRef.current) {
							resolve(false);
							return;
						}
						const req = { path: opts.path, resolve };
						pluginPathConfirmRef.current = req;
						setPluginPathConfirm(req);
					}),
				openModal: (id) => {
					const target = String(id ?? "").trim();
					if (!target) return false;
					const entry = uiSlotsRef.current["modal.dialog"].find((e) => e.id === target);
					if (!entry || entry.hidden) return false;
					setOpenModalId(target);
					return true;
				},
				closeModal: () => setOpenModalId(null),
				setFooterStatus: (key, value) => setFooterStatusStore(key, value ? { ...value } : null),
				pickDirectory: (opts) =>
					new Promise((resolve) => {
						setPluginDirPicker({ initialPath: opts?.initialPath, resolve });
					}),
				pickModel: (opts) =>
					new Promise((resolve) => {
						setPluginModelPicker({ currentModelId: opts?.currentModelId, resolve });
					}),
				dialogConfirm: (opts) =>
					new Promise<boolean>((resolve) => {
						if (pluginDialogRef.current) {
							resolve(false);
							return;
						}
						const d = { kind: "confirm" as const, title: opts.title, resolve: resolve as (v: any) => void };
						pluginDialogRef.current = d;
						setPluginDialog(d);
					}),
				select: (opts) =>
					new Promise<{ ok: boolean; selected?: string[]; error?: string }>((resolve) => {
						if (pluginDialogRef.current) {
							resolve({ ok: false, error: "busy" });
							return;
						}
						const d = {
							kind: "select" as const,
							title: opts.title,
							options: opts.options,
							...(opts.multi ? { multi: true as const } : {}),
							resolve: resolve as (v: any) => void,
						};
						pluginDialogRef.current = d;
						setPluginDialogSel([]);
						setPluginDialog(d);
					}),
				input: (opts) =>
					new Promise<{ ok: boolean; value?: string; error?: string }>((resolve) => {
						if (pluginDialogRef.current) {
							resolve({ ok: false, error: "busy" });
							return;
						}
						const d = {
							kind: "input" as const,
							title: opts.title,
							...(typeof opts.placeholder === "string" ? { placeholder: opts.placeholder } : {}),
							...(typeof opts.initial === "string" ? { initial: opts.initial } : {}),
							resolve: resolve as (v: any) => void,
						};
						pluginDialogRef.current = d;
						setPluginDialogInput(opts.initial ?? "");
						setPluginDialog(d);
					}),
				notifyAction: (opts) =>
					new Promise<string | null>((resolve) => {
						try {
							const prev = pluginNotifyRef.current;
							pluginNotifyRef.current = null;
							setPluginNotify(null);
							try {
								prev?.resolve(null);
							} catch {}
							const row = { text: opts.text, actions: opts.actions, resolve };
							pluginNotifyRef.current = row;
							setPluginNotify(row);
						} catch {
							resolve(null);
						}
					}),
				loadPluginBundle: (pluginId) => {
					const info = chatRef.current.plugins.find((x) => x.id === pluginId);
					if (!info) return Promise.resolve(false);
					return ensurePluginViewLoaded(info, chatRef.current.pluginsEpoch);
				},
				openFileContextMenu: (opts) => {
					const cleanPath = String(opts.path ?? "")
						.replace(/\\/g, "/")
						.replace(/^\/+|\/+$/g, "");
					const isRoot = !cleanPath;
					const kind = opts.kind ?? (opts.path.endsWith("/") || isRoot ? "dir" : "file");
					const label = opts.label ?? (cleanPath ? (cleanPath.split("/").pop() ?? cleanPath) : "workspace");
					const target = { id: cleanPath, kind, label };

					const isFile = kind === "file";
					const isDir = kind === "dir" || isRoot;
					const isList = kind === "list";
					const referenceCwd = chatRef.current.state?.cwd ?? "";
					const sourcePath = String(opts.path ?? "").replace(/\\/g, "/");
					const referencePath = /^[A-Za-z]:$/.test(sourcePath)
						? `${sourcePath}/`
						: sourcePath.startsWith("/") || /^[A-Za-z]:\//.test(sourcePath) || !referenceCwd
							? sourcePath
							: `${referenceCwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${sourcePath}`;
					const reference: QuickAskReferenceSource | undefined =
						!isList &&
						referencePath &&
						(referenceCwd || referencePath.startsWith("/") || /^[A-Za-z]:\//.test(referencePath))
							? { kind: isDir ? "directory" : "file", path: referencePath, cwd: referenceCwd || undefined }
							: undefined;

					const entries = (uiSlotsRef.current["contextmenu.file"] ?? []).map((entry) => {
						if (entry.source !== "host") {
							if (isDir && entry.when?.includes("file.isFile")) return { ...entry, hidden: true };
							if (isFile && entry.when?.includes("file.isDir")) return { ...entry, hidden: true };
							return entry;
						}
						switch (entry.id) {
							case "host:file-quick-ask":
								return chatRef.current.settings?.quickAskReferenceMenus !== false && reference
									? entry
									: { ...entry, hidden: true };
							case "host:file-compress":
							case "host:file-compress-download":
								return !isList ? entry : { ...entry, hidden: true };
							case "host:file-extract":
								return isFile && isExtractableArchive(label) ? entry : { ...entry, hidden: true };
							case "host:file-upload":
								return isDir || isList
									? { ...entry, label: tRef.current("uploadToFolder") }
									: { ...entry, hidden: true };
							case "host:file-upload-folder":
								return isDir || isList ? entry : { ...entry, hidden: true };
							case "host:file-open":
							case "host:file-download":
							case "host:file-open-default":
								return isFile ? entry : { ...entry, hidden: true };
							case "host:file-attach-ref":
								return isFile ? entry : { ...entry, hidden: true };
							case "host:file-attach-folder":
								return isDir ? entry : { ...entry, hidden: true };
							case "host:file-reveal":
								return !isList ? entry : { ...entry, hidden: true };
							case "host:file-enter":
							case "host:file-open-project":
							case "host:file-add-root":
								return { ...entry, hidden: true };
							case "host:file-new-file":
							case "host:file-new-dir":
							case "host:file-paste":
								return isDir || isList ? entry : { ...entry, hidden: true };
							case "host:file-rename":
							case "host:file-duplicate":
							case "host:file-cut":
							case "host:file-copy":
							case "host:file-delete":
								return !isList && !isRoot ? entry : { ...entry, hidden: true };
							case "host:file-copy-name":
							case "host:file-copy-path":
							case "host:file-copy-rel":
								return !isList ? entry : { ...entry, hidden: true };
							case "host:file-refresh":
								return isList ? entry : { ...entry, hidden: true };
							default:
								return entry;
						}
					});
					if (contextMenuItems(entries).length === 0) return;

					openContextMenu({
						x: opts.x,
						y: opts.y,
						slot: "contextmenu.file",
						target,
						entries,
						onHostAction: (entry, tg) => {
							if (entry.id === "host:file-quick-ask") {
								if (reference) openQuickAsk({ reference });
								return;
							}
							if (opts.onHostAction) {
								const res = opts.onHostAction(entry.id, tg);
								if (res !== undefined) return res;
							}
							switch (entry.id) {
								case "host:file-reveal":
									send({ type: "file_reveal", path: tg.id });
									break;
								case "host:file-open-default":
									if (tg.kind === "file") send({ type: "file_open_default", path: tg.id });
									break;
								case "host:file-copy-name":
									void navigator.clipboard?.writeText(tg.label ?? tg.id);
									pushNotice("info", tRef.current("copied"));
									break;
								case "host:file-copy-rel":
									void navigator.clipboard?.writeText(tg.id);
									pushNotice("info", tRef.current("copied"));
									break;
								case "host:file-copy-path": {
									const cwd = chatRef.current.state?.cwd ?? "";
									const full = cwd ? `${cwd.replace(/\\/g, "/").replace(/\/+$/, "")}/${tg.id}` : tg.id;
									void navigator.clipboard?.writeText(full);
									pushNotice("info", tRef.current("copied"));
									break;
								}
							}
						},
					});
				},
			}),
		);
		return () => installPluginHostApi(null);
	}, [send]);
	return {
		pluginViews,
		failedPluginViews,
		openModalId,
		setOpenModalId,
		openModalEntry,
		openModalPluginId,
		pluginDirPicker,
		setPluginDirPicker,
		pluginModelPicker,
		setPluginModelPicker,
	};
}
