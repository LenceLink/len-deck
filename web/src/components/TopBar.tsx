import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BrandDeviceMenu } from "./BrandDeviceMenu";
import {
	FiArrowLeft,
	FiBox,
	FiChevronDown,
	FiDownload,
	FiEdit2,
	FiFeather,
	FiFolder,
	FiFolderPlus,
	FiGitBranch,
	FiGithub,
	FiMenu,
	FiSearch,
	FiSun,
	FiPlus,
	FiRefreshCw,
	FiSettings,
	FiLayers,
	FiLink,
	FiTerminal,
} from "react-icons/fi";
import {
	LuFlaskConical,
	LuFolderGit2,
	LuFolderTree,
	LuLanguages,
	LuMessageSquareDashed,
	LuMonitorSmartphone,
	LuSquareTerminal,
	LuWorkflow,
} from "./extra-icons";
import type { ChatState } from "../chat/chat-types";
import type { CommandDef } from "../types";
import { Dropdown, DropdownItem } from "./Dropdown";
import type { ViewName } from "./BarItem";
import { BrowserControl, BrowserControlModal } from "./BrowserControl";
import { BROWSER_PAGE_TOOL_NAME } from "../../../shared/tool-names.js";
import { PluginIcon } from "../plugin-icon";
import { pluginDisplayName } from "../plugin-name";
import { formatCostDisplay } from "../cost-format";
import { isZhLocale, useI18n, localeShort } from "../i18n";
import {
	isPluginViewItem,
	REQUIRED_TOPBAR_ITEM_IDS,
	restoreUiItem,
	setPluginViewOrder,
	setPluginViewPinned,
	type UiSlotEntry,
	type UiSlotId,
} from "../ui-slots";
import { fitTopbar, MOBILE_ASIDE_TOPBAR_IDS, sortOverflowMenuItems } from "../topbar-fit";
import { openContextMenu } from "../context-menu-state";
import { appSend, useEngineCapabilities, useIsDsh } from "../app-globals";
import { PluginMenu } from "./PluginMenu";
import { LocaleModal } from "./LocaleModal";
import { focusComposer } from "../composer-bridge";
import { TopbarOverflowMenu, useIsMobileTopbar } from "./TopbarOverflowMenu";
import { isDesktopShell } from "../desktop";
import { BarItem } from "./BarItem";
import { EnginePicker } from "./EnginePicker";
import { WindowControls } from "./WindowControls";
import { useTopbarUpdate } from "./topbar/use-topbar-update";
import { resolveUpdateDisplayVersion } from "./topbar/update-version";
import { useTopbarDrag } from "./topbar/use-topbar-drag";
import { useChatActions } from "../chat-actions-context";

const NOOP = () => {};

interface TopBarProps {
	chat: ChatState;
	terminal: {
		create: (meta: {
			id: string;
			conversationId: string;
			title: string;
			cwd: string;
			cols: number;
			rows: number;
			running: boolean;
			exitCode: number | null;
			command?: CommandDef;
		}) => void;
		restart: (id: string) => void;
		select?: (id: string) => void;
	};
	view: ViewName;
	/** 终端 / 源码管理是开关式面板：高亮跟着"开着没有"走，不再只看当前 view。 */
	termOpen?: boolean;
	gitOpen?: boolean;
	onViewChange: (view: ViewName, opts?: { skipAutoCreate?: boolean }) => void;
	plugins: {
		id: string;
		name: string;
		nameEn?: string;
		icon?: string;
		iconSvg?: string;
		version?: string;
		description?: string;
		descriptionEn?: string;
		error?: string;
		view?: boolean;
	}[];
	uiPrimary?: UiSlotEntry[];
	uiOverflow?: UiSlotEntry[];
	/** 「更多」菜单排序用的布局序号（含隐藏条目的真实位置）；不传则退回可见项拼接序号。 */
	uiTopbarRank?: ReadonlyMap<string, number>;
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	uiContextTopbar?: UiSlotEntry[];
	onOpenPanel?: (side: "left" | "right") => void;
	onOpenSettings?: () => void;
	onManagePlugins?: () => void;
	onOpenBgTasks?: () => void;
	/** Open the global search panel (sessions / projects / workspace files). */
	onOpenGlobalSearch?: () => void;
	themes: {
		id: string;
		name: string;
		builtin: boolean;
		nameEn?: string;
		group?: "classic" | "builtin";
		scheme?: "dark" | "light";
	}[];
	theme: string | null;
	onThemeChange: (id: string | null) => void;
	reloadThemes: () => void;
	onOpenIconEdit?: () => void;
	zenMode?: boolean;
	onToggleZenMode?: () => void;
	onOpenSandboxModal?: () => void;
	/** 打开「新建 CLI 对话」弹窗（cwd 可选，默认当前工作目录）。 */
	onCreateCli?: (cwd?: string) => void;
	/** 打开项目选择器：由 App 持有单实例，顶栏 / 停靠栏 / cwd chip 共用。 */
	onOpenProjectPicker?: () => void;
	isProjectPickerOpen?: boolean;
	onOpenRemoteAccess?: (el: HTMLElement) => void;
	isRemoteAccessOpen?: boolean;
}

