import { useCallback, useRef } from "react";
import { clearCachedSession } from "../../chat/chat-storage";
import { composeToComposer } from "../../composer-bridge";
import { contextMenuItems, openContextMenu, type ContextMenuRequest } from "../../context-menu-state";
import type { Translate } from "../../i18n";
import { openQuickAsk, type QuickAskReferenceSource } from "../../quick-ask";
import { buildSessionDeepLink, extractSessionIdFromPath } from "../../session-url";
import type { ConversationSummary, ElsewhereRunning, EngineId, SessionSummary } from "../../types";
import { createHostSlotEntry, type UiSlotEntry } from "../../ui-slots";
import { isEditableTarget, type SessionMenuTarget } from "./left-panel-utils";

export type { SessionMenuTarget };

/** 按 owner + convId 匹配对应的 elsewhere 行，用于读取已下发的 sessionFile 并提取持久化 sessionId。 */
function findElsewhereRow(
	elsewhere: ElsewhereRunning[],
	owner: string | undefined,
	takeId: string | undefined,
): ElsewhereRunning | undefined {
	if (!takeId) return undefined;
	return elsewhere.find((w) => w.owner === owner && w.convId === takeId);
}

/** 左栏面板向下游发出的动作消息集合（与 LeftPanelProps.panelSend 的相关子集保持一致） */
export type LeftPanelSessionMenuSend = (
	msg:
		| { type: "take_over_conversation"; owner: string; id: string }
		| { type: "dismiss_finished_subagents"; parentId?: string }
		| { type: "dismiss_conversation"; id: string; force?: boolean; owner?: string }
		| { type: "persist_conversation"; id: string }
		| { type: "pin_conversation"; id: string; pinned: boolean }
		| { type: "pin_session"; path: string; pinned: boolean }
		| { type: "set_settings"; archivedSessions?: string[] }
		| { type: "delete_session"; path: string; cwd?: string; engine?: EngineId },
) => boolean;

export interface UseLeftPanelSessionMenuOptions {
	/** 右键菜单的宿主槽位条目（contextmenu.session） */
	uiContextSession?: UiSlotEntry[];
	/** 是否允许「随手问」引用菜单项 */
	quickAskReferenceMenus: boolean;
	conversations: ConversationSummary[];
	sessions: SessionSummary[];
	/** 各项目缓存的历史会话（跨项目右键菜单查 engine / cwd 时使用） */
	projectSessions?: Record<string, SessionSummary[]>;
	elsewhere: ElsewhereRunning[];
	/** 已完成子代理计数（用于「清理已完成子代理」文案） */
	finishedSubagentCount: (list: ConversationSummary[], scopeId?: string) => number;
	/** 是否支持对话引用（决定「引用对话」菜单项是否可见） */
	conversationRefCapable: boolean;
	/** 归档集合与规范化函数（归档 / 取消归档文案与判定） */
	archSet: Set<string>;
	normArchiveKey: (p: string) => string;
	toggleArch: (rawPath: string) => void;
	t: Translate;
	panelSend: LeftPanelSessionMenuSend;
	currentCwd: string;
	/** 进入重命名态：先清掉删除确认，再写入草稿与重命名目标 */
	setRenamingState: (key: string, draft: string) => void;
	clearConfirmDel: () => void;
}

export interface LeftPanelSessionMenu {
	/** 槽位条目过滤后是否还有可见项（决定「更多」按钮是否渲染） */
	sessionMenuAvailable: boolean;
	/** 右键事件入口：可编辑目标与空菜单直接忽略，成功后阻止默认行为与冒泡 */
	openSessionMenu: (e: React.MouseEvent, target: SessionMenuTarget) => void;
	/** 指定坐标打开（按钮触发）：打开前重置强制关闭与删除二次确认 */
	openSessionMenuAt: (x: number, y: number, target: SessionMenuTarget) => boolean;
}

/**
 * 左栏会话右键菜单的构造与动作派发。
 * 纯结构抽离：菜单项构造（showSessionMenu）与动作派发（dispatchHostSessionEntry）逻辑逐字保留，
 * 内部 ref（最近一次菜单坐标 / 强制关闭确认 / 删除确认 / 宿主动作回调）全部收口在本 hook 内。
 */
