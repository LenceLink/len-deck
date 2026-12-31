import type { CSSProperties, Dispatch, ReactNode, SetStateAction } from "react";
import { FiCheck, FiChevronDown, FiChevronRight, FiEdit2, FiMoreHorizontal, FiTerminal } from "react-icons/fi";
import { clearCachedSession, normalizeSessionPathKey } from "../../chat/chat-storage";
import { EngineGlyph } from "../EngineGlyph";
import { HalfRingSpinner } from "../HalfRingSpinner";
import { LeftPanelInlineFileTree } from "./LeftPanelInlineFileTree";
import { nativeCliRowState } from "../../native-cli";
import type { Translate } from "../../i18n";
import type { EngineId, SessionSummary } from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import { clearConversationUnread } from "../../unread-conversations";
import type { HistoryRunningInfo, UnreadCheckKeys } from "./left-panel-types";
import {
	ConversationRowIndicator,
	RowMain,
	categorizeTitle,
	formatModified,
	groupSessionsByTime,
	type SessionMenuTarget,
} from "./left-panel-utils";

/** 历史会话行用到的 panelSend 消息子集 */
export type HistoryRowSend = (
	msg:
		| { type: "switch_conversation"; id: string; engine?: EngineId }
		| { type: "switch_session"; path: string; engine?: EngineId }
		| { type: "mark_session_read"; keys: string[] }
		| { type: "delete_session"; path: string; cwd?: string; engine?: EngineId }
		| { type: "rename_session"; path: string; name: string },
) => boolean;

export interface LeftPanelHistoryRowProps {
	session: SessionSummary;
	/** 当前会话文件（判定 active） */
	currentFile: string | null;
	/** 当前面板引擎（行未带 engine 时回退） */
	engine?: string;
	/** 当前对话 id */
	activeConversationId: string;
	/** 当前对话的共享持有方（为空表示本地持有） */
	sharedConversationOwner?: string;
	/** 当前处于共享查看（观战别的客户端） */
	inSharedView?: boolean;
	/** 共享会话的会话文件键：共享查看时用它判「当前」，避开持有方局部 conv id 撞车 */
	sharedSessionFileKey?: string | null;
	/** 工作区切换中状态（判定 switching） */
	transition: { kind: string; target: string } | null | undefined;
	/** 取该历史行关联的运行中对话信息 */
	getHistoryRunningInfo: (s: SessionSummary) => HistoryRunningInfo | undefined;
	/** 未读判定 */
	checkUnread: (keys: UnreadCheckKeys) => boolean;
	/** 行标题（重命名覆盖优先） */
	renameOverrides: Record<string, string>;
	displayName: (s: SessionSummary) => string;
	/** 当前处于重命名态的行 path */
	renaming: string | null;
	renameDraft: string;
	setRenameDraft: (v: string) => void;
	selectRenameInput: (e: React.FocusEvent<HTMLInputElement>) => void;
	commitRename: (
		rowKey: string,
		msg: { type: "rename_session"; path: string } | { type: "rename_conversation"; id: string },
		overrideKey: string,
		currentTitle: string,
	) => void;
	cancelRename: () => void;
	setRenaming: (path: string) => void;
	/** 删除二次确认 key（用于隐藏重命名按钮） */
	confirmDel: string | null;
	setConfirmDel: Dispatch<SetStateAction<string | null>>;
	/** 删除按钮渲染器（由 LeftPanel 提供，保持按钮外观与确认逻辑不变） */
	delButton: (
		key: string,
		hint: string,
		confirmHint: string,
		onConfirm: () => void,
		icon?: ReactNode,
		requiresConfirmation?: boolean,
	) => ReactNode;
	panelSend: HistoryRowSend;
	openSessionMenu: (e: React.MouseEvent, target: SessionMenuTarget) => void;
	openSessionMenuAt: (x: number, y: number, target: SessionMenuTarget) => boolean;
	/** 行内文件树槽位条目 */
	historyRowEntries: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string, target?: { id: string; kind?: string; label?: string }) => void;
	currentCwd: string;
	/** 全局「显示子代理会话」开关 */
	showSubagents?: boolean;
	/** 用户点开过的子代理树父会话 id 集合（未包含的默认收起） */
	expandedSubagents?: ReadonlySet<string>;
	/** 切换子代理树展开状态 */
	toggleSubagents?: (id: string) => void;
	t: Translate;
}

/**
 * 单条历史会话行。纯结构抽离：className、事件、交互与原 renderHistorySessionRow 逐字一致。
 */