export const TopBar = memo(function TopBar({
	chat,
	terminal,
	view,
	termOpen = false,
	gitOpen = false,
	plugins,
	uiPrimary,
	uiOverflow,
	uiTopbarRank,
	uiContextTopbar,
	onUiAction: onUiActionProp,
	onViewChange,
	onOpenPanel: onOpenPanelProp,
	onOpenSettings: onOpenSettingsProp,
	onManagePlugins: onManagePluginsProp,
	onOpenBgTasks: onOpenBgTasksProp,
	onOpenGlobalSearch: onOpenGlobalSearchProp,
	themes,
	theme,
	onThemeChange,
	reloadThemes,
	onOpenIconEdit: onOpenIconEditProp,
	zenMode,
	onToggleZenMode: onToggleZenModeProp,
	onOpenSandboxModal: onOpenSandboxModalProp,
	onCreateCli: onCreateCliProp,
	onOpenProjectPicker: onOpenProjectPickerProp,
	isProjectPickerOpen = false,
	onOpenRemoteAccess,
	isRemoteAccessOpen = false,
}: TopBarProps) {
	const actions = useChatActions();
	const onUiAction = onUiActionProp ?? actions?.onUiAction;
	const onOpenPanel = onOpenPanelProp ?? actions?.onOpenPanel;
	const onOpenSettings = onOpenSettingsProp ?? actions?.onOpenSettings;
	const onManagePlugins = onManagePluginsProp ?? actions?.onManagePlugins;
	const onOpenBgTasks = onOpenBgTasksProp ?? actions?.onOpenBgTasks;
	const onOpenGlobalSearch = onOpenGlobalSearchProp ?? actions?.onOpenGlobalSearch;
	const onOpenIconEdit = onOpenIconEditProp ?? actions?.onOpenIconEdit;
	const onToggleZenMode = onToggleZenModeProp ?? actions?.onToggleZenMode;
	const onOpenSandboxModal = onOpenSandboxModalProp ?? actions?.onOpenSandboxModal;
	const onCreateCli = onCreateCliProp ?? actions?.onCreateCli;
	const onOpenProjectPicker = onOpenProjectPickerProp ?? actions?.onOpenProjectPicker;
	const { locale, setLocale, t, packs } = useI18n();
	const [topbarMenuOpen, setTopbarMenuOpen] = useState(false);
	const [browserPanelOpen, setBrowserPanelOpen] = useState(false);
	const [pluginMenuAnchor, setPluginMenuAnchor] = useState<{ rect: DOMRect; el: HTMLElement } | null>(null);
	const isDsh = useIsDsh();
	const capabilities = useEngineCapabilities();
	const supportsEphemeral = Boolean(capabilities.ephemeralChat !== false && !isDsh);
	const cwdClickTimerRef = useRef<number | null>(null);
	useEffect(() => {
		return () => {
			if (cwdClickTimerRef.current !== null) {
				window.clearTimeout(cwdClickTimerRef.current);
			}
		};
	}, []);
	const moreBtnRef = useRef<HTMLButtonElement>(null);
	const tabOn = (tab: string) => !chat.tabs || tab === "chat" || chat.tabs.includes(tab);
	/**
	 * 是否显示「对话」回退标签。聊天区一直是中间那一块，终端 / 源码管理只是面板打开
	 * （再点一次同一个按钮就收起），所以这两个抽屉下不需要一个"回对话"的标签；
	 * canvas / 设备 / 工作树 / 插件页才是真的换页，那时候要留一个回来。
	 */
	const chatTabVisible = view !== "chat" && view !== "native-cli" && view !== "terminal" && view !== "git";
	const pinnedOverflowItems = [...(uiOverflow ?? [])].filter(
		(it) => !(it.source === "host" && it.id === "host:brand") && !isPluginViewItem(it),
	);
	const pluginMenuRows = plugins.map((p) => ({ ...p, name: pluginDisplayName(p, locale) }));
	const pinnedPluginIds = new Set(
		[...(uiPrimary ?? []), ...(uiOverflow ?? [])]
			.filter((e) => isPluginViewItem(e) && !e.hidden)
			.map((e) => e.source.slice("plugin:".length)),
	);
	const pluginOrderRank = new Map((chat.settings?.uiLayout?.order ?? []).map((id, index) => [id, index]));
	const orderedPluginIds = plugins
		.map((plugin, index) => ({ id: plugin.id, index }))
		.sort(
			(a, b) =>
				(pluginOrderRank.get(`${a.id}:__view`) ?? 1_000_000 + a.index) -
				(pluginOrderRank.get(`${b.id}:__view`) ?? 1_000_000 + b.index),
		)
		.map((plugin) => plugin.id);
	const FALLBACK_TOPBAR_IDS = [
		"host:history",
		"host:brand",
		"host:worktrees",
		"host:engine",
		"host:open-project",
		"host:chat",
		"host:terminal",
		"host:git",
		"host:canvas",
		"host:plugins",
		"host:search",
		"host:browser",
		"host:tasks",
		"host:zen-mode",
		"host:device-center",
		"host:remote-access",
		"host:settings",
		"host:reload",
		"host:language",
		"host:theme",
		"host:update",
		"host:github",
		"host:new-chat",
		"host:new-ephemeral-chat",
		"host:new-sandbox",
		"host:new-cli-chat",
		"host:files",
	];
	const topEntries: { id: string; entry: UiSlotEntry | null }[] =
		uiPrimary !== undefined
			? uiPrimary.map((e) => ({ id: e.id, entry: e }))
			: FALLBACK_TOPBAR_IDS.map((id) => ({ id, entry: null }));
	const brokenViewEntries: UiSlotEntry[] = (tabOn("plugins") ? plugins : [])
		.filter((p) => p.view !== false && p.error && !topEntries.some((e) => e.id === `${p.id}:__view`))
		.map(
			(p) =>
				({
					id: `${p.id}:__view`,
					slot: "topbar.primary",
					source: `plugin:${p.id}`,
					label: pluginDisplayName(p, locale),
					kind: "view",
					view: `plugin:${p.id}`,
					order: 23,
					align: "end",
					hidden: false,
					userOverrides: [],
					arrangedBy: [],
				}) as UiSlotEntry,
		);
	const dispatchHostOverflow = (entry: UiSlotEntry): boolean => {
		if (entry.source !== "host") return false;
		switch (entry.id) {
			case "host:history":
				onOpenPanel?.("left");
				return true;
			case "host:files":
				onOpenPanel?.("right");
				return true;
			case "host:new-chat":
				onViewChange("chat");
				appSend({ type: "new_chat" });
				focusComposer();
				return true;
			case "host:new-ephemeral-chat":
				onViewChange("chat");
				appSend({ type: "new_chat", ephemeral: true });
				focusComposer();
				return true;
			case "host:new-sandbox":
				onOpenSandboxModal?.();
				return true;
			case "host:new-cli-chat":
				onCreateCli?.();
				return true;
			case "host:open-project":
				onOpenProjectPicker?.();
				return true;
			case "host:search":
				onOpenGlobalSearch?.();
				return true;
			case "host:tasks":
				onOpenBgTasks?.();
				return true;
			case "host:zen-mode":
				onToggleZenMode?.();
				return true;
			case "host:worktrees":
				onViewChange("worktrees");
				return true;
			case "host:device-center":
				onViewChange("devices");
				return true;
			case "host:settings":
				onOpenSettings?.();
				return true;
			case "host:reload":
				window.location.reload();
				return true;
			case "host:plugins":
				setPluginMenuAnchor(
					moreBtnRef.current ? { rect: moreBtnRef.current.getBoundingClientRect(), el: moreBtnRef.current } : null,
				);
				return true;
			default:
				return false;
		}
	};

	const openItemMenu = (e: React.MouseEvent, id: string, label: string) => {
		e.preventDefault();
		e.stopPropagation();
		const layout = chat.settings?.uiLayout;
		const setItemSlot = (targetSlot: UiSlotId) => {
			const slots = { ...layout?.slots, [id]: targetSlot };
			const align = { ...layout?.align };
			if ((targetSlot === "sidebar.left" || targetSlot === "sidebar.right") && !align[id]) {
				align[id] = "center";
			}
			appSend({ type: "set_settings", uiLayout: { ...layout, slots, ...(align[id] ? { align } : {}) } });
		};
		const hideItem = () => {
			const hidden = new Set(layout?.hidden ?? []);
			hidden.add(id);
			const shown = (layout?.shown ?? []).filter((x) => x !== id);
			appSend({ type: "set_settings", uiLayout: { ...layout, hidden: [...hidden], shown } });
		};
		const restoreItem = () => {
			appSend({ type: "set_settings", uiLayout: restoreUiItem(layout, id) });
		};
		const menuEntries: UiSlotEntry[] = [
			{
				id: "host:move-bottom",
				slot: "contextmenu.topbar",
				source: "host",
				label: t("moveToBottom"),
				kind: "action",
				order: 10,
				align: "start",
				hidden: false,
				userOverrides: [],
				arrangedBy: [],
			},
			{
				id: "host:move-left",
				slot: "contextmenu.topbar",
				source: "host",
				label: t("moveToLeft"),
				kind: "action",
				order: 20,
				align: "start",
				hidden: false,
				userOverrides: [],
				arrangedBy: [],
			},
			{
				id: "host:move-right",
				slot: "contextmenu.topbar",
				source: "host",
				label: t("moveToRight"),
				kind: "action",
				order: 30,
				align: "start",
				hidden: false,
				userOverrides: [],
				arrangedBy: [],
			},
		];
		if (!REQUIRED_TOPBAR_ITEM_IDS.has(id)) {
			menuEntries.push({
				id: "host:hide-item",
				slot: "contextmenu.topbar",
				source: "host",
				label: t("uiLayoutHide"),
				kind: "action",
				order: 40,
				align: "start",
				hidden: false,
				userOverrides: [],
				arrangedBy: [],
			});
		}
		const hasCustomization = Boolean(
			layout?.slots?.[id] || layout?.labels?.[id] || layout?.align?.[id] || layout?.order?.includes(id),
		);
		if (hasCustomization) {
			menuEntries.push({
				id: "host:restore-item",
				slot: "contextmenu.topbar",
				source: "host",
				label: t("uiLayoutRestore"),
				kind: "action",
				order: 50,
				align: "start",
				hidden: false,
				userOverrides: [],
				arrangedBy: [],
			});
		}
		if (uiContextTopbar && uiContextTopbar.length > 0) {
			menuEntries.push(...uiContextTopbar);
		}
		openContextMenu({
			x: e.clientX,
			y: e.clientY,
			slot: "contextmenu.topbar",
			target: { id, label },
			entries: menuEntries,
			onHostAction: (entry) => {
				if (entry.id === "host:move-bottom") setItemSlot("bottombar");
				else if (entry.id === "host:move-left") setItemSlot("sidebar.left");
				else if (entry.id === "host:move-right") setItemSlot("sidebar.right");
				else if (entry.id === "host:hide-item") hideItem();
				else if (entry.id === "host:restore-item") restoreItem();
			},
		});
	};
	const [langOpen, setLangOpen] = useState(false);
	const [themeOpen, setThemeOpen] = useState(false);
	const [localeModalOpen, setLocaleModalOpen] = useState(false);
	const {
		renderUpdateBody,
		renderAllUpdatesBody,
		updatesCount,
		managed,
		appVersion,
		shownVersion,
		updateWaiting,
		waitingVersion,
		updateOpen,
		setUpdateOpen,
		desktopUpdater,
		inDesktopShell,
	} = useTopbarUpdate(chat, terminal, onViewChange);

	const isMobile = useIsMobileTopbar();
	const hostNodes: Record<string, ReactNode> = {
		"host:brand": <BrandDeviceMenu />,
		"host:worktrees": chat.state?.worktree ? (
			<button
				type="button"
				className={`tb-tab${view === "worktrees" ? " active" : ""}`}
				title={t("worktreeViewTitle")}
				onClick={() => onViewChange("worktrees")}
			>
				<LuFolderGit2 />
				<span>{t("worktreeViewTitle")}</span>
			</button>
		) : null,
		"host:open-project": (
			<button type="button" className="chip open-project" data-tip={t("openProject")} onClick={onOpenProjectPicker}>
				<FiFolderPlus />
				<span className="chip-sub">{t("openProject")}</span>
			</button>
		),
		"host:history": tabOn("history") ? (
			<button
				type="button"
				className="panel-toggle"
				data-tip={t("openHistory")}
				aria-label={t("openHistory")}
				onClick={() => onOpenPanel?.("left")}
			>
				<FiMenu />
			</button>
		) : null,
		"host:files": tabOn("files") ? (
			<button
				type="button"
				className="panel-toggle has-label"
				data-tip={t("openFiles")}
				aria-label={t("openFiles")}
				onClick={() => onOpenPanel?.("right")}
			>
				<LuFolderTree />
				<span>{t("openFiles")}</span>
			</button>
		) : null,
		// 顶栏的 CLI 入口是独立条目 host:new-cli-chat，这里只留「新对话」。
		"host:new-chat": tabOn("new-chat") ? (
			<button
				type="button"
				className="chip newchat"
				data-tip={t("newChatTip")}
				onClick={() => {
					onViewChange("chat");
					appSend({ type: "new_chat" });
					focusComposer();
				}}
			>
				<FiPlus />
				<span>{t("newChat")}</span>
			</button>
		) : null,
		"host:new-ephemeral-chat": !supportsEphemeral ? null : (
			<button
				type="button"
				className="chip newchat ephemeral-chat-btn"
				data-tip={t("newChatEphemeralTip")}
				onClick={() => {
					onViewChange("chat");
					appSend({ type: "new_chat", ephemeral: true });
					focusComposer();
				}}
			>
				<LuMessageSquareDashed />
				<span>{t("newChatEphemeral")}</span>
			</button>
		),
		"host:new-sandbox": (
			<button
				type="button"
				className="chip newchat sandbox-chip"
				data-tip={t("newSandboxTip")}
				aria-label={t("newSandboxTip")}
				onClick={() => onOpenSandboxModal?.()}
			>
				<LuFlaskConical />
				<span>{t("newSandbox")}</span>
			</button>
		),
		// 独立栏位条目：可在图标编辑面板里拖到其它栏或隐藏
		"host:new-cli-chat": onCreateCli ? (
			<button
				type="button"
				className="chip new-cli-chat"
				data-tip={t("nativeCliCreate")}
				aria-label={t("nativeCliCreate")}
				onClick={() => onCreateCli()}
			>
				<LuSquareTerminal />
				<span>{t("nativeCli")}</span>
			</button>
		) : null,
		// 二级全屏页统一由顶栏最左固定返回键（.tb-back-chat）承担，不再通过 host:chat 槽位重复渲染。
		"host:chat": null,
		"host:native-cli": null,
		"host:terminal": tabOn("terminal") ? (
			<button
				type="button"
				role="tab"
				aria-selected={termOpen}
				className={`tb-tab${termOpen ? " active" : ""}`}
				data-tip={t("terminal")}
				onClick={() => onViewChange("terminal")}
			>
				<FiTerminal />
				<span>{t("terminal")}</span>
			</button>
		) : null,
		"host:git": tabOn("git") ? (
			<button
				type="button"
				role="tab"
				aria-selected={gitOpen}
				className={`tb-tab${gitOpen ? " active" : ""}`}
				data-tip={t("scmTab")}
				onClick={() => onViewChange("git")}
			>
				<FiGitBranch />
				<span>{t("scmTab")}</span>
			</button>
		) : null,
		"host:canvas": tabOn("canvas") ? (
			<button
				type="button"
				role="tab"
				aria-selected={view === "canvas"}
				className={`tb-tab${view === "canvas" ? " active" : ""}`}
				data-tip={t("canvasTab")}
				onClick={() => onViewChange("canvas")}
			>
				<LuWorkflow />
				<span>{t("canvasTab")}</span>
			</button>
		) : null,
		"host:plugins": (
			<button
				type="button"
				className="chip"
				data-tip={t("pluginMenuTitle")}
				aria-haspopup="menu"
				aria-expanded={pluginMenuAnchor !== null}
				onClick={(e) => {
					const el = e.currentTarget;
					setPluginMenuAnchor((prev) => (prev?.el === el ? null : { rect: el.getBoundingClientRect(), el }));
				}}
			>
				<FiBox aria-hidden />
				<span className="chip-sub">{t("pluginMenuTitle")}</span>
			</button>
		),
		"host:search": (
			<button type="button" className="chip" data-tip={t("searchGlobalTip")} onClick={onOpenGlobalSearch}>
				<FiSearch />
				<span className="chip-sub">{t("searchGlobal")}</span>
			</button>
		),
		"host:browser":
			isDesktopShell() || !(chat.settings?.disabledAgentTools?.includes(BROWSER_PAGE_TOOL_NAME) ?? false) ? (
				<BrowserControl onActivate={() => setTopbarMenuOpen(false)} onOpenPanel={() => setBrowserPanelOpen(true)} />
			) : null,
		"host:tasks": (
			<button type="button" className="chip bg-task-chip" data-tip={t("bgTasksTip")} onClick={onOpenBgTasks}>
				<FiLayers />
				<span className="chip-sub">{t("bgTasks")}</span>
				{chat.bgServers.length > 0 && <span className="bg-task-badge">{chat.bgServers.length}</span>}
			</button>
		),
		"host:zen-mode": (
			<button
				type="button"
				className={`chip chip-zen${zenMode ? " active" : ""}`}
				data-tip={t("zenModeTip")}
				onClick={onToggleZenMode}
				aria-label={t("zenMode")}
				aria-pressed={zenMode}
			>
				<FiFeather />
				<span className="chip-sub">{t("zenMode")}</span>
			</button>
		),
		"host:reload": (
			<button
				type="button"
				className="chip"
				data-tip={t("reloadPageTip")}
				aria-label={t("reloadPage")}
				onClick={() => window.location.reload()}
			>
				<FiRefreshCw />
				<span className="chip-sub">{t("reloadPage")}</span>
			</button>
		),
		"host:device-center": (
			<button
				type="button"
				className="chip"
				data-tip={t("deviceCenterTip")}
				onClick={() => onViewChange("devices")}
				aria-pressed={view === "devices"}
			>
				<LuMonitorSmartphone />
				<span className="chip-sub">{t("deviceCenter")}</span>
			</button>
		),
		"host:remote-access": (
			<button
				type="button"
				className={`chip remote-access-entry${isRemoteAccessOpen ? " active" : ""}`}
				data-tip={t("remoteAccessTip")}
				aria-label={t("remoteAccess")}
				aria-haspopup="dialog"
				aria-expanded={isRemoteAccessOpen}
				onClick={(e) => onOpenRemoteAccess?.(e.currentTarget)}
			>
				<FiLink />
				<span className="chip-sub">{t("remoteAccess")}</span>
			</button>
		),
		"host:settings": (
			<button type="button" className="chip" data-tip={t("settingsTitle")} onClick={() => onOpenSettings?.()}>
				<FiSettings />
				<span className="chip-sub">{t("settings")}</span>
			</button>
		),
		"host:language": (
			<Dropdown
				trigger={
					<>
						<LuLanguages />
						<span className="chip-sub">{localeShort(locale)}</span>
					</>
				}
				tip={t("language")}
				open={langOpen}
				onOpenChange={setLangOpen}
				caret={false}
			>
				<div className="dd-header">{t("language")}</div>
				{packs.map((l) => (
					<DropdownItem
						key={l.code}
						active={locale === l.code}
						onClick={() => {
							setLocale(l.code);
							setLangOpen(false);
						}}
					>
						{l.nativeName}
					</DropdownItem>
				))}
				<DropdownItem
					onClick={() => {
						setLangOpen(false);
						setTopbarMenuOpen(false);
						setLocaleModalOpen(true);
					}}
				>
					<FiDownload /> {t("localeGetMore")}
				</DropdownItem>
			</Dropdown>
		),
		"host:theme": (
			<Dropdown
				trigger={
					<>
						<FiSun />
						<span className="chip-sub">{t("theme")}</span>
					</>
				}
				tip={t("theme")}
				open={themeOpen}
				caret={false}
				onOpenChange={(v) => {
					setThemeOpen(v);
					if (v && themes.length === 0) reloadThemes();
				}}
			>
				{(() => {
					const classics = themes.filter((th) => th.group === "classic");
					const builtins = themes.filter((th) => th.group !== "classic");
					const themeLabel = (th: (typeof themes)[number]) => {
						const base = isZhLocale(locale) ? th.name : (th.nameEn ?? th.name);
						const scheme = th.scheme === "light" ? t("themeLight") : th.scheme === "dark" ? t("themeDark") : "";
						if (!scheme) return base;
						return isZhLocale(locale) ? `${base}（${scheme}）` : `${base} (${scheme})`;
					};
					return (
						<>
							{classics.length > 0 && (
								<>
									<div className="dd-header">{t("themeGroupClassics")}</div>
									{classics.map((th) => (
										<DropdownItem
											key={th.id}
											active={theme === th.id}
											onClick={() => {
												onThemeChange(th.id);
												setThemeOpen(false);
											}}
										>
											{themeLabel(th)}
										</DropdownItem>
									))}
								</>
							)}
							<div className="dd-header">{classics.length > 0 ? t("themeGroupBuiltin") : t("theme")}</div>
							<DropdownItem
								active={theme === null}
								onClick={() => {
									onThemeChange(null);
									setThemeOpen(false);
								}}
							>
								{t("themeDefault")}
							</DropdownItem>
							{builtins.map((th) => (
								<DropdownItem
									key={th.id}
									active={theme === th.id}
									onClick={() => {
										onThemeChange(th.id);
										setThemeOpen(false);
									}}
								>
									{themeLabel(th)}
								</DropdownItem>
							))}
						</>
					);
				})()}
			</Dropdown>
		),
		"host:update": managed ? (
			<span className="chip" data-tip={t("updatesManaged")}>
				<FiDownload />
				<span className="chip-sub">
					v{resolveUpdateDisplayVersion({ managed: true, updateCurrent: chat.update?.current, appVersion }) ?? "…"}
				</span>
			</span>
		) : (
			<Dropdown
				trigger={
					<>
						<FiDownload />
						<span className="chip-sub">v{shownVersion ?? "…"}</span>
						{updateWaiting && (
							<span
								className="update-dot"
								title={t("updateAvailable", {
									version: waitingVersion ?? "",
								})}
							/>
						)}
						{updatesCount > 0 && <span className="update-badge">{t("updatesAllBadge", { n: updatesCount })}</span>}
					</>
				}
				tip={t("update")}
				open={updateOpen}
				caret={false}
				onOpenChange={(v) => {
					setUpdateOpen(v);
					if (v) {
						// 桌面版只回到主进程的快照（不重复打网络），网页/CLI 才去查 npm。
						if (inDesktopShell) desktopUpdater.refresh();
						else appSend({ type: "check_update" });
						appSend({ type: "check_updates_all" });
					}
				}}
				fit
			>
				<div className="dd-header">{t("update")}</div>
				{renderUpdateBody()}
				{renderAllUpdatesBody()}
			</Dropdown>
		),
		"host:github": (
			<a
				className="chip github"
				href="https://github.com/LenceLink/len-deck"
				target="_blank"
				rel="noreferrer noopener"
				data-tip={t("githubRepo")}
			>
				<FiGithub />
			</a>
		),
		"host:conn": (
			<span className="chip" data-tip={chat.status}>
				<span className={`status-dot ${chat.status === "open" ? "ok" : "busy"}`} />
				<span className="chip-sub">{chat.status}</span>
			</span>
		),
		"host:engine": <EnginePicker direction="down" align="left" caret={false} bar="top" />,
		"host:ctx": (
			<span className="chip" data-tip={t("contextUsage")}>
				<span className="chip-sub">
					{(chat.state?.stats?.contextUsage?.tokens ?? 0) > 0
						? `${chat.state?.stats?.contextUsage?.tokens}`
						: t("contextUsage")}
				</span>
			</span>
		),
		"host:cost": (() => {
			const chipCost = formatCostDisplay(chat.state?.stats?.cost ?? 0, { fixedDigits: 4 });
			return (
				<span className="chip" data-tip={chipCost.tooltip || t("cumulativeCost")}>
					<span className="chip-sub">
						{chipCost.symbol}
						{chipCost.value}
					</span>
				</span>
			);
		})(),
		"host:cwd": (
			<button
				type="button"
				className="chip"
				data-tip={chat.state?.cwd ?? ""}
				onClick={() => {
					if (cwdClickTimerRef.current !== null) {
						window.clearTimeout(cwdClickTimerRef.current);
						cwdClickTimerRef.current = null;
					}
					cwdClickTimerRef.current = window.setTimeout(() => {
						onOpenProjectPicker?.();
						cwdClickTimerRef.current = null;
					}, 220);
				}}
				onDoubleClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					if (cwdClickTimerRef.current !== null) {
						window.clearTimeout(cwdClickTimerRef.current);
						cwdClickTimerRef.current = null;
					}
					appSend({ type: "new_chat" });
					focusComposer();
				}}
			>
				<FiFolder />
				<span className="chip-sub">{chat.state?.cwd?.split(/[/\\]/).pop() || chat.state?.cwd}</span>
			</button>
		),
	};

	const TABS_GATED_IDS = new Set(["host:search", "host:tasks", "host:settings", "host:plugins"]);
	const OVERFLOW_AS_NODE_IDS = new Set(["host:language", "host:theme", "host:update", "host:browser", "host:engine"]);
	const isTabGatedOff = (id: string) => TABS_GATED_IDS.has(id) && !tabOn(id.slice("host:".length));
	const renderPluginEntry = (entry: UiSlotEntry): ReactNode => {
		if (entry.kind === "view") {
			if (!tabOn("plugins")) return null;
			const target = entry.view ?? "";
			const meta = plugins.find((p) => `plugin:${p.id}` === entry.source);
			const tip = meta?.error ? `${entry.label}: ${meta.error}` : (entry.hint ?? entry.label);
			return (
				<button
					key={entry.id}
					type="button"
					role="tab"
					aria-selected={view === target}
					className={`tb-tab plugin-tab${view === target ? " active" : ""}${meta?.error ? " broken" : ""}`}
					data-tip={tip}
					onClick={() => onViewChange(target as typeof view)}
					onContextMenu={(e) => openItemMenu(e, entry.id, entry.label)}
				>
					<PluginIcon icon={entry.icon} iconSvg={entry.iconSvg} />
					<span>{entry.label}</span>
				</button>
			);
		}
		if (entry.kind === "select" && entry.options?.length) {
			return (
				<select
					key={entry.id}
					className="plugin-topbar-item plugin-topbar-select"
					title={entry.hint ?? entry.label}
					aria-label={entry.label}
					value={entry.options.some((o) => o.value === entry.value) ? (entry.value as string) : entry.options[0]!.value}
					onChange={(e) => onUiAction?.(entry, e.target.value)}
					onContextMenu={(e) => openItemMenu(e, entry.id, entry.label)}
				>
					{entry.options.map((o) => (
						<option key={o.value} value={o.value}>
							{o.label}
						</option>
					))}
				</select>
			);
		}
		return (
			<button
				key={entry.id}
				type="button"
				className="plugin-topbar-item"
				data-tip={entry.hint ?? entry.label}
				onClick={() => onUiAction?.(entry)}
				onContextMenu={(e) => openItemMenu(e, entry.id, entry.label)}
			>
				<PluginIcon icon={entry.icon} iconSvg={entry.iconSvg} />
				<span>{entry.label}</span>
			</button>
		);
	};
	const flowItems: { id: string; entry: UiSlotEntry | null; node: ReactNode }[] = [];
	for (const it of topEntries) {
		if (it.id === "host:native-cli" || it.id === "host:chat") continue;
		const isItemHidden = it.id === "host:browser" && isDesktopShell() ? false : it.entry?.hidden;
		if (isItemHidden) continue;
		if (isTabGatedOff(it.id)) continue;
		if (it.id === "host:worktrees" && !chat.state?.worktree) continue;
		let node: ReactNode = null;
		if (it.entry) {
			node = (
				<BarItem
					key={it.id}
					entry={it.entry}
					bar="top"
					chat={chat}
					view={view}
					termOpen={termOpen}
					gitOpen={gitOpen}
					plugins={plugins}
					onViewChange={onViewChange}
					onOpenPanel={onOpenPanel}
					onOpenSettings={onOpenSettings}
					onOpenGlobalSearch={onOpenGlobalSearch}
					onOpenBgTasks={onOpenBgTasks}
					onOpenProjectPicker={onOpenProjectPicker}
					isProjectPickerOpen={isProjectPickerOpen}
					onOpenRemoteAccess={onOpenRemoteAccess}
					isRemoteAccessOpen={isRemoteAccessOpen}
					onOpenPluginMenu={(el) =>
						setPluginMenuAnchor((prev) => (prev?.el === el ? null : { rect: el.getBoundingClientRect(), el }))
					}
					isPluginMenuOpen={pluginMenuAnchor !== null}
					onUiAction={onUiAction}
					uiContextEntries={uiContextTopbar}
					zenMode={zenMode}
					onToggleZenMode={onToggleZenMode}
					onOpenSandboxModal={onOpenSandboxModal}
					onCreateCli={onCreateCli}
					dropdownProps={{
						theme,
						themes,
						onThemeChange,
						reloadThemes,
						onLocaleModalOpen: () => {
							setTopbarMenuOpen(false);
							setLocaleModalOpen(true);
						},
						renderUpdateBody,
						renderAllUpdatesBody,
						updatesCount,
						managed,
						appVersion,
					}}
				/>
			);
		} else if (it.id.startsWith("host:") && hostNodes[it.id]) {
			node = hostNodes[it.id];
		}
		if (!node) continue;
		flowItems.push({ id: it.id, entry: it.entry, node });
	}
	for (const b of brokenViewEntries) {
		const node = (
			<BarItem
				key={b.id}
				entry={b}
				bar="top"
				chat={chat}
				view={view}
				termOpen={termOpen}
				gitOpen={gitOpen}
				plugins={plugins}
				onViewChange={onViewChange}
				onUiAction={onUiAction}
				uiContextEntries={uiContextTopbar}
				onOpenRemoteAccess={onOpenRemoteAccess}
				isRemoteAccessOpen={isRemoteAccessOpen}
			/>
		);
		if (node) flowItems.push({ id: b.id, entry: b, node });
	}
	const zoneOf = (it: { entry: UiSlotEntry | null }): "start" | "center" | "end" => it.entry?.align ?? "start";
	const [droppedIds, setDroppedIds] = useState<ReadonlySet<string>>(() => new Set<string>());
	const flowRef = useRef<HTMLDivElement>(null);
	const widthCacheRef = useRef(new Map<string, number>());
	// 记录因真实 scrollWidth 溢出而被兜底强收起的条目，避免卸载后不再溢出导致下一帧放回、形成 React #185 震荡
	const forcedDropRef = useRef<{ flowWidth: number; ids: Set<string>; remainingSum: number }>({
		flowWidth: 0,
		ids: new Set(),
		remainingSum: 0,
	});
	const keptItems = flowItems.filter((it) => !droppedIds.has(it.id));
	const mobileAsideItems = isMobile ? keptItems.filter((it) => MOBILE_ASIDE_TOPBAR_IDS.has(it.id)) : [];
	const flowKeptItems = isMobile ? keptItems.filter((it) => !MOBILE_ASIDE_TOPBAR_IDS.has(it.id)) : keptItems;
	const fitBase = isMobile ? flowItems.filter((it) => !MOBILE_ASIDE_TOPBAR_IDS.has(it.id)) : flowItems;
	const visualAll = [
		...fitBase.filter((it) => zoneOf(it) === "start"),
		...fitBase.filter((it) => zoneOf(it) === "center"),
		...fitBase.filter((it) => zoneOf(it) === "end"),
	];
	const keptVisual = visualAll.filter((it) => !droppedIds.has(it.id));
	const dragTagKey = keptVisual.map((it) => it.id).join(",");
	const visualAllRef = useRef(visualAll);
	const keptVisualRef = useRef(keptVisual);
	useLayoutEffect(() => {
		visualAllRef.current = visualAll;
		keptVisualRef.current = keptVisual;
	});
	const measure = () => {
		const flow = flowRef.current;
		if (!flow || typeof ResizeObserver === "undefined") return;
		const kids = Array.from(flow.children).filter((el) => !el.classList.contains("tb-spacer"));
		const kept = keptVisualRef.current;
		// 优先按 data-ui-id 精确回填；拖拽标记尚未写入时按 kept 顺序回填，
		// 避免新出现的条目因缓存缺 0 被误判成「放得下」而裁成窄条。
		// 用 getBoundingClientRect().width 向上取整，避免 offsetWidth 整数截断低估亚像素宽度。
		kids.forEach((el, i) => {
			const htmlEl = el as HTMLElement;
			const id = htmlEl.dataset.uiId ?? kept[i]?.id;
			if (!id) return;
			const rectWidth = htmlEl.getBoundingClientRect().width;
			widthCacheRef.current.set(id, rectWidth > 0 ? Math.ceil(rectWidth) : htmlEl.offsetWidth);
		});
		for (const child of kids) {
			const el = child as HTMLElement;
			if (
				el.offsetWidth > 0 &&
				flow.clientWidth > 0 &&
				el.offsetLeft + el.offsetWidth / 2 < Math.min(220, flow.clientWidth / 2)
			) {
				el.setAttribute("data-tip-align", "right");
			} else {
				el.removeAttribute("data-tip-align");
			}
		}
		const gap = Number.parseFloat(getComputedStyle(flow).columnGap) || 0;
		const fitInput = visualAllRef.current;
		const requiredSet = new Set(REQUIRED_TOPBAR_ITEM_IDS);
		const fitEntries = fitInput.map((it) => ({
			id: it.id,
			width: it.entry ? (widthCacheRef.current.get(it.id) ?? -1) : -1,
		}));
		const next = fitTopbar(
			// -1 = 尚未测量：先保留，等 DOM 宽度回填后再决定是否进「更多」；
			// 无 slot 元数据的回退条目同样不参与溢出。
			fitEntries,
			flow.clientWidth,
			gap,
			0,
			requiredSet,
		);
		const forcedGuard = forcedDropRef.current;
		if (forcedGuard.ids.size > 0) {
			// 容器变宽，或当前未被收起项总宽变窄（例如角标消失/移除按钮）时，放开兜底锁重新探测
			const currentRemainingSum = fitEntries.reduce(
				(sum, it) => sum + (next.has(it.id) || forcedGuard.ids.has(it.id) ? 0 : Math.max(0, it.width)),
				0,
			);
			if (
				Math.abs(flow.clientWidth - forcedGuard.flowWidth) > 1 ||
				currentRemainingSum < forcedGuard.remainingSum - 1
			) {
				forcedGuard.flowWidth = flow.clientWidth;
				forcedGuard.ids.clear();
				forcedGuard.remainingSum = 0;
			} else {
				for (const it of fitInput) {
					if (!requiredSet.has(it.id) && forcedGuard.ids.has(it.id)) next.add(it.id);
				}
			}
		}
		// 兜底：若真实内容仍超出主栏可用宽度（如字体延迟加载或子项宽度突变），从可视顺序尾部继续收起非固定项；
		// 仅当 fitTopbar 尚未收起新的可见项时记录进 forcedDropRef，确保卸载后不会立刻放回造成无限循环。
		if (flow.clientWidth > 0 && flow.scrollWidth > flow.clientWidth + 1 && kept.every((it) => !next.has(it.id))) {
			for (let i = kept.length - 1; i >= 0; i--) {
				const cand = kept[i];
				if (!cand || requiredSet.has(cand.id) || next.has(cand.id)) continue;
				next.add(cand.id);
				forcedGuard.flowWidth = flow.clientWidth;
				forcedGuard.ids.add(cand.id);
				forcedGuard.remainingSum = fitEntries.reduce(
					(sum, it) => sum + (next.has(it.id) ? 0 : Math.max(0, it.width)),
					0,
				);
				break;
			}
		}
		setDroppedIds((prev) => (prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next));
	};
	const hideTopbarText = chat.settings?.uiLayout?.topbarText === false;
	const layoutScaleKey = `${hideTopbarText ? "nl" : "lb"}|${isMobile ? "m" : "d"}|${locale}`;
	const prevLayoutScaleKeyRef = useRef(layoutScaleKey);
	useLayoutEffect(() => {
		// 顶栏文字显隐、移动端断点或语言变化时，旧的按钮宽度缓存与溢出兜底锁已失真；
		// 必须清空缓存并暂时恢复全部按钮参与重测，避免旧语言宽度锁定按钮或触发错误溢出。
		if (prevLayoutScaleKeyRef.current !== layoutScaleKey) {
			prevLayoutScaleKeyRef.current = layoutScaleKey;
			widthCacheRef.current.clear();
			forcedDropRef.current = { flowWidth: 0, ids: new Set(), remainingSum: 0 };
			setDroppedIds((prev) => (prev.size === 0 ? prev : new Set<string>()));
		}
	}, [layoutScaleKey]);
	const measureKey = `${keptVisual.map((it) => `${it.id}:${it.entry?.label ?? ""}:${zoneOf(it)}`).join("|")}|${view}|${(
		chat.tabs ?? []
	).join(",")}|${layoutScaleKey}`;

	const { beginTopbarDrag, suppressTopbarClick, draggingId } = useTopbarDrag({
		flowRef,
		keptVisualRef,
		uiPrimary,
		uiLayout: chat.settings?.uiLayout,
		dragTagKey,
	});

	useLayoutEffect(measure, [measureKey]); // eslint-disable-line react-hooks/exhaustive-deps
	useEffect(() => {
		const flow = flowRef.current;
		if (!flow || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => measure());
		ro.observe(flow);
		// 同步监听各子项尺寸变化（如后台任务角标出现导致按钮变宽），容器宽度不变时也能及时重测溢出
		for (const child of Array.from(flow.children)) {
			if (!child.classList.contains("tb-spacer")) ro.observe(child);
		}
		return () => ro.disconnect();
	}, [measureKey]); // eslint-disable-line react-hooks/exhaustive-deps
	const segStart = flowKeptItems.filter((it) => zoneOf(it) === "start");
	const segCenter = flowKeptItems.filter((it) => zoneOf(it) === "center");
	const segEnd = flowKeptItems.filter((it) => zoneOf(it) === "end");
	const droppedEntries = flowItems.filter((it) => droppedIds.has(it.id) && it.entry).map((it) => it.entry!);
	const slotRank: ReadonlyMap<string, number> =
		uiTopbarRank ?? new Map([...(uiPrimary ?? []), ...(uiOverflow ?? [])].map((e, i) => [e.id, i] as const));
	const overflowMenuItems = sortOverflowMenuItems(
		[...pinnedOverflowItems, ...droppedEntries],
		(id) => slotRank.get(id) ?? 999999,
	);

	const menuIcon = (it: UiSlotEntry): string | null => (it.icon && !/[a-z]/i.test(it.icon) ? it.icon : null);

	return (
		<header className={`topbar${hideTopbarText ? " no-labels" : ""}`} data-pi-anchor="topbar">
			{chatTabVisible && (
				<button
					type="button"
					className="tb-tab tb-back-chat"
					data-tip={t("worktreeBackToChat")}
					data-tip-align="right"
					aria-label={t("worktreeBackToChat")}
					onClick={() => {
						onViewChange("chat");
						focusComposer();
					}}
				>
					<FiArrowLeft />
					<span>{t("worktreeBackToChat")}</span>
				</button>
			)}
			<div
				className={`topbar-flow${draggingId ? " tb-reordering" : ""}`}
				ref={flowRef}
				role="toolbar"
				aria-label={t("viewSwitch")}
				onPointerDown={beginTopbarDrag}
				onClickCapture={suppressTopbarClick}
			>
				{segStart.map((it) => (
					<Fragment key={it.id}>{it.node}</Fragment>
				))}
				{(segCenter.length > 0 || segEnd.length > 0) && (
					<span
						className={`tb-spacer${segCenter.length === 0 && segEnd.length > 0 ? " tb-spacer-end" : ""}`}
						aria-hidden="true"
					/>
				)}
				{segCenter.map((it) => (
					<Fragment key={it.id}>{it.node}</Fragment>
				))}
				{segCenter.length > 0 && (
					<span className={`tb-spacer${segEnd.length > 0 ? " tb-spacer-end" : ""}`} aria-hidden="true" />
				)}
				{segEnd.map((it) => (
					<Fragment key={it.id}>{it.node}</Fragment>
				))}
			</div>
			{(overflowMenuItems.length > 0 || flowItems.length > 0) && (
				<div className="plugin-topbar-more">
					<button
						ref={moreBtnRef}
						type="button"
						className="plugin-topbar-item"
						aria-haspopup="menu"
						aria-expanded={topbarMenuOpen}
						aria-label={t("pluginTopbarMore")}
						data-tip={t("pluginTopbarMore")}
						onClick={() => setTopbarMenuOpen((v) => !v)}
					>
						<FiChevronDown
							style={{
								transition: "transform 0.16s ease",
								transform: topbarMenuOpen ? "rotate(180deg)" : undefined,
							}}
						/>
					</button>
					<TopbarOverflowMenu anchorRef={moreBtnRef} open={topbarMenuOpen} onClose={() => setTopbarMenuOpen(false)}>
						{overflowMenuItems.map((it) => {
							const asNode = it.source === "host" && OVERFLOW_AS_NODE_IDS.has(it.id) ? hostNodes[it.id] : undefined;
							if (asNode !== undefined) {
								return <Fragment key={it.id}>{asNode}</Fragment>;
							}
							if (it.source === "host" && it.id === "host:remote-access") {
								return (
									<div key={it.id} className="plugin-topbar-menu-keep">
										<button
											type="button"
											role="menuitem"
											className={`chip remote-access-entry${isRemoteAccessOpen ? " active" : ""}`}
											aria-haspopup="dialog"
											aria-expanded={isRemoteAccessOpen}
											onClick={() => {
												// 从溢出菜单打开时先收起父菜单，并改锚定到常驻的「更多」按钮，防止菜单卸载后浮层坐标归零跳动。
												const anchor = moreBtnRef.current;
												setTopbarMenuOpen(false);
												if (anchor) onOpenRemoteAccess?.(anchor);
											}}
										>
											<FiLink />
											<span>{t("remoteAccess")}</span>
										</button>
									</div>
								);
							}
							if (it.source === "host" && it.id === "host:github") {
								return (
									<a
										key={it.id}
										role="menuitem"
										className="chip github"
										href="https://github.com/LenceLink/len-deck"
										target="_blank"
										rel="noreferrer noopener"
										title={t("githubRepo")}
										onClick={() => setTopbarMenuOpen(false)}
									>
										<FiGithub />
										<span>GitHub</span>
									</a>
								);
							}
							if (it.source === "host") {
								// 已登记在 hostNodes 中的宿主项若按当前上下文返回 null（条件隐藏），
								// 必须直接跳过，不能穿透到下方无图标的通用 tb-row 兜底分支。
								if (it.id in hostNodes) {
									const node = hostNodes[it.id];
									if (!node) return null;
									return (
										<div key={it.id} className="plugin-topbar-menu-keep" onClick={() => setTopbarMenuOpen(false)}>
											{node}
										</div>
									);
								}
							} else {
								const node = renderPluginEntry(it);
								if (node) {
									return (
										<div key={it.id} className="plugin-topbar-menu-keep" onClick={() => setTopbarMenuOpen(false)}>
											{node}
										</div>
									);
								}
							}
							if (it.kind === "select" && it.options?.length) {
								return (
									<label key={it.id} className="plugin-topbar-overflow-select tb-row" title={it.hint ?? it.label}>
										{menuIcon(it) ? <span className="plugin-icon-glyph">{menuIcon(it)}</span> : null}
										<span className="tb-row-text">{it.label}</span>
										<select
											aria-label={it.label}
											value={it.options.some((o) => o.value === it.value) ? (it.value as string) : it.options[0]!.value}
											onChange={(e) => {
												setTopbarMenuOpen(false);
												if (!dispatchHostOverflow(it)) onUiAction?.(it, e.target.value);
											}}
										>
											{it.options.map((o) => (
												<option key={o.value} value={o.value}>
													{o.label}
												</option>
											))}
										</select>
									</label>
								);
							}
							return (
								<button
									key={it.id}
									type="button"
									role="menuitem"
									className="tb-row"
									title={it.hint ?? it.label}
									onClick={() => {
										setTopbarMenuOpen(false);
										if (!dispatchHostOverflow(it)) onUiAction?.(it);
									}}
								>
									{menuIcon(it) ? <span className="plugin-icon-glyph">{menuIcon(it)}</span> : null}
									<span className="tb-row-text">{it.label}</span>
								</button>
							);
						})}
						<div className="tb-menu-divider" aria-hidden="true" />
						<button
							type="button"
							role="menuitem"
							className="tb-row"
							onClick={() => {
								setTopbarMenuOpen(false);
								onOpenIconEdit?.();
							}}
						>
							<FiEdit2 />
							<span className="tb-row-text">{t("uiIconEdit")}</span>
						</button>
					</TopbarOverflowMenu>
				</div>
			)}

			{mobileAsideItems.map((it) => (
				<Fragment key={it.id}>{it.node}</Fragment>
			))}

			<WindowControls />

			{localeModalOpen && <LocaleModal onClose={() => setLocaleModalOpen(false)} />}
			{browserPanelOpen &&
				createPortal(<BrowserControlModal onClose={() => setBrowserPanelOpen(false)} />, document.body)}
			{pluginMenuAnchor && (
				<PluginMenu
					anchorRect={pluginMenuAnchor.rect}
					anchorEl={pluginMenuAnchor.el}
					plugins={pluginMenuRows}
					pinnedIds={pinnedPluginIds}
					orderedPluginIds={orderedPluginIds}
					onTogglePin={(id, pinned) =>
						appSend({ type: "set_settings", uiLayout: setPluginViewPinned(chat.settings?.uiLayout, id, pinned) })
					}
					onReorder={(ids) =>
						appSend({ type: "set_settings", uiLayout: setPluginViewOrder(chat.settings?.uiLayout, ids) })
					}
					onOpenView={(id) => {
						setPluginMenuAnchor(null);
						onViewChange(`plugin:${id}`);
					}}
					onManagePlugins={onManagePlugins ?? NOOP}
					onClose={() => setPluginMenuAnchor(null)}
				/>
			)}
		</header>
	);
});
