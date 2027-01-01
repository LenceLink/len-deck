/**
 * Universal 会话交互协作者（从 universal-session.ts 拆出）。
 *
 * 负责权限模式切换、工具审批与交互式问卷（待决表仍归属 UniversalSession）；
 * 审批统一复用 ApprovalCoordinator，权限模式统一复用 permission-mode-state 纯函数。
 */
import type { SettingsPluginPort } from "../contracts/session-slices.js";
import type { ClientStateStore } from "../client-state.js";
import type { ApprovalCoordinator } from "../domains/approval-coordinator.js";
import { createLogger } from "../logger.js";
import type {
	QuestionAnswer,
	ServerMessage,
	UiPendingQuestion,
	UiQueuedQuestion,
	UiQuestion,
	UiToolApproval,
} from "../protocol.js";
import type { BaseAgentDriver } from "./driver-base.js";
import {
	applyUserPermissionMode,
	ENGINE_PLAN_MODE,
	toggleEnginePlanMode,
	type PermissionModeStateContext,
} from "./permission-mode-state.js";
import type { QuestionResponder } from "./universal-prompt-types.js";
import type { UniversalConversation } from "./universal-types.js";

const sessionLog = createLogger("universal-interaction");

/** 挂起问卷条目结构（与 UniversalSession.pendingQuestions 值一致） */
export interface PendingQuestionEntry {
	requestId: string;
	driver?: QuestionResponder;
	pending: UiPendingQuestion;
	createdAt: number;
	cwd: string;
}

/** 交互协作者所需的最小宿主视图（全部成员均为 UniversalSession 实时读写） */
export interface UniversalInteractionHost {
	readonly engine: string;
	readonly clientId: string;
	readonly driver: BaseAgentDriver;
	readonly stateStore?: ClientStateStore;
	readonly activeConv: UniversalConversation;
	readonly activeConvId: string;
	readonly turnConvId: string | null;
	readonly cwd: string;
	readonly bgTurns: Map<string, { cwd: string }>;
	readonly planModePrevByConv: Map<string, string>;
	readonly approvalConvIds: Map<string, string>;
	readonly approvalCoordinator: ApprovalCoordinator<BaseAgentDriver | undefined>;
	readonly pendingQuestions: Map<string, PendingQuestionEntry>;
	readonly resolvePeerToolApproval?: (
		convId: string,
		id: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	) => boolean;
	readonly resolvePeerQuestion?: (
		convId: string,
		id: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	) => boolean;
	readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	readonly store: { queueWrite(cwd: string, conv: UniversalConversation): void };
	sinkCount(): number;
	send(msg: ServerMessage): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	readonly settings: Pick<SettingsPluginPort, "pushClaudePermission">;
	isConvStreaming(convId: string): boolean;
	emitConvEvent(cwd: string, convId: string, msg: ServerMessage, opts?: { local?: boolean }): void;
	convCwdFor(convId: string): string;
	pushSessionsForCwd(cwd: string): Promise<void>;
}

/** 构造权限模式上下文（仅读取宿主实时字段） */
export function permModeCtx(
	host: UniversalInteractionHost,
	driver: BaseAgentDriver = host.driver,
): PermissionModeStateContext {
	return { engine: host.engine, clientId: host.clientId, driver, stateStore: host.stateStore };
}

/** 当前驱动是否处于引擎官方 plan 模式 */
export function enginePlanMode(host: UniversalInteractionHost): boolean {
	return host.driver.currentPermissionMode?.() === ENGINE_PLAN_MODE;
}

/**
 * `/plan` → 引擎官方 plan 模式（ACP `session/set_mode`），而不是 pi-web-ui 应用层的只读工具闸门。
 * 应用层闸门只在 pi 引擎存在；在这里必须落到引擎侧，否则 `/plan` 会静默空转（用户以为切了）。
 */
