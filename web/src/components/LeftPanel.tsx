import { memo, useEffect, useState, useCallback, useRef, useMemo, useLayoutEffect, Fragment } from "react";

import { useFloatingPanel } from "../use-floating-panel";
import { DEFAULT_HIDDEN_ENGINES } from "../../../shared/hidden-engines";
import { useCollapsed } from "../use-collapsed";
import { loadProjectClickSwitch } from "../project-click-settings";
import { DeviceGroupSection } from "./DeviceGroupSection";
import { AgentBotsSection } from "./AgentBotsSection";

import { NativeCliCreateEntry } from "./NativeCliCreateEntry";
import { FiCheck, FiChevronLeft, FiMoreHorizontal, FiPlus, FiTrash2 } from "react-icons/fi";
import { LuFolder, LuFolderOpen } from "react-icons/lu";
import { LuFlaskConical } from "./extra-icons";
import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	PluginPanelGroup,
	PluginPanelItem,
	ProjectSummary,
	SessionSummary,
} from "../types";
import {
	countFinishedSubagents,
	countRunningSubagentDescendants as countRunningSubagents,
	countScopeSubagents as countAllScopeSubagents,
} from "./left-panel/subagent-counts";
import { useI18nDomain, useT } from "../i18n";
import { useAppField, useEngineCapabilities } from "../app-globals";
import { useUnreadConversationKeys } from "../unread-conversations";
import { type LpSectionKey } from "../left-sections";
import { buildConversationRows, selectRowConvs } from "../conv-groups";
import { useConversationOrderVersion } from "../conversation-order";
import { ProjectPicker } from "./ProjectPicker.js";
import { type UiSlotEntry } from "../ui-slots";
import { LeftPanelInlineFileTree } from "./left-panel/LeftPanelInlineFileTree";
import { LeftPanelHistoryRow } from "./left-panel/LeftPanelHistorySessions";

import type { LeftPanelRunningRowProps } from "./left-panel/LeftPanelRunningRow";
import { LeftPanelProjectChildren } from "./left-panel/LeftPanelProjectChildren";
import { LeftPanelSearchView, computeProjectViews } from "./left-panel/LeftPanelSearchView";
import { buildProjectTreeModel } from "./left-panel/project-tree-model";
import { LeftPanelPluginRunning, LeftPanelSectionHeader } from "./left-panel/LeftPanelPluginSections";
import { makeDelButton } from "./left-panel/del-button";
import type { HistoryRunningInfo, RowConv } from "./left-panel/left-panel-types";
import { HalfRingSpinner } from "./HalfRingSpinner";
import { focusComposer } from "../composer-bridge";
import { SessionIdentityIndex, sessionLookupKeys } from "../session-identity";
import { clearCachedProject, clearLastCwdIfMatches, normalizeSessionPathKey } from "../chat/chat-storage";
import type { WorkspaceTransitionState } from "../chat/chat-types";

interface LeftPanelProps {
	sessionFile: string | null;
	conversations: ConversationSummary[];
	elsewhere: ElsewhereRunning[];
	sessions: SessionSummary[];
	projects: ProjectSummary[];
	activeConversationId: string;
	sharedConversationOwner?: string;
	activeGroupId?: string | null;
	/** 当前对话绑定的 Bot（私聊）；用来高亮左栏「智能体」区的那一行。 */
	activeBotId?: string | null;
	projectSessions?: Record<string, SessionSummary[]>;
	projectSessionsHasMore?: Record<string, boolean>;
	/** 各项目历史会话总数（服务端全量枚举成功时才下发；缺值表示未知，退回旧估算） */
	projectSessionsTotal?: Record<string, number>;
	engine?: string;
	/** 每次成功握手 +1：重连后侧栏重新拉历史（#1041）。 */
	connectionEpoch?: number;
	unreadConvKeys?: ReadonlySet<string>;
	archivedSessions?: string[];
	panelSend: (
		msg:
			| { type: "new_chat"; cwd?: string }
			| { type: "list_sessions"; path: string; limit?: number; force?: boolean }
			| { type: "list_projects" }
			| { type: "switch_session"; path: string; engine?: EngineId }
			| { type: "switch_conversation"; id: string; engine?: EngineId }
			| { type: "set_cwd"; path: string }
			| { type: "remove_project"; path: string }
			| { type: "destroy_sandbox"; path: string }
			| { type: "delete_session"; path: string; cwd?: string; engine?: EngineId }
			| { type: "rename_session"; path: string; name: string }
			| { type: "rename_conversation"; id: string; name: string }
			| {
					type: "dismiss_conversation";
					id: string;
					withFinishedSubagents?: boolean;
					force?: boolean;
					owner?: string;
					engine?: EngineId;
			  }
			| { type: "dismiss_finished_subagents"; parentId?: string }
			| { type: "persist_conversation"; id: string }
			| { type: "pin_conversation"; id: string; pinned: boolean }
			| { type: "pin_session"; path: string; pinned: boolean }
			| { type: "mark_session_read"; keys: string[] }
			| { type: "set_settings"; archivedSessions?: string[] }
			| { type: "take_over_conversation"; owner: string; id: string }
			| {
					type: "attach_conversation";
					conversationId?: string;
					sessionFile?: string;
					sessionId?: string;
					engine?: EngineId;
					mode?: "rw" | "ro";
					viewSeq?: number;
			  }
			| { type: "set_room_mode"; roomId: string; mode: "rw" | "ro" }
			| { type: "peek_elsewhere_question"; owner: string; id: string }
			| { type: "make_dir"; path: string; setAsCwd?: boolean },
	) => boolean;
	active: boolean;
	collapsible?: boolean;
	onToggleCollapse?: () => void;

	uiContextSession?: UiSlotEntry[];
	quickAskReferenceMenus?: boolean;
	uiLeftSessions?: UiSlotEntry[];
	uiContextProject?: UiSlotEntry[];
	uiProjectsActions?: UiSlotEntry[];
	uiLeftProject?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string, target?: { id: string; kind?: string; label?: string }) => void;
	uiSections?: UiSlotEntry[];
	renderPluginSectionBody?: (entry: UiSlotEntry) => React.ReactNode;
	uiPluginRunning?: PluginPanelGroup[];
	onPluginRunningAction?: (group: PluginPanelGroup, item: PluginPanelItem) => void;
	uiLeftRunning?: UiSlotEntry[];
	uiLeftHistory?: UiSlotEntry[];
	presetNames?: Record<string, string>;
	pathCompletions?: { name: string; path: string; type: "dir" | "file" }[];
	transition?: Pick<WorkspaceTransitionState, "kind" | "target" | "progress" | "targetOwner"> | null;
	onOpenSandboxModal?: () => void;
	onCreateCli?: (cwd?: string) => void;
}

