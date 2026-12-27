import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ViewName } from "../components/BarItem.types";
import { useSwipeDrawer } from "../use-swipe-drawer";
import { useAppShortcuts } from "./useAppShortcuts";

export const PANEL_MIN = 180;
export const PANEL_MAX = 520;
// 右栏还要装“文件列表 + diff”（源代码管理标签），给它更宽的上限。
export const PANEL_MAX_RIGHT = 780;
export const PANEL_DEFAULT = 240;
/** 切到源代码管理标签时的最小右栏宽度：再窄就只剩一列文件名了。 */
const SCM_DOCK_MIN_W = 560;
export const RIGHT_TAB_FILES = "files";
export const RIGHT_TAB_SCM = "scm";
/** 右栏标签切换时联动的 view 变化（git ↔ chat/terminal）不应收起移动端右侧抽屉。 */
export function isRightPanelTabViewChange(prevView: string, view: string, rightTab: string): boolean {
	return (
		(prevView === "git" && (view === "chat" || view === "terminal") && rightTab !== RIGHT_TAB_SCM) ||
		(view === "git" && rightTab === RIGHT_TAB_SCM)
	);
}
const BOTTOM_TAB_TERMINAL = "host:bottom-terminal";
export type PanelSide = "left" | "right";

export const panelMax = (side: PanelSide) => (side === "right" ? PANEL_MAX_RIGHT : PANEL_MAX);
export const panelWidthKey = (side: PanelSide) => `pi-web-ui:${side}-panel-width`;

/** 读取持久化的面板宽度，越界或读取失败时回退默认值。 */
function readPanelWidth(side: PanelSide): number {
	try {
		const v = Number(localStorage.getItem(panelWidthKey(side)));
		return Number.isFinite(v) && v >= PANEL_MIN && v <= panelMax(side) ? v : PANEL_DEFAULT;
	} catch {
		return PANEL_DEFAULT;
	}
}

const panelCollapsedKey = (side: PanelSide) => `pi-web-ui:${side}-panel-collapsed`;

function savePanelCollapsed(side: PanelSide, collapsed: boolean): void {
	try {
		localStorage.setItem(panelCollapsedKey(side), collapsed ? "1" : "0");
	} catch {}
}

function readPanelCollapsed(side: PanelSide): boolean {
	try {
		return localStorage.getItem(panelCollapsedKey(side)) === "1";
	} catch {
		return false;
	}
}

/** 右栏标签的选中态由 SlotTabs 持久化，这里只读一份用于顶栏高亮。 */
function readRightDockTab(): string {
	try {
		return localStorage.getItem("pi-web-ui:rightpanel:tab") ?? RIGHT_TAB_FILES;
	} catch {
		return RIGHT_TAB_FILES;
	}
}

export interface AppViewLayoutParams {
	/** 当前主视图（由 App 持有，布局 hook 只读写）。 */
	view: ViewName;
	setView: Dispatch<SetStateAction<ViewName>>;
	/** 聊天主体是否可见（终端 / Git 抽屉不遮挡聊天区）。 */
	chatPaneVisible: boolean;
	/** 当前会话已有终端数量（打开终端抽屉前用于自动建 shell）。 */
	shellTerminalCount: number;
	createShell: () => boolean;
	sharedReadOnly: boolean;
	cwd: string;
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
	setNativeCliCreateCwd: Dispatch<SetStateAction<string | null>>;
}

export interface AppViewLayoutResult {
	leftWidth: number;
	rightWidth: number;
	resizeLeft: (w: number) => void;
	resizeRight: (w: number) => void;
	leftCollapsed: boolean;
	rightCollapsed: boolean;
	setRightCollapsed: Dispatch<SetStateAction<boolean>>;
	toggleLeft: () => void;
	toggleRight: () => void;
	drawer: "left" | "right" | null;
	setDrawer: Dispatch<SetStateAction<"left" | "right" | null>>;
	isMobile: boolean;
	layoutRef: React.RefObject<HTMLDivElement | null>;
	termDrawerOpen: boolean;
	setTermDrawerOpen: Dispatch<SetStateAction<boolean>>;
	termCollapsed: boolean;
	setTermCollapsed: Dispatch<SetStateAction<boolean>>;
	bottomTab: string;
	setBottomTab: Dispatch<SetStateAction<string>>;
	gitDrawerOpen: boolean;
	/** 右栏当前选中的标签 id（镜像 SlotTabs 选中态，并作为外部同步源传给 SlotTabs）。 */
	rightTab: string;
	zenMode: boolean;
	toggleZenMode: () => void;
	openTerminalDrawer: () => void;
	openGitDrawer: () => void;
	closeDrawer: (which: "terminal" | "git") => void;
	handleViewChange: (v: ViewName, opts?: { skipAutoCreate?: boolean }) => void;
	handleRightTabChange: (id: string) => void;
}

