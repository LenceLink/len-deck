/** 目标 / 计划与定时任务域消息处理。 */
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { DispatchSession } from "../../engine-service.js";
import { SchedulerValidationError, type SchedulerStore } from "../../scheduler-tasks.js";
import { invokePortCapability } from "../../domains/session-capability.js";

const GOAL_MODE_DESC = {
	code: "goal_mode",
	labelZh: "目标模式",
	labelEn: "goal mode",
} as const;

const PLAN_MODE_DESC = {
	capability: "planMode",
	code: "plan_mode",
	labelZh: "计划模式",
	labelEn: "plan mode",
} as const;

const DELEGATE_MODE_DESC = {
	capability: "delegateMode",
	code: "delegate_mode",
	labelZh: "委派模式",
	labelEn: "delegate mode",
} as const;

export function handlePlanAndGoalMessage(
	msg: ClientMessage,
	cs: DispatchSession,
	send?: (msg: ServerMessage) => void,
): boolean {
	const goals = cs.goals;
	switch (msg.type) {
		case "set_goal": {
			const res = invokePortCapability(goals, "setGoal", GOAL_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.goal, {
					reviewModel: msg.reviewModel,
					maxRounds: msg.maxRounds,
					locked: msg.locked,
					execModel: msg.execModel,
					materials: msg.materials,
					materialBlobs: msg.materialBlobs,
				}),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "clear_goal": {
			const res = invokePortCapability(goals, "clearGoal", GOAL_MODE_DESC, send, (fn) => fn.call(goals));
			if (res.supported) void res.result;
			return true;
		}
		case "start_goal_wizard": {
			const res = invokePortCapability(goals, "startGoalWizard", GOAL_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.text, {
					wizardModel: msg.wizardModel,
					maxRounds: msg.maxRounds,
					locked: msg.locked,
					materials: msg.materials,
					materialBlobs: msg.materialBlobs,
				}),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "set_goal_prefs": {
			const res = invokePortCapability(goals, "setGoalPrefs", GOAL_MODE_DESC, send, (fn) =>
				fn.call(goals, {
					reviewModel: msg.reviewModel,
					maxRounds: msg.maxRounds,
					locked: msg.locked,
					execModel: msg.execModel,
				}),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "plan_update":
			invokePortCapability(goals, "updatePlan", PLAN_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.steps, msg.activeStepId, msg.conversationId),
			);
			return true;
		case "plan_step_update":
			invokePortCapability(goals, "updatePlanStep", PLAN_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.stepId, msg.patch, msg.conversationId),
			);
			return true;
		case "plan_step_delete":
			invokePortCapability(goals, "deletePlanStep", PLAN_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.stepId, msg.conversationId),
			);
			return true;
		case "plan_step_add":
			invokePortCapability(goals, "addPlanStep", PLAN_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.step, msg.afterStepId, msg.conversationId),
			);
			return true;
		case "plan_clean_handoff": {
			const res = invokePortCapability(goals, "planCleanHandoff", PLAN_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.steps, msg.prompt),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "set_plan_mode": {
			const res = invokePortCapability(goals, "setPlanMode", PLAN_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.enabled, msg.conversationId),
			);
			if (res.supported) void res.result;
			return true;
		}
		case "set_delegate_mode": {
			const res = invokePortCapability(goals, "setDelegateMode", DELEGATE_MODE_DESC, send, (fn) =>
				fn.call(goals, msg.enabled, msg.conversationId),
			);
			if (res.supported) void res.result;
			return true;
		}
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
