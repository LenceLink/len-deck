import type { CSSProperties, Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { createPortal } from "react-dom";
import {
	FiChevronDown,
	FiChevronUp,
	FiHardDrive,
	FiMessageSquare,
	FiPlus,
	FiRefreshCw,
	FiSearch,
	FiServer,
	FiTerminal,
	FiX,
} from "react-icons/fi";
import { LuFolder, LuFolderOpen } from "react-icons/lu";
import type { ConvRowItem } from "../../conv-groups";
import type { ConnStatus, ConversationSummary, ProjectSummary, SessionSummary } from "../../types";
import type { Translate } from "../../i18n";
import type { UiSlotEntry } from "../../ui-slots";
import { useOverlayZIndex } from "../../overlay-stack";
import { useEngineCapabilities } from "../../app-globals";
import { LuFlaskConical } from "../extra-icons";
import { LeftPanelInlineFileTree } from "./LeftPanelInlineFileTree";
import { focusTreeItem } from "./tree-nav";

/** 项目树模型单元（projectTreeModel 的元素形状，供 SearchView 与 LeftPanel 复用） */
export type ProjectOrderedBlock =
	| { kind: "conversation"; target: ConversationSummary; rows: ConvRowItem[]; key: number }
	| { kind: "session"; target: SessionSummary; key: number };

export interface ProjectTreeModelItem {
	serverHasMore: boolean;
	p: ProjectSummary;
	pNorm: string;
	active: boolean;
	isCollapsed: boolean;
	isLoadingSessions: boolean;
	pRunningRows: ConvRowItem[];
	idleSessions: SessionSummary[];
	activeIdleCount: number;
	/** 该项目理论上可展开的历史行总数（= 服务端总数 − 运行中占用 − 已归档）；未知时为 undefined */
	totalHistory?: number;
	orderedBlocks: ProjectOrderedBlock[];
	maxVisible: number;
	hasMore: boolean;
	actuallyRunningCount: number;
	unreadCount: number;
}

/** 过滤/搜索结果视图：按搜索词裁剪项目树模型（纯函数，无副作用，行为与原内联逻辑逐字一致）。 */
export function computeProjectViews(
	model: ProjectTreeModelItem[],
	opts: {
		filterText: string;
		isHistArch: (s: SessionSummary) => boolean;
		renameOverrides: Record<string, string>;
		displayName: (s: SessionSummary) => string;
		projectName: (path: string) => string;
	},
): (ProjectTreeModelItem | null)[] {
	const q = opts.filterText.trim().toLowerCase();
	return model.map((m) => {
		// 钉住的行与已归档行不占用未归档的 maxVisible 展示配额，避免归档后主列表条数变少。
		// 可见集合按最终渲染顺序（orderedBlocks）截取，与渲染顺序完全同源。
		const sessionBlocks = m.orderedBlocks.filter(
			(block): block is Extract<ProjectOrderedBlock, { kind: "session" }> => block.kind === "session",
		);
		const visibleIdle = new Set([
			...sessionBlocks
				.filter((block) => !block.target.pinned && !opts.isHistArch(block.target))
				.slice(0, m.maxVisible)
				.map((block) => block.target),
			...sessionBlocks
				.filter((block) => block.target.pinned || opts.isHistArch(block.target))
				.map((block) => block.target),
		]);
		const visibleModel = {
			...m,
			orderedBlocks: m.orderedBlocks.filter((block) => block.kind === "conversation" || visibleIdle.has(block.target)),
		};
		if (!q) return visibleModel;
		const sbxName = m.p.sandbox?.name;
		const name = (sbxName ?? opts.projectName(m.p.path)).toLowerCase();
		if (name.includes(q) || m.p.path.toLowerCase().includes(q)) return visibleModel;
		const matchesSession = (s: SessionSummary) =>
			(opts.renameOverrides[s.path] ?? opts.displayName(s)).toLowerCase().includes(q);
		const matchesRow = (row: ConvRowItem) => (row.c.title ?? "").toLowerCase().includes(q);
		// 搜索结果同样按最终展示顺序（orderedBlocks）过滤与截断（上限 50），不能再用 idleSessions 的顺序
		let matchedIdle = 0;
		const orderedBlocks: ProjectOrderedBlock[] = [];
		for (const block of m.orderedBlocks) {
			if (block.kind === "session") {
				if (matchedIdle >= 50 || !matchesSession(block.target)) continue;
				matchedIdle++;
				orderedBlocks.push(block);
			} else {
				const rows = block.rows.filter(matchesRow);
				if (rows.length > 0) orderedBlocks.push({ ...block, rows });
			}
		}
		if (orderedBlocks.length === 0) return null;
		const pRunningRows = orderedBlocks
			.filter((block): block is Extract<ProjectOrderedBlock, { kind: "conversation" }> => block.kind === "conversation")
			.flatMap((block) => block.rows);
		const idleSessions = orderedBlocks
			.filter((block): block is Extract<ProjectOrderedBlock, { kind: "session" }> => block.kind === "session")
			.map((block) => block.target);
		return {
			...m,
			isCollapsed: false,
			pRunningRows,
			idleSessions,
			orderedBlocks,
			maxVisible: 50,
			hasMore: false,
		};
	});
}

/** 项目区顶部工具区用到的 panelSend 消息子集 */
export type SearchViewSend = (msg: { type: "new_chat"; cwd?: string }) => boolean;

export interface LeftPanelSearchViewProps {
	/** 项目分区是否收起 */
	collapseProjects: boolean;
	/** 项目分区 flex 权重（effFlex("projects") 已算好） */
	projectFlex: number;
	/** 项目数量（标题计数） */
	projectCount: number;
	toggleProjects: () => void;
	refreshExpandedProjects: (opts?: { force?: boolean }) => void;
	ready: boolean;
	status: ConnStatus;
	/** 工作区菜单锚点按钮 ref */
	workspaceMenuAnchor: RefObject<HTMLButtonElement | null>;
	workspaceMenuOpen: boolean;
	setWorkspaceMenuOpen: Dispatch<SetStateAction<boolean>>;
	/** 浮动菜单定位结果（useFloatingPanel 的 panelRef/style） */
	workspaceMenu: { panelRef: RefObject<HTMLDivElement | null>; style: CSSProperties };
	uiProjectsActions?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string, target?: { id: string; kind?: string; label?: string }) => void;
	onCreateCli?: (cwd?: string) => void;
	tabs?: string[];
	cwd: string;
	setProjectPickerInitialTab: Dispatch<SetStateAction<"local" | "remote" | undefined>>;
	setProjectPickerOpen: Dispatch<SetStateAction<boolean>>;
	onOpenSandboxModal?: () => void;
	panelSend: SearchViewSend;
	focusComposer: () => void;
	/** 是否挂载项目树主体（effectiveProjects.length > 0） */
	hasProjects: boolean;
	/** 项目滚动容器 ref（供 LeftPanel 的 FLIP 动画 useLayoutEffect 使用） */
	scrollRef: RefObject<HTMLDivElement | null>;
	/** 项目滚动容器滚动回调（用于底部垫片随滚动收敛） */
	onScroll?: () => void;
	onBlankDoubleClick: (e: React.MouseEvent) => void;
	onTreeKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
	filterText: string;
	setFilterText: Dispatch<SetStateAction<string>>;
	/** 搜索结果节点（由 LeftPanel 渲染的 views.map(...)） */
	children: ReactNode;
	t: Translate;
}