/**
 * App 顶层布局域：面板宽度/折叠、左右抽屉、移动端判定、终端抽屉、zen 模式与视图切换编排。
 * 所有持久化 key 与交互行为保持与拆分前完全一致。
 */
export function useAppViewLayout({
	view,
	setView,
	chatPaneVisible,
	shellTerminalCount,
	createShell,
	sharedReadOnly,
	cwd,
	pushNotice,
	setNativeCliCreateCwd,
}: AppViewLayoutParams): AppViewLayoutResult {
	const [leftWidth, setLeftWidth] = useState(() => readPanelWidth("left"));
	const [rightWidth, setRightWidth] = useState(() => readPanelWidth("right"));
	const resizeLeft = useCallback((w: number) => setLeftWidth(w), []);
	const resizeRight = useCallback((w: number) => setRightWidth(w), []);
	const [leftCollapsed, setLeftCollapsed] = useState(() => readPanelCollapsed("left"));
	const [rightCollapsed, setRightCollapsed] = useState(() => readPanelCollapsed("right"));
	// 终端 / 源码管理不再是“页面”：终端是底部全宽抽屉，源码管理是右栏的一个标签。
	const [termDrawerOpen, setTermDrawerOpen] = useState(false);
	const [termCollapsed, setTermCollapsed] = useState(false);
	const [bottomTab, setBottomTab] = useState<string>(BOTTOM_TAB_TERMINAL);
	// 右栏当前标签的镜像（SlotTabs 自己持有选中态并写 localStorage，这里同步一份用于高亮与外部指定）。
	const [rightTab, setRightTab] = useState<string>(readRightDockTab);
	const [isMobile, setIsMobile] = useState(() => window.matchMedia("(max-width: 768px)").matches);
	const [drawer, setDrawer] = useState<"left" | "right" | null>(null);
	const terminalOpenRequested = useRef(false);
	// 源码管理标签在右栏里显示着（= 顶栏 Git 高亮 / 再点一次收起）。
	// 手机上还要求右抽屉真的处于拉开状态，否则被终端抽屉顶掉/从未拉开的右抽屉会让第一次点 Git 误走“收起”分支而不打开。
	const gitDrawerOpen = !rightCollapsed && rightTab === RIGHT_TAB_SCM && (!isMobile || drawer === "right");
	const toggleLeft = useCallback(() => {
		setLeftCollapsed((v) => {
			try {
				localStorage.setItem(panelCollapsedKey("left"), v ? "0" : "1");
			} catch {}
			return !v;
		});
	}, []);
	const toggleRight = useCallback(() => {
		setRightCollapsed((v) => {
			savePanelCollapsed("right", !v);
			return !v;
		});
	}, []);
	// 右栏被收起时，顶栏 Git 不应该还亮着（源码管理已经看不见了）。
	useEffect(() => {
		if (!rightCollapsed || view !== "git") return;
		setView(termDrawerOpen ? "terminal" : "chat");
	}, [rightCollapsed, view, termDrawerOpen, setView]);
	// 切换主视图（如从左栏进入设备中心 / 画布）时自动收起移动抽屉，避免遮罩残留；
	// 例外：右栏内部在「源代码管理」与「文件列表」间切换标签时联动的 view 变化（git ↔ chat/terminal），
	// 应保留移动端右抽屉，避免从源代码管理点到文件列表时抽屉直接收起。
	const prevViewForDrawerRef = useRef(view);
	useEffect(() => {
		if (prevViewForDrawerRef.current !== view) {
			const prevView = prevViewForDrawerRef.current;
			prevViewForDrawerRef.current = view;
			setDrawer((cur) => {
				if (cur !== "right") return null;
				return isRightPanelTabViewChange(prevView, view, rightTab) ? cur : null;
			});
		}
	}, [view, rightTab]);
	const layoutRef = useRef<HTMLDivElement | null>(null);
	useEffect(() => {
		const open = () => {
			setView("chat");
			setRightCollapsed(false);
			if (isMobile) setDrawer("right");
		};
		window.addEventListener("pi:desktop-open", open);
		return () => window.removeEventListener("pi:desktop-open", open);
	}, [isMobile, setView]);
	// 监听 open_path_result(dir) 派发的 pi-open-dir 事件，打开右侧文件面板并切到文件标签
	useEffect(() => {
		const onOpenDir = (ev: Event) => {
			const path = (ev as CustomEvent<{ path?: string }>).detail?.path;
			if (typeof path !== "string" || !path) return;
			if (isMobile) {
				setDrawer("right");
			} else {
				setRightCollapsed(false);
				try {
					localStorage.setItem(panelCollapsedKey("right"), "0");
				} catch {}
			}
			setRightTab(RIGHT_TAB_FILES);
			window.dispatchEvent(
				new CustomEvent("pi:select-slot-tab", { detail: { group: "rightpanel", id: RIGHT_TAB_FILES } }),
			);
		};
		window.addEventListener("pi-open-dir", onOpenDir);
		return () => window.removeEventListener("pi-open-dir", onOpenDir);
	}, [isMobile]);
	useEffect(() => {
		const mq = window.matchMedia("(max-width: 768px)");
		const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);
	useSwipeDrawer({
		enabled: isMobile && view !== "canvas",
		open: drawer,
		onOpenChange: setDrawer,
		container: layoutRef,
		backdropSelector: ".drawer-backdrop.persistent",
	});
	// 终端面板挂载后若仍没有 shell，补建一次；view 或终端数变化时取消待建请求。
	useEffect(() => {
		if (!terminalOpenRequested.current) return;
		if (view !== "terminal" || shellTerminalCount !== 0) {
			terminalOpenRequested.current = false;
			return;
		}
		if (createShell()) terminalOpenRequested.current = false;
	}, [shellTerminalCount, createShell, view]);

	/** 打开终端抽屉。view 跟着切到 terminal，顶栏 / 左侧 dock 的高亮才能对上（聊天区不受影响）。 */
	const openTerminalDrawer = useCallback(() => {
		terminalOpenRequested.current = shellTerminalCount === 0;
		if (terminalOpenRequested.current && createShell()) terminalOpenRequested.current = false;
		setTermDrawerOpen(true);
		setTermCollapsed(false);
		setBottomTab(BOTTOM_TAB_TERMINAL);
		setView("terminal");
		setDrawer(null);
		// 在用户点击打开终端的同步手势栈内直接聚焦已挂载的 xterm 隐藏输入框，以便移动端自动唤起输入法
		const ta = document.querySelector<HTMLTextAreaElement>(
			".term-drawer .term-pane:not(.hidden) .xterm-helper-textarea",
		);
		if (ta) ta.focus();
	}, [shellTerminalCount, createShell, setView]);

	/** 源码管理是右栏的一个标签：打开（必要时展开右栏）并选中它。 */
	const openGitDrawer = useCallback(() => {
		setRightTab(RIGHT_TAB_SCM);
		setRightCollapsed(false);
		savePanelCollapsed("right", false);
		// 右栏 240px 装不下“文件列表 + diff”，直接给到够用的宽度（用户之后还能拖）。
		setRightWidth((w) => (w < SCM_DOCK_MIN_W ? SCM_DOCK_MIN_W : w));
		// 标签选中态住在 SlotTabs 里，靠既有的切换事件告诉它。
		window.dispatchEvent(new CustomEvent("pi:select-slot-tab", { detail: { group: "rightpanel", id: RIGHT_TAB_SCM } }));
		setView("git");
		setDrawer(isMobile ? "right" : null);
	}, [isMobile, setView]);

	/** 关掉一个抽屉；如果当前 view 正是它，交给另一个还开着的抽屉，否则回聊天。 */
	const closeDrawer = useCallback(
		(which: "terminal" | "git") => {
			if (which === "terminal") setTermDrawerOpen(false);
			else {
				// 源码管理不是独立抽屉：把它收起来 = 收起整个右栏（文件树一起下）。
				setRightCollapsed(true);
				savePanelCollapsed("right", true);
				if (isMobile) setDrawer(null);
			}
			setView((prev) => {
				if (which === "terminal" && prev === "terminal") return gitDrawerOpen ? "git" : "chat";
				if (which === "git" && prev === "git") return termDrawerOpen ? "terminal" : "chat";
				return prev;
			});
		},
		[termDrawerOpen, gitDrawerOpen, setView, isMobile],
	);

	const handleViewChange = useCallback(
		(v: ViewName, opts?: { skipAutoCreate?: boolean }) => {
			if (sharedReadOnly && v !== "chat" && v !== "devices") {
				pushNotice("info", "This conversation is open in read-only mode.");
				return;
			}
			if (v === "native-cli") {
				setNativeCliCreateCwd(cwd);
				return;
			}
			// 终端 / Git 不是“页面”而是抽屉，两者可以并存；view 跟着抽屉走，只为了高亮。
			if (v === "terminal" || v === "git") {
				// 同一个按钮既是开也是关：面板已经开着再点一次就收起（两个面板可以并存，所以按各自的
				// 开关判断，而不是"当前 view 是不是它"）。从 native CLI 运行命令走 skipAutoCreate，
				// 那是"去终端看输出"，不能把已经开着的面板关掉。
				const alreadyOpen = v === "terminal" ? termDrawerOpen : gitDrawerOpen;
				const keepOpen = v === "terminal" && opts?.skipAutoCreate;
				if (alreadyOpen && !keepOpen) {
					closeDrawer(v);
					setDrawer(null);
					return;
				}
				if (v === "terminal") {
					if (opts?.skipAutoCreate) {
						terminalOpenRequested.current = false;
						setTermDrawerOpen(true);
						setTermCollapsed(false);
						setBottomTab(BOTTOM_TAB_TERMINAL);
						setView("terminal");
					} else {
						openTerminalDrawer();
					}
					setDrawer(null);
				} else {
					openGitDrawer();
				}
				return;
			}
			// 回聊天页时顺手把两个抽屉都收起来，避免“回到对话但还剩半个抽屉”。
			if (v === "chat") {
				setTermDrawerOpen(false);
			}
			setView(v);
			setDrawer(null);
		},
		[
			sharedReadOnly,
			pushNotice,
			cwd,
			setNativeCliCreateCwd,
			openTerminalDrawer,
			openGitDrawer,
			termDrawerOpen,
			gitDrawerOpen,
			closeDrawer,
			setView,
		],
	);

	/** 右栏标签切换：同步顶栏高亮并让 view 跟随 Git 标签开合。 */
	const handleRightTabChange = useCallback(
		(id: string) => {
			setRightTab(id);
			if (rightCollapsed) return;
			setView((prev) => {
				if (id === RIGHT_TAB_SCM) return prev === "terminal" ? prev : "git";
				return prev === "git" ? (termDrawerOpen ? "terminal" : "chat") : prev;
			});
		},
		[rightCollapsed, termDrawerOpen, setView],
	);

	const { zenMode, toggleZenMode } = useAppShortcuts({
		view,
		setView,
		drawer,
		setDrawer,
		termDrawerOpen,
		gitDrawerOpen,
		openTerminalDrawer,
		openGitDrawer,
		closeDrawer,
	});

	return {
		leftWidth,
		rightWidth,
		resizeLeft,
		resizeRight,
		leftCollapsed,
		rightCollapsed,
		setRightCollapsed,
		toggleLeft,
		toggleRight,
		drawer,
		setDrawer,
		isMobile,
		layoutRef,
		termDrawerOpen,
		setTermDrawerOpen,
		termCollapsed,
		setTermCollapsed,
		bottomTab,
		setBottomTab,
		gitDrawerOpen,
		rightTab,
		zenMode,
		toggleZenMode,
		openTerminalDrawer,
		openGitDrawer,
		closeDrawer,
		handleViewChange,
		handleRightTabChange,
	};
}
