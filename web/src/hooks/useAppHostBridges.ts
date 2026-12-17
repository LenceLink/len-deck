import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { appendDraftAttachments } from "../composer-draft";
import {
	composeToComposer,
	focusComposer,
	registerAttachmentSink,
	registerSessionSwitchSink,
} from "../composer-bridge";
import type { ViewName } from "../components/BarItem.types";
import { registerFilePreviewHost } from "../file-preview-bridge";
import { registerImageLightboxHost, type ImageLightboxTarget } from "../image-lightbox-bridge";
import type { Translate } from "../i18n";
import { findFileHandler, type FileHandlerPlugin } from "../plugin-file-handlers";
import { projectNameFromCwd, useProjectTitle } from "../title-settings";
import {
	getDesktopBrowserReferenceBridge,
	getDesktopOpenFilesBridge,
	notifyDesktopBrowserReferenceReady,
} from "../desktop";
import { browserReferenceAttachments } from "../browser-tab-reference";
import { resolveInstanceName, syncServerFaviconConfig, useFaviconSettings } from "../favicon-settings";
import { openDeviceGroup } from "../device-group-navigation";
import type { PreviewFile } from "../components/FilePreview";
import { samePreviewPath } from "../file-preview-path";
import { appModalActions } from "./useAppModalState";
import { randomUuid } from "../uuid";
import { detectTouchFirstDevice } from "../touch-device";
import type { AppSend } from "../app-globals";
import type { ChatState, TerminalMeta } from "../chat/chat-types";

export interface PendingAttachment {
	path: string;
	name: string;
	mode?: "inline" | "reference" | "lines" | "page" | "conversation" | "quote" | "canvas" | "terminal";
	quote?: import("../types").TextQuote;
	terminalId?: string;
	conversationId?: string;
	sessionPath?: string;
	isDir?: boolean;
	lines?: { start: number; end: number };
	imageData?: string;
	mimeType?: string;
	fileData?: string;
	file?: File;
	uploadPath?: string;
	size?: number;
	key?: string;
}

/** 插件文件预览目标：插件 + 其处理声明 + 文件本身 */
export type PluginFileTarget = {
	file: PreviewFile;
	plugin: FileHandlerPlugin;
	declaration: import("../plugin-file-handlers").FileHandlerDeclaration;
};

/** 终端 API 的最小切片：只声明全局命令事件实际调用的方法 */
type TerminalApi = {
	create: (meta: TerminalMeta) => void;
	restart: (id: string) => void;
	select: (id: string) => void;
};

/** 入参全部由 App.tsx 注入：本 hook 不反向依赖入口组件 */
export interface AppHostBridgesParams {
	/** 当前会话工作目录，用于推导文档标题 */
	cwd: string;
	/** 翻译函数，用于默认文档标题 */
	t: Translate;
	/** 全局 Notice 推送（插件 toast 等接到这里） */
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
	/** 切换主视图（会话切换 / 设备群组事件需要切回 chat 或 devices） */
	setView: (view: ViewName) => void;
	/** 设置当前打开的群组（会话切换、群组打开事件） */
	setActiveGroupId: Dispatch<SetStateAction<string | null>>;
	/** 当前聊天快照（终端命令事件需要读取 terminals / cwd） */
	chat: ChatState;
	/** WebSocket 发送函数（运行命令 / 切换会话） */
	send: AppSend;
	/** 终端 API（创建 / 重启 / 选中标签） */
	terminal: TerminalApi;
	/** 打开终端抽屉（命令执行后展示终端） */
	setTermDrawerOpen: Dispatch<SetStateAction<boolean>>;
}

export interface PreviewWindow {
	id: string;
	files: PreviewFile[];
	activeIndex: number;
	cascade: number;
	focusSignal: number;
}