import { useShowSubagents } from "../subagent-visibility";
import {
	formatModified,
	isPinnedRowVisible,
	LS_COLLAPSE_PROJECTS,
	LS_COLLAPSE_CONVS,
	LS_COLLAPSE_SESSIONS,
	useExpandedSubagents,
	collectActiveSubagentParentKeys,
	usePluginSectionCollapse,
	LS_LP_SIZES,
	type LpWeights,
	DEFAULT_LP_WEIGHTS,
	LP_COLLAPSED_HEADER_PX,
	LP_MIN_SECTION_PX,
	loadLpWeights,
	LS_CONV_TAB,
	type ConvTabMode,
	loadConvTab,
	makeSectionFlex,
	buildSashMap,
} from "./left-panel/left-panel-utils";
import { projectNameOf } from "./left-panel/tree-nav";
import { handleLeftTreeKeyDown } from "./left-panel/tree-keydown";
import { useLeftPanelSessionMenu } from "./left-panel/useLeftPanelSessionMenu";
import { runLeftPanelLayoutAnimation } from "./left-panel/layout-animation";
import { useLeftPanelProjectExpand } from "./left-panel/useLeftPanelProjectExpand";
import { useLeftPanelProjectList } from "./left-panel/useLeftPanelProjectList";
import { useLeftPanelProjectMenu } from "./left-panel/useLeftPanelProjectMenu";
import { useLeftPanelRename } from "./left-panel/useLeftPanelRename";
import { useLeftPanelScrollSpacer } from "./left-panel/useLeftPanelScrollSpacer";
import { useLeftPanelSectionLayout } from "./left-panel/useLeftPanelSectionLayout";
export { isPinnedRowVisible };

/**
 * 旧服务端兼容分支：不带 `rowKind` 时只能按字段猜。
 * 删除条件：移动端/桌面端与服务器最低支持版本都发过带 `rowKind` 的版本（新客户端连旧服）。
 */
const legacyOwnsRow = (
	c: RowConv,
	parentIds: ReadonlySet<string>,
	getDiskIndex: () => SessionIdentityIndex<true>,
): boolean => {
	if (c.isStreaming || c.completionPending || c.hasQuestion) return true;
	if (c.isSubagent || Boolean(c.parentId)) return true;
	if (parentIds.has(c.id)) return true;
	if (c.pinned || c.nativeCli) return true;
	if (!c.sessionFile) return !getDiskIndex().has(c);
	return false;
};

/** 行归属由引擎裁定（`rowKind`）：open = 对话自占一行，history = 交给历史行。 */
function resolveRowOwner(
	c: RowConv,
	engineOwnsRows: boolean,
	parentIds: ReadonlySet<string>,
	getDiskIndex: () => SessionIdentityIndex<true>,
): boolean {
	if (c.elsewhere) return true;
	if (engineOwnsRows) return c.rowKind !== "history";
	return legacyOwnsRow(c, parentIds, getDiskIndex);
}

