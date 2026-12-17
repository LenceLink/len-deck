import { pick, type ServerLang } from "../i18n.js";
import type { GoalStatus, PromptAttachment, ServerMessage, UiMessage } from "../protocol.js";

/** 目标切片仅依赖会话结构中的这些字段，避免反向引用巨型引擎文件 */
export interface DshGoalConversation {
	id: string;
	sessionId: string;
	dsGoal: {
		id: string;
		revision: number;
		phase: string;
		objective: string;
		maxGoalRounds: number;
		roundsStarted: number;
		blockedReason?: string;
	} | null;
	goal: GoalStatus;
	turnWaiter?: {
		resolve: () => void;
		reject: (err: Error) => void;
	};
	messages: UiMessage[];
}

export interface DshGoalChangeData {
	operation?: string;
	goal?: {
		id?: string;
		revision?: number;
		objective?: string;
		phase?: string;
		maxGoalRounds?: number;
		blockedReason?: string;
	};
	roundsStarted?: number;
	cleared?: { id?: string; revision?: number };
}

export interface DshGoalOptions {
	reviewModel?: string;
	maxRounds?: number;
	locked?: boolean;
	execModel?: string;
}

export interface DshGoalWizardOptions {
	wizardModel?: string;
	maxRounds?: number;
	locked?: boolean;
}

/** 目标模式切片所需的最小宿主面（由 DshClientSession 传入 this） */
export interface DshGoalHost {
	readonly clientId: string;
	activeId: string;
	conv: DshGoalConversation;
	settings: { goalModeEnabled: boolean };
	goalPrefs: { reviewModel: string | null; maxRounds: number; locked: boolean };
	stateStore: {
		saveGoalPrefs(
			clientId: string,
			prefs: { reviewModel: string | null; maxRounds: number; locked: boolean; execModel?: string | null },
		): void;
	};
	runtime: {
		goalSet(sessionId: string, objective: string, maxGoalRounds?: number): Promise<unknown>;
		goalClear(sessionId: string): Promise<unknown>;
	};
	emit(msg: ServerMessage): void;
	flushSnapshot(forceFull?: boolean): void;
	quiesceBlocked(): boolean;
	promptConv(
		conv: DshGoalConversation,
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		sysPrefix?: string,
		existingOptimisticId?: string,
		clientTurnId?: string,
	): Promise<void>;
	getLang(): ServerLang;
	emitGoalStatus(): void;
	applyGoalChange(conv: DshGoalConversation, data: DshGoalChangeData): void;
	setGoal(goal: string, opts?: DshGoalOptions): Promise<void>;
	clearGoal(): Promise<void>;
	startGoalWizard(text: string, opts?: DshGoalWizardOptions): Promise<void>;
	setGoalPrefs(opts?: DshGoalOptions): Promise<void>;
}

/** 向客户端推送当前活动会话的目标状态 */
export function emitGoalStatusHost(host: DshGoalHost): void {
	host.emit({ type: "goal_status", status: { ...host.conv.goal } });
}