export async function setEnginePlanMode(host: UniversalInteractionHost, enabled: boolean): Promise<void> {
	const conv = host.activeConv;
	const res = toggleEnginePlanMode(
		permModeCtx(host),
		enabled,
		conv,
		Boolean(conv && host.isConvStreaming(conv.id)),
		host.planModePrevByConv,
	);
	if (res.reason === "unsupported") {
		return host.emitNotice(
			"warning",
			`${host.driver.name} 引擎没有计划模式（权限模式清单里没有 plan），/plan 未生效`,
			`${host.driver.name} has no plan mode (no "plan" permission mode); /plan had no effect`,
		);
	}
	if (res.reason === "already-on") return host.emitNotice("info", "当前已在计划模式", "Already in plan mode");
	if (res.reason === "already-off") return host.emitNotice("info", "当前不在计划模式", "Not in plan mode");
	if (!res.ok || !res.mode)
		return host.emitNotice(
			"warning",
			"计划模式切换失败，权限模式未改",
			"Plan mode toggle failed; permission mode unchanged",
		);
	if (res.persistConv && conv) host.store.queueWrite(host.cwd, conv);
	host.settings.pushClaudePermission?.();
	if (res.mode === ENGINE_PLAN_MODE) {
		host.emitNotice(
			"info",
			"📋 已进入计划模式：由引擎按只读规划执行，实施前需你放行",
			"📋 Plan mode on: the engine plans read-only until you approve",
		);
		return;
	}
	host.emitNotice(
		"info",
		`已退出计划模式，权限模式恢复为「${res.mode}」`,
		`Plan mode off; permission mode restored to "${res.mode}"`,
	);
}

/** UI setting: engine permission mode (blank new chat updates per-engine default; history conv only updates itself). */
export async function setClaudePermissionMode(host: UniversalInteractionHost, mode: string): Promise<void> {
	if (!host.driver.permissionModeOptions?.()?.length) return;
	const conv = host.activeConv;
	const res = applyUserPermissionMode(permModeCtx(host), mode, conv, Boolean(conv && host.isConvStreaming(conv.id)));
	if (!res.ok)
		return host.emitNotice(
			"warning",
			`未知权限模式「${mode}」，默认未改`,
			`Unknown permission mode "${mode}"; setting unchanged`,
		);
	if (res.persistConv && conv) host.store.queueWrite(host.cwd, conv);
	host.settings.pushClaudePermission?.();
}

/** 推送当前驱动的权限模式清单与当前值 */
export function pushClaudePermission(host: UniversalInteractionHost): void {
	const options = host.driver.permissionModeOptions?.();
	if (!options || options.length === 0) return;
	host.send({ type: "claude_permission", modes: options, current: host.driver.currentPermissionMode?.() ?? "" });
}

/**
 * Ask the UI to approve one engine tool call. Shared by the session driver and its
 * subagents: subagent prompts are surfaced in the parent conversation so a human can
 * answer them, and they keep the same safety rails (deny when nobody is attached,
 * watchdog for unattended clients).
 */
export function requestApproval(
	host: UniversalInteractionHost,
	requestId: string,
	toolName: string,
	params: Record<string, unknown>,
	driver: BaseAgentDriver,
	opts?: {
		idPrefix?: string;
		reason?: string;
		reasonEn?: string;
		conversationTitle?: string;
		suggestions?: unknown[];
		conversationId?: string;
		disableEdit?: boolean;
	},
): void {
	const id = `${opts?.idPrefix ?? ""}${requestId}`;
	const convId = opts?.conversationId ?? host.turnConvId ?? host.activeConvId;
	const approval: UiToolApproval = {
		id,
		toolCallId: `tc-${requestId}`,
		toolName,
		params,
		reason: opts?.reason ?? "",
		reasonEn: opts?.reasonEn ?? "",
		scopeless: true,
		...(opts?.disableEdit ? { disableEdit: true } : {}),
		...(convId ? { conversationId: convId } : {}),
		...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
		...(opts?.suggestions ? { suggestions: opts.suggestions } : {}),
	} as UiToolApproval;
	host.approvalConvIds.set(id, convId);
	const enqueued = host.approvalCoordinator.enqueue({
		id,
		requestId,
		toolName,
		approval,
		meta: driver,
		onRespond: (decision, editedParams, reason) => {
			void (driver ?? host.driver).respondApproval(requestId, decision, editedParams, reason);
		},
	});
	if (!enqueued) host.approvalConvIds.delete(id);
}

