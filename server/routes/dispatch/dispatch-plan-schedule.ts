/** 目标 / 计划与定时任务域消息处理。 */
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { DispatchSession } from "../../engine-service.js";
import { SchedulerValidationError, type SchedulerStore } from "../../scheduler-tasks.js";

export function handlePlanAndGoalMessage(msg: ClientMessage, cs: DispatchSession): boolean {
	switch (msg.type) {
		case "set_goal":
			void cs.setGoal(msg.goal, {
				reviewModel: msg.reviewModel,
				maxRounds: msg.maxRounds,
				locked: msg.locked,
				execModel: msg.execModel,
				materials: msg.materials,
				materialBlobs: msg.materialBlobs,
			});
			return true;
		case "clear_goal":
			void cs.clearGoal();
			return true;
		case "start_goal_wizard":
			void cs.startGoalWizard(msg.text, {
				wizardModel: msg.wizardModel,
				maxRounds: msg.maxRounds,
				locked: msg.locked,
				materials: msg.materials,
				materialBlobs: msg.materialBlobs,
			});
			return true;
		case "set_goal_prefs":
			void cs.setGoalPrefs({
				reviewModel: msg.reviewModel,
				maxRounds: msg.maxRounds,
				locked: msg.locked,
				execModel: msg.execModel,
			});
			return true;
		case "plan_update":
			cs.updatePlan?.(msg.steps, msg.activeStepId, msg.conversationId);
			return true;
		case "plan_step_update":
			cs.updatePlanStep?.(msg.stepId, msg.patch, msg.conversationId);
			return true;
		case "plan_step_delete":
			cs.deletePlanStep?.(msg.stepId, msg.conversationId);
			return true;
		case "plan_step_add":
			cs.addPlanStep?.(msg.step, msg.afterStepId, msg.conversationId);
			return true;
		case "plan_clean_handoff":
			void cs.planCleanHandoff?.(msg.steps, msg.prompt);
			return true;
		case "set_plan_mode":
			void cs.setPlanMode?.(msg.enabled, msg.conversationId);
			return true;
		case "set_delegate_mode":
			void cs.setDelegateMode?.(msg.enabled, msg.conversationId);
			return true;
		default:
			return false;
	}
}

export function handleScheduleMessage(
	msg: ClientMessage,
	scheduler: SchedulerStore,
	send: (msg: ServerMessage) => void,
): boolean {
	switch (msg.type) {
		case "schedule_list":
			try {
				send({ type: "scheduler_tasks", tasks: scheduler.list() });
			} catch (err) {
				send({
					type: "notice",
					level: "error",
					text: `读取定时任务失败：${(err as Error).message}`,
					textEn: `Failed to list scheduled tasks: ${(err as Error).message}`,
				});
			}
			return true;
		case "schedule_save":
			// 落盘已异步（issue #966）：让出事件循环，失败仍按原协议回 notice。
			void scheduler.upsert(msg.task).catch((err: unknown) => {
				const isVal = err instanceof SchedulerValidationError;
				send({
					type: "notice",
					level: "error",
					text: `保存定时任务失败：${isVal ? err.messageZh : (err as Error).message}`,
					textEn: `Failed to save scheduled task: ${isVal ? err.messageEn : (err as Error).message}`,
				});
			});
			return true;
		case "schedule_delete":
		case "schedule_toggle":
			void (
				msg.type === "schedule_delete" ? scheduler.remove(msg.id) : scheduler.setEnabled(msg.id, msg.enabled === true)
			)
				.then((found) => {
					if (found) return;
					send({
						type: "notice",
						level: "warning",
						text: `定时任务不存在：${msg.id}`,
						textEn: `No such scheduled task: ${msg.id}`,
					});
				})
				.catch((err: unknown) => {
					send({
						type: "notice",
						level: "error",
						text: `更新定时任务失败：${(err as Error).message}`,
						textEn: `Failed to update scheduled task: ${(err as Error).message}`,
					});
				});
			return true;
		case "schedule_run":
			void scheduler
				.runNow(msg.id)
				.then((r) => {
					if (!r.ok)
						send({
							type: "notice",
							level: "warning",
							text: `定时任务手动触发失败：${r.error ?? "未知错误"}`,
							textEn: `Manual scheduled-task run failed: ${r.error ?? "unknown error"}`,
						});
				})
				.catch((err) => console.error("[scheduler] manual run failed:", err));
			return true;
		default:
			return false;
	}
}