export interface AppHostBridgesResult {
	attachments: PendingAttachment[];
	setAttachments: Dispatch<SetStateAction<PendingAttachment[]>>;
	previewFiles: PreviewFile[] | null;
	setPreviewFiles: Dispatch<SetStateAction<PreviewFile[] | null>>;
	previewIndex: number;
	setPreviewIndex: Dispatch<SetStateAction<number>>;
	previewFile: PreviewFile | null;
	previewWindows: PreviewWindow[];
	focusedPreviewId: string | null;
	focusPreviewWindow: (id: string) => void;
	selectPreviewWindowFile: (id: string, index: number) => void;
	closePreviewWindow: (id: string) => void;
	pluginFile: PluginFileTarget | null;
	setPluginFile: Dispatch<SetStateAction<PluginFileTarget | null>>;
	openFile: (path: string, name: string, startLine?: number, endLine?: number) => void;
	openFileList: (files: PreviewFile[], initialIndex?: number) => void;
	lightboxImage: ImageLightboxTarget | null;
	setLightboxImage: Dispatch<SetStateAction<ImageLightboxTarget | null>>;
	appDragOver: boolean;
	setAppDragOver: Dispatch<SetStateAction<boolean>>;
}

export function useAppHostBridges({
	cwd,
	t,
	pushNotice,
	setView,
	setActiveGroupId,
	chat,
	send,
	terminal,
	setTermDrawerOpen,
}: AppHostBridgesParams): AppHostBridgesResult {
	// 移动端软键盘弹出时浏览器可能上推 layout viewport（visualViewport.offsetTop > 0），同步写入 CSS 变量让顶部固定通知条留在可视区；
	// 软键盘收起时浏览器常在 blur 同帧将视口瞬间拉回满屏，导致输入框与底栏先掉进键盘背后再露出，这里在 resize 同帧顶住旧键盘高度再平滑降回 0。
	useEffect(() => {
		const vv = window.visualViewport;
		const root = document.documentElement;
		const rootStyle = root.style;
		const isTouch = detectTouchFirstDevice();
		let raf = 0;
		let dismissRaf = 0;
		let dismissTimer: number | null = null;
		let showRaf = 0;
		let showTimer: number | null = null;
		let showTargetHeight: number | null = null;
		const readViewportHeight = () => Math.round(vv ? vv.height : window.innerHeight);
		const readViewportWidth = () => Math.round(vv ? vv.width : window.innerWidth);
		const readLayoutHeight = () => Math.round(window.innerHeight);
		let prevHeight = readViewportHeight();
		let prevWidth = readViewportWidth();

		const clearDismissAnim = () => {
			if (dismissRaf) {
				window.cancelAnimationFrame(dismissRaf);
				dismissRaf = 0;
			}
			if (dismissTimer !== null) {
				window.clearTimeout(dismissTimer);
				dismissTimer = null;
			}
			root.classList.remove("kbd-dismiss-anim");
			rootStyle.removeProperty("--kbd-dismiss-pad");
		};

		// 只清理弹起过渡的类与定时器，不释放 px 高度锁定（由 clearKbdLock 单独负责）
		const clearShowAnim = () => {
			if (showRaf) {
				window.cancelAnimationFrame(showRaf);
				showRaf = 0;
			}
			if (showTimer !== null) {
				window.clearTimeout(showTimer);
				showTimer = null;
			}
			root.classList.remove("kbd-show-anim");
			showTargetHeight = null;
		};

		let lockActive = false;
		const setLockHeight = (height: number) => {
			lockActive = true;
			rootStyle.setProperty("--kbd-lock-h", `${height}px`);
		};
		const clearKbdLock = () => {
			lockActive = false;
			rootStyle.removeProperty("--kbd-lock-h");
		};
		const readLockHeight = (): number | null => {
			const value = Number.parseFloat(rootStyle.getPropertyValue("--kbd-lock-h"));
			return Number.isFinite(value) && value > 0 ? value : null;
		};

		// 弹起过渡清理定时器：到点移除过渡类，并对齐一次当前布局高度，避免过渡期间布局高度再变而残留空白
		const scheduleShowTimer = (delay: number) => {
			if (showTimer !== null) window.clearTimeout(showTimer);
			showTimer = window.setTimeout(() => {
				showTimer = null;
				root.classList.remove("kbd-show-anim");
				showTargetHeight = null;
				const currentLayout = readLayoutHeight();
				const locked = readLockHeight();
				if (lockActive && locked !== null && Math.abs(currentLayout - locked) >= 1) {
					setLockHeight(currentLayout);
				}
			}, delay);
		};

		// 弹起过渡：从旧高度（px）平滑过渡到新布局高度（px），全程保持锁定，避免布局视口先缩一帧再拉回
		const startShowAnim = (fromHeight: number, toHeight: number) => {
			clearDismissAnim();
			clearShowAnim();
			showTargetHeight = toHeight;
			setLockHeight(fromHeight);
			// 强制浏览器把旧高度落成起始帧，确保下一帧过渡生效
			void root.offsetHeight;
			showRaf = window.requestAnimationFrame(() => {
				showRaf = 0;
				root.classList.add("kbd-show-anim");
				setLockHeight(showTargetHeight ?? toHeight);
				scheduleShowTimer(230);
			});
		};

		// 收起过渡：先释放 px 锁定让 .app 回到新布局高度，再用 padding-bottom 顶住旧键盘高度后过渡归零
		const startDismissAnim = (delta: number) => {
			clearShowAnim();
			clearDismissAnim();
			clearKbdLock();
			rootStyle.setProperty("--kbd-dismiss-pad", `${delta}px`);
			// 强制浏览器把顶住态落成起始帧，确保下一帧过渡生效
			void root.offsetHeight;
			dismissRaf = window.requestAnimationFrame(() => {
				dismissRaf = 0;
				root.classList.add("kbd-dismiss-anim");
				rootStyle.setProperty("--kbd-dismiss-pad", "0px");
				dismissTimer = window.setTimeout(() => {
					dismissTimer = null;
					root.classList.remove("kbd-dismiss-anim");
					rootStyle.removeProperty("--kbd-dismiss-pad");
				}, 210);
			});
		};

		const handleViewportResizeSync = () => {
			if (!isTouch) return;
			const nextHeight = readViewportHeight();
			const nextWidth = readViewportWidth();
			const layoutHeight = readLayoutHeight();
			const oldHeight = prevHeight;
			const widthChanged = Math.abs(nextWidth - prevWidth) > 20;
			const delta = nextHeight - oldHeight;
			prevHeight = nextHeight;
			prevWidth = nextWidth;
			if (widthChanged) {
				clearDismissAnim();
				clearShowAnim();
				clearKbdLock();
				return;
			}
			// window resize 先到、visualViewport 尚未更新时，按布局高度差直接启动过渡，避免等待期间卡在旧高/跳动
			if (delta > -120 && oldHeight - layoutHeight >= 120) {
				startShowAnim(readLockHeight() ?? oldHeight, layoutHeight);
				prevHeight = layoutHeight;
				return;
			}
			if (delta < 120 && layoutHeight - oldHeight >= 120) {
				startDismissAnim(layoutHeight - oldHeight);
				prevHeight = layoutHeight;
				return;
			}
			// 键盘再次弹起（视口骤降）时立刻取消收起过渡，避免底部留白或卡顿
			if (delta <= -120) {
				clearDismissAnim();
				clearShowAnim();
				// 仅当布局视口也随可视视口一起变矮（resizes-content / 原生壳 resize）时做弹起过渡；
				// iOS Safari 只缩 visualViewport 时布局不变，跳过过渡。
				if (layoutHeight <= oldHeight - 120) {
					startShowAnim(readLockHeight() ?? oldHeight, layoutHeight);
				}
				return;
			}
			// 视口瞬间拉高 >= 120px（典型软键盘高度 240~380px，高于地址栏微调）
			if (delta >= 120) {
				startDismissAnim(delta);
				return;
			}
			// 小幅视口变化（地址栏显隐/键盘最终高度微调等）：锁定高度跟随布局高度，避免 .app 与视口不一致
			// 留出底部空白。弹起过渡期间：同高事件直接忽略（防同帧双 resize 抢跑成瞬跳），
			// 但布局高度确实变了就更新过渡目标（已开过渡类则直接改锁定高度平滑重定向并顺延清理定时器）。
			if (lockActive) {
				const showAnimating = showRaf !== 0 || showTimer !== null || root.classList.contains("kbd-show-anim");
				if (showAnimating) {
					if (showTargetHeight !== null && Math.abs(layoutHeight - showTargetHeight) >= 1) {
						showTargetHeight = layoutHeight;
						if (root.classList.contains("kbd-show-anim")) {
							setLockHeight(layoutHeight);
							scheduleShowTimer(230);
						}
					}
				} else if (Math.abs(layoutHeight - oldHeight) < 120) {
					setLockHeight(layoutHeight);
				}
			}
		};

		const syncOffset = () => {
			raf = 0;
			const top = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
			rootStyle.setProperty("--vv-offset-top", `${top}px`);
			// 软键盘弹起时 layout viewport 不缩、visualViewport.height 才缩：把可视高度写成 CSS 变量，
			// 供 styles.css 里 calc(var(--vv-height, 100dvh) - …) 类的弹层高度限制使用。
			rootStyle.setProperty("--vv-height", `${readViewportHeight()}px`);
		};
		const schedule = () => {
			if (!raf) raf = window.requestAnimationFrame(syncOffset);
		};
		const onResize = () => {
			handleViewportResizeSync();
			schedule();
		};
		const onFocusIn = (event: FocusEvent) => {
			if (isTouch) {
				clearDismissAnim();
				const target = event.target as HTMLElement | null;
				const editable =
					!!target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable);
				// 触摸聚焦可编辑控件时先用当前布局高度锁住 .app：随后软键盘导致布局视口骤缩时，
				// .app 不会先缩一帧再被 JS 拉回旧高，消除消息区/输入框跳动一次。
				if (editable && !showRaf && showTimer === null && !root.classList.contains("kbd-show-anim")) {
					setLockHeight(readLayoutHeight());
				}
			}
			schedule();
		};
		syncOffset();
		vv?.addEventListener("resize", onResize);
		vv?.addEventListener("scroll", schedule);
		window.addEventListener("resize", onResize);
		window.addEventListener("focusin", onFocusIn, true);
		window.addEventListener("focusout", schedule, true);
		return () => {
			if (raf) window.cancelAnimationFrame(raf);
			clearDismissAnim();
			clearShowAnim();
			clearKbdLock();
			vv?.removeEventListener("resize", onResize);
			vv?.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", onResize);
			window.removeEventListener("focusin", onFocusIn, true);
			window.removeEventListener("focusout", schedule, true);
			rootStyle.removeProperty("--vv-offset-top");
			rootStyle.removeProperty("--vv-height");
		};
	}, []);
	// 插件通用 toast：plugin-host 会在无 notifyAction 依赖时 dispatch "pi-web-ui:toast"，接到全局 NoticeToast
	useEffect(() => {
		const onPluginToast = (event: Event) => {
			const detail = (event as CustomEvent).detail as { text?: unknown; level?: unknown } | undefined;
			const text = typeof detail?.text === "string" ? detail.text.trim() : "";
			if (!text) return;
			const level = detail?.level === "warning" || detail?.level === "error" ? detail.level : "info";
			pushNotice(level, text);
		};
		window.addEventListener("pi-web-ui:toast", onPluginToast);
		return () => window.removeEventListener("pi-web-ui:toast", onPluginToast);
	}, [pushNotice]);
	// 全局命令事件：Markdown 代码块「在终端运行」与子代理会话跳转。
	// 原监听在 App.tsx，2d045136 拆分 hooks 时遗漏迁移，导致按钮点击后只派发事件、无人处理。
	useEffect(() => {
		const onRunCommand = (event: Event) => {
			const detail = (event as CustomEvent<{ title?: string; command?: string }>).detail;
			const title = detail?.title || t("pluginCommandFallback");
			const command = detail?.command;
			if (!command || !chat.ready) return;
			const def = { name: title, command, cwd: "${pwd}" };
			const existing = chat.terminals.find((tm) => tm.title === title);
			let targetId: string;
			if (existing) {
				terminal.restart(existing.id);
				send({
					type: "run_command",
					terminalId: existing.id,
					conversationId: existing.conversationId,
					command: def,
					cols: 80,
					rows: 24,
				});
				targetId = existing.id;
			} else {
				targetId = randomUuid();
				terminal.create({
					id: targetId,
					conversationId: chat.activeConversationId || chat.state?.conversationId || "",
					title,
					cwd: chat.state?.cwd ?? "",
					cols: 80,
					rows: 24,
					running: true,
					exitCode: null,
					command: def,
				});
			}
			terminal.select(targetId);
			setTermDrawerOpen(true);
			setView("terminal");
		};
		window.addEventListener("pi-web-ui:plugin-run-command", onRunCommand);
		window.addEventListener("pi-web-ui:run-command", onRunCommand);
		const onSwitchConversation = (event: Event) => {
			const id = (event as CustomEvent<string>).detail;
			if (typeof id !== "string" || !id) return;
			setView("chat");
			send({ type: "switch_conversation", id });
			focusComposer();
		};
		window.addEventListener("pi-web-ui:switch-conversation", onSwitchConversation);
		return () => {
			window.removeEventListener("pi-web-ui:plugin-run-command", onRunCommand);
			window.removeEventListener("pi-web-ui:run-command", onRunCommand);
			window.removeEventListener("pi-web-ui:switch-conversation", onSwitchConversation);
		};
	}, [chat, terminal, send, setView, setTermDrawerOpen, t]);
	const projectTitle = useProjectTitle();
	const faviconSettings = useFaviconSettings();
	const instanceName = resolveInstanceName(faviconSettings);
	useEffect(() => {
		void syncServerFaviconConfig();
	}, []);
	useEffect(() => {
		const name = projectTitle ? projectNameFromCwd(cwd) : "";
		const base = name ? `${name} — LenDeck` : t("docTitle");
		document.title = instanceName ? `[${instanceName}] ${base}` : base;
	}, [cwd, projectTitle, instanceName, t]);
	const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
	useEffect(() => {
		registerAttachmentSink((items) => setAttachments((prev) => appendDraftAttachments(prev, items)));
		return () => registerAttachmentSink(null);
	}, []);
	const [previewWindows, setPreviewWindows] = useState<PreviewWindow[]>([]);
	const [focusedPreviewId, setFocusedPreviewId] = useState<string | null>(null);
	const nextPreviewSeqRef = useRef(1);
	const focusSeqRef = useRef(1);
	const activeWindow =
		(focusedPreviewId ? previewWindows.find((w) => w.id === focusedPreviewId) : undefined) ??
		previewWindows[previewWindows.length - 1] ??
		null;
	const previewFiles = activeWindow ? activeWindow.files : null;
	const previewIndex = activeWindow ? activeWindow.activeIndex : 0;
	const previewFile = previewFiles ? (previewFiles[previewIndex] ?? previewFiles[0] ?? null) : null;
	const setPreviewFiles = useCallback<Dispatch<SetStateAction<PreviewFile[] | null>>>((next) => {
		setPreviewWindows((prev) => {
			const current = prev[prev.length - 1]?.files ?? null;
			const resolved = typeof next === "function" ? next(current) : next;
			if (!resolved || resolved.length === 0) {
				setFocusedPreviewId(null);
				return [];
			}
			const id = `fp-${nextPreviewSeqRef.current++}`;
			const focusSignal = focusSeqRef.current++;
			setFocusedPreviewId(id);
			return [...prev, { id, files: resolved, activeIndex: 0, cascade: prev.length % 6, focusSignal }];
		});
	}, []);
	const setPreviewIndex = useCallback<Dispatch<SetStateAction<number>>>(
		(next) => {
			setPreviewWindows((prev) => {
				if (prev.length === 0) return prev;
				const targetId =
					focusedPreviewId && prev.some((w) => w.id === focusedPreviewId) ? focusedPreviewId : prev[prev.length - 1].id;
				return prev.map((w) => {
					if (w.id !== targetId) return w;
					const resolved = typeof next === "function" ? next(w.activeIndex) : next;
					return { ...w, activeIndex: resolved };
				});
			});
		},
		[focusedPreviewId],
	);
	const focusPreviewWindow = useCallback((id: string) => {
		setFocusedPreviewId(id);
		setPreviewWindows((prev) => prev.map((w) => (w.id === id ? { ...w, focusSignal: focusSeqRef.current++ } : w)));
	}, []);
	const selectPreviewWindowFile = useCallback((id: string, index: number) => {
		setPreviewWindows((prev) => prev.map((w) => (w.id === id ? { ...w, activeIndex: index } : w)));
	}, []);
	const closePreviewWindow = useCallback((id: string) => {
		setPreviewWindows((prev) => {
			const next = prev.filter((w) => w.id !== id);
			setFocusedPreviewId((cur) => (cur === id ? (next[next.length - 1]?.id ?? null) : cur));
			return next;
		});
	}, []);
	const [pluginFile, setPluginFile] = useState<PluginFileTarget | null>(null);
	const previewOpenRef = useRef(false);
	const pluginFileOpenRef = useRef<PluginFileTarget | null>(null);
	useEffect(() => {
		previewOpenRef.current = previewWindows.length > 0;
		pluginFileOpenRef.current = pluginFile;
	}, [previewWindows.length, pluginFile]);
	// 点击文件窗外部（如界面的输入框）时使所有文件窗失焦，不阻断主界面交互
	useEffect(() => {
		if (previewWindows.length === 0) return;
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target;
			if (target instanceof Element && target.closest(".fp")) return;
			setFocusedPreviewId(null);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => document.removeEventListener("pointerdown", onPointerDown, true);
	}, [previewWindows.length]);
	const openSingleOrReuse = useCallback((target: PreviewFile) => {
		setPluginFile(null);
		setPreviewWindows((prev) => {
			const existing = prev.find((w) => w.files.length === 1 && samePreviewPath(w.files[0].path, target.path));
			if (existing) {
				const focusSignal = focusSeqRef.current++;
				setFocusedPreviewId(existing.id);
				return prev.map((w) => (w.id === existing.id ? { ...w, files: [target], focusSignal } : w));
			}
			const id = `fp-${nextPreviewSeqRef.current++}`;
			const focusSignal = focusSeqRef.current++;
			setFocusedPreviewId(id);
			return [...prev, { id, files: [target], activeIndex: 0, cascade: prev.length % 6, focusSignal }];
		});
	}, []);
	const openFile = useCallback(
		(path: string, name: string, startLine?: number, endLine?: number) => {
			const entry = findFileHandler(name);
			if (entry && !startLine) {
				setPluginFile({ file: { path, name }, plugin: entry.plugin, declaration: entry.declaration });
				return;
			}
			openSingleOrReuse({ path, name, startLine, endLine });
		},
		[openSingleOrReuse],
	);
	const openFileList = useCallback(
		(files: PreviewFile[], initialIndex = 0) => {
			const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f.path === "string" && f.path);
			if (list.length === 0) return;
			const clamped = Math.min(Math.max(0, initialIndex | 0), list.length - 1);
			const first = list[clamped] ?? list[0];
			const entry = first && !first.startLine ? findFileHandler(first.name) : null;
			if (entry && first) {
				setPluginFile({
					file: { path: first.path, name: first.name },
					plugin: entry.plugin,
					declaration: entry.declaration,
				});
				return;
			}
			if (list.length === 1) {
				openSingleOrReuse({
					path: list[0].path,
					name: list[0].name,
					startLine: list[0].startLine,
					endLine: list[0].endLine,
				});
				return;
			}
			setPluginFile(null);
			const id = `fp-${nextPreviewSeqRef.current++}`;
			const focusSignal = focusSeqRef.current++;
			setFocusedPreviewId(id);
			setPreviewWindows((prev) => [
				...prev,
				{
					id,
					files: list.map((f) => ({ path: f.path, name: f.name, startLine: f.startLine, endLine: f.endLine })),
					activeIndex: clamped,
					cascade: prev.length % 6,
					focusSignal,
				},
			]);
		},
		[openSingleOrReuse],
	);
	useEffect(() => {
		registerFilePreviewHost({
			open: (f) => openFile(f.path, f.name, f.startLine, f.endLine),
			openList: (files, initialIndex) => openFileList(files, initialIndex ?? 0),
			isOpen: () => previewOpenRef.current || pluginFileOpenRef.current !== null,
			openFolder: (path) => {
				setPreviewFiles(null);
				setPluginFile(null);
				window.dispatchEvent(new CustomEvent("pi-open-dir", { detail: { path } }));
				window.setTimeout(() => {
					window.dispatchEvent(new CustomEvent("pi:open-folder", { detail: { path } }));
				}, 0);
			},
		});
		return () => registerFilePreviewHost(null);
	}, [openFile, openFileList]);
	// 桌面壳：系统里双击关联文件（或在终端点链接）→ 主进程把绝对路径推过来，按扩展名派发
	useEffect(() => {
		const subscribe = getDesktopOpenFilesBridge();
		if (!subscribe) return;
		return subscribe(({ files }) => {
			for (const path of files) {
				const name = path.replace(/\\/g, "/").split("/").pop() || path;
				openFile(path, name);
			}
		});
	}, [openFile]);
	// 内置浏览器的标签页右键「引用到输入框」→ 主进程转一手推过来，插成「页面 chip」（和面板里引用 / @页面 同一种）
	useEffect(() => {
		const subscribe = getDesktopBrowserReferenceBridge();
		if (!subscribe) return;
		// 订阅成功就报一声：壳拿它区分「页面加载完了」与「界面真能收」（界面由内核提供，可能是旧版）
		notifyDesktopBrowserReferenceReady();
		return subscribe((payload) => {
			const attachments = browserReferenceAttachments(payload);
			if (!attachments.length) return;
			// 输入框可能还没挂好（应用刚起来就右键）：隔一拍重试，别把用户这一次引用丢掉
			let attempts = 3;
			const deliver = () => {
				if (composeToComposer({ attachments })) return;
				if (--attempts > 0) window.setTimeout(deliver, 400);
			};
			deliver();
		});
	}, []);
	const [lightboxImage, setLightboxImage] = useState<ImageLightboxTarget | null>(null);
	const lightboxOpenRef = useRef(false);
	useEffect(() => {
		lightboxOpenRef.current = lightboxImage !== null;
	}, [lightboxImage]);
	useEffect(() => {
		registerImageLightboxHost({
			open: (target) => setLightboxImage(target),
			close: () => setLightboxImage(null),
			isOpen: () => lightboxOpenRef.current,
		});
		return () => registerImageLightboxHost(null);
	}, []);
	const [appDragOver, setAppDragOver] = useState(false);
	useEffect(() => {
		const clear = () => setAppDragOver(false);
		window.addEventListener("drop", clear, true);
		return () => window.removeEventListener("drop", clear, true);
	}, []);
	useEffect(() => {
		registerSessionSwitchSink(() => {
			setActiveGroupId(null);
			setView("chat");
		});
		return () => registerSessionSwitchSink(null);
	}, []);
	useEffect(() => {
		const open = (event: Event) => {
			const detail = (event as CustomEvent).detail;
			if (!detail || typeof detail !== "object") return;
			if (detail.create === true) {
				appModalActions.setDeviceGroupCreateOpen(true);
				return;
			}
			openDeviceGroup({
				roomId: typeof detail.roomId === "string" ? detail.roomId : undefined,
				create: detail.create === true,
				manage: detail.manage === true,
			});
			if (typeof detail.roomId === "string" && !detail.manage && !detail.create) {
				setActiveGroupId(detail.roomId);
				setView("chat");
			} else {
				setActiveGroupId(null);
				setView("devices");
			}
		};
		window.addEventListener("pi-web-ui:device-group-open", open);
		return () => window.removeEventListener("pi-web-ui:device-group-open", open);
	}, []);
	return {
		attachments,
		setAttachments,
		previewFiles,
		setPreviewFiles,
		previewIndex,
		setPreviewIndex,
		previewFile,
		previewWindows,
		focusedPreviewId,
		focusPreviewWindow,
		selectPreviewWindowFile,
		closePreviewWindow,
		pluginFile,
		setPluginFile,
		openFile,
		openFileList,
		lightboxImage,
		setLightboxImage,
		appDragOver,
		setAppDragOver,
	};
}