/** 处理前端审批应答：本地未命中时按当前会话跨端转发给持有该审批的同引擎会话 */
export function resolveToolApproval(
	host: UniversalInteractionHost,
	id: string,
	decision: "approve" | "edit" | "deny",
	editedParams?: Record<string, unknown>,
	reason?: string,
	_scope?: unknown,
): boolean {
	if (resolveToolApprovalLocal(host, id, decision, editedParams, reason)) return true;
	return host.resolvePeerToolApproval?.(host.activeConvId, id, decision, editedParams, reason) ?? false;
}

/** 仅处理本会话挂起的审批（供本地入口与跨端转发复用；跨端时强制校验审批归属 expectedConvId） */
export function resolveToolApprovalLocal(
	host: UniversalInteractionHost,
	id: string,
	decision: "approve" | "edit" | "deny",
	editedParams?: Record<string, unknown>,
	reason?: string,
	expectedConvId?: string,
): boolean {
	const recordedConvId = host.approvalConvIds.get(id);
	if (expectedConvId && recordedConvId !== expectedConvId) return false;
	const ok = host.approvalCoordinator.resolve(id, decision, editedParams, reason);
	if (!ok) return false;
	// coordinator.send 钩子已广播 tool_approval_resolved 并调用 notifyPeerViewers，此处仅兜底清理映射
	host.approvalConvIds.delete(id);
	return true;
}

/** Deny every outstanding approval (turn aborted/ended) so the engine never hangs. */
export function denyPendingApprovals(host: UniversalInteractionHost, reason: string, convId?: string): void {
	host.approvalCoordinator.denyAll(reason, convId);
}

/** 当前会话挂起的首个审批（快照恢复用：前端 approvals 会在每次 snapshot 时被覆盖） */
export function getPendingApprovalForConv(host: UniversalInteractionHost, convId: string): UiToolApproval | null {
	return host.approvalCoordinator.getFirstForConv(convId);
}

/** 当前会话所有挂起审批（多端同步与断线重连恢复） */
export function getPendingApprovalsForConv(host: UniversalInteractionHost, convId: string): UiToolApproval[] {
	return host.approvalCoordinator.getAllForConv(convId);
}

/** 获取指定会话当前挂起的首个交互式问卷（用于快照恢复与多端同步） */
export function getPendingQuestionForConv(host: UniversalInteractionHost, convId: string): UiPendingQuestion | null {
	for (const entry of host.pendingQuestions.values()) {
		if (!entry.pending.conversationId || entry.pending.conversationId === convId) {
			return entry.pending;
		}
	}
	return null;
}

/** 汇总本连接所有挂起问卷并推送 question_queue，供切会话或跨项目时在输入框上方队列条展示 */
export function emitQuestionQueue(host: UniversalInteractionHost): void {
	const questions: UiQueuedQuestion[] = [];
	for (const entry of host.pendingQuestions.values()) {
		questions.push({
			id: entry.pending.id,
			questions: entry.pending.questions,
			// 通用引擎尚未实现 navigate_question，留空 owner 让前端点「查看来源对话」直接走 switch_conversation
			owner: "",
			...(entry.pending.conversationId ? { conversationId: entry.pending.conversationId } : {}),
			...(entry.pending.conversationTitle ? { conversationTitle: entry.pending.conversationTitle } : {}),
			cwd: entry.cwd,
			createdAt: entry.createdAt,
			audience: "user",
		});
	}
	questions.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	host.send({ type: "question_queue", questions });
}

