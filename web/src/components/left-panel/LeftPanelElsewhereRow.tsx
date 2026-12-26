import type { Dispatch, ReactNode, SetStateAction } from "react";
import { FiCheck, FiChevronDown, FiChevronRight, FiMoreHorizontal, FiX } from "react-icons/fi";
import { EngineGlyph } from "../EngineGlyph";
import { HalfRingSpinner } from "../HalfRingSpinner";
import type { WorkspaceTransitionState } from "../../chat/chat-state-types";
import { normalizeSessionPathKey } from "../../chat/chat-storage";
import { clearConversationUnread } from "../../unread-conversations";
import type { Translate } from "../../i18n";
import type { EngineId } from "../../types";
import type { RowConv, UnreadCheckKeys } from "./left-panel-types";
import {
	ConversationRowIndicator,
	categorizeTitle,
	formatModified,
	subagentVerdictBadge,
	type SessionMenuTarget,
} from "./left-panel-utils";

/** 「别处运行」行用到的 panelSend 消息子集 */
export type ElsewhereRowSend = (
	msg:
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
		| { type: "peek_elsewhere_question"; owner: string; id: string }
		| { type: "dismiss_conversation"; id: string; force?: boolean; owner?: string; engine?: EngineId },
) => boolean;

export interface LeftPanelElsewhereRowProps {
	/** 行数据（已确认 c.elsewhere 为真） */
	conv: RowConv;
	depth: number;
	hasKids: boolean;
	isCollapsed: boolean;
	/** 子树是否有流式中的对话 */
	hasStreaming: boolean;
	/** 行级规范化会话 key（data-session-key） */
	convSessionKey: string;
	/** 行时间戳（已合并本地会话与原生 CLI 活动时间） */
	convTime: number | undefined;
	engine?: string;
	activeConversationId: string;
	/** 当前快照的归一化 sessionFile key（用于跨端按文件匹配高亮） */
	activeSessionFileKey?: string | null;
	sharedConversationOwner?: string;
	/** 左栏过渡态：命中本共享行时显示切换加载动画并防重复点击 */
	transition?: Pick<WorkspaceTransitionState, "kind" | "target" | "progress" | "targetOwner"> | null;
	checkUnread: (keys: UnreadCheckKeys) => boolean;
	confirmTakeover: string | null;
	setConfirmTakeover: Dispatch<SetStateAction<string | null>>;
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
	toggleSubagents: (id: string) => void;
	panelSend: ElsewhereRowSend;
	sessionMenuAvailable: boolean;
	openSessionMenu: (e: React.MouseEvent, target: SessionMenuTarget) => void;
	openSessionMenuAt: (x: number, y: number, target: SessionMenuTarget) => boolean;
	presetNames?: Record<string, string>;
	t: Translate;
}

/**
 * 「别处运行」对话行。纯结构抽离：className、事件、交互与原 renderSingleConvRow 中的 elsewhere 分支逐字一致。
 */
