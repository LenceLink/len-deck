/** 交互应答（问答 / 工具审批 / 页面与电话调用）域消息处理。 */
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { DispatchSession, GoalPlanPort } from "../../engine-service.js";
import { invokePortCapability } from "../../domains/session-capability.js";

export function handleInteractiveResponseMessage(
	msg: ClientMessage,
	cs: DispatchSession,
	service: {
		resolveSharedQuestion?: (
			viewerId: string,
			id: string,
			answers: { id: string; selected: string[]; custom?: string }[],
			cancelled?: boolean,
			cancelReason?: string,
		) => boolean;
		resolveSharedToolApproval?: (
			viewerId: string,
			...args: Parameters<NonNullable<GoalPlanPort["resolveToolApproval"]>>
		) => boolean;
		resolveGlobalQuestion?: (
			id: string,
			answers: { id: string; selected: string[]; custom?: string }[],
			cancelled?: boolean,
			cancelReason?: string,
		) => boolean;
		answerElsewhereQuestion?: (
			clientId: string,
			owner: string,
			id: string,
			answers: { id: string; selected: string[]; custom?: string }[],
			cancelled?: boolean,
			cancelReason?: string,
		) => Promise<void>;
	},
	clientId: string | undefined,
	send: (msg: ServerMessage) => void,
): boolean {
	switch (msg.type) {
		case "dialog_response":
			cs.interaction.resolveDialog(msg.id, msg.value);
			return true;
		case "tui_overlay_input":
			cs.interaction.handleTuiOverlayInput?.(msg.id, msg.data);
			return true;
		case "tui_overlay_resize":
			cs.interaction.handleTuiOverlayResize?.(msg.id, msg.cols, msg.rows);
			return true;
		case "tui_overlay_cancel":
			cs.interaction.handleTuiOverlayCancel?.(msg.id);
			return true;
		case "question_answer":
			if (clientId && service.resolveSharedQuestion?.(clientId, msg.id, msg.answers, msg.cancelled, msg.cancelReason))
				return true;
			if (cs.interaction.resolveQuestion?.(msg.id, msg.answers, msg.cancelled, msg.cancelReason)) return true;
			if (service.resolveGlobalQuestion?.(msg.id, msg.answers, msg.cancelled, msg.cancelReason)) return true;
			if (msg.owner) {
				if (typeof service.answerElsewhereQuestion === "function" && clientId) {
					void service.answerElsewhereQuestion(
						clientId,
						msg.owner,
						msg.id,
						msg.answers,
						msg.cancelled,
						msg.cancelReason,
					);
				} else {
					send({
						type: "notice",
						level: "error",
						text: "当前引擎不支持跨页作答，请用 pi 引擎",
						textEn: "Cross-page answering is not supported by the current engine; use the pi engine.",
					});
				}
			} else if (typeof cs.interaction.answerQuestion === "function") {
				void cs.interaction.answerQuestion(msg.id, msg.answers, msg.cancelled, msg.cancelReason);
			} else if (typeof cs.interaction.resolveQuestion !== "function") {
				invokePortCapability(
					cs.interaction,
					"answerQuestion",
					{ code: "question_answer", labelZh: "交互式问答应答", labelEn: "interactive question answering" },
					send,
					(fn) => fn.call(cs.interaction, msg.id, msg.answers, msg.cancelled, msg.cancelReason),
				);
			}
			return true;
		case "tool_approval_response":
			if (
				clientId &&
				service.resolveSharedToolApproval?.(clientId, msg.id, msg.decision, msg.editedParams, msg.reason, msg.scope)
			)
				return true;
			invokePortCapability(
				cs.goals,
				"resolveToolApproval",
				{ code: "tool_approval", labelZh: "工具审批响应", labelEn: "tool approval responses" },
				send,
				(fn) => fn.call(cs.goals, msg.id, msg.decision, msg.editedParams, msg.reason, msg.scope),
			);
			return true;
		case "set_approval_policy":
			invokePortCapability(
				cs.goals,
				"setApprovalPolicy",
				{ code: "approval_policy", labelZh: "工具审批策略配置", labelEn: "tool approval policy settings" },
				send,
				(fn) =>
					fn.call(cs.goals, {
						conversationId: msg.conversationId,
						allowAll: msg.allowAll,
						categories: msg.categories,
					}),
			);
			return true;
		case "page_response":
			cs.interaction.resolvePageCall?.(msg.id, msg.ok, msg.result, msg.error);
			return true;
		case "phone_response":
			cs.interaction.resolvePhoneCall?.(msg.id, msg.ok, msg.result, msg.error);
			return true;
		default:
			return false;
	}
}