/** 接收驱动发起的交互式提问（如 ACP elicitation/create），推送原生问卷弹窗至前端与协同端 */
export function requestQuestion(
	host: UniversalInteractionHost,
	requestId: string,
	questions: UiQuestion[],
	driver: QuestionResponder,
	opts?: { idPrefix?: string; conversationId?: string; conversationTitle?: string },
): void {
	const id = `${opts?.idPrefix ?? ""}${requestId}`;
	const convId = opts?.conversationId ?? host.turnConvId ?? host.activeConvId;
	if (host.sinkCount() === 0) {
		void driver.respondQuestion(requestId, [], true, "no attached client");
		return;
	}
	const pending: UiPendingQuestion = {
		id,
		questions,
		...(convId ? { conversationId: convId } : {}),
		...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
	};
	const convCwd = (convId ? host.bgTurns.get(convId)?.cwd : undefined) ?? host.cwd;
	host.pendingQuestions.set(id, { requestId, driver, pending, createdAt: Date.now(), cwd: convCwd });
	const pendingMsg: ServerMessage = {
		type: "question_pending",
		id,
		questions,
		...(convId ? { conversationId: convId } : {}),
		...(opts?.conversationTitle ? { conversationTitle: opts.conversationTitle } : {}),
	};
	if (convId) {
		host.emitConvEvent(convCwd, convId, pendingMsg, { local: true });
	} else {
		host.send(pendingMsg);
	}
	emitQuestionQueue(host);
	void host.pushSessionsForCwd(host.cwd).catch((err) => {
		sessionLog.warn("push_sessions_failed", { err: err instanceof Error ? err.message : String(err) });
	});
	if (convId) {
		host.notifyPeerViewers?.(convCwd, convId);
	}
}

/** 处理前端提交或取消的问卷应答，并支持跨端按当前会话 convId 精确委托给宿主端 */
export function resolveQuestion(
	host: UniversalInteractionHost,
	id: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
	cancelReason?: string,
): boolean {
	if (resolveQuestionLocal(host, id, answers, cancelled, cancelReason)) return true;
	// 统一走服务层按 convId + 权限门禁校验转发，避免裸 id 跨会话误命中或 ro 越权
	return host.resolvePeerQuestion?.(host.activeConvId, id, answers, cancelled, cancelReason) ?? false;
}

/** 仅处理本会话挂起的问卷（供本地入口与跨端转发复用；跨端时强制校验问卷归属 expectedConvId） */
export function resolveQuestionLocal(
	host: UniversalInteractionHost,
	id: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
	cancelReason?: string,
	expectedConvId?: string,
): boolean {
	const entry = host.pendingQuestions.get(id);
	if (!entry) return false;
	if (expectedConvId && entry.pending.conversationId !== expectedConvId) return false;
	host.pendingQuestions.delete(id);
	void (entry.driver ?? host.driver).respondQuestion(entry.requestId, answers, cancelled, cancelReason);
	const convId = entry.pending.conversationId;
	const retractedMsg: ServerMessage = { type: "question_retracted", id };
	if (convId) {
		host.emitConvEvent(host.convCwdFor(convId), convId, retractedMsg, { local: true });
	} else {
		host.send(retractedMsg);
	}
	emitQuestionQueue(host);
	void host.pushSessionsForCwd(host.cwd).catch((err) => {
		sessionLog.warn("push_sessions_failed", { err: err instanceof Error ? err.message : String(err) });
	});
	if (convId) {
		host.notifyPeerViewers?.(host.convCwdFor(convId), convId);
	}
	return true;
}

/** 回合结束或中止时自动撤回未回答的问卷，避免驱动或前端弹窗悬空 */
export function cancelPendingQuestions(host: UniversalInteractionHost, reason: string, convId?: string): void {
	if (host.pendingQuestions.size === 0) return;
	const notifiedConvs = new Set<string>();
	let removed = false;
	for (const [id, entry] of [...host.pendingQuestions.entries()]) {
		if (convId && entry.pending.conversationId && entry.pending.conversationId !== convId) continue;
		host.pendingQuestions.delete(id);
		removed = true;
		void (entry.driver ?? host.driver).respondQuestion(entry.requestId, [], true, reason);
		const retractedMsg: ServerMessage = { type: "question_retracted", id };
		if (entry.pending.conversationId) {
			host.emitConvEvent(host.convCwdFor(entry.pending.conversationId), entry.pending.conversationId, retractedMsg, {
				local: true,
			});
			notifiedConvs.add(entry.pending.conversationId);
		} else {
			host.send(retractedMsg);
		}
	}
	if (removed) {
		emitQuestionQueue(host);
		void host.pushSessionsForCwd(host.cwd).catch((err) => {
			sessionLog.warn("push_sessions_failed", { err: err instanceof Error ? err.message : String(err) });
		});
	}
	for (const cid of notifiedConvs) {
		host.notifyPeerViewers?.(host.convCwdFor(cid), cid);
	}
}
