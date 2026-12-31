import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { WorkspaceTransitionState } from "../../chat/chat-state-types";
import { normalizeSessionPathKey } from "../../chat/chat-storage";
import { FiCheck, FiChevronDown, FiChevronRight, FiEdit2, FiMoreHorizontal, FiTerminal, FiX } from "react-icons/fi";
import type { ConvRowItem } from "../../conv-groups";
import type { Translate } from "../../i18n";
import { nativeCliRowState } from "../../native-cli";
import { clearConversationUnread } from "../../unread-conversations";
import type { ConversationSummary, EngineId, SessionSummary } from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import { EngineGlyph } from "../EngineGlyph";
import { LeftPanelElsewhereRow } from "./LeftPanelElsewhereRow";
import { LeftPanelInlineFileTree } from "./LeftPanelInlineFileTree";
import type { RowConv } from "./left-panel-types";
import {
	ConversationRowIndicator,
	RowMain,
	categorizeTitle,
	formatModified,
	subagentVerdictBadge,
	type SessionMenuTarget,
} from "./left-panel-utils";

/** 运行中对话行用到的 panelSend 消息子集（含下发给「别处运行」行的那部分） */
export type RunningRowSend = (
	msg:
		| { type: "mark_session_read"; keys: string[] }
		| { type: "switch_conversation"; id: string; engine?: EngineId }
		| {
				type: "dismiss_conversation";
				id: string;
				withFinishedSubagents?: boolean;
				force?: boolean;
				owner?: string;
				engine?: EngineId;
		  }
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
		| { type: "take_over_conversation"; owner: string; id: string }
		| { type: "peek_elsewhere_question"; owner: string; id: string },
) => boolean;

/** 删除按钮渲染器（由 LeftPanel 提供，保持按钮外观与确认逻辑不变） */
export type DelButton = (
	key: string,
	hint: string,
	confirmHint: string,
	onConfirm: () => void,
	icon?: ReactNode,
	requiresConfirmation?: boolean,
) => ReactNode;

export interface LeftPanelRunningRowProps {
	/** 行数据（对话行 + 子树折叠状态） */
	row: ConvRowItem;
	/** 所属项目路径（用于标题与匹配会话） */
	projectPath?: string;
	engine?: string;
	activeConversationId: string;
	/** 当前快照的归一化 sessionFile key（跨端高亮兑底） */
	activeSessionFileKey?: string | null;
	sharedConversationOwner?: string;
	/** 当前处于共享查看（观战别的客户端） */
	inSharedView?: boolean;
	/** 共享会话的会话文件键：共享查看时用它判「当前」，避开持有方局部 conv id 撞车 */
	sharedSessionFileKey?: string | null;
	/** 左栏过渡态（共享行切换时点亮目标行加载动画） */
	transition?: Pick<WorkspaceTransitionState, "kind" | "target" | "progress" | "targetOwner"> | null;
	checkUnread: (keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }) => boolean;
	confirmTakeover: string | null;
	setConfirmTakeover: Dispatch<SetStateAction<string | null>>;
	confirmDel: string | null;
	setConfirmDel: Dispatch<SetStateAction<string | null>>;
	delButton: DelButton;
	toggleSubagents: (id: string) => void;
	panelSend: RunningRowSend;
	sessionMenuAvailable: boolean;
	openSessionMenu: (e: React.MouseEvent, target: SessionMenuTarget) => void;
	openSessionMenuAt: (x: number, y: number, target: SessionMenuTarget) => boolean;
	presetNames?: Record<string, string>;
	t: Translate;
	renameOverrides: Record<string, string>;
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
	finishedSubagentCount: (list: ConversationSummary[], scopeId?: string) => number;
	countRunningSubagentDescendants: (list: ConversationSummary[], scopeId?: string) => number;
	countScopeSubagents: (list: ConversationSummary[], scopeId?: string) => number;
	conversations: ConversationSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	sessions: SessionSummary[];
	currentCwd: string;
	runningRowEntries: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string, target?: { id: string; kind?: string; label?: string }) => void;
}

