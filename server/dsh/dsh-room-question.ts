/**
 * DSH 待答问题与回答门控纯 helper（从 dsh-agent-service 抽离，零反向依赖）。
 */
import type { QuestionAnswer, ServerMessage, UiState } from "../protocol.js";
import type { DshConversation } from "./dsh-conversation.js";

/** 待答门最小宿主面（DshClientSession 结构兼容）。 */
export interface DshPendingQuestionHost {
	pendingQuestion: NonNullable<UiState["pendingQuestion"]> | null;
	emit(msg: ServerMessage): void;
}

/** 清理已过期的等候回话门：主动撤回并广播 question_retracted。 */
export function dshExpirePendingQuestion(host: DshPendingQuestionHost, now = Date.now()): void {
	const pending = host.pendingQuestion;
	if (!pending || typeof pending.deadline !== "number" || pending.deadline > now) return;
	host.pendingQuestion = null;
	host.emit({ type: "question_retracted", id: pending.id });
}

/** 清理指定会话（或全部）的等候回话门并广播 question_retracted。 */
export function dshClearPendingQuestion(host: DshPendingQuestionHost, convId?: string): void {
	const pending = host.pendingQuestion;
	if (!pending) return;
	if (convId !== undefined && pending.conversationId && pending.conversationId !== convId) return;
	host.pendingQuestion = null;
	host.emit({ type: "question_retracted", id: pending.id });
}

/** 快照读取待答问题前先清理过期门。 */
export function dshPendingQuestionForSnapshot(
	host: DshPendingQuestionHost,
): NonNullable<UiState["pendingQuestion"]> | null {
	dshExpirePendingQuestion(host);
	return host.pendingQuestion;
}

/** 回答门控所需的最小宿主面。 */
export interface DshAnswerQuestionHost extends DshPendingQuestionHost {
	activeId: string;
	convs: Map<string, DshConversation>;
	runtime: { answerQuestion(id: string, answers: QuestionAnswer[], cancelled?: boolean): Promise<unknown> };
	flushSnapshot(forceFull?: boolean): void;
	drainDelivery(conv: DshConversation | undefined | null): Promise<void>;
	rejectIfRoomReadOnly(action: string, convId?: string): boolean;
}

/** 回答待答问题：只读门禁拒绝时也要关闭本地待答门并排空队列，避免本地投递卡死。 */
export async function answerDshQuestion(
	host: DshAnswerQuestionHost,
	id: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
): Promise<void> {
	const convId = host.pendingQuestion?.conversationId ?? host.activeId;
	if (host.rejectIfRoomReadOnly("answer_question", convId)) {
		// 拒绝时也要关闭本地待答门并排空投递队列，避免本地消息队列被卡死
		if (host.pendingQuestion?.id === id) host.pendingQuestion = null;
		const blocked = convId ? host.convs.get(convId) : undefined;
		if (blocked) await host.drainDelivery(blocked);
		return;
	}
	if (host.pendingQuestion?.id === id) host.pendingQuestion = null;
	host.flushSnapshot();
	try {
		await host.runtime.answerQuestion(id, answers, cancelled);
	} catch (err) {
		host.emit({
			type: "notice",
			level: "error",
			text: `回答失败：${(err as Error).message}`,
			textEn: `Answer failed: ${(err as Error).message}`,
		});
	} finally {
		// 等候回话的门已关闭：排队消息在此自动重投。
		const target = convId ? host.convs.get(convId) : host.convs.get(host.activeId);
		if (target) await host.drainDelivery(target);
	}
}
