/**
 * 共享会话消息路由分发（从 agent-service-daemon 抽出，零反向依赖）。
 *
 * 本模块只负责「把 viewer 发来的一条消息路由给共享会话 owner」这一纯分发逻辑：
 * 依赖全部由调用方以最小上下文对象注入，绝不反向 import agent-service-daemon / agent-service。
 * 行为、报错文案与边界条件与原 daemon 内实现保持完全一致。
 */
import type { ClientMessage, ServerMessage } from "./protocol.js";
import { isRoomWriteBlocked } from "./domains/command-routing.js";

/** 左栏行级会话操作：只影响某一行的删除/重命名/固定/保存（指向别的会话时不算共享操作）。 */
export const PANEL_CONVERSATION_OPS = new Set<ClientMessage["type"]>([
	"dismiss_conversation",
	"rename_conversation",
	"pin_conversation",
	"persist_conversation",
]);

/** 只读共享视图下允许转发给共享会话 owner 的只读查询与交互应答 */
export const SHARED_READONLY_ALLOWED_OPS = new Set<ClientMessage["type"]>([
	"get_state",
	"list_files",
	"read_file",
	"search_files",
	"complete_path",
	"scm_status",
	"scm_history",
	"scm_filediff",
	"scm_commit",
	"get_compacted_messages",
	"question_answer",
	"tool_approval_response",
]);

/**
 * 会由 dispatchSharedConversationMessage 路由到共享会话 owner 的写/控流操作集合。
 * 只读共享视图仅拒绝此集合内的操作；不在此集合内的全局/工作区/侧栏查询消息一律返回 false 交回 viewer 自身处理，
 * 避免新消息类型在只读共享模式下被白名单误杀。
 */
export const SHARED_OWNER_WRITE_OPS = new Set<ClientMessage["type"]>([
	"run_command",
	"file_open_default",
	"make_dir",
	"dsh_preset_select",
	"dsh_permission_set",
	"set_workspace_roots",
	"extensions_reload",
	"save_commands",
	"open_path",
	"write_file",
	"upload_file",
	"file_create",
	"file_rename",
	"file_delete",
	"file_copy",
	"file_reveal",
	"scm_commitmsg",
	"terminal_cli_control",
	"terminal_create",
	"terminal_attach",
	"terminal_input",
	"terminal_resize",
	"terminal_kill",
	"rename_terminal",
	"set_goal",
	"clear_goal",
	"start_goal_wizard",
	"set_goal_prefs",
	"apply_preset",
	"persist_conversation",
	"dismiss_conversation",
	"page_response",
	"phone_response",
	"dialog_response",
	"tui_overlay_input",
	"tui_overlay_resize",
	"tui_overlay_cancel",
	"set_approval_policy",
	"prompt",
	"abort",
	"set_model",
	"set_thinking",
	"abort_bash",
	"rename_conversation",
	"pin_conversation",
	"plan_update",
	"plan_step_update",
	"plan_step_delete",
	"plan_step_add",
	"set_plan_mode",
	"set_delegate_mode",
	"fork_session",
	"rollback_session",
	"delete_message",
	"edit_message",
	"retry_last",
	"queue_remove",
	"queue_send_now",
	"draft_update",
	"dismiss_finished_subagents",
	"plan_clean_handoff",
]);

/**
 * 共享会话 owner（ClientSession）在本分发路径上用到的方法。
 * 这里用 `any` 兜住其庞大接口：本模块只做消息路由，不解析 owner 内部状态，
 * 具体类型仍由调用方（daemon）在编译期约束，避免把 ClientSession 类型反向引入本模块。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SharedOwner = any;
/** 共享会话对象（Conversation）在本分发路径上用到的字段。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SharedConv = any;

/** 共享会话绑定：viewer 当前挂载的只读/可写共享视图。 */
export interface SharedDispatchBinding {
	owner: SharedOwner;
	conversation: SharedConv;
	ownerClientId: string;
	conversationId: string;
	readOnly: boolean;
	autoReleaseOnIdle?: boolean;
	sessionFile?: string;
	close: () => void;
	send: (message: ServerMessage) => void;
	/** 惰性创建的会话文件服务缓存（files() 首次调用时写入） */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	files?: any;
}

