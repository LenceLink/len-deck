import { Fragment } from "react";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { ConvRowItem } from "../../conv-groups";
import type { Translate } from "../../i18n";
import { nativeCliRowState } from "../../native-cli";
import type { ConnStatus, SessionSummary } from "../../types";
import type { RowConv } from "./left-panel-types";
import type { ProjectTreeModelItem } from "./LeftPanelSearchView";
import { LeftPanelRunningRow, type LeftPanelRunningRowProps } from "./LeftPanelRunningRow";
import {
	isPinnedRowVisible,
	SESSION_LIST_FIRST_PAGE,
	SESSION_ROWS_DEFAULT,
	SESSION_ROWS_STEP,
} from "./left-panel-utils";

/** 归档判定谓词（与 LeftPanel 内 isConvArch 签名一致） */
export type ConvArchPredicate = (c: {
	sessionFile?: string | null;
	sessionId?: string | null;
	id?: string | null;
}) => boolean;

export interface LeftPanelProjectChildrenProps {
	/** 项目树模型单元 */
	m: ProjectTreeModelItem;
	/** 是否挂载子树（折叠态下仍需挂载钉住/运行中/未读/曾经展开过的项目） */
	shouldMountChildren: boolean;
	effectiveSharedOwner?: string;
	activeConversationId: string;
	engine?: string;
	failedProjects: ReadonlySet<string>;
	ready: boolean;
	status: ConnStatus;
	loadingMore: ReadonlySet<string>;
	requestSessions: (msg: { type: "list_sessions"; path: string; limit?: number; force?: boolean }) => boolean;
	serverListLimit: (path: string) => number;
	setProjectVisibleCounts: Dispatch<SetStateAction<Record<string, number>>>;
	setLoadingMoreProjects: Dispatch<SetStateAction<Set<string>>>;
	archOpen: Record<string, boolean>;
	setArchOpen: Dispatch<SetStateAction<Record<string, boolean>>>;
	holdProjectScrollTopOnShrink: (delta: number) => void;
	settleProjectScrollSpacer: () => void;
	toggleProjectExpand: (projectPath: string) => void;
	isHistArch: (s: SessionSummary) => boolean;
	isConvArch: ConvArchPredicate;
	runningRowProps: Omit<LeftPanelRunningRowProps, "row" | "projectPath">;
	renderHistorySessionRow: (s: SessionSummary, projectPath?: string) => ReactNode;
	t: Translate;
}

/**
 * 项目树子节点：运行中/历史行、显示更多/收起、归档组与折叠态历史提示。
 * 原 LeftPanel 内联 JSX 原样抽离，className、事件与渲染顺序逐字一致。
 */