export function useLeftPanelSessionMenu(options: UseLeftPanelSessionMenuOptions): LeftPanelSessionMenu {
	const {
		uiContextSession,
		quickAskReferenceMenus,
		conversations,
		sessions,
		projectSessions,
		elsewhere,
		finishedSubagentCount,
		conversationRefCapable,
		archSet,
		normArchiveKey,
		toggleArch,
		t,
		panelSend,
		currentCwd,
		setRenamingState,
		clearConfirmDel,
	} = options;

	const sessionMenuRef = useRef<{ x: number; y: number; target: SessionMenuTarget } | null>(null);
	const forceArmedRef = useRef<string | null>(null);
	const deleteArmedRef = useRef<string | null>(null);
	const hostActionRef = useRef<(entry: UiSlotEntry, target: ContextMenuRequest["target"]) => void | boolean>(() => {});

	const sessionMenuAvailable =
		contextMenuItems(
			(uiContextSession ?? []).filter((entry) => quickAskReferenceMenus || entry.id !== "host:conv-quick-ask"),
		).length > 0;

	const showSessionMenu = useCallback(
		(x: number, y: number, target: SessionMenuTarget) => {
			sessionMenuRef.current = { x, y, target };
			const scopeId = target.kind === "running" ? target.id : undefined;
			const isElsewhere = target.kind === "elsewhere";
			const takeId = scopeId ?? (isElsewhere ? target.id || undefined : undefined);
			const elsewhereRow = isElsewhere ? findElsewhereRow(elsewhere, target.owner, takeId) : undefined;
			const elsewhereSessionFile = elsewhereRow?.sessionFile || undefined;
			const elsewhereSessionId = extractSessionIdFromPath(elsewhereSessionFile);
			const reference: QuickAskReferenceSource | undefined = scopeId
				? { kind: "conversation", conversationId: scopeId }
				: target.kind === "history" && target.id
					? { kind: "conversation", sessionFile: target.id }
					: isElsewhere &&
						  takeId &&
						  target.owner &&
						  elsewhere.some((w) => w.owner === target.owner && w.convId === takeId)
						? { kind: "conversation", conversationId: takeId, owner: target.owner }
						: undefined;
			const armedTarget = scopeId ?? (isElsewhere ? takeId : undefined);
			const nFinished = finishedSubagentCount(conversations, scopeId);
			const label =
				nFinished === 0
					? t("noFinishedSubagents")
					: scopeId
						? t("dismissFinishedSubagentsScoped", { n: nFinished })
						: t("dismissFinishedSubagents", { n: nFinished });
			const armed = Boolean(armedTarget) && forceArmedRef.current === armedTarget;
			const entries = (uiContextSession ?? []).map((entry) => {
				if (entry.source !== "host") return entry;
				if (entry.id === "host:conv-quick-ask")
					return quickAskReferenceMenus && reference ? entry : { ...entry, hidden: true };
				if (entry.id === "host:conv-rename")
					return target.kind === "running" || target.kind === "history" ? entry : { ...entry, hidden: true };
				if (entry.id === "host:conv-takeover") {
					const isScheduler = Boolean(target.pseudo && target.owner?.startsWith("scheduler:"));
					const isShared = elsewhere.some(
						(w) => w.owner === target.owner && w.convId === takeId && w.independent === false,
					);
					return isElsewhere && takeId && target.owner && !isScheduler && !isShared
						? entry
						: { ...entry, hidden: true };
				}
				if (isElsewhere && entry.id === "host:conv-dismiss-subagents") return { ...entry, hidden: true };
				if (entry.id === "host:conv-dismiss-subagents")
					return { ...entry, label, ...(nFinished === 0 ? { when: [...(entry.when ?? []), "disabled"] } : {}) };
				if (entry.id === "host:conv-force-dismiss")
					return armedTarget
						? { ...entry, ...(armed ? { label: t("forceDismissConfirm") } : {}) }
						: { ...entry, hidden: true };
				if (entry.id === "host:conv-pin") {
					if (target.kind === "history") {
						const isPinned = target.pinned ?? sessions.find((s) => s.path === target.id)?.pinned;
						return isPinned ? { ...entry, label: t("unpinConversation") } : entry;
					}
					if (!scopeId) return { ...entry, hidden: true };
					const pinTarget = conversations.find((c) => c.id === scopeId);
					if (!pinTarget || pinTarget.isSubagent) return { ...entry, hidden: true };
					return pinTarget.pinned ? { ...entry, label: t("unpinConversation") } : entry;
				}
				if (entry.id === "host:conv-persist") {
					if (!scopeId) return { ...entry, hidden: true };
					const targetConv = conversations.find((c) => c.id === scopeId);
					const canPersist = Boolean(targetConv && (targetConv.isSubagent || !targetConv.sessionFile));
					if (!canPersist) return { ...entry, hidden: true };
					return targetConv?.isEphemeral ? { ...entry, label: t("saveEphemeral") } : entry;
				}
				if (entry.id === "host:conv-copy-id") {
					if (target.kind === "history") {
						const sess = sessions.find((s) => s.path === target.id);
						const sid = sess?.sessionId || extractSessionIdFromPath(target.id);
						return sid ? entry : { ...entry, hidden: true };
					}
					return takeId || elsewhereSessionId ? entry : { ...entry, hidden: true };
				}
				if (entry.id === "host:conv-copy-path") {
					if (target.kind === "history") return entry;
					if (isElsewhere) {
						return elsewhereSessionFile ? entry : { ...entry, when: [...(entry.when ?? []), "disabled"] };
					}
					if (!scopeId) return { ...entry, hidden: true };
					const hasFile = conversations.some((c) => c.id === scopeId && c.sessionFile);
					return hasFile ? entry : { ...entry, when: [...(entry.when ?? []), "disabled"] };
				}
				if (entry.id === "host:conv-copy-link") {
					if (target.kind === "history") {
						const sess = sessions.find((s) => s.path === target.id);
						const sid = sess?.sessionId || extractSessionIdFromPath(target.id);
						return sid ? entry : { ...entry, hidden: true };
					}
					if (isElsewhere) {
						return elsewhereSessionId ? entry : { ...entry, when: [...(entry.when ?? []), "disabled"] };
					}
					if (!scopeId) return { ...entry, hidden: true };
					const conv = conversations.find((c) => c.id === scopeId);
					const sid = conv?.sessionId || extractSessionIdFromPath(conv?.sessionFile);
					return sid ? entry : { ...entry, when: [...(entry.when ?? []), "disabled"] };
				}
				if (entry.id === "host:conv-quote")
					return conversationRefCapable && (takeId || target.kind === "history") ? entry : { ...entry, hidden: true };
				return entry;
			});
			// 注入归档/取消归档菜单项（仅历史会话或已落盘的非子代理/非临时对话支持归档与删除）
			const archTargetPath =
				target.kind === "history"
					? target.id
					: scopeId
						? (() => {
								const c = conversations.find((item) => item.id === scopeId);
								return c && !c.isSubagent && !c.isEphemeral
									? c.sessionFile || c.sessionId || c.id || undefined
									: undefined;
							})()
						: undefined;
			const hasArchiveEntry = entries.some((entry) => entry.id === "host:conv-archive");
			if (archTargetPath && !hasArchiveEntry) {
				const isArch = archSet.has(normArchiveKey(archTargetPath));
				const archiveEntry = createHostSlotEntry({
					id: "host:conv-archive",
					slot: "contextmenu.session",
					label: isArch ? t("lpUnarchiveConversation") : t("lpArchiveConversation"),
					order: 26,
				});
				const pinIdx = entries.findIndex((entry) => entry.id === "host:conv-pin");
				if (pinIdx >= 0) entries.splice(pinIdx + 1, 0, archiveEntry);
				else entries.push(archiveEntry);
			}
			// 注入删除会话菜单项，紧跟在归档选项下方（菜单内二次点击确认，避免浏览器拦截 window.confirm）
			const targetStreaming = Boolean(
				scopeId
					? conversations.find((c) => c.id === scopeId)?.isStreaming
					: target.kind === "history" && target.id
						? conversations.some((c) => (c.sessionFile === target.id || c.sessionId === target.id) && c.isStreaming)
						: false,
			);
			const hasDeleteEntry = entries.some((entry) => entry.id === "host:conv-delete");
			if (archTargetPath && !targetStreaming && !hasDeleteEntry) {
				const deleteArmed = deleteArmedRef.current === archTargetPath;
				const deleteEntry = createHostSlotEntry({
					id: "host:conv-delete",
					slot: "contextmenu.session",
					label: deleteArmed ? t("deleteSessionConfirm") : t("deleteSession"),
					icon: "trash",
					order: 27,
				});
				const archIdx = entries.findIndex((entry) => entry.id === "host:conv-archive");
				if (archIdx >= 0) entries.splice(archIdx + 1, 0, deleteEntry);
				else entries.push(deleteEntry);
			}
			if (contextMenuItems(entries).length === 0) return false;
			openContextMenu({
				x,
				y,
				slot: "contextmenu.session",
				target,
				entries,
				onHostAction: (entry, tgt) => {
					if (entry.id === "host:conv-quick-ask") {
						if (reference) openQuickAsk({ reference });
						return;
					}
					return hostActionRef.current(entry, tgt);
				},
			});
			return true;
		},
		[
			uiContextSession,
			quickAskReferenceMenus,
			conversations,
			sessions,
			elsewhere,
			finishedSubagentCount,
			t,
			conversationRefCapable,
			archSet,
			normArchiveKey,
		],
	);

	const dispatchHostSessionEntry = useCallback(
		(entry: UiSlotEntry, target: ContextMenuRequest["target"]): void | boolean => {
			const scopeId = target.kind === "running" ? target.id : undefined;
			const takeId = scopeId ?? (target.kind === "elsewhere" ? target.id || undefined : undefined);
			if (entry.id === "host:conv-takeover") {
				if (target.kind === "elsewhere" && takeId && target.owner) {
					panelSend({ type: "take_over_conversation", owner: target.owner, id: takeId });
				}
				return;
			}
			if (entry.id === "host:conv-dismiss-subagents") {
				if (scopeId) panelSend({ type: "dismiss_finished_subagents", parentId: scopeId });
				else panelSend({ type: "dismiss_finished_subagents" });
				return;
			}
			if (entry.id === "host:conv-force-dismiss") {
				const last = sessionMenuRef.current;
				const targetId = scopeId ?? (target.kind === "elsewhere" ? takeId : undefined);
				if (!targetId || !last) return;
				if (forceArmedRef.current !== targetId) {
					forceArmedRef.current = targetId;
					showSessionMenu(last.x, last.y, last.target);
					return true;
				}
				forceArmedRef.current = null;
				deleteArmedRef.current = null;
				panelSend({
					type: "dismiss_conversation",
					id: targetId,
					force: true,
					...(target.kind === "elsewhere" && target.owner ? { owner: target.owner } : {}),
				});
				return;
			}
			if (entry.id === "host:conv-persist") {
				if (scopeId) panelSend({ type: "persist_conversation", id: scopeId });
				return;
			}
			if (entry.id === "host:conv-pin") {
				if (target.kind === "history") {
					// 这里的 target 是右键系统的精简对象（没有 pinned），完整目标在 sessionMenuRef 里。
					const pinned = sessionMenuRef.current?.target.pinned ?? sessions.find((s) => s.path === target.id)?.pinned;
					panelSend({ type: "pin_session", path: target.id, pinned: !pinned });
					return;
				}
				if (scopeId) {
					const cur = conversations.find((c) => c.id === scopeId);
					panelSend({ type: "pin_conversation", id: scopeId, pinned: !cur?.pinned });
				}
				return;
			}
			if (entry.id === "host:conv-archive") {
				if (target.kind === "history" && target.id) {
					toggleArch(target.id);
					return;
				}
				if (scopeId) {
					const cur = conversations.find((c) => c.id === scopeId);
					const key = cur?.sessionFile || cur?.sessionId || cur?.id;
					if (key) toggleArch(key);
				}
				return;
			}
			if (entry.id === "host:conv-copy-id") {
				const runningConv = scopeId ? conversations.find((c) => c.id === scopeId) : undefined;
				const elsewhereRow =
					target.kind === "elsewhere" ? findElsewhereRow(elsewhere, target.owner, takeId) : undefined;
				const copyId =
					target.kind === "history"
						? sessions.find((s) => s.path === target.id)?.sessionId || extractSessionIdFromPath(target.id)
						: scopeId
							? runningConv?.sessionId || extractSessionIdFromPath(runningConv?.sessionFile) || takeId
							: extractSessionIdFromPath(elsewhereRow?.sessionFile) || takeId;
				if (copyId) void navigator.clipboard?.writeText(copyId).catch(() => {});
				return;
			}
			if (entry.id === "host:conv-copy-path") {
				const elsewhereRow =
					target.kind === "elsewhere" ? findElsewhereRow(elsewhere, target.owner, takeId) : undefined;
				const text =
					target.kind === "history"
						? target.id
						: scopeId
							? conversations.find((c) => c.id === scopeId)?.sessionFile || undefined
							: elsewhereRow?.sessionFile || undefined;
				if (text) void navigator.clipboard?.writeText(text).catch(() => {});
				return;
			}
			if (entry.id === "host:conv-copy-link") {
				const runningConv = scopeId ? conversations.find((c) => c.id === scopeId) : undefined;
				const elsewhereRow =
					target.kind === "elsewhere" ? findElsewhereRow(elsewhere, target.owner, takeId) : undefined;
				const sid =
					target.kind === "history"
						? sessions.find((s) => s.path === target.id)?.sessionId || extractSessionIdFromPath(target.id)
						: scopeId
							? runningConv?.sessionId || extractSessionIdFromPath(runningConv?.sessionFile)
							: extractSessionIdFromPath(elsewhereRow?.sessionFile);
				if (sid) {
					const url = buildSessionDeepLink(window.location.href, { sessionId: sid });
					void navigator.clipboard?.writeText(url).catch(() => {});
				}
				return;
			}
			if (entry.id === "host:conv-quote") {
				if (target.kind === "history" && target.id) {
					composeToComposer({
						attachments: [
							{
								path: "",
								key: `conv||${target.id}`,
								name: target.label || target.id,
								mode: "conversation",
								sessionPath: target.id,
							},
						],
					});
				} else if (takeId) {
					composeToComposer({
						attachments: [
							{
								path: "",
								key: `conv|${takeId}|`,
								name: target.label || takeId,
								mode: "conversation",
								conversationId: takeId,
							},
						],
					});
				}
				return;
			}
			if (entry.id === "host:conv-rename") {
				clearConfirmDel();
				if (scopeId) {
					const conv = conversations.find((c) => c.id === scopeId);
					setRenamingState(`conv:${scopeId}`, conv?.title ?? target.label ?? "");
				} else if (target.kind === "history" && target.id) {
					const sess = sessions.find((s) => s.path === target.id);
					setRenamingState(target.id, sess?.name ?? target.label ?? "");
				}
				return;
			}
			if (entry.id === "host:conv-delete") {
				const last = sessionMenuRef.current;
				const delPath =
					target.kind === "history"
						? target.id
						: scopeId
							? (() => {
									const c = conversations.find((item) => item.id === scopeId);
									return c && !c.isSubagent && !c.isEphemeral
										? c.sessionFile || c.sessionId || c.id || undefined
										: undefined;
								})()
							: undefined;
				if (!delPath || !last) return;
				if (deleteArmedRef.current !== delPath) {
					deleteArmedRef.current = delPath;
					showSessionMenu(last.x, last.y, last.target);
					return true;
				}
				deleteArmedRef.current = null;
				const matchedSession =
					target.kind === "history"
						? (sessions.find((s) => s.path === target.id) ??
							Object.values(projectSessions ?? {})
								.flat()
								.find((s) => s.path === target.id))
						: undefined;
				const matchedConv = scopeId ? conversations.find((item) => item.id === scopeId) : undefined;
				const delEngine = matchedSession?.engine ?? matchedConv?.engine;
				const delCwd = matchedSession?.cwd ?? matchedConv?.cwd;
				clearCachedSession(delPath, delCwd ?? currentCwd, delEngine);
				if (delCwd && delCwd !== currentCwd) {
					clearCachedSession(delPath, currentCwd, delEngine);
				}
				panelSend({
					type: "delete_session",
					path: delPath,
					...(delCwd ? { cwd: delCwd } : {}),
					...(delEngine ? { engine: delEngine } : {}),
				});
				return;
			}
		},
		[
			panelSend,
			showSessionMenu,
			conversations,
			sessions,
			projectSessions,
			elsewhere,
			toggleArch,
			t,
			currentCwd,
			setRenamingState,
			clearConfirmDel,
		],
	);
	hostActionRef.current = dispatchHostSessionEntry;

	const openSessionMenuAt = useCallback(
		(x: number, y: number, target: SessionMenuTarget) => {
			forceArmedRef.current = null;
			deleteArmedRef.current = null;
			return showSessionMenu(x, y, target);
		},
		[showSessionMenu],
	);

	const openSessionMenu = useCallback(
		(e: React.MouseEvent, target: SessionMenuTarget) => {
			if (isEditableTarget(e.target)) return;
			if (!sessionMenuAvailable) return;
			if (!openSessionMenuAt(e.clientX, e.clientY, target)) return;
			e.preventDefault();
			e.stopPropagation();
		},
		[sessionMenuAvailable, openSessionMenuAt],
	);

	return { sessionMenuAvailable, openSessionMenu, openSessionMenuAt };
}
