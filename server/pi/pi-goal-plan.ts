/**
 * Pi 引擎 Layer 3（goal-plan 域）：计划管理、计划模式切换与模式落盘提示模块。
 * 职责：承载 appendPlanEvent、writePlan、updatePlan/Step/delete/add、syncSolUpdatePlan、
 * planCleanHandoff、setPlanMode、reloadPromptForPlanMode、notifyModePersistFailure/Transient。
 * 严禁反向导入 server/agent-service.ts。
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { PlanState, PlanStep, ServerMessage } from "../protocol.js";
import { normalizeSolPlanToPlanSteps } from "../plan-update-tool.js";
import { appendModeEntry, MODE_ENTRY_TYPES } from "../permission-preset.js";
import { planModeNoticeText } from "../plan-mode.js";
import { cachedPiSessionCoreDeps, extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";

/** 计划与模式管理域依赖接口 */
export interface PiGoalPlanDeps extends PiSessionCore {
	getActiveConv: () => Conversation | undefined;
	newChat: () => Promise<boolean>;
	setGoal: (goal: string, opts?: { targetConvId?: string; autoStart?: boolean }) => Promise<void>;
	prompt: (text: string) => Promise<void>;
	applyToolGating: (session: AgentSession, preset?: string) => void;
}

export function appendPiPlanEvent(
	deps: PiGoalPlanDeps,
	conv: Conversation | undefined,
	plan: PlanState,
): string | undefined {
	try {
		const sm = conv?.session?.sessionManager as
			{ appendCustomEntry?: (type: string, data: unknown) => string } | undefined;
		const id = sm?.appendCustomEntry?.("plan/update", { plan });
		return typeof id === "string" ? id : undefined;
	} catch (error) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `计划写入会话转录失败，本次只在内存中生效：${String(error)}`,
			textEn: `Failed to persist the plan to the session transcript; it only lives in memory: ${String(error)}`,
		});
		return undefined;
	}
}

/** 计划唯一写者：事件 → 公告。面板动作与工具链全部走这里，禁再各自 append。 */
export function writePiPlan(
	deps: PiGoalPlanDeps,
	conv: Conversation | undefined,
	plan: PlanState | null,
	conversationId?: string,
): void {
	const convId = conversationId ?? conv?.id ?? deps.getActiveId();
	if (plan) {
		const eventId = appendPiPlanEvent(deps, conv, plan);
		if (eventId) deps.planManager.markSourceEntry(convId, eventId);
	}
	deps.emit({
		type: "plan_updated",
		conversationId: convId,
		plan,
	});
	deps.flushSnapshot();
}

export function runPiUpdatePlan(
	deps: PiGoalPlanDeps,
	steps: PlanStep[],
	activeStepId?: string | null,
	conversationId?: string,
): void {
	const convId = conversationId ?? deps.getActiveId();
	const conv = deps.convs.get(convId);
	const plan = deps.planManager.setPlan(convId, steps, activeStepId, conv?.session?.sessionId);
	writePiPlan(deps, conv, plan, convId);
}

export function runPiUpdatePlanStep(
	deps: PiGoalPlanDeps,
	stepId: string,
	patch: Partial<PlanStep>,
	conversationId?: string,
): void {
	const convId = conversationId ?? deps.getActiveId();
	const plan = deps.planManager.updateStep(convId, stepId, patch);
	writePiPlan(deps, deps.convs.get(convId), plan, convId);
}

export function runPiDeletePlanStep(deps: PiGoalPlanDeps, stepId: string, conversationId?: string): void {
	const convId = conversationId ?? deps.getActiveId();
	const plan = deps.planManager.deleteStep(convId, stepId);
	writePiPlan(deps, deps.convs.get(convId), plan, convId);
}

export function runPiAddPlanStep(
	deps: PiGoalPlanDeps,
	step: PlanStep,
	afterStepId?: string,
	conversationId?: string,
): void {
	const convId = conversationId ?? deps.getActiveId();
	const plan = deps.planManager.addStep(convId, step, afterStepId);
	writePiPlan(deps, deps.convs.get(convId), plan, convId);
}

export function runPiSyncSolUpdatePlan(deps: PiGoalPlanDeps, conv: Conversation, params: unknown): void {
	if (!params || typeof params !== "object") return;
	const p = params as { steps?: unknown[] };
	if (!Array.isArray(p.steps) || p.steps.length === 0) return;
	const normalized = normalizeSolPlanToPlanSteps(p.steps);
	if (normalized.steps.length === 0) return;
	const sessionId = conv.session.sessionId;
	const plan = deps.planManager.setPlan(conv.id, normalized.steps, normalized.activeStepId ?? null, sessionId);
	writePiPlan(deps, conv, plan);
}