/** 应用运行时回报的目标生命周期变更并更新 UI 状态 */
export function applyGoalChangeHost(host: DshGoalHost, conv: DshGoalConversation, data: DshGoalChangeData): void {
	const g = conv.goal;
	if (data.operation === "clear" || (!data.goal && data.cleared)) {
		conv.dsGoal = null;
		g.goal = null;
		g.conversationId = null;
		g.reviewing = false;
		g.verdict = "pending";
		g.feedback = undefined;
		g.status = "";
		g.statusEn = "";
	} else if (data.goal?.objective) {
		conv.dsGoal = {
			id: data.goal.id ?? "",
			revision: data.goal.revision ?? 0,
			phase: data.goal.phase ?? "active",
			objective: data.goal.objective,
			maxGoalRounds: data.goal.maxGoalRounds ?? 0,
			roundsStarted: data.roundsStarted ?? 0,
			...(data.goal.blockedReason ? { blockedReason: data.goal.blockedReason } : {}),
		};
		g.goal = data.goal.objective;
		g.conversationId = conv.id;
		g.round = data.roundsStarted ?? 0;
		if (data.goal.maxGoalRounds) g.maxRounds = data.goal.maxGoalRounds;
		const phase = data.goal.phase ?? "active";
		if (phase === "active") {
			g.reviewing = true;
			g.verdict = "pending";
			g.feedback = undefined;
			const rounds = g.round ?? 0;
			const max = data.goal.maxGoalRounds ?? g.maxRounds ?? 0;
			g.status =
				max > 0 && rounds >= max
					? `已达轮数上限（${rounds}/${max}），目标未完成`
					: `目标进行中（第 ${rounds + 1} 轮）…`;
			g.statusEn =
				max > 0 && rounds >= max
					? `Round cap reached (${rounds}/${max}), goal incomplete`
					: `Goal in progress (round ${rounds + 1})…`;
		} else if (phase === "complete") {
			g.reviewing = false;
			g.verdict = "pass";
			g.status = "✅ 目标已达成";
			g.statusEn = "✅ Goal achieved";
		} else if (phase === "blocked") {
			g.reviewing = false;
			g.verdict = "fail";
			g.feedback =
				data.goal.blockedReason ??
				pick(host.getLang(), "（模型报告受阻）", "(Model reported blocked)", "dsh.goal.blocked");
			g.status = "目标受阻";
			g.statusEn = "Goal blocked";
		} else if (phase === "paused") {
			g.reviewing = false;
			g.verdict = "pending";
			g.status = "目标已暂停";
			g.statusEn = "Goal paused";
		} else {
			g.reviewing = false;
		}
	}
	if (conv.id === host.activeId) {
		host.emitGoalStatus();
		host.flushSnapshot();
	}
}

/** 设置当前会话目标并同步到运行时 */
export async function setGoalHost(host: DshGoalHost, goal: string, opts?: DshGoalOptions): Promise<void> {
	if (goal.trim() === "") {
		await host.clearGoal();
		return;
	}
	if (host.quiesceBlocked()) return;
	if (host.settings.goalModeEnabled === false) {
		host.emit({
			type: "notice",
			level: "warning",
			text: "目标模式已关闭：请先在设置「目标审查」中启用目标模式。",
			textEn: "Goal mode is off: enable it under Settings → Goal review first.",
		});
		return;
	}
	const conv = host.conv;
	const text = goal.trim();
	const g = conv.goal;
	g.goal = text;
	g.conversationId = conv.id;
	g.reviewModel = opts?.reviewModel ?? g.reviewModel;
	g.maxRounds = opts?.maxRounds ?? g.maxRounds;
	g.locked = opts?.locked ?? g.locked;
	const effectiveMax = g.locked ? g.maxRounds : 1;
	g.round = 0;
	g.reviewing = true;
	g.verdict = "pending";
	g.feedback = undefined;
	g.status = "目标已设，等待生成…";
	g.statusEn = "Goal set, waiting to generate…";
	host.goalPrefs = { reviewModel: g.reviewModel, maxRounds: g.maxRounds, locked: g.locked };
	host.stateStore.saveGoalPrefs(host.clientId, {
		reviewModel: g.reviewModel,
		maxRounds: g.maxRounds,
		locked: g.locked,
	});
	host.emitGoalStatus();
	host.emit({
		type: "notice",
		level: "info",
		text: `🎯 已设目标：${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`,
		textEn: `🎯 Goal set: ${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`,
	});
	try {
		const res = (await host.runtime.goalSet(conv.sessionId, text, effectiveMax > 0 ? effectiveMax : undefined)) as {
			goal?: { maxGoalRounds?: number } | null;
		};
		if (res?.goal?.maxGoalRounds) g.maxRounds = res.goal.maxGoalRounds;
	} catch (err) {
		g.reviewing = false;
		g.status = `目标设置失败：${(err as Error).message}`;
		g.statusEn = `Goal setup failed: ${(err as Error).message}`;
		host.emit({
			type: "notice",
			level: "error",
			text: `目标设置失败：${(err as Error).message}`,
			textEn: `Goal setup failed: ${(err as Error).message}`,
		});
	}
	host.emitGoalStatus();
	host.flushSnapshot();
}