/**
 * 单条运行中对话行（含子代理嵌套、右键/更多按钮）。
 * 纯结构抽离：className、事件、交互与原 renderSingleConvRow 逐字一致；「别处运行」分支委托给 LeftPanelElsewhereRow。
 */
export function LeftPanelRunningRow(props: LeftPanelRunningRowProps) {
	const {
		row,
		projectPath,
		engine,
		activeConversationId,
		activeSessionFileKey = null,
		sharedConversationOwner,
		inSharedView = false,
		sharedSessionFileKey = null,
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
	} = props;
	const { c, depth, hasKids, isCollapsed, hasStreaming, hasQuestion } = row;

	const convSessionKey = normalizeSessionPathKey(c.sessionFile || c.sessionId || c.id);
	const matchSess = projectPath
		? (
				projectSessions?.[normalizeSessionPathKey(projectPath)] ??
				(normalizeSessionPathKey(projectPath) === normalizeSessionPathKey(currentCwd) ? sessions : undefined)
			)?.find((s) => {
				if (c.sessionFile && normalizeSessionPathKey(s.path) === normalizeSessionPathKey(c.sessionFile)) return true;
				if (c.sessionId && s.sessionId && s.sessionId.trim().toLowerCase() === c.sessionId.trim().toLowerCase())
					return true;
				return false;
			})
		: undefined;
	const cliActivity = c.nativeCli?.status?.lastActivityAt ?? c.nativeCli?.status?.updatedAt;
	const convTime = Math.max(c.modified ?? 0, matchSess?.modified ?? 0, cliActivity ?? 0) || undefined;

	if ((c as RowConv).elsewhere) {
		return (
			<LeftPanelElsewhereRow
				conv={c as RowConv}
				depth={depth}
				hasKids={hasKids}
				isCollapsed={isCollapsed}
				hasStreaming={hasStreaming}
				convSessionKey={convSessionKey}
				convTime={convTime}
				engine={engine}
				activeConversationId={activeConversationId}
				activeSessionFileKey={activeSessionFileKey}
				sharedConversationOwner={sharedConversationOwner}
				transition={transition}
				checkUnread={checkUnread}
				confirmTakeover={confirmTakeover}
				setConfirmTakeover={setConfirmTakeover}
				confirmDel={confirmDel}
				setConfirmDel={setConfirmDel}
				delButton={delButton}
				toggleSubagents={toggleSubagents}
				panelSend={panelSend}
				sessionMenuAvailable={sessionMenuAvailable}
				openSessionMenu={openSessionMenu}
				openSessionMenuAt={openSessionMenuAt}
				presetNames={presetNames}
				t={t}
			/>
		);
	}
	const engineMatches = !c.engine || !engine || c.engine === engine;
	const rowFileKey = normalizeSessionPathKey(c.sessionFile);
	// 共享查看时 activeConversationId 是持有方的局部 id（pi 为 c1/c2…），会与本端同 id 会话撞车：
	// 有共享会话文件身份就按文件对行，拿不到文件身份（通用引擎）才退回 id 比对。
	// 左栏已有对应的「别处运行」行持有高亮时（sharedConversationOwner 生效），运行中行不再重复点亮。
	const sharedActive =
		inSharedView && !sharedConversationOwner
			? sharedSessionFileKey
				? Boolean(rowFileKey && rowFileKey === sharedSessionFileKey)
				: activeConversationId === c.id && engineMatches
			: false;
	// 归一化 sessionFile 命中也算当前（解决 sharedConversationOwner 缺失/延迟时的漏亮）
	const fileActive = Boolean(rowFileKey && activeSessionFileKey && rowFileKey === activeSessionFileKey);
	const active =
		sharedActive ||
		(!inSharedView && activeConversationId === c.id && engineMatches) ||
		(!inSharedView && fileActive && !sharedConversationOwner);
	const isCli = Boolean(c.nativeCli);
	const cliPhase = c.nativeCli?.status?.phase;
	const cliState = isCli ? nativeCliRowState(c.nativeCli, c.error) : undefined;
	const isCliRunning = cliState === "busy";
	const isCliWaiting = cliState === "waiting";
	const isCliExited = cliState === "ended";
	const isActuallyRunning = Boolean(c.isStreaming || hasStreaming || c.completionPending || isCliRunning);
	const isUnread =
		!active &&
		!isActuallyRunning &&
		checkUnread({
			id: c.id,
			sessionId: c.sessionId,
			sessionFile: c.sessionFile,
		});
	const convKey = `conv:${c.id}`;
	const isArmed = confirmDel === convKey;

	const { cleanTitle, categoryTag } = categorizeTitle(
		renameOverrides[c.id] ?? c.title,
		{
			fork: Boolean(c.forkFrom || c.forked || matchSess?.parentSessionPath),
			scheduler: Boolean((c as RowConv).elsewhere && (c as RowConv).owner?.startsWith("scheduler:")),
		},
		t,
	);

	return (
		<div
			className={`lp-row${depth > 0 ? " lp-sub" : ""}${hasKids ? " lp-has-kids" : ""}`}
			key={c.id}
			data-session-key={convSessionKey}
			style={depth > 0 ? ({ "--depth": Math.min(depth, 4) } as React.CSSProperties) : undefined}
			onMouseLeave={() => setConfirmDel((k) => (k === convKey ? null : k))}
			onContextMenu={(e) => openSessionMenu(e, { id: c.id, kind: "running", label: c.title })}
		>
			{hasKids && (
				<button
					type="button"
					className="lp-tree-caret"
					title={isCollapsed ? t("expandSubagents") : t("collapseSubagents")}
					aria-label={isCollapsed ? t("expandSubagents") : t("collapseSubagents")}
					aria-expanded={!isCollapsed}
					onClick={(e) => {
						e.stopPropagation();
						toggleSubagents(c.id);
					}}
				>
					{isCollapsed ? <FiChevronRight aria-hidden="true" /> : <FiChevronDown aria-hidden="true" />}
				</button>
			)}
			<RowMain
				editing={renaming === `conv:${c.id}`}
				className={`session-item lp-tree-session-item ${active ? "active" : ""}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
				title={`${c.title}${projectPath ? "" : ` — ${c.cwd}`}`}
				aria-current={active ? "true" : undefined}
				data-lp-nav=""
				onClick={() => {
					clearConversationUnread(c.id);
					if (c.sessionId) clearConversationUnread(c.sessionId);
					if (c.sessionFile) clearConversationUnread(c.sessionFile);
					panelSend({
						type: "mark_session_read",
						keys: [c.id, ...(c.sessionId ? [c.sessionId] : []), ...(c.sessionFile ? [c.sessionFile] : [])],
					});
					if (!active) {
						panelSend({
							type: "switch_conversation",
							id: c.id,
							...(c.engine ? { engine: c.engine } : {}),
						});
					}
				}}
			>
				{}
				{c.nativeCli ? (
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
					<EngineGlyph engine={c.engine ?? engine} />
				)}
				{renaming === `conv:${c.id}` ? (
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
								commitRename(`conv:${c.id}`, { type: "rename_conversation", id: c.id }, c.id, c.title);
							} else if (e.key === "Escape") {
								cancelRename();
							}
						}}
						onBlur={() => commitRename(`conv:${c.id}`, { type: "rename_conversation", id: c.id }, c.id, c.title)}
					/>
				) : (
					<span className="conv-title-text" title={c.title}>
						{cleanTitle}
					</span>
				)}

				{}
				<span className="conv-meta-zone">
					{c.pinned && (
						<span className="pin-badge" title={t("pinnedConversation")}>
							📌
						</span>
					)}
					{c.isEphemeral && (
						<span className="ephemeral-badge" title={t("newChatEphemeralTip")}>
							{t("newChatEphemeral")}
						</span>
					)}
					{categoryTag && <span className={`category-badge-pill ${categoryTag.key}`}>{categoryTag.label}</span>}

					{c.agentPreset && c.agentPreset !== "standard" && (
						<span className="category-badge-pill subagent" title={c.agentPreset}>
							{presetNames?.[c.agentPreset] ?? c.agentPreset}
						</span>
					)}

					{subagentVerdictBadge(c, t)}

					<ConversationRowIndicator time={convTime ? formatModified(convTime) : undefined}>
						{hasQuestion || c.hasQuestion || isCliWaiting ? (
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
						) : isActuallyRunning ? (
							<div className="status-spinner-right" title={t("streaming")} />
						) : c.error || cliPhase === "error" ? (
							<span
								className="status-error-right"
								title={c.error || c.nativeCli?.status?.error || (isCli ? t("nativeCliSession.error") : t("error"))}
							>
								!
							</span>
						) : isUnread ? (
							<span className="status-unread-right" title={t("completedUnreadTooltip")}>
								<FiCheck size={13} strokeWidth={3} aria-hidden="true" />
							</span>
						) : null}
					</ConversationRowIndicator>
				</span>
			</RowMain>
			{!isArmed && (
				<button
					type="button"
					className="lp-del lp-rename"
					title={t("renameSession")}
					onClick={(e) => {
						e.stopPropagation();
						setConfirmDel(null);
						setRenameDraft(c.title);
						setRenaming(convKey);
					}}
				>
					<FiEdit2 />
				</button>
			)}
			{(() => {
				const key = convKey;
				const armed = isArmed;
				const nFinished = finishedSubagentCount(conversations, c.id);
				const nRunning = countRunningSubagentDescendants(conversations, c.id);
				const nAll = countScopeSubagents(conversations, c.id);
				if (nAll === 0 && !c.isStreaming) {
					if (c.hasUserTerminals) {
						return delButton(
							key,
							t("dismissConversation"),
							t("dismissTerminalsConfirm"),
							() => panelSend({ type: "dismiss_conversation", id: c.id, force: true }),
							<FiX />,
						);
					}
					return delButton(
						key,
						t("dismissConversation"),
						t("dismissConversationConfirm"),
						() => panelSend({ type: "dismiss_conversation", id: c.id }),
						<FiX />,
						!c.nativeCli,
					);
				}
				if (nAll === 0) {
					return delButton(
						key,
						t("dismissConversation"),
						t("dismissStreamingConfirm"),
						() => panelSend({ type: "dismiss_conversation", id: c.id, force: true }),
						<FiX />,
					);
				}
				if (!armed) {
					return (
						<button
							type="button"
							className="lp-del"
							title={t("dismissConversation")}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDel(key);
							}}
						>
							<FiX />
						</button>
					);
				}
				return (
					<span className="lp-del-group">
						<button
							type="button"
							className="lp-del-opt danger"
							title={t("forceDismissTitle", { n: nAll, m: nRunning })}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDel(null);
								panelSend({ type: "dismiss_conversation", id: c.id, force: true });
							}}
						>
							{t("dismissForceAll")}
						</button>
						<button
							type="button"
							className="lp-del confirm"
							title={
								nRunning > 0
									? nFinished > 0
										? t("dismissFinishedSubagentsScoped", { n: nFinished })
										: t("dismissConversationConfirm")
									: t("dismissConversationConfirm")
							}
							onClick={(e) => {
								e.stopPropagation();
								setConfirmDel(null);
								panelSend({ type: "dismiss_conversation", id: c.id, withFinishedSubagents: true });
							}}
						>
							<FiCheck />
						</button>
					</span>
				);
			})()}
			<LeftPanelInlineFileTree rows={runningRowEntries} wrapClass="lp-slot-sessions" onUiAction={onUiAction} />
			<button
				type="button"
				className="lp-row-more-btn"
				title={t("more")}
				aria-label={t("more")}
				onClick={(e) => {
					e.stopPropagation();
					const r = e.currentTarget.getBoundingClientRect();
					openSessionMenuAt(r.left, r.bottom + 4, { id: c.id, kind: "running", label: c.title });
				}}
			>
				<FiMoreHorizontal size={15} />
			</button>
		</div>
	);
}