export const LeftPanel = memo(function LeftPanel({
	sessionFile,
	conversations: rawConversations,
	elsewhere,
	sessions: rawSessions,
	projects,
	activeConversationId,
	sharedConversationOwner,
	activeGroupId,
	activeBotId,
	projectSessions: rawProjectSessions,
	projectSessionsHasMore,
	projectSessionsTotal,
	engine,
	connectionEpoch,
	unreadConvKeys,
	archivedSessions = [],
	panelSend,
	active,
	collapsible,
	onToggleCollapse,
	pathCompletions,
	uiContextSession,
	quickAskReferenceMenus = true,
	uiLeftSessions,
	uiContextProject,
	uiProjectsActions,
	uiLeftProject,
	uiSections,
	renderPluginSectionBody,
	uiPluginRunning,
	onPluginRunningAction,
	uiLeftRunning,
	uiLeftHistory,
	onUiAction,
	presetNames,
	transition,
	onOpenSandboxModal,
	onCreateCli,
}: LeftPanelProps) {
	const t = useT();
	const hasNativeCli = useMemo(
		() =>
			rawConversations.some((c) => Boolean(c.nativeCli)) ||
			rawSessions.some((s) => Boolean(s.nativeCli)) ||
			Object.values(rawProjectSessions ?? {}).some((list) => list.some((s) => Boolean(s.nativeCli))),
		[rawConversations, rawSessions, rawProjectSessions],
	);
	useI18nDomain("native-cli-session", hasNativeCli);
	const capabilities = useEngineCapabilities();
	const storeUnreadKeys = useUnreadConversationKeys();
	const effectiveUnreadKeys = unreadConvKeys ?? storeUnreadKeys;
	const hiddenEngines = useAppField("hiddenEngines");
	const hiddenEngineSet = useMemo(() => new Set(hiddenEngines ?? DEFAULT_HIDDEN_ENGINES), [hiddenEngines]);
	const normSessionFileKey = useMemo(() => (sessionFile ? normalizeSessionPathKey(sessionFile) : ""), [sessionFile]);

	const isEngineHidden = useCallback(
		(eng?: string) => Boolean(eng && hiddenEngineSet.has(eng) && !(eng === "agy" && !hiddenEngineSet.has("agy-acp"))),
		[hiddenEngineSet],
	);

	const conversations = useMemo(() => {
		if (hiddenEngineSet.size === 0) return rawConversations;
		return rawConversations.filter((c) => !isEngineHidden(c.engine) || c.isStreaming || c.id === activeConversationId);
	}, [rawConversations, hiddenEngineSet, isEngineHidden, activeConversationId]);

	const isSessionVisible = useCallback(
		(s: SessionSummary) => {
			if (hiddenEngineSet.size === 0 || !isEngineHidden(s.engine)) return true;
			return Boolean(
				normSessionFileKey &&
				normalizeSessionPathKey(s.path) === normSessionFileKey &&
				(!engine || s.engine === engine),
			);
		},
		[hiddenEngineSet, isEngineHidden, normSessionFileKey, engine],
	);

	const sessions = useMemo(() => {
		if (hiddenEngineSet.size === 0) return rawSessions;
		return rawSessions.filter(isSessionVisible);
	}, [rawSessions, hiddenEngineSet, isSessionVisible]);

	const projectSessions = useMemo(() => {
		if (hiddenEngineSet.size === 0 || !rawProjectSessions) return rawProjectSessions;
		const next: Record<string, SessionSummary[]> = {};
		for (const [k, list] of Object.entries(rawProjectSessions)) {
			next[k] = list.filter(isSessionVisible);
		}
		return next;
	}, [rawProjectSessions, hiddenEngineSet, isSessionVisible]);

	// 归档会话状态：按规范化路径持久化到 settings.archivedSessions
	const normArchiveKey = useCallback((p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(), []);
	const [archOpen, setArchOpen] = useState<Record<string, boolean>>({});
	const archSet = useMemo(
		() => new Set((archivedSessions ?? []).map(normArchiveKey).filter(Boolean)),
		[archivedSessions, normArchiveKey],
	);
	const isHistArch = useCallback(
		(s: SessionSummary) => Boolean(s?.path && archSet.has(normArchiveKey(s.path))),
		[archSet, normArchiveKey],
	);
	const isConvArch = useCallback(
		(c: { sessionFile?: string | null; sessionId?: string | null; id?: string | null }) =>
			Boolean(
				(c?.sessionFile && archSet.has(normArchiveKey(c.sessionFile))) ||
				(c?.sessionId && archSet.has(normArchiveKey(c.sessionId))) ||
				(c?.id && archSet.has(normArchiveKey(c.id))),
			),
		[archSet, normArchiveKey],
	);
	const toggleArch = useCallback(
		(rawPath: string) => {
			if (!rawPath) return;
			const targetNorm = normArchiveKey(rawPath);
			const exists = archSet.has(targetNorm);
			const next = exists
				? (archivedSessions ?? []).filter((item) => normArchiveKey(item) !== targetNorm)
				: [...(archivedSessions ?? []), rawPath];
			panelSend({ type: "set_settings", archivedSessions: next });
		},
		[archivedSessions, archSet, normArchiveKey, panelSend],
	);

	const checkUnread = useCallback(
		(keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }) => {
			if (!effectiveUnreadKeys || effectiveUnreadKeys.size === 0) return false;
			if (keys.id && (effectiveUnreadKeys.has(keys.id) || effectiveUnreadKeys.has(keys.id.trim().toLowerCase())))
				return true;
			if (
				keys.sessionId &&
				(effectiveUnreadKeys.has(keys.sessionId) || effectiveUnreadKeys.has(keys.sessionId.trim().toLowerCase()))
			)
				return true;
			if (
				keys.sessionFile &&
				(effectiveUnreadKeys.has(keys.sessionFile) || effectiveUnreadKeys.has(keys.sessionFile.trim().toLowerCase()))
			)
				return true;
			if (keys.path && (effectiveUnreadKeys.has(keys.path) || effectiveUnreadKeys.has(keys.path.trim().toLowerCase())))
				return true;
			return false;
		},
		[effectiveUnreadKeys],
	);

	const currentFile = sessionFile;
	const ready = useAppField("ready");
	const tabs = useAppField("tabs");
	const status = useAppField("status");
	const cwd = useAppField("cwd");
	const workspaceRoots = useAppField("workspaceRoots");
	const currentCwd = cwd;
	const conversationOrderVersion = useConversationOrderVersion();
	const [projectPickerOpen, setProjectPickerOpen] = useState(false);
	const [projectPickerInitialTab, setProjectPickerInitialTab] = useState<"local" | "remote" | undefined>(undefined);
	const [confirmDel, setConfirmDel] = useState<string | null>(null);
	const [confirmTakeover, setConfirmTakeover] = useState<string | null>(null);
	const [filterText, setFilterText] = useState("");
	const {
		renaming,
		setRenaming,
		renameDraft,
		setRenameDraft,
		renameOverrides,
		cancelRename,
		selectRenameInput,
		commitRename,
	} = useLeftPanelRename({ sessions, projectSessions, conversations, panelSend });
	const [collapseProjects, toggleProjects] = useCollapsed(LS_COLLAPSE_PROJECTS, false);
	const [collapseConvs] = useCollapsed(LS_COLLAPSE_CONVS, false);
	const [collapseSessions] = useCollapsed(LS_COLLAPSE_SESSIONS, false);
	const [pluginCollapsed, togglePluginCollapsed] = usePluginSectionCollapse();
	const [collapseGroups, setCollapseGroups] = useState(false);
	const [expandedSubagents, toggleSubagents, expandSubagents] = useExpandedSubagents();
	const showSubagents = useShowSubagents();
	const [convTab, setConvTab] = useState<ConvTabMode>(() => loadConvTab());
	useEffect(() => {
		try {
			localStorage.setItem(LS_CONV_TAB, convTab);
		} catch {}
	}, [convTab]);
	const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
	// 左栏区块与面板都是 `overflow: hidden`：内联下拉会被裁掉（项目区折叠时整块菜单看不见），
	// 所以菜单经 `useFloatingPanel` 挂到 body，定位/翻转/点外关闭都交给这一条单源。
	const workspaceMenuAnchor = useRef<HTMLButtonElement | null>(null);
	const workspaceMenu = useFloatingPanel({
		open: workspaceMenuOpen,
		anchor: workspaceMenuAnchor,
		onClose: () => setWorkspaceMenuOpen(false),
		side: "bottom",
		align: "right",
	});
	const sessionPositionsRef = useRef<Map<string, { top: number; isRunning: boolean }>>(new Map());
	const everExpandedRef = useRef<Set<string>>(new Set());
	const {
		projectScrollRef,
		projectScrollSpacerRef,
		settleProjectScrollSpacer,
		holdProjectScrollTopOnShrink,
		measureProjectChildrenHeight,
		handleProjectScroll,
	} = useLeftPanelScrollSpacer({ filterText });

	const { stableProjects, moveProject, dragProject, setDragProject, dropHint, setDropHint, markProjectDismissed } =
		useLeftPanelProjectList({ projects, conversations, elsewhere, currentCwd, activeConversationId });
	const effectiveProjects = stableProjects;

	const {
		expandedProjects,
		setExpandedProjects,
		projectVisibleCounts,
		setProjectVisibleCounts,
		serverListLimit,
		requestSessions,
		loadingProjects,
		failedProjects,
		loadingMore,
		setLoadingMoreProjects,
		toggleProjectExpand,
		initialRequestedRef,
	} = useLeftPanelProjectExpand({
		panelSend,
		ready,
		status,
		engine,
		connectionEpoch,
		currentCwd,
		sessions,
		projectSessions,
		effectiveProjects,
		holdProjectScrollTopOnShrink,
		measureProjectChildrenHeight,
		settleProjectScrollSpacer,
	});

	const finishedSubagentCount = useCallback(
		(list: ConversationSummary[], scopeId?: string): number =>
			countFinishedSubagents(list, scopeId, activeConversationId),
		[activeConversationId],
	);

	const countScopeSubagents = useCallback(
		(list: ConversationSummary[], scopeId?: string): number => countAllScopeSubagents(list, scopeId),
		[],
	);

	const countRunningSubagentDescendants = useCallback(
		(list: ConversationSummary[], scopeId?: string): number => countRunningSubagents(list, scopeId),
		[],
	);

	// 重命名入口：先清掉删除二次确认，再写入草稿与重命名目标（供会话右键菜单复用）
	const setRenamingState = useCallback((key: string, draft: string) => {
		setConfirmDel(null);
		setRenameDraft(draft);
		setRenaming(key);
	}, []);
	const clearConfirmDel = useCallback(() => setConfirmDel(null), []);

	// 会话右键菜单的构造与动作派发（含强制关闭 / 删除的菜单内二次点击确认）已抽离到独立 hook
	const { sessionMenuAvailable, openSessionMenu, openSessionMenuAt } = useLeftPanelSessionMenu({
		uiContextSession,
		quickAskReferenceMenus,
		conversations,
		sessions,
		projectSessions,
		elsewhere,
		finishedSubagentCount,
		conversationRefCapable: capabilities.conversationRef,
		archSet,
		normArchiveKey,
		toggleArch,
		t,
		panelSend,
		currentCwd,
		setRenamingState,
		clearConfirmDel,
	});

	// RowConv / HistoryRunningInfo 已提到 ./left-panel/left-panel-types（供抽离出的行组件复用）
	const panelRef = useRef<HTMLElement>(null);
	const [weights, setWeights] = useState<LpWeights>(() => loadLpWeights());
	useEffect(() => {
		try {
			localStorage.setItem(LS_LP_SIZES, JSON.stringify(weights));
		} catch {}
	}, [weights]);

	const runningAll: RowConv[] = useMemo(() => {
		const localFiles = new Set<string>();
		const localCwdTitles = new Set<string>();
		for (const c of conversations) {
			if (c.sessionFile) localFiles.add(c.sessionFile);
			localCwdTitles.add(`${c.cwd}\0${c.title}`);
		}

		const filteredElsewhere: RowConv[] = [];
		const seenKeys = new Set<string>();

		for (const w of elsewhere) {
			if (!w.convId && w.independent !== false) {
				if (w.sessionFile && localFiles.has(w.sessionFile)) continue;
				if (localCwdTitles.has(`${w.cwd}\0${w.title}`)) continue;
			}

			const key = w.convId
				? `conv:${w.owner}:${w.convId}`
				: w.sessionFile
					? `file:${w.sessionFile}`
					: `title:${w.cwd}\0${w.title}`;
			if (seenKeys.has(key)) continue;
			seenKeys.add(key);

			const rowId =
				w.convId && w.owner
					? `elsewhere:${w.owner}:${w.convId}`
					: w.sessionFile
						? `elsewhere:${w.owner}:${w.cwd}:${w.sessionFile}`
						: `elsewhere:${w.cwd}:${w.title}${w.owner ? `:${w.owner}` : ""}`;
			// 子代理行挂到同一持有方的父行下（双方 id 都由 `elsewhere:<owner>:` 拼成）
			const parentRowId = w.isSubagent && w.owner && w.parentId ? `elsewhere:${w.owner}:${w.parentId}` : undefined;

			filteredElsewhere.push({
				id: rowId,
				title: w.title,
				cwd: w.cwd,
				messageCount: 0,
				isStreaming: w.isStreaming,
				...(w.modified != null && w.modified > 0 ? { modified: w.modified } : {}),
				isSubagent: Boolean(w.isSubagent),
				...(parentRowId ? { parentId: parentRowId } : {}),
				elsewhere: true as const,
				...(w.engine ? { engine: w.engine } : {}),
				pseudo: Boolean(w.pseudo),
				independent: w.independent,
				...(w.forked ? { forked: true as const } : {}),
				ownerOffline: Boolean(w.ownerOffline),
				sessionFile: w.sessionFile,
				...(w.owner && w.convId ? { owner: w.owner, convId: w.convId } : {}),
				...(w.hasQuestion ? { hasQuestion: true as const } : {}),
				// 在线外部会话（如 pi-delegate）在项目已初始化后新出现时从首帧起就排在顶部新会话附近，避免先掉底再跳上
				...(!w.ownerOffline ? { preferTop: true as const } : {}),
			});
		}

		// 父行没出来（被本地会话去重挡掉，或持有方只丢了子代理）就不留孤儿子代理行，
		// 否则 buildConversationRows 会把它当根行顶到列表最上面。
		const presentRowIds = new Set<string>(conversations.map((c) => c.id));
		for (const c of filteredElsewhere) presentRowIds.add(c.id);
		const keptElsewhere = filteredElsewhere.filter(
			(c) => !c.isSubagent || Boolean(c.parentId && presentRowIds.has(c.parentId)),
		);

		return [...conversations, ...keptElsewhere];
	}, [conversations, elsewhere]);

	// 仅当左侧栏实际渲染了对应的「别处运行」行时，才屏蔽本地同 ID 行的「当前」高亮；
	// 通用引擎跨端同会话观战不会生成 elsewhere 行，此时本地行应正常显示「当前」。
	const effectiveSharedOwner = useMemo(() => {
		if (!sharedConversationOwner || !activeConversationId) return undefined;
		const hasSharedRow = runningAll.some(
			(c) => c.elsewhere && c.owner === sharedConversationOwner && c.convId === activeConversationId,
		);
		return hasSharedRow ? sharedConversationOwner : undefined;
	}, [runningAll, sharedConversationOwner, activeConversationId]);

	// 共享查看（观战别的客户端）时 `activeConversationId` 是持有方的**局部**对话 id（pi 是 c1/c2…），
	// 与本端同 id 的会话会撞车：这时改用共享会话的文件身份判「当前」，只有拿不到文件身份
	// （通用引擎没有 sessionFile）才退回 id 比对。
	const inSharedView = Boolean(sharedConversationOwner);
	const sharedSessionFileKey = useMemo(
		() => (inSharedView ? normalizeSessionPathKey(currentFile) || null : null),
		[inSharedView, currentFile],
	);
	// 当前快照的归一化 sessionFile key（不限于共享态，供各对话行做文件高亮兑底）
	const activeSessionFileKey = useMemo(() => normalizeSessionPathKey(currentFile) || null, [currentFile]);

	// 当前活跃会话若是子代理，自动展开其父行（算作用户点开过），避免当前子代理被默认折叠藏住
	const activeSubagentParentsKey = useMemo(
		() =>
			collectActiveSubagentParentKeys({
				runningAll,
				sessions,
				projectSessions,
				activeConversationId,
				activeSessionFileKey,
			}).join("\u0000"),
		[runningAll, sessions, projectSessions, activeConversationId, activeSessionFileKey],
	);
	useEffect(() => {
		if (!activeSubagentParentsKey) return;
		expandSubagents(activeSubagentParentsKey.split("\u0000"));
	}, [activeSubagentParentsKey, expandSubagents]);

	// HistoryRunningInfo 定义见 ./left-panel/left-panel-types

	const runningInfoBySession = useMemo(() => {
		const byId = new Map<string, RowConv>();
		const kids = new Map<string, RowConv[]>();
		for (const c of runningAll) {
			byId.set(c.id, c);
		}
		for (const c of runningAll) {
			if (c.parentId && byId.has(c.parentId)) {
				const arr = kids.get(c.parentId) ?? [];
				arr.push(c);
				kids.set(c.parentId, arr);
			}
		}

		const getDescendants = (id: string): RowConv[] => {
			const res: RowConv[] = [];
			const queue = [...(kids.get(id) ?? [])];
			const visited = new Set<string>();
			while (queue.length > 0) {
				const item = queue.shift()!;
				if (visited.has(item.id)) continue;
				visited.add(item.id);
				res.push(item);
				const sub = kids.get(item.id);
				if (sub) queue.push(...sub);
			}
			return res;
		};

		const index = new SessionIdentityIndex<HistoryRunningInfo>();

		for (const c of runningAll) {
			const descendants = getDescendants(c.id);
			const hasStreaming = descendants.some((d) => d.isStreaming || d.completionPending);
			const hasQuestion = descendants.some((d) => Boolean(d.hasQuestion));
			const hasError = descendants.some((d) => Boolean(d.error));

			const isStreaming = Boolean(c.isStreaming || c.completionPending || hasStreaming);
			const question = Boolean(c.hasQuestion || hasQuestion);
			const err = Boolean(c.error || hasError);

			const info: HistoryRunningInfo = {
				conv: c,
				isStreaming,
				hasQuestion: question,
				hasError: err,
				// 悬停提示优先给可读摘要（issue #978）：原文可能是 `<html>408 Request Time-out</html>`。
				// 线上 `error` 原文不动，摘要由 `server/model-error.ts` 分类产出（单源）。
				error: c.errorInfo?.summary ?? c.error,
			};

			index.add(c, info, sessionLookupKeys(c));
		}

		return index;
	}, [runningAll]);

	const getHistoryRunningInfo = useCallback(
		(s: SessionSummary): HistoryRunningInfo | undefined => {
			if (s.path.startsWith("conv:") && runningInfoBySession.has({ id: s.path })) {
				return runningInfoBySession.get({ id: s.path });
			}
			return runningInfoBySession.get(s, sessionLookupKeys(s));
		},
		[runningInfoBySession],
	);

	const projectTreeModel = useMemo(
		() =>
			buildProjectTreeModel({
				effectiveProjects,
				currentCwd,
				runningAll,
				activeConversationId,
				expandedProjects,
				projectSessions,
				rawProjectSessions,
				sessions,
				engine,
				loadingProjects,
				ready,
				showSubagents,
				expandedSubagents,
				checkUnread,
				projectVisibleCounts,
				projectSessionsHasMore,
				projectSessionsTotal,
				hiddenEngineSet,
				isHistArch,
				rowOwnerResolver: resolveRowOwner,
			}),
		[
			effectiveProjects,
			currentCwd,
			runningAll,
			expandedProjects,
			projectSessions,
			rawProjectSessions,
			sessions,
			engine,
			loadingProjects,
			activeConversationId,
			expandedSubagents,
			showSubagents,
			checkUnread,
			projectVisibleCounts,
			projectSessionsHasMore,
			projectSessionsTotal,
			hiddenEngineSet,
			conversationOrderVersion,
			isHistArch,
			ready,
		],
	);
	/**
	 * 布局测量用的轻量签名：行序 / 行数 / 运行态 / 折叠展开配额。
	 * 为什么不能直接用 `projectTreeModel` 对象：流式期间每帧快照推送都会换掉它的引用，
	 * 于是每次 commit 都把全部行 `getBoundingClientRect()` 量一遍，命中重排测量却没任何行真的动过。
	 */
	const leftLayoutSignature = useMemo(
		() => `${filterText}\u0000${projectTreeModel.map((m) => `${m.pNorm}=${m.layoutKey}`).join("|")}`,
		[projectTreeModel, filterText],
	);

	useLayoutEffect(() => {
		sessionPositionsRef.current = runLeftPanelLayoutAnimation(projectScrollRef.current, sessionPositionsRef.current);
		// 列表布局变化（显示更多/展开等）后收敛底部垫片，避免残留空白
		settleProjectScrollSpacer();
		// 只由行序签名驱动：快照高频推送但行没动时不再重复测量
	}, [leftLayoutSignature, settleProjectScrollSpacer]);

	const {
		shownPlan,
		hasGroupsSection,
		effectivePlan,
		collapsedOf,
		flexKeys,
		createSashHandler,
		refreshExpandedProjects,
	} = useLeftPanelSectionLayout({
		uiSections,
		collapseProjects,
		collapseConvs,
		collapseSessions,
		collapseGroups,
		pluginCollapsed,
		weights,
		setWeights,
		panelRef,
		ready,
		status,
		active,
		cwd,
		currentCwd,
		panelSend,
		serverListLimit,
		effectiveProjects,
		expandedProjects,
		initialRequestedRef,
		requestSessions,
	});

	const pluginItemCount = (uiPluginRunning ?? []).reduce((n, g) => n + g.items.length, 0);
	const runningCount = runningAll.length + pluginItemCount;

	useEffect(() => {
		if (runningCount === 0 && convTab === "running") {
			setConvTab("stream");
		}
	}, [runningCount, convTab]);

	const runningRowEntries = useMemo(
		() => [...(uiLeftSessions ?? []), ...(uiLeftRunning ?? [])],
		[uiLeftSessions, uiLeftRunning],
	);
	const historyRowEntries = useMemo(
		() => [...(uiLeftSessions ?? []), ...(uiLeftHistory ?? [])],
		[uiLeftSessions, uiLeftHistory],
	);

	const displayName = (s: SessionSummary): string => {
		const title = s.displayName || s.name || s.firstMessage?.trim();
		return title && title.length > 0 ? title : t("emptyChat");
	};

	// projectName 在组件内保留为别名，调用点不变
	const projectName = projectNameOf;
	const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) =>
		handleLeftTreeKeyDown(e, { stableProjects, expandedProjects, moveProject, toggleProjectExpand });
	const {
		projectLongPressTimerRef,
		projectLongPressStartRef,
		projectLongPressOpenedAtRef,
		clearProjectLongPress,
		openProjectMenuAt,
		openProjectMenu,
	} = useLeftPanelProjectMenu({
		cwd,
		expandedProjects,
		setExpandedProjects,
		stableProjects,
		moveProject,
		toggleProjectExpand,
		markProjectDismissed,
		panelSend,
		t,
		uiContextProject,
	});

	// 手机端快速轻点会被浏览器跳过 :active（与设置页同一现象）：点按项目行时短暂点亮浅底，定时清除避免残留
	const [pressedProject, setPressedProject] = useState<string | null>(null);
	const projectPressTimerRef = useRef<number | null>(null);
	useEffect(() => {
		return () => {
			if (projectPressTimerRef.current !== null) window.clearTimeout(projectPressTimerRef.current);
		};
	}, []);
	const flashProjectPress = useCallback((path: string) => {
		if (projectPressTimerRef.current !== null) window.clearTimeout(projectPressTimerRef.current);
		setPressedProject(path);
		projectPressTimerRef.current = window.setTimeout(() => {
			projectPressTimerRef.current = null;
			setPressedProject(null);
		}, 180);
	}, []);

	const delButton = makeDelButton(confirmDel, setConfirmDel);

	const effFlex = makeSectionFlex(flexKeys, collapsedOf, weights);
	const sashAfter = buildSashMap(flexKeys, collapsedOf, createSashHandler, setWeights, t);

	const handleBlankDoubleClick = useCallback(
		(e: React.MouseEvent) => {
			const target = e.target as HTMLElement | null;
			if (!target) return;
			if (target.closest(".lp-row") || target.closest("button, input, select, textarea, a")) {
				return;
			}
			panelSend({ type: "new_chat" });
			focusComposer();
		},
		[panelSend],
	);

	const renderHistorySessionRow = (s: SessionSummary, _projectPath?: string) => (
		<LeftPanelHistoryRow
			session={s}
			currentFile={currentFile}
			engine={engine}
			activeConversationId={activeConversationId}
			sharedConversationOwner={effectiveSharedOwner}
			inSharedView={inSharedView}
			sharedSessionFileKey={sharedSessionFileKey}
			transition={transition}
			getHistoryRunningInfo={getHistoryRunningInfo}
			checkUnread={checkUnread}
			renameOverrides={renameOverrides}
			displayName={displayName}
			renaming={renaming}
			renameDraft={renameDraft}
			setRenameDraft={setRenameDraft}
			selectRenameInput={selectRenameInput}
			commitRename={commitRename}
			cancelRename={cancelRename}
			setRenaming={setRenaming}
			confirmDel={confirmDel}
			setConfirmDel={setConfirmDel}
			delButton={delButton}
			panelSend={panelSend}
			openSessionMenu={openSessionMenu}
			openSessionMenuAt={openSessionMenuAt}
			historyRowEntries={historyRowEntries}
			onUiAction={onUiAction}
			currentCwd={currentCwd}
			showSubagents={showSubagents}
			expandedSubagents={expandedSubagents}
			toggleSubagents={toggleSubagents}
			t={t}
		/>
	);

	// 运行中对话行的渲染 props（已抽离到 LeftPanelRunningRow，供项目树内多处复用）
	const runningRowProps: Omit<LeftPanelRunningRowProps, "row" | "projectPath"> = {
		engine,
		activeConversationId,
		activeSessionFileKey,
		sharedConversationOwner: effectiveSharedOwner,
		inSharedView,
		sharedSessionFileKey,
		transition,
		checkUnread,
		confirmTakeover,
		setConfirmTakeover,
		confirmDel,
		setConfirmDel,
		delButton,
		toggleSubagents,
		panelSend,
		sessionMenuAvailable,
		openSessionMenu,
		openSessionMenuAt,
		presetNames,
		t,
		renameOverrides,
		renaming,
		renameDraft,
		setRenameDraft,
		selectRenameInput,
		commitRename,
		cancelRename,
		setRenaming,
		finishedSubagentCount,
		countRunningSubagentDescendants,
		countScopeSubagents,
		conversations,
		projectSessions,
		sessions,
		currentCwd,
		runningRowEntries,
		onUiAction,
	};

	const sectionNodes: Record<"projects" | "convs" | "sessions", React.ReactNode> = {
		projects: (
			<>
				{/* 左栏不再分 tab：智能体、群组、项目树同层排开，各自折叠。 */}
				<AgentBotsSection active={active} activeBotId={activeBotId} cwd={cwd} />
				{hasGroupsSection && (
					<DeviceGroupSection
						entry={uiSections?.find((entry) => entry.id === "host:lp-groups")}
						active={active}
						selectedRoomId={activeGroupId}
						hideWhenEmpty
						autoHeight
					/>
				)}
				<LeftPanelSearchView
					collapseProjects={collapseProjects}
					projectFlex={effFlex("projects")}
					projectCount={projects.length}
					toggleProjects={toggleProjects}
					refreshExpandedProjects={refreshExpandedProjects}
					ready={ready}
					status={status}
					workspaceMenuAnchor={workspaceMenuAnchor}
					workspaceMenuOpen={workspaceMenuOpen}
					setWorkspaceMenuOpen={setWorkspaceMenuOpen}
					workspaceMenu={workspaceMenu}
					uiProjectsActions={uiProjectsActions}
					onUiAction={onUiAction}
					onCreateCli={onCreateCli}
					tabs={tabs}
					cwd={cwd}
					setProjectPickerInitialTab={setProjectPickerInitialTab}
					setProjectPickerOpen={setProjectPickerOpen}
					onOpenSandboxModal={onOpenSandboxModal}
					panelSend={panelSend}
					focusComposer={focusComposer}
					hasProjects={effectiveProjects.length > 0}
					scrollRef={projectScrollRef}
					onScroll={handleProjectScroll}
					onBlankDoubleClick={handleBlankDoubleClick}
					onTreeKeyDown={handleTreeKeyDown}
					filterText={filterText}
					setFilterText={setFilterText}
					t={t}
				>
					{(() => {
						const transitionCwdNorm = transition?.kind === "cwd" ? normalizeSessionPathKey(transition.target) : null;
						const q = filterText.trim().toLowerCase();
						const views = computeProjectViews(projectTreeModel, {
							filterText,
							isHistArch,
							renameOverrides,
							displayName,
							projectName,
						});
						if (q && views.every((v) => v === null)) {
							return <div className="lp-filter-empty">{t("lpFilterNoMatch")}</div>;
						}
						return views.map((m) => {
							if (!m) return null;
							const { p, pNorm, active, isCollapsed, pRunningRows, idleSessions, actuallyRunningCount, unreadCount } =
								m;
							const switching = transitionCwdNorm !== null && transitionCwdNorm === pNorm;
							const sbx = p.sandbox;
							const dispName = sbx ? sbx.name : projectName(p.path);
							const hasRunning = actuallyRunningCount > 0;
							const hasUnread = unreadCount > 0;

							if (!isCollapsed) {
								everExpandedRef.current.add(pNorm);
							}
							const hasPinnedHistory = idleSessions.some((s) => s.pinned);
							const shouldMountChildren =
								!isCollapsed ||
								pRunningRows.length > 0 ||
								active ||
								// 刷新后一直是收起状态、也没展开过的项目：只要里面有钉住的行，
								// 子节点就得挂上，否则那行永远不出现（要手动展开再收才看得到）。
								hasPinnedHistory ||
								everExpandedRef.current.has(pNorm);

							const dropClass =
								dropHint?.path === p.path && dragProject && dragProject !== p.path
									? dropHint.after
										? " drop-after"
										: " drop-before"
									: "";
							return (
								<div
									className={`lp-project-node${dragProject === p.path ? " dragging" : ""}${dropClass}`}
									key={p.path}
									role="treeitem"
									aria-expanded={!isCollapsed}
									aria-selected={active}
									onDragOver={(e) => {
										if (!dragProject || dragProject === p.path) return;
										e.preventDefault();
										e.dataTransfer.dropEffect = "move";
										const r = e.currentTarget.getBoundingClientRect();
										const after = e.clientY > r.top + Math.min(r.height, 32) / 2;
										if (dropHint?.path !== p.path || dropHint.after !== after) setDropHint({ path: p.path, after });
									}}
									onDrop={(e) => {
										if (!dragProject) return;
										e.preventDefault();
										const r = e.currentTarget.getBoundingClientRect();
										moveProject(dragProject, p.path, e.clientY > r.top + Math.min(r.height, 32) / 2);
										setDragProject(null);
										setDropHint(null);
									}}
								>
									<div
										className={`lp-row lp-project-head-row${active ? " active" : ""}${switching ? " switching" : ""}${isCollapsed ? " is-collapsed" : " is-expanded"}${hasRunning ? " has-running" : ""}${hasUnread ? " has-unread" : ""}${pressedProject === p.path ? " is-pressed" : ""}`}
										// 移动端触屏禁用 HTML5 draggable，避免长按被浏览器劫持为拖拽导致无法弹出操作菜单
										draggable={
											!switching && !(typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches)
										}
										onDragStart={(e) => {
											e.dataTransfer.effectAllowed = "move";
											e.dataTransfer.setData("text/plain", p.path);
											setDragProject(p.path);
										}}
										onDragEnd={() => {
											setDragProject(null);
											setDropHint(null);
										}}
										onMouseLeave={() => setConfirmDel((k) => (k === `proj:${p.path}` ? null : k))}
										onContextMenu={(e) => openProjectMenu(e, p)}
										onTouchStart={(e) => {
											if (switching || e.touches.length !== 1) return;
											const touch = e.touches[0];
											clearProjectLongPress();
											projectLongPressStartRef.current = { x: touch.clientX, y: touch.clientY };
											projectLongPressTimerRef.current = window.setTimeout(() => {
												projectLongPressTimerRef.current = null;
												projectLongPressStartRef.current = null;
												projectLongPressOpenedAtRef.current = Date.now();
												navigator.vibrate?.(12);
												openProjectMenuAt(touch.clientX, touch.clientY, p);
											}, 480);
										}}
										onTouchMove={(e) => {
											const start = projectLongPressStartRef.current;
											if (!start || e.touches.length !== 1) return;
											const touch = e.touches[0];
											if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
												clearProjectLongPress();
											}
										}}
										onTouchEnd={clearProjectLongPress}
										onTouchCancel={clearProjectLongPress}
										onClickCapture={(e) => {
											// 长按刚弹出菜单时拦截紧随其后的松手 click，避免误切目录
											if (Date.now() - projectLongPressOpenedAtRef.current < 600) {
												e.preventDefault();
												e.stopPropagation();
												return;
											}
											// 点按项目行短暂点亮浅底反馈（点「…」按钮时不点亮整行）
											if (!(e.target as HTMLElement | null)?.closest(".lp-row-more-btn")) {
												flashProjectPress(p.path);
											}
										}}
									>
										<button
											type="button"
											className={`lp-project-header-item project-item ${active ? "active" : ""} ${switching ? "switching" : ""}${hasRunning ? " has-running" : ""}${hasUnread ? " has-unread" : ""}`}
											title={`${
												sbx?.sourcePath
													? `${dispName}\n${t("sandboxSourceLabel")}: ${sbx.sourcePath}\n${p.path}`
													: p.path
											}\n${t("lpDragToReorder")}`}
											disabled={switching}
											data-lp-nav=""
											data-project-path={p.path}
											aria-current={active ? "true" : undefined}
											aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
											onClick={() => {
												if (!switching) {
													if (!active && loadProjectClickSwitch()) {
														panelSend({ type: "set_cwd", path: p.path });
														setExpandedProjects((prev) => {
															const norm = normalizeSessionPathKey(p.path);
															if (prev.has(norm)) return prev;
															const next = new Set(prev);
															next.add(norm);
															return next;
														});
													} else {
														toggleProjectExpand(p.path);
													}
												}
											}}
											onDoubleClick={(e) => {
												e.stopPropagation();
												if (switching) return;
												// 目标项目直接写在 new_chat 上：服务端先切工作区、核验后再建会话（#872），
												// 不再发「set_cwd + new_chat」两条各自竞速的消息。
												panelSend({ type: "new_chat", cwd: p.path });
												focusComposer();
											}}
										>
											<span
												className="lp-project-chevron"
												aria-hidden="true"
												onClick={(e) => {
													e.stopPropagation();
													toggleProjectExpand(p.path);
												}}
												title={isCollapsed ? t("expandSection") : t("collapseSection")}
											>
												{isCollapsed ? <LuFolder size={14} /> : <LuFolderOpen size={14} />}
											</span>
											{sbx && <LuFlaskConical className="project-icon sandbox-icon" />}
											<span className="lp-project-name" title={dispName}>
												{dispName}
											</span>
											{sbx && (
												<span className={`lp-sandbox-badge ${sbx.ephemeral ? "ephemeral" : "permanent"}`}>
													{sbx.ephemeral ? t("sandboxBadgeEphemeral") : t("sandboxBadgePermanent")}
												</span>
											)}
											<span className="conv-meta-zone">
												{switching && <HalfRingSpinner className="status-spinner-right" />}
												{hasRunning && (
													<span className="lp-project-running-badge" title={t("tabRunning")}>
														<span className="lp-project-running-dot" />
														<span>{actuallyRunningCount}</span>
													</span>
												)}
												{hasUnread && (
													<span className="lp-project-unread-badge" title={t("completedUnreadBadge")}>
														<span className="lp-project-unread-dot" />
														<span>{unreadCount}</span>
													</span>
												)}
												<span className={`project-time ${switching ? "switching-pct" : ""}`}>
													{switching
														? `${transition?.progress ?? 0}%`
														: p.lastUsed > 0
															? formatModified(p.lastUsed)
															: ""}
												</span>
											</span>
										</button>

										<div className="lp-project-actions">
											<NativeCliCreateEntry cwd={p.path} onCreateCli={onCreateCli}>
												<button
													type="button"
													className="lp-project-btn lp-project-new-chat-btn"
													title={t("newChat")}
													onClick={(e) => {
														e.stopPropagation();
														panelSend({ type: "new_chat", cwd: p.path });
														focusComposer();
													}}
												>
													<FiPlus />
												</button>
											</NativeCliCreateEntry>
											<button
												type="button"
												className={`lp-project-btn lp-project-del-btn ${confirmDel === `proj:${p.path}` ? "confirm danger" : ""}`}
												title={
													confirmDel === `proj:${p.path}`
														? sbx
															? t("sandboxActionDestroy")
															: t("deleteProjectConfirm")
														: sbx
															? t("sandboxActionDestroyTip")
															: t("deleteProject")
												}
												onClick={(e) => {
													e.stopPropagation();
													if (confirmDel === `proj:${p.path}`) {
														setConfirmDel(null);
														clearLastCwdIfMatches(p.path);
														clearCachedProject(p.path);
														if (!sbx) markProjectDismissed(p.path);
														panelSend(
															sbx
																? { type: "destroy_sandbox", path: p.path }
																: { type: "remove_project", path: p.path },
														);
													} else {
														setConfirmDel(`proj:${p.path}`);
													}
												}}
											>
												{confirmDel === `proj:${p.path}` ? <FiCheck /> : <FiTrash2 />}
											</button>
											<LeftPanelInlineFileTree
												rows={uiLeftProject}
												wrapClass="lp-slot-project"
												target={{ id: p.path, kind: "project", label: dispName }}
												onUiAction={onUiAction}
											/>
										</div>
										<button
											type="button"
											className="lp-row-more-btn"
											title={t("more")}
											aria-label={t("more")}
											onClick={(e) => {
												e.stopPropagation();
												const r = e.currentTarget.getBoundingClientRect();
												openProjectMenuAt(r.left, r.bottom + 4, p);
											}}
										>
											<FiMoreHorizontal size={15} />
										</button>
									</div>

									{}
									<LeftPanelProjectChildren
										m={m}
										shouldMountChildren={shouldMountChildren}
										effectiveSharedOwner={effectiveSharedOwner}
										activeConversationId={activeConversationId}
										engine={engine}
										failedProjects={failedProjects}
										ready={ready}
										status={status}
										loadingMore={loadingMore}
										requestSessions={requestSessions}
										serverListLimit={serverListLimit}
										setProjectVisibleCounts={setProjectVisibleCounts}
										setLoadingMoreProjects={setLoadingMoreProjects}
										archOpen={archOpen}
										setArchOpen={setArchOpen}
										holdProjectScrollTopOnShrink={holdProjectScrollTopOnShrink}
										settleProjectScrollSpacer={settleProjectScrollSpacer}
										toggleProjectExpand={toggleProjectExpand}
										isHistArch={isHistArch}
										isConvArch={isConvArch}
										runningRowProps={runningRowProps}
										renderHistorySessionRow={renderHistorySessionRow}
										t={t}
									/>
								</div>
							);
						});
					})()}
					<div className="lp-scroll-tail" ref={projectScrollSpacerRef} aria-hidden="true" />
					<LeftPanelPluginRunning
						uiPluginRunning={uiPluginRunning}
						onPluginRunningAction={onPluginRunningAction}
						t={t}
					/>
				</LeftPanelSearchView>
			</>
		),
		convs: null,
		sessions: null,
	};

	const renderPluginSection = (key: LpSectionKey): React.ReactNode => {
		const entry = shownPlan.find((p) => p.key === key)?.entry;
		if (!entry) return null;
		const collapsed = collapsedOf(key);
		return (
			<div
				className={`lp-section lp-section-plugin ${collapsed ? "collapsed" : ""}`}
				style={!collapsed ? { flex: `${effFlex(key)} 1 0px` } : undefined}
			>
				<LeftPanelSectionHeader
					title={entry.label}
					collapsed={collapsed}
					onToggle={() => togglePluginCollapsed(key)}
					t={t}
				/>
				{!collapsed && (
					<div className="lp-section-body lp-plugin-section-body">{renderPluginSectionBody?.(entry) ?? null}</div>
				)}
			</div>
		);
	};
	const renderSection = (key: LpSectionKey): React.ReactNode => {
		// 群组块默认住在「项目」分区里；只有项目分区被隐藏时，它才单独成一个可拖动分区。
		if (key === "groups") {
			return (
				<DeviceGroupSection
					entry={uiSections?.find((entry) => entry.id === "host:lp-groups")}
					active={active}
					selectedRoomId={activeGroupId}
					flex={effFlex("groups")}
					onCollapsedChange={setCollapseGroups}
				/>
			);
		}
		return key === "projects" || key === "convs" || key === "sessions" ? sectionNodes[key] : renderPluginSection(key);
	};

	return (
		<aside ref={panelRef as React.RefObject<HTMLDivElement>} className="panel panel-left lp-panel">
			{collapsible && onToggleCollapse && (
				<button type="button" className="panel-collapse-btn" title={t("collapsePanel")} onClick={onToggleCollapse}>
					<FiChevronLeft />
				</button>
			)}
			{effectivePlan.map(({ key }) => (
				<Fragment key={key}>
					{renderSection(key)}
					{sashAfter.get(key) ?? null}
				</Fragment>
			))}
			<ProjectPicker
				open={projectPickerOpen}
				initialTab={projectPickerInitialTab}
				currentCwd={currentCwd}
				pathCompletions={pathCompletions ?? []}
				workspaceRoots={workspaceRoots}
				onClose={() => setProjectPickerOpen(false)}
				onSelectDirectory={(path) => panelSend({ type: "set_cwd", path })}
				onCreateProject={(path) => panelSend({ type: "make_dir", path, setAsCwd: true })}
			/>
		</aside>
	);
});