export async function runPiPlanCleanHandoff(
	deps: PiGoalPlanDeps,
	steps: PlanStep[],
	promptText: string,
): Promise<void> {
	const sourceConv = deps.getActiveConv();
	if (sourceConv?.planMode) {
		await runPiSetPlanMode(deps, false, sourceConv.id);
	}
	const sourceGoal = sourceConv?.goal?.goal;

	await deps.newChat();
	const targetConv = deps.getActiveConv();
	if (!targetConv || targetConv === sourceConv) return;
	const plan = deps.planManager.setPlan(targetConv.id, steps, undefined, targetConv?.session?.sessionId);
	writePiPlan(deps, targetConv, plan);
	if (sourceGoal) {
		try {
			await deps.setGoal(sourceGoal, { targetConvId: targetConv.id, autoStart: false });
		} catch {}
	}
	deps.flushSnapshot();
	await deps.prompt(promptText);
}

export function notifyPiModePersistFailure(
	emit: (msg: ServerMessage) => void,
	kind: "plan" | "delegate" | "permission",
): void {
	const names = {
		plan: { zh: "计划模式", en: "plan mode" },
		delegate: { zh: "审查者模式", en: "reviewer mode" },
		permission: { zh: "权限预设", en: "permission preset" },
	} as const;
	emit({
		type: "notice",
		level: "warning",
		text: `${names[kind].zh}没能写入对话记录（切换未生效）：重启或重载后会回到旧值。可重试一次。`,
		textEn: `${names[kind].en} could not be written to the conversation transcript, so the switch did not take effect. Retry, or it will fall back to the old value after a restart.`,
	});
}

export function notifyPiModeTransient(
	emit: (msg: ServerMessage) => void,
	kind: "plan" | "delegate" | "permission",
): void {
	const names = {
		plan: { zh: "计划模式", en: "Plan mode" },
		delegate: { zh: "审查者模式", en: "Reviewer mode" },
		permission: { zh: "权限预设", en: "Permission preset" },
	} as const;
	emit({
		type: "notice",
		level: "info",
		text: `${names[kind].zh}已在本次运行生效；该对话未落盘（临时/内联会话），所以不保存。`,
		textEn: `${names[kind].en} applies to this run only; this conversation is not persisted (temporary/inline session), so the setting is not saved.`,
	});
}

export async function runPiReloadPromptForPlanMode(deps: PiGoalPlanDeps, conv: Conversation): Promise<void> {
	try {
		await conv.session.reload?.();
		deps.applyToolGating(conv.session);
	} catch {}
}

export async function runPiSetPlanMode(deps: PiGoalPlanDeps, enabled: boolean, conversationId?: string): Promise<void> {
	const target = conversationId ? deps.convs.get(conversationId) : deps.getActiveConv();
	if (!target) return;
	const unchanged = target.planMode === enabled;
	// 提交顺序（#968）：条目先落盘（同值也试），失败就保持旧值——绝不先改内存再吞掉写错误。
	const persisted = appendModeEntry(target.session.sessionManager, MODE_ENTRY_TYPES.plan, { enabled });
	if (persisted === "failed") {
		notifyPiModePersistFailure(deps.emit, "plan");
		deps.flushSnapshot();
		return;
	}
	if (unchanged) {
		if (persisted === "transient") notifyPiModeTransient(deps.emit, "plan");
		deps.flushSnapshot();
		return;
	}
	target.planMode = enabled;
	deps.applyToolGating(target.session);
	const notice = planModeNoticeText(enabled);
	deps.emit({ type: "notice", level: "info", text: notice.text, textEn: notice.textEn });
	if (persisted === "transient") notifyPiModeTransient(deps.emit, "plan");
	deps.flushSnapshot();
	void runPiReloadPromptForPlanMode(deps, target);
}

const goalPlanCache = new WeakMap<object, PiGoalPlanDeps>();

/** 构造计划与模式管理域协作者依赖（宿主属性由 PiSessionCore getter 实时透传） */
export function createPiGoalPlanDeps(core: PiSessionCore, host: any): PiGoalPlanDeps {
	return cachedPiSessionCoreDeps(goalPlanCache, host, () => {
		const specific: Partial<PiGoalPlanDeps> = {
			getActiveConv: () => host.conv,
			newChat: () => host.newChat(),
			setGoal: (goal, opts) => host.goalSvc.setGoal(goal, opts),
			prompt: (text) => host.prompt(text),
			applyToolGating: (session, preset) => host.applyToolGating(session, preset),
		};
		return extendPiSessionCore<PiGoalPlanDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