/** 清除当前会话目标并取消挂起调研 */
export async function clearGoalHost(host: DshGoalHost): Promise<void> {
	const conv = host.conv;
	if (conv.turnWaiter) {
		const w = conv.turnWaiter;
		conv.turnWaiter = undefined;
		w.reject(new Error(pick(host.getLang(), "调研已取消", "Survey cancelled", "dsh.survey.cancelled")));
	}
	if (conv.dsGoal) {
		try {
			await host.runtime.goalClear(conv.sessionId);
		} catch {}
	}
	conv.dsGoal = null;
	const g = conv.goal;
	g.goal = null;
	g.conversationId = null;
	g.reviewing = false;
	g.verdict = "pending";
	g.feedback = undefined;
	g.status = "";
	g.statusEn = "";
	host.emitGoalStatus();
	host.flushSnapshot();
}

/** 启动目标澄清向导：先调研，再从模型输出提取 GOAL 行并设定目标 */
export async function startGoalWizardHost(host: DshGoalHost, text: string, opts?: DshGoalWizardOptions): Promise<void> {
	if (host.quiesceBlocked()) return;
	if (host.settings.goalModeEnabled === false) {
		host.emit({
			type: "notice",
			level: "warning",
			text: "目标模式已关闭：请先在设置「目标审查」中启用目标模式。",
			textEn: "Goal mode is off: enable it under Settings → Goal review first.",
		});
		return;
	}
	const conv = host.conv;
	const draft = (text ?? "").trim();
	if (!draft) return;
	const g = conv.goal;
	if (g.goal || g.reviewing || g.wizard.active) {
		host.emit({
			type: "notice",
			level: "warning",
			text: "已有目标或调研进行中，请先完成或清除",
			textEn: "A goal or survey is already active — finish or clear it first",
		});
		return;
	}
	g.wizard.active = true;
	g.wizard.draft = draft;
	g.wizard.model = opts?.wizardModel ?? null;
	g.wizard.step = 0;
	g.wizard.maxSteps = 6;
	g.wizard.status = "调研中…";
	g.wizard.statusEn = "Scoping…";
	g.status = "目标调研中…";
	g.statusEn = "Scoping the goal…";
	host.emitGoalStatus();
	host.emit({
		type: "notice",
		level: "info",
		text: `🔍 正在围绕需求展开调研：${draft.slice(0, 60)}${draft.length > 60 ? "…" : ""}`,
		textEn: `🔍 Surveying the requirement: ${draft.slice(0, 60)}${draft.length > 60 ? "…" : ""}`,
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let myWaiter: typeof conv.turnWaiter;
	try {
		const waiter = new Promise<void>((resolve, reject) => {
			timer = setTimeout(
				() =>
					reject(
						new Error(
							pick(host.getLang(), "调研超时（10 分钟）", "Survey timed out (10 minutes)", "dsh.survey.timeout"),
						),
					),
				10 * 60_000,
			);
			timer.unref?.();
			myWaiter = {
				resolve: () => {
					if (timer) clearTimeout(timer);
					resolve();
				},
				reject: (err) => {
					if (timer) clearTimeout(timer);
					reject(err);
				},
			};
			conv.turnWaiter = myWaiter;
		});
		// 防止 promptConv 先抛错导致 waiter 超时后出现未处理的 Promise rejection
		waiter.catch(() => {});
		await host.promptConv(conv, wizardPrompt(draft));
		await waiter;
	} catch (err) {
		host.emit({
			type: "notice",
			level: "warning",
			text: `目标调研中断：${(err as Error).message}`,
			textEn: `Goal survey interrupted: ${(err as Error).message}`,
		});
	} finally {
		if (timer) clearTimeout(timer);
		if (conv.turnWaiter === myWaiter) conv.turnWaiter = undefined;
	}
	g.wizard.active = false;
	g.wizard.step = 0;
	g.wizard.status = "";
	g.wizard.statusEn = "";
	const finalText = lastAssistantText(conv);
	const goalMatch = finalText.match(/GOAL\s*[:：]\s*([\s\S]*)/i);
	let refined = goalMatch ? goalMatch[1]!.trim() : "";
	if (!refined) {
		refined =
			finalText
				.split("\n")
				.filter((l) => l.trim())
				.pop()
				?.trim() ?? "";
		if (refined.length > 300) refined = refined.slice(0, 300);
	}
	if (!refined && g.goal) {
		host.emitGoalStatus();
		host.emit({
			type: "notice",
			level: "info",
			text: "🎯 调研完成，目标已由模型创建",
			textEn: "🎯 Survey done; the model created the goal",
		});
		return;
	}
	host.emitGoalStatus();
	if (refined) {
		await host.setGoal(refined, {
			reviewModel: opts?.wizardModel,
			maxRounds: opts?.maxRounds,
			locked: opts?.locked,
		});
		host.emit({
			type: "notice",
			level: "info",
			text: `🎯 调研完成，目标已设为：${refined.slice(0, 80)}${refined.length > 80 ? "…" : ""}`,
			textEn: `🎯 Survey done, goal set: ${refined.slice(0, 80)}${refined.length > 80 ? "…" : ""}`,
		});
	} else {
		host.emit({
			type: "notice",
			level: "warning",
			text: "调研未产出有效目标，请重试",
			textEn: "The survey produced no usable goal — retry",
		});
	}
}

function wizardPrompt(draft: string): string {
	return [
		`You are a goal-clarification wizard. The user stated a raw requirement. Your job is to turn it into ONE precise, actionable goal that a coding agent can fully satisfy.`,
		``,
		`# User's raw requirement`,
		draft,
		``,
		`Use the ask_user_question tool to ask the user focused questions to pin down the essential, ambiguous details. Ask ONE question at a time, strictly 1 to 3 questions total: what exactly to build/do, scope boundaries (what NOT to do), acceptance criteria / done-definition, and any constraints (style, performance, environment). Prefer 2 to 4 mutually exclusive options with the recommended choice placed FIRST, and explain the tradeoff in description.`,
		`Once you have enough to write an unambiguous, reviewable goal, STOP asking and reply with EXACTLY this format and nothing else (no preamble, no bullets):`,
		`GOAL: <one concrete, verifiable sentence describing the deliverable and its acceptance criteria>`,
		`Do NOT call create_goal or update_goal — just output the GOAL: line. If the user cancels or stops answering, still produce a sensible best-effort GOAL from what you already know.`,
	].join("\n");
}

function lastAssistantText(conv: DshGoalConversation): string {
	for (let i = conv.messages.length - 1; i >= 0; i--) {
		const m = conv.messages[i]!;
		if (m.role === "assistant") {
			return m.content.map((c) => ("text" in c ? c.text : "")).join("");
		}
	}
	return "";
}

/** 更新并持久化目标偏好设置 */
export async function setGoalPrefsHost(host: DshGoalHost, opts?: DshGoalOptions): Promise<void> {
	const g = host.conv.goal;
	if (opts?.reviewModel !== undefined) g.reviewModel = opts.reviewModel;
	if (opts?.maxRounds !== undefined) g.maxRounds = opts.maxRounds;
	if (opts?.locked !== undefined) g.locked = opts.locked;
	host.goalPrefs = { reviewModel: g.reviewModel, maxRounds: g.maxRounds, locked: g.locked };
	host.stateStore.saveGoalPrefs(host.clientId, {
		reviewModel: g.reviewModel,
		maxRounds: g.maxRounds,
		locked: g.locked,
	});
	host.emitGoalStatus();
}
