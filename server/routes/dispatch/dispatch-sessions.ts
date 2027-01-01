/** 会话生命周期域消息处理。 */
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { DispatchSession } from "../../engine-service.js";
import { normalizePathKey } from "../../client-state.js";
import { runWorkspaceCommand } from "../../workspace-queue.js";

export function handleSessionLifecycleMessage(
	msg: ClientMessage,
	cs: DispatchSession,
	send?: (message: ServerMessage) => void,
	daemon?: {
		dismissConversation?: (
			clientId: string,
			msg: { id: string; withFinishedSubagents?: boolean; force?: boolean; owner?: string },
		) => Promise<boolean>;
		tryAttachStreamingSession?: (
			viewerId: string,
			sessionFile: string,
			send: (msg: ServerMessage) => void,
			sessionId?: string,
		) => boolean;
	},
	clientId?: string,
	sendShared?: (message: ServerMessage) => void,
): boolean {
	switch (msg.type) {
		case "new_chat":
		case "new_cli_chat": {
			let acknowledged = false;
			const acknowledge = (conversationId?: string) => {
				if (!msg.requestId || acknowledged) return;
				acknowledged = true;
				send?.({
					type: "new_chat_result",
					requestId: msg.requestId,
					ok: !!conversationId,
					...(conversationId ? { conversationId } : {}),
				});
			};
			if (msg.type === "new_cli_chat" && !cs.terminals?.newCliChat) {
				send?.({
					type: "notice",
					level: "error",
					text: "当前会话引擎尚不支持独立 CLI 对话；请在标准 Pi 会话宿主中创建",
					textEn:
						"This conversation engine does not support independent CLI conversations yet; create one in the standard Pi session host",
				});
				acknowledge();
				return true;
			}
			// 工作区绑定一律入队（顺序 = 到达顺序）：先切目录再建会话、或 client 直接声明 cwd，
			// 都保证 newChat() 读到的是目标工作区。声明了 cwd 却切不过去就不建会话（#872）。
			void runWorkspaceCommand(cs, async (signal) => {
				if (msg.type === "new_chat") {
					const target = (msg.cwd ?? "").trim();
					if (target && normalizePathKey(target) !== normalizePathKey(cs.cwd)) {
						try {
							await cs.setCwd(target, { forNewChat: true });
						} catch {
							// 失败由下面的核验统一报：能切就是好，切不过去就不建会话、给出回执
						}
						if (signal.aborted) return;
						if (normalizePathKey(target) !== normalizePathKey(cs.cwd)) {
							send?.({
								type: "notice",
								level: "error",
								text: `新建对话失败：没能切换到工作目录 ${target}`,
								textEn: `Failed to create chat: could not switch the workspace to ${target}`,
							});
							return;
						}
					}
				}
				if (signal.aborted) return;
				const pending =
					msg.type === "new_cli_chat"
						? cs.terminals.newCliChat?.(msg.config, msg.cwd, acknowledge)
						: cs.newChat(msg.preset, msg.ephemeral, acknowledge, msg.independent, msg.botId, msg.allowedTools);
				await Promise.resolve(pending);
			}).then(
				() => acknowledge(),
				(err) => {
					const message = err instanceof Error ? err.message : String(err ?? "unknown error");
					send?.({
						type: "notice",
						level: "error",
						text: `新建对话失败：${message}`,
						textEn: `Failed to create chat: ${message}`,
					});
					acknowledge();
				},
			);
			return true;
		}
		// 私聊入口：可能切会话/工作区，同样入队列（顺序与 new_chat 一致）。
		case "open_bot_chat":
			void runWorkspaceCommand(cs, () => cs.openBotChat?.(msg.botId, { fresh: msg.fresh }), {
				label: "open_bot_chat",
			}).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `打开 Bot 对话失败：${(err as Error).message}`,
					textEn: `Failed to open bot chat: ${(err as Error).message}`,
				});
			});
			return true;
		case "delete_message":
			if (cs.deleteMessage) {
				// 删除消息会改写会话历史并可能重建底层会话状态，纳入工作区命令队列与切目录/切会话串行。
				void runWorkspaceCommand(cs, () => cs.deleteMessage!(msg.messageId, msg.conversationId), {
					label: "delete_message",
				}).catch((err) => {
					send?.({
						type: "notice",
						level: "error",
						text: `删除消息失败：${(err as Error).message}`,
						textEn: `Failed to delete message: ${(err as Error).message}`,
					});
				});
			} else
				send?.({
					type: "notice",
					level: "error",
					text: "当前引擎不支持删除消息",
					textEn: "This engine does not support message deletion",
				});
			return true;
		case "edit_message":
			// 编辑会回滚底层历史并重发一轮，与 fork/rollback 一样属于工作区命令：排队执行，异常回传 error notice
			void runWorkspaceCommand(cs, () => cs.editMessage(msg.messageId, msg.text, msg.attachments, msg.clientTurnId), {
				label: "edit_message",
			}).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `编辑消息失败：${(err as Error).message}`,
					textEn: `Failed to edit message: ${(err as Error).message}`,
				});
			});
			return true;
		case "fork_session":
			if (cs.forkSession)
				void runWorkspaceCommand(cs, () => cs.forkSession!(msg.messageId, msg.position, msg.conversationId), {
					label: "fork_session",
				}).catch((err) => {
					send?.({
						type: "notice",
						level: "error",
						text: `分叉会话失败：${(err as Error).message}`,
						textEn: `Failed to fork session: ${(err as Error).message}`,
					});
				});
			else
				send?.({
					type: "notice",
					level: "error",
					text: "当前引擎不支持分叉会话",
					textEn: "This engine does not support forking sessions",
				});
			return true;
		case "rollback_session":
			if (cs.rollbackSession)
				void runWorkspaceCommand(
					cs,
					() => cs.rollbackSession!(msg.messageId, msg.conversationId, msg.restoreWorkspace),
					{ label: "rollback_session" },
				).catch((err) => {
					send?.({
						type: "notice",
						level: "error",
						text: `回滚会话失败：${(err as Error).message}`,
						textEn: `Failed to rollback session: ${(err as Error).message}`,
					});
				});
			else
				send?.({
					type: "notice",
					level: "error",
					text: "当前引擎不支持回滚会话",
					textEn: "This engine does not support rolling back sessions",
				});
			return true;
		case "revert_turn_files":
			void runWorkspaceCommand(cs, () => cs.revertTurnFiles?.(msg.turnId, msg.paths, msg.conversationId), {
				label: "revert_turn_files",
			}).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `回滚文件失败：${(err as Error).message}`,
					textEn: `Failed to revert turn files: ${(err as Error).message}`,
				});
			});
			return true;
		case "list_sessions": {
			const targetPath = msg.path || cs.cwd;
			const refreshOpts = msg.force ? { force: true } : undefined;
			if (typeof msg.limit === "number") cs.setSessionListLimit?.(targetPath, msg.limit);
			if (targetPath && normalizePathKey(targetPath) !== normalizePathKey(cs.cwd)) {
				void cs.pushSessionsForCwd?.(targetPath, refreshOpts);
			} else {
				void cs.refreshSessions(refreshOpts);
			}
			return true;
		}
		case "list_projects":
			void cs.pushProjects();
			return true;
		case "remove_project":
			void cs.removeProject(msg.path);
			return true;
		case "delete_session":
			// 删历史会话会变更会话列表与当前活动会话绑定，纳入工作区命令队列防止与 switch/set_cwd 竞态。
			void runWorkspaceCommand(
				cs,
				() => (msg.cwd !== undefined ? cs.deleteSession(msg.path, msg.cwd) : cs.deleteSession(msg.path)),
				{ label: "delete_session" },
			).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `删除会话失败：${(err as Error).message}`,
					textEn: `Failed to delete session: ${(err as Error).message}`,
				});
			});
			return true;
		case "rename_session":
			void Promise.resolve(cs.renameSession(msg.path, msg.name)).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `重命名会话失败：${(err as Error).message}`,
					textEn: `Failed to rename session: ${(err as Error).message}`,
				});
			});
			return true;
		case "rename_conversation":
			void Promise.resolve(cs.renameConversation(msg.id, msg.name)).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `重命名对话失败：${(err as Error).message}`,
					textEn: `Failed to rename conversation: ${(err as Error).message}`,
				});
			});
			return true;
		case "dismiss_conversation":
			// 关闭运行中会话会切换活动会话并可能销毁底层 session，纳入工作区命令队列串行。
			void runWorkspaceCommand(
				cs,
				async () => {
					if (clientId && daemon?.dismissConversation) {
						await daemon.dismissConversation(clientId, msg);
					} else {
						await cs.dismissConversation(msg.id, msg.withFinishedSubagents, msg.force);
					}
				},
				{ label: "dismiss_conversation" },
			).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `关闭对话失败：${(err as Error).message}`,
					textEn: `Failed to dismiss conversation: ${(err as Error).message}`,
				});
			});
			return true;
		case "persist_conversation":
			void cs.persistConversation?.(msg.id);
			return true;
		case "pin_conversation":
			void Promise.resolve(cs.setConversationPinned?.(msg.id, msg.pinned)).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `置顶对话失败：${(err as Error).message}`,
					textEn: `Failed to pin conversation: ${(err as Error).message}`,
				});
			});
			return true;
		case "pin_session":
			void Promise.resolve(cs.pinSession?.(msg.path, msg.pinned)).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `置顶会话失败：${(err as Error).message}`,
					textEn: `Failed to pin session: ${(err as Error).message}`,
				});
			});
			return true;
		case "dismiss_finished_subagents":
			void cs.dismissFinishedSubagents(msg.parentId);
			return true;
		case "switch_session": {
			// 共享观战帧必须走 sendShared，不能传会被 sharedConversationTarget 拦截丢弃的本地 send
			const sharedSend = sendShared ?? send;
			if (
				clientId &&
				sharedSend &&
				(msg.path || msg.sessionId) &&
				daemon?.tryAttachStreamingSession?.(clientId, msg.path ?? "", sharedSend, msg.sessionId)
			) {
				return true;
			}
			void runWorkspaceCommand(cs, () => cs.switchSession(msg.path, msg.sessionId, msg.independent, msg.allowedTools), {
				label: "switch_session",
			}).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `切换会话失败：${(err as Error).message}`,
					textEn: `Failed to switch session: ${(err as Error).message}`,
				});
			});
			return true;
		}
		case "switch_conversation": {
			const sharedSend = sendShared ?? send;
			if (clientId && sharedSend && msg.id && daemon?.tryAttachStreamingSession?.(clientId, "", sharedSend, msg.id)) {
				return true;
			}
			void runWorkspaceCommand(cs, () => cs.switchConversation(msg.id), {
				label: "switch_conversation",
			}).catch((err) => {
				send?.({
					type: "notice",
					level: "error",
					text: `切换对话失败：${(err as Error).message}`,
					textEn: `Failed to switch conversation: ${(err as Error).message}`,
				});
			});
			return true;
		}
		case "search_sessions":
			void cs.searchSessions(msg.query, msg.reqId);
			return true;
		case "get_compacted_messages":
			void cs.getCompactedMessages?.(msg.compactionMessageId, msg.conversationId);
			return true;
		case "get_turn_diff":
			void cs.getTurnDiff?.(msg.turnId, msg.conversationId);
			return true;
		default:
			return false;
	}
}
