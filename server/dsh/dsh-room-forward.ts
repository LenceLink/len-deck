/**
 * DSH 共享会话消息转发纯 helper：将 viewer 发往共享 Room 的读写操作转发给 ownerSession。
 * 零反向依赖，便于 DshRoomCoordinator 控制单文件体量。
 */
import type { ClientMessage, PromptAttachment, QuestionAnswer, ServerMessage, UiState } from "../protocol.js";
import { classifyRoomAccess, isEngineLevelCommand } from "../domains/command-routing.js";
import type { DshGoalOptions, DshGoalWizardOptions } from "./dsh-goal-host.js";

/** 转发所需的 ownerSession 最小能力面。 */
export interface DshRoomForwardSession {
	pendingQuestion?: NonNullable<UiState["pendingQuestion"]> | null;
	activeConversationId(): string;
	findRoomConversation(id: string): { id: string } | undefined;
	switchConversation(id: string): Promise<void>;
	prompt(text: string, attachments?: PromptAttachment[], queue?: boolean, clientTurnId?: string): Promise<void>;
	abort(): Promise<void>;
	abortBash?(conversationId?: string): Promise<void>;
	retryLast(): Promise<void>;
	removeQueued(
		kind: "steer" | "followUp",
		text: string,
		index?: number,
		id?: string,
	): boolean | Promise<boolean> | void;
	sendQueuedNow?(kind: "steer" | "followUp", text: string, index?: number, id?: string): void | Promise<void>;
	editMessage(messageId: string, text: string, attachments?: PromptAttachment[], clientTurnId?: string): Promise<void>;
	deleteMessage?(messageId: string, conversationId?: string): Promise<void>;
	revertTurnFiles(turnId: string, paths?: string[], conversationId?: string): Promise<void>;
	setModel(modelId: string): Promise<void>;
	setThinking(level: string): void;
	setPermissionPreset(preset: string): Promise<void>;
	selectAgentPreset?(preset: string): Promise<void>;
	setGoal?(goal: string, opts?: DshGoalOptions): Promise<void>;
	clearGoal?(): Promise<void>;
	startGoalWizard?(text: string, opts?: DshGoalWizardOptions): Promise<void>;
	setGoalPrefs?(opts?: DshGoalOptions): Promise<void>;
	setApprovalPolicy?(partial: { conversationId?: string; allowAll?: boolean; categories?: string[] }): void;
	answerQuestion?(id: string, answers: QuestionAnswer[], cancelled?: boolean, cancelReason?: string): Promise<void>;
}

/** 转发所需的回执通道。 */
export interface DshRoomForwardContext {
	notify(viewerId: string, level: "info" | "warning" | "error", text: string, textEn: string): void;
	deliver(viewerId: string, msg: ServerMessage): void;
}

export function forwardDshRoomMessage<S extends DshRoomForwardSession>(
	ctx: DshRoomForwardContext,
	viewerId: string,
	target: { conversationId: string; owner: S },
	message: ClientMessage,
): boolean {
	const owner = target.owner;
	const convId = target.conversationId;
	const fail = (err: unknown): void => {
		const text = err instanceof Error ? err.message : String(err);
		ctx.notify(viewerId, "error", `共享会话操作失败：${text}`, `Shared conversation operation failed: ${text}`);
	};
	const run = (action: (o: S) => unknown | Promise<unknown>): true => {
		void (async () => {
			try {
				if (!owner.findRoomConversation(convId)) throw new Error("目标会话不存在或已结束");
				if (owner.activeConversationId() !== convId) await owner.switchConversation(convId);
				await action(owner);
			} catch (err) {
				fail(err);
			}
		})();
		return true;
	};
	switch (message.type) {
		case "prompt": {
			if (message.targetConversationId !== undefined && message.targetConversationId !== convId) {
				ctx.notify(
					viewerId,
					"warning",
					"发送已取消：目标对话已改变，请重新发送。",
					"Prompt canceled: the target conversation changed. Please send again.",
				);
				return true;
			}
			const hasAttach = Boolean(message.attachments && message.attachments.length > 0);
			if (!message.text?.trim() && !hasAttach) {
				ctx.notify(
					viewerId,
					"warning",
					"发送已忽略：提示词为空且未附带文件或上下文引用。",
					"Prompt ignored: text is empty and no attachments were provided.",
				);
				return true;
			}
			const clientTurnId =
				typeof message.clientTurnId === "string" &&
				message.clientTurnId.length > 0 &&
				message.clientTurnId.length <= 128
					? message.clientTurnId
					: undefined;
			return run((o) => o.prompt(message.text, message.attachments, message.queue === true, clientTurnId));
		}
		case "abort":
			return run((o) => o.abort());
		case "abort_bash":
			return run((o) => o.abortBash?.(convId));
		case "retry_last":
			return run((o) => o.retryLast());
		case "queue_remove":
			return run(async (o) => {
				const result = await o.removeQueued(message.kind, message.text, message.index, message.id);
				if (message.reqId) {
					ctx.deliver(viewerId, {
						type: "queue_remove_result",
						reqId: message.reqId,
						ok: result !== false,
						kind: message.kind,
					});
				}
			});
		case "queue_send_now":
			return run((o) => {
				if (typeof o.sendQueuedNow !== "function") throw new Error("当前引擎不支持立即发送排队消息");
				return o.sendQueuedNow(message.kind, message.text, message.index, message.id);
			});
		case "edit_message":
			return run((o) => o.editMessage(message.messageId, message.text, message.attachments, message.clientTurnId));
		case "delete_message":
			return run((o) => {
				if (typeof o.deleteMessage !== "function") throw new Error("当前引擎不支持删除消息");
				return o.deleteMessage(message.messageId, message.conversationId ?? convId);
			});
		case "revert_turn_files":
			return run((o) => o.revertTurnFiles(message.turnId, message.paths, message.conversationId ?? convId));
		case "set_model":
			return run((o) => o.setModel(message.modelId));
		case "set_thinking":
			return run((o) => o.setThinking(message.level));
		case "dsh_permission_set":
			return run((o) => o.setPermissionPreset(message.preset));
		case "dsh_preset_select":
			return run((o) => o.selectAgentPreset?.(message.preset));
		case "set_goal":
			return run((o) =>
				o.setGoal?.(message.goal, {
					reviewModel: message.reviewModel,
					maxRounds: message.maxRounds,
					locked: message.locked,
					execModel: message.execModel,
				}),
			);
		case "clear_goal":
			return run((o) => o.clearGoal?.());
		case "start_goal_wizard":
			return run((o) =>
				o.startGoalWizard?.(message.text, {
					wizardModel: message.wizardModel,
					maxRounds: message.maxRounds,
					locked: message.locked,
				}),
			);
		case "set_goal_prefs":
			return run((o) =>
				o.setGoalPrefs?.({
					reviewModel: message.reviewModel,
					maxRounds: message.maxRounds,
					locked: message.locked,
					execModel: message.execModel,
				}),
			);
		case "set_approval_policy":
			return run((o) =>
				o.setApprovalPolicy?.({
					conversationId: message.conversationId ?? convId,
					allowAll: message.allowAll,
					categories: message.categories,
				}),
			);
		default: {
			const access = classifyRoomAccess(message.type);
			if (access === "global" || access === "attach") return false;
			if (isEngineLevelCommand(message.type)) {
				ctx.notify(
					viewerId,
					"warning",
					`共享会话暂不支持「${message.type}」操作`,
					`Shared conversation does not support "${message.type}" yet`,
				);
				return true;
			}
			return false;
		}
	}
}