export function LeftPanelElsewhereRow(props: LeftPanelElsewhereRowProps) {
	const {
		conv: c,
		depth,
		hasKids,
		isCollapsed,
		hasStreaming,
		convSessionKey,
		convTime,
		engine,
		activeConversationId,
		activeSessionFileKey = null,
		sharedConversationOwner,
		transition,
		checkUnread,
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
	} = props;

	const elseOwner = c.owner;
	const elseConvId = c.convId;
	const isPseudo = Boolean(c.pseudo);
	const isOffline = Boolean(c.ownerOffline) && !isPseudo;
	const isScheduler = Boolean(typeof elseOwner === "string" && elseOwner.startsWith("scheduler:"));
	const isShared = c.independent === false;
	const isSubagentRow = Boolean(c.isSubagent);
	// 子代理对话可直接共享打开（支持停止与输入），不再强制只读
	const canOpenDirectly = Boolean(elseOwner && elseConvId) && (isShared || isScheduler || isSubagentRow);
	const canTakeover = Boolean(elseOwner && elseConvId) && !isScheduler && !isShared && !isSubagentRow;
	const canClick = canOpenDirectly || canTakeover;
	const rowFileKey = normalizeSessionPathKey(c.sessionFile);
	// 全局唯一 conversationId + 归一化 sessionFile 双重匹配：不再依赖 sharedConversationOwner 是否已同步
	const active = Boolean(
		(elseConvId &&
			activeConversationId === elseConvId &&
			(!sharedConversationOwner || sharedConversationOwner === elseOwner)) ||
		(rowFileKey && activeSessionFileKey && rowFileKey === activeSessionFileKey),
	);
	// 过渡动画：target 可能是 conversationId / sessionFile，命中任一即视为目标行
	const switching =
		transition?.kind === "conversation" &&
		Boolean(elseConvId || c.sessionFile) &&
		((Boolean(elseConvId) &&
			normalizeSessionPathKey(transition.target) === normalizeSessionPathKey(elseConvId) &&
			(!transition.targetOwner ||
				normalizeSessionPathKey(transition.targetOwner) === normalizeSessionPathKey(elseOwner))) ||
			(Boolean(c.sessionFile) &&
				!transition.targetOwner &&
				normalizeSessionPathKey(transition.target) === normalizeSessionPathKey(c.sessionFile)));
	const isActuallyRunning = Boolean(c.isStreaming || hasStreaming || c.completionPending);
	const isUnread =
		!active &&
		!isActuallyRunning &&
		checkUnread({
			id: c.id,
			sessionId: c.sessionId,
			sessionFile: c.sessionFile,
		});
	const tooltip = isSubagentRow
		? `${t("subagentBadge")}\n${c.cwd}`
		: isShared
			? c.cwd
			: isScheduler
				? `${t("schedulerViewTip")}\n${c.cwd}`
				: isPseudo
					? `${t("lpOpenOnDesktopTip")}\n${c.cwd}`
					: `${t(isOffline ? "elsewhereOfflineTip" : "elsewhereTip")}\n${c.cwd}`;

	const { cleanTitle, categoryTag } = categorizeTitle(
		c.title,
		{ fork: Boolean(c.forkFrom || c.forked), scheduler: isScheduler },
		t,
	);

	return (
		<div
			className={`lp-row${depth > 0 ? " lp-sub" : ""}${hasKids ? " lp-has-kids" : ""}`}
			key={c.id}
			data-session-key={convSessionKey}
			style={depth > 0 ? ({ "--depth": Math.min(depth, 4) } as React.CSSProperties) : undefined}
			onMouseLeave={() => {
				setConfirmDel((k) => (k === `else:${c.id}` ? null : k));
			}}
			onContextMenu={(e) =>
				openSessionMenu(e, {
					id: elseConvId ?? c.id,
					kind: "elsewhere",
					label: c.title,
					...(elseOwner ? { owner: elseOwner } : {}),
					...(isPseudo ? { pseudo: true } : {}),
				})
			}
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
			<button
				type="button"
				className={`session-item lp-tree-session-item elsewhere-item${active ? " active" : ""}${switching ? " switching" : ""}${canClick ? "" : " elsewhere-static"}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
				title={tooltip}
				tabIndex={canClick ? 0 : -1}
				disabled={switching}
				onClick={
					canClick && !switching
						? () => {
								// 已激活行重复点击直接忽略，避免重置已解锁的可写模式（viewSeq 重附着会回落默认权限）
								if (active) return;
								// 本地乐观清未读（服务端 attach_conversation 入口同步清持久化未读，避免刷新后回弹）
								if (isUnread) {
									clearConversationUnread(elseConvId || c.sessionFile || c.sessionId || c.id);
									if (c.sessionFile) clearConversationUnread(c.sessionFile);
									if (c.sessionId) clearConversationUnread(c.sessionId);
								}
								// 统一走全局会话附着入口（按 conversationId / sessionFile / sessionId 定位 Room，无感同屏）
								panelSend({
									type: "attach_conversation",
									...(elseConvId ? { conversationId: elseConvId } : {}),
									...(c.sessionFile ? { sessionFile: c.sessionFile } : {}),
									...(c.sessionId ? { sessionId: c.sessionId } : {}),
									...(c.engine ? { engine: c.engine } : {}),
								});
							}
						: undefined
				}
			>
				<EngineGlyph engine={c.engine ?? engine} />
				<span className="conv-title-text" title={c.title}>
					{cleanTitle}
				</span>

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

					{isScheduler ? (
						<span className="category-badge-pill scheduler">{t("scheduledTaskBadge")}</span>
					) : !isShared ? (
						<span className="category-badge-pill elsewhere">
							{isPseudo ? t("elsewherePseudoBadge") : t("elsewhereBadge")}
						</span>
					) : null}

					{isOffline && (
						<span className="category-badge-pill elsewhere offline" title={t("elsewhereOfflineTip")}>
							{t("elsewhereOfflineBadge")}
						</span>
					)}

					{isSubagentRow && (
						<span className="category-badge-pill subagent" title={c.title}>
							{t("subagentBadge")}
						</span>
					)}

					{c.agentPreset && c.agentPreset !== "standard" && (
						<span className="category-badge-pill subagent" title={c.agentPreset}>
							{presetNames?.[c.agentPreset] ?? c.agentPreset}
						</span>
					)}

					{subagentVerdictBadge(c, t)}

					<ConversationRowIndicator time={convTime ? formatModified(convTime) : undefined}>
						{switching ? (
							<HalfRingSpinner className="status-spinner-right" />
						) : c.hasQuestion ? (
							<span
								className={`status-question-right${elseOwner && elseConvId && !isPseudo ? " clickable" : ""}`}
								style={elseOwner && elseConvId && !isPseudo ? { cursor: "pointer" } : undefined}
								title={t("takeoverHasQuestion")}
								onClick={
									elseOwner && elseConvId && !isPseudo
										? (e) => {
												e.stopPropagation();
												panelSend({
													type: "peek_elsewhere_question",
													owner: elseOwner as string,
													id: elseConvId as string,
												});
											}
										: undefined
								}
							>
								?
							</span>
						) : isActuallyRunning ? (
							<div className="status-spinner-right" title={t("streaming")} />
						) : c.error ? (
							<span className="status-error-right" title={c.error}>
								!
							</span>
						) : isUnread ? (
							<span className="status-unread-right" title={t("completedUnreadTooltip")}>
								<FiCheck size={13} strokeWidth={3} aria-hidden="true" />
							</span>
						) : null}
					</ConversationRowIndicator>
				</span>
			</button>
			{delButton(
				`else:${c.id}`,
				t("dismissConversation"),
				t("dismissConversationConfirm"),
				() =>
					panelSend({
						type: "dismiss_conversation",
						id: (elseConvId ?? c.id) as string,
						force: true,
						...(elseOwner ? { owner: elseOwner } : {}),
						...(c.engine ? { engine: c.engine } : {}),
					}),
				<FiX />,
			)}
			{sessionMenuAvailable && confirmDel !== `else:${c.id}` && (
				<button
					type="button"
					className="lp-row-more-btn"
					title={t("elsewhereActions")}
					aria-label={t("elsewhereActions")}
					onClick={(e) => {
						e.stopPropagation();
						const r = e.currentTarget.getBoundingClientRect();
						openSessionMenuAt(r.left, r.bottom + 4, {
							id: elseConvId ?? c.id,
							kind: "elsewhere",
							label: c.title,
							...(elseOwner ? { owner: elseOwner } : {}),
							...(isPseudo ? { pseudo: true } : {}),
						});
					}}
				>
					<FiMoreHorizontal size={15} />
				</button>
			)}
		</div>
	);
}