/**
 * 项目区顶部工具/搜索区 + 项目树主体容器。
 * 纯结构抽离：className、事件、门户菜单与原 sectionNodes.projects 逐字一致；项目树节点仍由 LeftPanel 作为 children 渲染。
 */
export function LeftPanelSearchView(props: LeftPanelSearchViewProps) {
	const {
		collapseProjects,
		projectFlex,
		projectCount,
		toggleProjects,
		refreshExpandedProjects,
		ready,
		status,
		workspaceMenuAnchor,
		workspaceMenuOpen,
		setWorkspaceMenuOpen,
		workspaceMenu,
		uiProjectsActions,
		onUiAction,
		onCreateCli,
		tabs,
		cwd,
		setProjectPickerInitialTab,
		setProjectPickerOpen,
		onOpenSandboxModal,
		panelSend,
		focusComposer,
		hasProjects,
		scrollRef,
		onScroll,
		onBlankDoubleClick,
		onTreeKeyDown,
		filterText,
		setFilterText,
		children,
		t,
	} = props;
	const capabilities = useEngineCapabilities();
	const remoteSshSupported = capabilities.remoteSsh !== false;
	// 菜单经 createPortal 挂到 body，移动端左栏抽屉（z-index: 130）会遮挡写死的低层级，统一接入叠栈管理
	const workspaceMenuZIndex = useOverlayZIndex(workspaceMenuOpen);

	return (
		<div
			className={`lp-section panel-projects ${collapseProjects ? "collapsed" : ""}`}
			style={!collapseProjects ? { flex: `${projectFlex} 1 0px` } : undefined}
		>
			<div className="lp-section-header">
				<button
					type="button"
					className="lp-section-title panel-section-title"
					onClick={toggleProjects}
					title={collapseProjects ? t("expandSection") : t("collapseSection")}
				>
					<span className="lp-section-title-text lp-section-title-chip">
						{collapseProjects ? <LuFolder aria-hidden="true" /> : <LuFolderOpen aria-hidden="true" />}
						<span>{t("tabProjects")}</span>
						<span className="lp-section-count">({projectCount})</span>
					</span>
					<span className="lp-section-chevron">{collapseProjects ? <FiChevronDown /> : <FiChevronUp />}</span>
				</button>
				<div className="lp-section-actions">
					<button
						type="button"
						className="lp-section-action lp-project-action"
						title={t("refreshSessions")}
						aria-label={t("refreshSessions")}
						disabled={!ready || status !== "open"}
						onClick={(e) => {
							e.stopPropagation();
							refreshExpandedProjects({ force: true });
						}}
					>
						<FiRefreshCw />
					</button>
					<button
						type="button"
						ref={workspaceMenuAnchor}
						className={`lp-section-action lp-project-action ${workspaceMenuOpen ? "active" : ""}`}
						title={workspaceMenuOpen ? undefined : t("openProject")}
						aria-label={t("openProject")}
						aria-expanded={workspaceMenuOpen}
						onClick={(e) => {
							e.stopPropagation();
							setWorkspaceMenuOpen((prev) => !prev);
						}}
					>
						<FiPlus />
					</button>
					<LeftPanelInlineFileTree rows={uiProjectsActions} wrapClass="lp-slot-section" onUiAction={onUiAction} />
					{workspaceMenuOpen &&
						createPortal(
							<div
								ref={workspaceMenu.panelRef}
								className="lp-workspace-menu"
								style={{ ...workspaceMenu.style, zIndex: workspaceMenuZIndex }}
								role="menu"
								onClick={(e) => e.stopPropagation()}
							>
								<button
									type="button"
									className="lp-workspace-menu-item lp-new-chat-btn"
									title={t("newChatInCurrentProjectTip")}
									onClick={() => {
										setWorkspaceMenuOpen(false);
										panelSend({ type: "new_chat" });
										focusComposer();
									}}
								>
									<FiMessageSquare style={{ fontSize: "13px" }} />
									<span>{t("newChatAction")}</span>
								</button>
								{onCreateCli && (!tabs || tabs.includes("terminal")) && (
									<button
										type="button"
										className="lp-workspace-menu-item lp-new-cli-btn"
										onClick={() => {
											setWorkspaceMenuOpen(false);
											onCreateCli(cwd);
										}}
									>
										<FiTerminal style={{ fontSize: "13px" }} />
										<span>{t("nativeCliCreate")}</span>
									</button>
								)}
								<button
									type="button"
									className="lp-workspace-menu-item lp-manage-projects-btn"
									onClick={() => {
										setWorkspaceMenuOpen(false);
										setProjectPickerInitialTab("local");
										setProjectPickerOpen(true);
									}}
								>
									<FiHardDrive style={{ fontSize: "13px" }} />
									<span>{t("openLocalProject")}</span>
								</button>
								<button
									type="button"
									className="lp-workspace-menu-item lp-manage-projects-btn"
									disabled={!remoteSshSupported}
									title={remoteSshSupported ? undefined : t("openRemoteProjectUnsupported")}
									aria-label={
										remoteSshSupported
											? t("openRemoteProject")
											: `${t("openRemoteProject")} - ${t("openRemoteProjectUnsupported")}`
									}
									onClick={() => {
										if (!remoteSshSupported) return;
										setWorkspaceMenuOpen(false);
										setProjectPickerInitialTab("remote");
										setProjectPickerOpen(true);
									}}
								>
									<FiServer style={{ fontSize: "13px" }} />
									<span>{t("openRemoteProject")}</span>
								</button>
								{onOpenSandboxModal && (
									<button
										type="button"
										className="lp-workspace-menu-item"
										onClick={() => {
											setWorkspaceMenuOpen(false);
											onOpenSandboxModal();
										}}
									>
										<LuFlaskConical style={{ fontSize: "13px" }} />
										<span>{t("sandboxNewShort")}</span>
									</button>
								)}
							</div>,
							document.body,
						)}
				</div>
			</div>
			{!collapseProjects && hasProjects && (
				<div
					className="lp-section-body projects-scroll"
					ref={scrollRef}
					onScroll={onScroll}
					onDoubleClick={onBlankDoubleClick}
					role="tree"
					aria-label={t("lpProjectsTree")}
					onKeyDown={onTreeKeyDown}
				>
					<div className="lp-filter">
						<FiSearch aria-hidden="true" />
						<input
							type="search"
							value={filterText}
							placeholder={t("lpFilterPlaceholder")}
							aria-label={t("lpFilterPlaceholder")}
							onChange={(e) => setFilterText(e.target.value)}
							onKeyDown={(e) => {
								if (e.nativeEvent.isComposing || e.keyCode === 229) return;
								if (e.key === "Escape" && filterText) {
									e.stopPropagation();
									setFilterText("");
								} else if (e.key === "ArrowDown") {
									e.preventDefault();
									focusTreeItem(e.currentTarget, 1);
								}
							}}
						/>
						{filterText && (
							<button
								type="button"
								className="lp-filter-clear"
								title={t("lpFilterClear")}
								aria-label={t("lpFilterClear")}
								onClick={() => setFilterText("")}
							>
								<FiX />
							</button>
						)}
					</div>
					{children}
				</div>
			)}
		</div>
	);
}