export function LeftPanelProjectChildren({
	m,
	shouldMountChildren,
	effectiveSharedOwner,
	activeConversationId,
	engine,
	failedProjects,
	ready,
	status,
	loadingMore,
	requestSessions,
	serverListLimit,
	setProjectVisibleCounts,
	setLoadingMoreProjects,
	archOpen,
	setArchOpen,
	holdProjectScrollTopOnShrink,
	settleProjectScrollSpacer,
	toggleProjectExpand,
	isHistArch,
	isConvArch,
	runningRowProps,
	renderHistorySessionRow,
	t,
}: LeftPanelProjectChildrenProps) {
	if (!shouldMountChildren) return null;
	const {
		p,
		pNorm,
		isCollapsed,
		isLoadingSessions,
		pRunningRows,
		idleSessions,
		activeIdleCount,
		totalHistory,
		orderedBlocks,
		maxVisible,
		hasMore,
		unreadCount,
		serverHasMore,
	} = m;
	const hasUnread = unreadCount > 0;

	const activeBlocks = orderedBlocks.filter((block) =>
		block.kind === "conversation" ? !isConvArch(block.target) : !isHistArch(block.target),
	);
	const archivedBlocks = orderedBlocks.filter((block) =>
		block.kind === "conversation" ? isConvArch(block.target) : isHistArch(block.target),
	);
	const isArchExpanded = Boolean(archOpen[pNorm]);
	const isConvRowVisibleWhenCollapsed = (row: ConvRowItem): boolean => {
		const c = row.c as RowConv;
		if (c.pinned) return true;
		if (c.elsewhere) {
			const elseOwner = c.owner;
			const elseConvId = c.convId;
			if (effectiveSharedOwner === elseOwner && activeConversationId === elseConvId) return true;
		} else if (
			!effectiveSharedOwner &&
			activeConversationId === c.id &&
			(!c.engine || !engine || c.engine === engine)
		) {
			return true;
		}
		const cliState = c.nativeCli ? nativeCliRowState(c.nativeCli, c.error) : undefined;
		return Boolean(
			c.isStreaming ||
			row.hasStreaming ||
			c.completionPending ||
			c.hasQuestion ||
			row.hasQuestion ||
			cliState === "busy" ||
			cliState === "waiting",
		);
	};
	const isConvBlockVisibleWhenCollapsed = (
		block: Extract<(typeof activeBlocks)[number], { kind: "conversation" }>,
	): boolean => block.rows.some(isConvRowVisibleWhenCollapsed);
	const visibleCollapsedConvCount = activeBlocks.filter(
		(block) => block.kind === "conversation" && isConvBlockVisibleWhenCollapsed(block),
	).length;
	const hiddenCollapsedConvCount = activeBlocks.filter(
		(block) => block.kind === "conversation" && !isConvBlockVisibleWhenCollapsed(block),
	).length;
	const collapsedHistoryCount = idleSessions.length + hiddenCollapsedConvCount;

	return (
		<div
			className={`lp-project-tree-children${isCollapsed ? " is-collapsed" : " is-expanded"}${visibleCollapsedConvCount > 0 ? " has-running-rows" : ""}`}
		>
			{activeBlocks.map((block) => {
				// 钉住的历史行在项目收起时仍然显示 —— 钉住就是让它常驻，
				// 否则一收起项目它就从左栏消失了，跟没钉一样。
				const pinnedVisible = isPinnedRowVisible(isCollapsed, block);
				const convVisible = block.kind === "conversation" && isConvBlockVisibleWhenCollapsed(block);
				return (
					<Fragment key={block.key}>
						{block.kind === "conversation" ? (
							convVisible ? (
								block.rows.map((row) => (
									<LeftPanelRunningRow key={row.c.id} row={row} projectPath={p.path} {...runningRowProps} />
								))
							) : (
								<div className={`lp-history-collapsible${isCollapsed ? " collapsed" : " expanded"}`}>
									<div className="lp-history-collapsible-inner">
										{block.rows.map((row) => (
											<LeftPanelRunningRow key={row.c.id} row={row} projectPath={p.path} {...runningRowProps} />
										))}
									</div>
								</div>
							)
						) : (
							<div
								className={`lp-history-collapsible${isCollapsed && !pinnedVisible ? " collapsed" : " expanded"}${pinnedVisible ? " is-pinned-visible" : ""}`}
							>
								<div className="lp-history-collapsible-inner">{renderHistorySessionRow(block.target, p.path)}</div>
							</div>
						)}
					</Fragment>
				);
			})}

			<div className={`lp-history-collapsible${isCollapsed ? " collapsed" : " expanded"}`}>
				<div className="lp-history-collapsible-inner">
					{pRunningRows.length === 0 && idleSessions.length === 0 && !failedProjects.has(pNorm) && (
						<div className="lp-project-empty-tip">
							{isLoadingSessions ? <span>{t("loadingSessions")}</span> : <span>{t("noSessionsYet")}</span>}
						</div>
					)}

					{failedProjects.has(pNorm) && (
						<button
							type="button"
							className="lp-show-more-row"
							disabled={!ready || status !== "open"}
							onClick={() =>
								requestSessions({
									type: "list_sessions",
									path: p.path,
									limit: serverListLimit(p.path),
								})
							}
						>
							{t("sessionsLoadFailed")}
						</button>
					)}
					{hasMore && (
						<button
							type="button"
							className="lp-show-more-row"
							data-lp-nav=""
							disabled={loadingMore.has(pNorm)}
							onClick={(e) => {
								e.stopPropagation();
								const nextVisible = maxVisible + SESSION_ROWS_STEP;
								setProjectVisibleCounts((prev) => ({
									...prev,
									[pNorm]: nextVisible,
								}));
								if (serverHasMore && nextVisible >= (totalHistory ?? activeIdleCount)) {
									// 多要一页当本地余量；服务端按这个数决定解析多少个文件
									const limit = Math.max(
										SESSION_LIST_FIRST_PAGE,
										nextVisible + SESSION_ROWS_STEP + archivedBlocks.length,
									);
									setLoadingMoreProjects((prev) => {
										if (prev.has(pNorm)) return prev;
										const next = new Set(prev);
										next.add(pNorm);
										return next;
									});
									requestSessions({ type: "list_sessions", path: p.path, limit });
								}
							}}
						>
							<span>{loadingMore.has(pNorm) ? t("loadingSessions") : t("lpShowMore")}</span>
						</button>
					)}
					{maxVisible > SESSION_ROWS_DEFAULT && (
						<button
							type="button"
							className="lp-show-more-row"
							data-lp-nav=""
							onClick={(e) => {
								e.stopPropagation();
								setProjectVisibleCounts((prev) => {
									const next = { ...prev };
									delete next[pNorm];
									return next;
								});
							}}
						>
							<span>{t("lpShowLess")}</span>
						</button>
					)}
					{archivedBlocks.length > 0 && (
						<div className="lp-archived-group">
							<button
								type="button"
								className="lp-archived-toggle"
								onClick={(e) => {
									e.stopPropagation();
									if (isArchExpanded) {
										const list = e.currentTarget.parentElement?.querySelector<HTMLElement>(".lp-archived-list");
										holdProjectScrollTopOnShrink(list?.getBoundingClientRect().height ?? 0);
									}
									setArchOpen((prev) => ({ ...prev, [pNorm]: !prev[pNorm] }));
									settleProjectScrollSpacer();
								}}
							>
								<span className="lp-archived-caret">{isArchExpanded ? <FiChevronDown /> : <FiChevronRight />}</span>
								<span>{t("lpArchivedGroupCount", { count: archivedBlocks.length })}</span>
							</button>
							{isArchExpanded && (
								<div className="lp-archived-list">
									{archivedBlocks.map((block) => (
										<Fragment key={block.key}>
											{block.kind === "conversation"
												? block.rows.map((row) => (
														<LeftPanelRunningRow key={row.c.id} row={row} projectPath={p.path} {...runningRowProps} />
													))
												: renderHistorySessionRow(block.target, p.path)}
										</Fragment>
									))}
								</div>
							)}
						</div>
					)}
				</div>
			</div>

			{isCollapsed && collapsedHistoryCount > 0 && (visibleCollapsedConvCount > 0 || hasUnread) && (
				<button
					type="button"
					className="lp-collapsed-history-tip"
					data-lp-nav=""
					onClick={(e) => {
						e.stopPropagation();
						toggleProjectExpand(p.path);
					}}
					title={t("expandSection")}
				>
					<span>{t("lpCollapsedHistory", { n: collapsedHistoryCount })}</span>
					<span aria-hidden="true">›</span>
				</button>
			)}
		</div>
	);
}