/** 分发所需的最小上下文：由 AgentService 以薄委托注入，避免本模块反向依赖 daemon。 */
export interface SharedConversationDispatchContext {
	/** 读取 viewer 当前有效的共享绑定（失效时内部会关闭并返回 undefined）。 */
	sharedConversationTarget(viewerClientId: string): SharedDispatchBinding | undefined;
	/** 解除 viewer 的共享绑定。 */
	closeSharedConversation(viewerClientId: string): void;
	/** 以指定选项重新挂载共享会话（get_state 刷新用）。 */
	openSharedConversation(
		viewerClientId: string,
		ownerClientId: string,
		convId: string,
		send: (message: ServerMessage) => void,
		options: { readOnly?: boolean; autoReleaseOnIdle?: boolean },
	): boolean;
	/** viewer 自己持有的会话（左栏行操作归属判断用）；返回 undefined 表示不属于本端。 */
	viewerConversation(viewerClientId: string, convId: string): unknown;
}

/**
 * 将 viewer 发来的一条消息路由给其共享会话 owner。
 * 返回 true 表示已由共享会话接管（含被拒绝并已回执的情况）；返回 false 表示交回 viewer 自身分发。
 */
export function dispatchSharedConversationMessage(
	ctx: SharedConversationDispatchContext,
	viewerClientId: string,
	message: ClientMessage,
): boolean {
	if (
		"ownerKind" in message &&
		message.ownerKind === "client" &&
		[
			"terminal_create",
			"terminal_attach",
			"terminal_input",
			"terminal_cli_paste",
			"terminal_resize",
			"terminal_kill",
			"rename_terminal",
		].includes(message.type)
	)
		return false;
	const binding = ctx.sharedConversationTarget(viewerClientId);
	if (!binding) return false;
	if (
		[
			"new_chat",
			"new_cli_chat",
			"switch_session",
			"switch_conversation",
			"open_scheduled_conversation",
			"open_shared_conversation",
			"attach_conversation",
			"take_over_conversation",
			"switch_engine",
			"set_cwd",
			"resume_session",
			"close_shared_conversation",
		].includes(message.type)
	) {
		ctx.closeSharedConversation(viewerClientId);
		return false;
	}
	const { owner, conversation: conv, send } = binding;
	const fail = (error: unknown) => {
		try {
			send({ type: "notice", level: "error", text: String(error), textEn: String(error) });
		} catch {}
	};
	const run = (action: () => unknown): true => {
		try {
			void Promise.resolve(action()).catch(fail);
		} catch (error) {
			fail(error);
		}
		return true;
	};
	const reject = () =>
		run(() => {
			throw new Error(`Shared conversation operation unavailable: ${message.type}`);
		});
	// 左栏行级操作（删除/重命名/固定/保存）指向的不是当前共享会话时，它不是共享操作：
	// 交回调用方自己的分发（本端会话直接处理，跨端会话由 daemon.dismissConversation 路由）。
	// 不这么做的话，只要进过一次共享视图（包括刷新后自动恢复的绑定），左栏别的行全部被拒。
	// 只读共享（手机 peek / 通知打开）仍不代别人动手，只放行 viewer 自己持有的会话。
	if (PANEL_CONVERSATION_OPS.has(message.type)) {
		const targetId = "id" in message && typeof message.id === "string" ? message.id : "";
		if (targetId !== conv.id) {
			if (!binding.readOnly || ctx.viewerConversation(viewerClientId, targetId)) return false;
			return reject();
		}
	}
	// 只读门禁统一收口：复用 CLIENT_ROOM_ACCESS 单源判定（attach/read/global 类永不拦截，write 一律拦截）
	if (binding.readOnly && isRoomWriteBlocked(message, "ro")) {
		// 终端挂载与尺寸同步由前端组件自动触发，只读观战下静默忽略，避免弹出无意义的错误红条
		if (message.type === "terminal_attach" || message.type === "terminal_resize") return true;
		return reject();
	}
	if (binding.readOnly && !SHARED_READONLY_ALLOWED_OPS.has(message.type)) {
		// 非只读白名单内的全局/工作区查询交回 viewer 自身处理，避免新消息类型在只读共享模式下被误杀
		return false;
	}
	if (binding.readOnly && "owner" in message && message.owner && message.owner !== binding.ownerClientId)
		return reject();
	const files = () => {
		if (!binding.files) {
			const service = owner.createConversationFiles(conv, send);
			const close = binding.close;
			binding.close = () => {
				service.unwatchDir();
				service.unwatchGit();
				close();
			};
			binding.files = service;
		}
		return binding.files;
	};
	switch (message.type) {
		case "run_command":
			if (message.conversationId && message.conversationId !== conv.id) return reject();
			return run(() => {
				const tm = owner.getTerminalManager(conv.id);
				if (!tm) throw new Error("Conversation terminal unavailable");
				return tm.runCommand(message.terminalId, message.command, message.cols, message.rows, conv.cwd);
			});
		case "file_open_default":
			return run(() => files().openDefaultEntry(message.path));
		case "make_dir":
			if (message.setAsCwd) return reject();
			return run(() => files().makeDir(message.path));
		case "dsh_preset_select":
		case "dsh_permission_set":
		case "set_workspace_roots":
		case "extensions_reload":
		case "save_commands":
			return reject();
		case "list_files":
			return run(() => files().listFiles(message.path));
		case "open_path":
			return run(() => files().openPath(message.path));
		case "read_file":
			return run(() => files().readFile(message.path));
		case "write_file":
			return run(() => files().writeFile(message.path, message.text));
		case "upload_file":
			return run(() =>
				owner
					.createConversationFiles(conv, send)
					.uploadFile(message.dirPath, message.name, message.data, message.uploadId),
			);
		case "search_files":
			return run(() =>
				owner.createConversationFiles(conv, send).searchFiles(message.query, message.reqId, message.scope),
			);
		case "complete_path":
			return run(() => files().completePath(message.path));
		case "file_create":
			return run(() => files().createEntry(message.dir, message.name, message.kind));
		case "file_rename":
			return run(() => files().renameEntry(message.path, message.newName));
		case "file_delete":
			return run(() => files().deleteEntry(message.path));
		case "file_copy":
			return run(() => files().copyEntry(message.src, message.destDir, message.move));
		case "file_reveal":
			return run(() => files().revealEntry(message.path));
		case "scm_status":
			return run(() => files().scmQuery("status", message.reqId));
		case "scm_history":
			return run(() => files().scmQuery("history", message.reqId));
		case "scm_filediff":
			return run(() => files().scmQuery("filediff", message.reqId, { path: message.path }));
		case "scm_commit":
			return run(() => files().scmQuery("commit", message.reqId, { hash: message.hash }));
		case "scm_commitmsg":
			return run(() => owner.scmGenCommitMessage(message.reqId, conv, send));
		case "terminal_cli_control": {
			if (
				message.conversationId !== conv.id ||
				message.ownerKind !== "conversation" ||
				conv.nativeCli?.terminalId !== message.terminalId ||
				typeof message.requestId !== "string" ||
				!message.requestId ||
				message.requestId.length > 128 ||
				/[\x00-\x1f\x7f-\x9f]/.test(message.requestId) ||
				!["detach", "reconnect", "stop"].includes(message.action)
			)
				return reject();
			return run(async () => {
				try {
					await owner.controlNativeCli(conv.id, message.terminalId, message.action);
					send({
						type: "terminal_cli_control_result",
						requestId: message.requestId,
						terminalId: message.terminalId,
						conversationId: message.conversationId,
						ok: true,
					});
				} catch (error) {
					send({
						type: "terminal_cli_control_result",
						requestId: message.requestId,
						terminalId: message.terminalId,
						conversationId: message.conversationId,
						ok: false,
						error: (error as Error).message,
					});
				}
			});
		}
		case "terminal_create":
		case "terminal_attach":
		case "terminal_input":
		case "terminal_resize":
		case "terminal_kill":
		case "rename_terminal": {
			if (message.conversationId && message.conversationId !== conv.id) return reject();
			const tm = owner.getTerminalManager(conv.id);
			if (
				!tm ||
				(message.type !== "terminal_create" && (message.ownerKind === "client" || !tm.has(message.terminalId)))
			)
				return reject();
			return run(() => {
				switch (message.type) {
					case "terminal_create":
						if (conv.nativeCli?.terminalId === message.terminalId)
							return owner.controlNativeCli(conv.id, message.terminalId, "reconnect");
						return tm.create(message.terminalId, message.cwd, message.cols, message.rows, conv.cwd, message.title, {
							locale: message.locale,
							agentBash: message.agentBash,
						});
					case "terminal_attach":
						return tm.attach(message.terminalId, message.cols, message.rows);
					case "terminal_input":
						return tm.input(message.terminalId, message.data);
					case "terminal_resize":
						return tm.resize(message.terminalId, message.cols, message.rows);
					case "terminal_kill":
						return tm.kill(message.terminalId);
					case "rename_terminal":
						return tm.rename(message.terminalId, message.title);
				}
			});
		}
		case "set_goal":
			return run(() =>
				owner.setGoal(
					message.goal,
					{
						reviewModel: message.reviewModel,
						maxRounds: message.maxRounds,
						locked: message.locked,
						execModel: message.execModel,
					},
					conv,
				),
			);
		case "clear_goal":
			return run(() => owner.clearGoal(conv));
		case "start_goal_wizard":
			return run(() =>
				owner.startGoalWizard(
					message.text,
					{ wizardModel: message.wizardModel, maxRounds: message.maxRounds, locked: message.locked },
					conv,
				),
			);
		case "set_goal_prefs":
			return run(() => owner.setGoalPrefs(message, conv));
		case "apply_preset":
			return run(() => owner.applyPreset(message.name, conv));
		case "persist_conversation":
			return message.id === conv.id ? run(() => owner.persistConversation(conv.id)) : reject();
		case "dismiss_conversation":
			return message.id === conv.id
				? run(() => owner.dismissConversation(conv.id, message.withFinishedSubagents, message.force))
				: reject();
		case "page_response":
			return run(() => owner.resolvePageCall(message.id, message.ok, message.result, message.error, conv.id));
		case "phone_response":
			return run(() => owner.resolvePhoneCall(message.id, message.ok, message.result, message.error, conv.id));
		case "dialog_response":
		case "tui_overlay_input":
		case "tui_overlay_resize":
		case "tui_overlay_cancel":
			return reject();
		case "set_approval_policy":
			return !message.conversationId || message.conversationId === conv.id
				? run(() => owner.setApprovalPolicy({ ...message, conversationId: conv.id }))
				: reject();
	}
	if (message.type === "get_state") {
		ctx.openSharedConversation(viewerClientId, binding.ownerClientId, conv.id, send, {
			readOnly: binding.readOnly,
			autoReleaseOnIdle: binding.autoReleaseOnIdle,
		});
		return true;
	}
	if (message.type === "prompt") {
		if (message.targetConversationId && message.targetConversationId !== conv.id) return reject();
		return run(() => owner.prompt(message.text, message.attachments, message.queue, conv));
	}
	if (message.type === "abort") {
		return run(() => owner.abortConversation(conv));
	}
	if (message.type === "set_model") {
		return run(() => owner.setModel(message.modelId, conv));
	}
	if (message.type === "set_thinking") {
		owner.setThinking(message.level, conv);
		return true;
	}
	switch (message.type) {
		case "abort_bash":
			return run(() => owner.abortBash(conv.id));
		case "rename_conversation":
			return run(() => owner.renameConversation(conv.id, message.name));
		case "pin_conversation":
			return run(() => owner.setConversationPinned(conv.id, message.pinned));
		case "get_compacted_messages":
			return run(() => owner.getCompactedMessages(message.compactionMessageId, conv.id, send));
		case "plan_update":
			return run(() => owner.updatePlan(message.steps, message.activeStepId, conv.id));
		case "plan_step_update":
			return run(() => owner.updatePlanStep(message.stepId, message.patch, conv.id));
		case "plan_step_delete":
			return run(() => owner.deletePlanStep(message.stepId, conv.id));
		case "plan_step_add":
			return run(() => owner.addPlanStep(message.step, message.afterStepId, conv.id));
		case "set_plan_mode":
			return run(() => owner.setPlanMode(message.enabled, conv.id));
		case "set_delegate_mode":
			return run(() => owner.setDelegateMode(message.enabled, conv.id));
		case "fork_session":
			return run(() => owner.forkSession(message.messageId, message.position, conv.id));
		case "rollback_session":
			return run(() => owner.rollbackSession(message.messageId, conv.id, message.restoreWorkspace));
		case "delete_message":
			return run(() => owner.deleteMessage(message.messageId, conv.id));
		case "edit_message":
			return run(() =>
				owner.editMessage(message.messageId, message.text, message.attachments, conv, message.clientTurnId),
			);
		case "retry_last":
			return run(() => owner.retryLast(conv));
		case "queue_remove":
			return run(async () => {
				const ok = (await owner.removeQueued(message.kind, message.text, message.index, message.id, conv)) !== false;
				if (message.reqId) {
					send({ type: "queue_remove_result", reqId: message.reqId, ok, kind: message.kind });
				}
			});
		case "queue_send_now":
			return run(() => owner.sendQueuedNow(message.kind, message.text, message.index, message.id, conv));
		case "draft_update":
			return run(() => owner.saveDraft(message.sessionId, message.text, message.ts, conv));
		case "dismiss_finished_subagents":
			return !message.parentId || message.parentId === conv.id
				? run(() => owner.dismissFinishedSubagents(conv.id))
				: reject();
		case "plan_clean_handoff":
			send({
				type: "notice",
				level: "warning",
				text: "该操作暂不支持在共享对话中执行",
				textEn: "This operation is not yet supported in shared conversations.",
			});
			return true;
		default:
			return false;
	}
}