export function LeftPanelHistoryRow(props: LeftPanelHistoryRowProps) {
	const {
		session: s,
		currentFile,
		engine,
		activeConversationId,
		sharedConversationOwner,
		inSharedView = false,
		sharedSessionFileKey = null,
		transition,
		getHistoryRunningInfo,
		checkUnread,
		renameOverrides,
		displayName,
		renaming,
		renameDraft,
		setRenameDraft,
		selectRenameInput,
		commitRename,
		cancelRename,
		setRenaming,
		confirmDel,
		setConfirmDel,
		delButton,
		panelSend,
		openSessionMenu,
		openSessionMenuAt,
		historyRowEntries,
		onUiAction,
		currentCwd,
		showSubagents,
		expandedSubagents,
		toggleSubagents,
		t,
	} = props;

	const normCur = normalizeSessionPathKey(currentFile);
	const normPath = normalizeSessionPathKey(s.path);
	const runInfo = getHistoryRunningInfo(s);
	const sameEngine = !s.engine || !engine || s.engine === engine;
	// 共享查看时 activeConversationId 是持有方的局部 id（pi 为 c1/c2…），会与本端同 id 会话撞车：
	// 拿到共享会话文件身份后不再用 id 判「当前」，改由文件比对（normCur === normPath）决定。
	const idMatchAllowed = !sharedConversationOwner && !(inSharedView && sharedSessionFileKey);
	const active = Boolean(
		sameEngine &&
		((idMatchAllowed && activeConversationId && runInfo?.conv?.id === activeConversationId) ||
			(normCur &&
				normCur === normPath &&
				(!runInfo?.conv?.id || !activeConversationId || runInfo.conv.id === activeConversationId))),
	);
	const switching = transition?.kind === "session" && normalizeSessionPathKey(transition.target) === normPath;
	const isStreaming = Boolean(runInfo?.isStreaming);
	const hasQuestion = Boolean(runInfo?.hasQuestion);
	const hasError = Boolean(runInfo?.hasError || runInfo?.error);
	const isCli = Boolean(s.nativeCli || runInfo?.conv?.nativeCli);
	const cliPhase = runInfo?.conv?.nativeCli?.status?.phase;
	const cliState = isCli ? nativeCliRowState(runInfo?.conv?.nativeCli, runInfo?.conv?.error) : undefined;
	const isCliRunning = cliState === "busy";
	const isCliWaiting = cliState === "waiting";
	const isCliExited = cliState === "ended";
	const isActuallyRunning = Boolean(
		isStreaming || hasQuestion || runInfo?.conv?.completionPending || runInfo?.conv?.isStreaming || isCliRunning,
	);
	const isUnread =
		!active &&
		!isActuallyRunning &&
		checkUnread({
			id: runInfo?.conv?.id,
			sessionId: s.sessionId,
			sessionFile: s.path,
			path: s.path,
		});

	const rawTitle = renameOverrides[s.path] ?? displayName(s);
	const { cleanTitle, categoryTag } = categorizeTitle(
		rawTitle,
		{
			fork: Boolean(s.parentSessionPath || runInfo?.conv?.forkFrom || runInfo?.conv?.forked),
			scheduler: Boolean(runInfo?.conv?.elsewhere && runInfo.conv.owner?.startsWith("scheduler:")),
			tui: s.source === "tui",
		},
		t,
	);

	const sessionKey = normPath || normalizeSessionPathKey(s.sessionId) || s.path;
	const subagents = showSubagents && s.subagents && s.subagents.length > 0 ? s.subagents : [];
	const hasSubagents = subagents.length > 0;
	const subagentParentKey = s.sessionId || s.path;
	// 没点开过的子代理默认收起，只有用户展开过的父会话才展示子代理行
	const isSubagentsCollapsed = !expandedSubagents?.has(subagentParentKey);

	return (
		<>
			<div
				className={`lp-row${hasSubagents ? " lp-has-kids" : ""}`}
				key={`${s.engine ?? engine ?? "pi"}:${s.path}`}
				data-session-key={sessionKey}
				onMouseLeave={() => setConfirmDel((k) => (k === `sess:${s.path}` ? null : k))}
				onContextMenu={(e) => openSessionMenu(e, { id: s.path, kind: "history", label: rawTitle, pinned: s.pinned })}
			>
				{hasSubagents && (
					<button
						type="button"
						className="lp-tree-caret"
						title={isSubagentsCollapsed ? t("expandSubagents") : t("collapseSubagents")}
						aria-label={isSubagentsCollapsed ? t("expandSubagents") : t("collapseSubagents")}
						aria-expanded={!isSubagentsCollapsed}
						onClick={(e) => {
							e.stopPropagation();
							toggleSubagents?.(subagentParentKey);
						}}
					>
						{isSubagentsCollapsed ? <FiChevronRight aria-hidden="true" /> : <FiChevronDown aria-hidden="true" />}
					</button>
				)}
				<RowMain
					editing={renaming === s.path}
					className={`session-item lp-tree-session-item ${active ? "active" : ""} ${switching ? "switching" : ""}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
					title={s.path}
					disabled={switching}
					aria-current={active ? "true" : undefined}
					data-lp-nav=""
					onClick={() => {
						if (renaming || switching) return;
						clearConversationUnread(s.path);
						if (s.sessionId) clearConversationUnread(s.sessionId);
						if (runInfo?.conv?.id) clearConversationUnread(runInfo.conv.id);
						panelSend({
							type: "mark_session_read",
							keys: [s.path, ...(s.sessionId ? [s.sessionId] : []), ...(runInfo?.conv?.id ? [runInfo.conv.id] : [])],
						});
						if (runInfo?.conv?.id && !runInfo.conv.elsewhere) {
							if (!active) {
								panelSend({
									type: "switch_conversation",
									id: runInfo.conv.id,
									...(runInfo.conv.engine ? { engine: runInfo.conv.engine } : s.engine ? { engine: s.engine } : {}),
								});
							}
							return;
						}
						if (!active) {
							panelSend({
								type: "switch_session",
								path: s.path,
								...(s.engine ? { engine: s.engine } : {}),
							});
						}
					}}
				>
					{isCli ? (
						<FiTerminal
							size={13}
							className={`native-cli-conversation-icon${isCliRunning ? " is-running" : isCliWaiting ? " is-waiting" : isCliExited ? " is-exited" : ""}`}
							title={
								cliPhase
									? `${t("nativeCli")} (${t(`nativeCliSession.${cliPhase === "waiting_input" ? "waitingInput" : cliPhase === "waiting_approval" ? "waitingApproval" : cliPhase}`) || cliPhase})`
									: t("nativeCli")
							}
							aria-label={t("nativeCli")}
						/>
					) : (
						<EngineGlyph engine={s.engine ?? engine} />
					)}
					{renaming === s.path ? (
						<input
							autoFocus
							className="session-rename-input"
							value={renameDraft}
							placeholder={t("renameSessionPlaceholder")}
							onFocus={selectRenameInput}
							onClick={(e) => e.stopPropagation()}
							onChange={(e) => setRenameDraft(e.target.value)}
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === "Enter" && !e.nativeEvent.isComposing) {
									commitRename(s.path, { type: "rename_session", path: s.path }, s.path, rawTitle);
								} else if (e.key === "Escape") {
									cancelRename();
								}
							}}
							onBlur={() => commitRename(s.path, { type: "rename_session", path: s.path }, s.path, rawTitle)}
						/>
					) : (
						<span className="conv-title-text" title={rawTitle}>
							{cleanTitle}
						</span>
					)}

					{}
					<span className="conv-meta-zone">
						{s.pinned && (
							<span className="pin-badge" title={t("pinnedConversation")}>
								📌
							</span>
						)}
						{runInfo?.conv?.isEphemeral && (
							<span className="ephemeral-badge" title={t("newChatEphemeralTip")}>
								{t("newChatEphemeral")}
							</span>
						)}
						{categoryTag && <span className={`category-badge-pill ${categoryTag.key}`}>{categoryTag.label}</span>}

						<ConversationRowIndicator time={formatModified(s.modified)}>
							{switching ? (
								<HalfRingSpinner className="status-spinner-right" />
							) : hasQuestion || isCliWaiting ? (
								<span
									className="status-question-right"
									title={
										cliPhase === "waiting_approval"
											? t("nativeCliSession.waitingApproval")
											: isCliWaiting
												? t("nativeCliSession.waitingInput")
												: t("waitingQuestionBadge")
									}
								>
									?
								</span>
							) : isStreaming || isCliRunning ? (
								<div className="status-spinner-right" title={t("streaming")} />
							) : hasError || cliPhase === "error" ? (
								<span
									className="status-error-right"
									title={
										runInfo?.error ||
										runInfo?.conv?.nativeCli?.status?.error ||
										(isCli ? t("nativeCliSession.error") : t("error"))
									}
								>
									!
								</span>
							) : isActuallyRunning ? (
								<span className="status-pulse-right" title={t("tabRunning")} />
							) : isUnread ? (
								<span className="status-unread-right" title={t("completedUnreadTooltip")}>
									<FiCheck size={13} strokeWidth={3} aria-hidden="true" />
								</span>
							) : null}
						</ConversationRowIndicator>
					</span>
				</RowMain>
				{confirmDel !== `sess:${s.path}` && (
					<button
						type="button"
						className="lp-del lp-rename"
						title={t("renameSession")}
						onClick={(e) => {
							e.stopPropagation();
							setConfirmDel(null);
							setRenameDraft(s.name ?? "");
							setRenaming(s.path);
						}}
					>
						<FiEdit2 />
					</button>
				)}
				{!isStreaming &&
					delButton(`sess:${s.path}`, t("deleteSession"), t("deleteSessionConfirm"), () => {
						clearCachedSession(s.path, s.cwd ?? currentCwd, s.engine);
						if (s.cwd && s.cwd !== currentCwd) {
							clearCachedSession(s.path, currentCwd, s.engine);
						}
						panelSend({
							type: "delete_session",
							path: s.path,
							...(s.cwd ? { cwd: s.cwd } : {}),
							...(s.engine ? { engine: s.engine } : {}),
						});
					})}
				<LeftPanelInlineFileTree rows={historyRowEntries} wrapClass="lp-slot-sessions" onUiAction={onUiAction} />
				<button
					type="button"
					className="lp-row-more-btn"
					title={t("more")}
					aria-label={t("more")}
					onClick={(e) => {
						e.stopPropagation();
						const r = e.currentTarget.getBoundingClientRect();
						openSessionMenuAt(r.left, r.bottom + 4, {
							id: s.path,
							kind: "history",
							label: rawTitle,
							pinned: s.pinned,
						});
					}}
				>
					<FiMoreHorizontal size={15} />
				</button>
			</div>
			{hasSubagents &&
				!isSubagentsCollapsed &&
				subagents.map((sub) => {
					const subActive = Boolean(
						sameEngine &&
						((normCur && normCur === normalizeSessionPathKey(sub.id)) ||
							(idMatchAllowed && activeConversationId === sub.id)),
					);
					return (
						<div
							className="lp-row lp-sub"
							key={`${s.engine ?? engine ?? "pi"}:${s.path}:sub:${sub.id}`}
							data-session-key={normalizeSessionPathKey(sub.id) || sub.id}
							style={{ "--depth": 1 } as CSSProperties}
						>
							<RowMain
								editing={false}
								className={`session-item lp-tree-session-item ${subActive ? "active" : ""}`}
								title={sub.title}
								aria-current={subActive ? "true" : undefined}
								data-lp-nav=""
								onClick={() => {
									if (subActive) return;
									clearConversationUnread(sub.id);
									panelSend({ type: "mark_session_read", keys: [sub.id] });
									panelSend({
										type: "switch_session",
										path: sub.id,
										...(s.engine ? { engine: s.engine } : {}),
									});
								}}
							>
								<EngineGlyph engine={s.engine ?? engine} />
								<span className="conv-title-text" title={sub.title}>
									{sub.title}
								</span>
								<span className="conv-meta-zone">
									<ConversationRowIndicator time={formatModified(sub.modified)}>
										{sub.error ? (
											<span className="status-error-right" title={sub.error}>
												!
											</span>
										) : null}
									</ConversationRowIndicator>
								</span>
							</RowMain>
							{/* 占位对齐父历史行末尾的「…」按钮宽度，保证子代理行时间列与父行右对齐 */}
							<span className="lp-row-more-spacer" aria-hidden="true" />
						</div>
					);
				})}
		</>
	);
}

export interface LeftPanelGroupedHistorySessionsProps extends Omit<LeftPanelHistoryRowProps, "session"> {
	sessionList: SessionSummary[];
}

/**
 * 按时间分组渲染历史会话。纯结构抽离：分组标题样式与原 renderGroupedHistorySessions 逐字一致。
 */
export function LeftPanelGroupedHistorySessions(props: LeftPanelGroupedHistorySessionsProps) {
	const { sessionList, t } = props;
	const groups = groupSessionsByTime(sessionList, {
		today: t("timeGroupToday"),
		yesterday: t("timeGroupYesterday"),
		pastWeek: t("timeGroupPastWeek"),
		earlier: t("timeGroupEarlier"),
	});

	if (groups.length === 0) {
		return <div className="panel-empty">{t("noHistory")}</div>;
	}

	return (
		<>
			{groups.map((g) => (
				<div key={g.key} className="panel-conv-group">
					<div
						style={{
							padding: "7px 12px 3px",
							fontSize: "10.5px",
							fontWeight: 600,
							color: "var(--text-faint)",
							letterSpacing: "0.3px",
							display: "flex",
							justifyContent: "space-between",
							alignItems: "center",
							userSelect: "none",
						}}
					>
						<span>{g.label}</span>
						<span style={{ fontSize: "10px", opacity: 0.65 }}>{g.items.length}</span>
					</div>
					{g.items.map((s) => (
						<LeftPanelHistoryRow key={`${s.engine ?? props.engine ?? "pi"}:${s.path}`} {...props} session={s} />
					))}
				</div>
			))}
		</>
	);
}
