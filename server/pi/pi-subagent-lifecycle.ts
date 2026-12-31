/**
 * Pi 子代理生命周期、工作树收尾、返工调度与完成通知（Layer 3 / subagent 域）。
 *
 * 承载 `finalizeSubagentWorktree`、`stopSubagentTask`、`assertSubagentWorktreeAdmission`、
 * `subagentWorktreeHasHolders`、`steerSubagentRound`、`startSubagentRound`、
 * `scheduleSubagentCompletionNotice`、`drainSuspendedSubagents`、`checkSubagentWakeCircuitBreaker`、
 * `flushSubagentNoticeTimer`、`parkSubagentNotice`、`detachSubagentNotice`。
 */

import { defaultSubagentAutoWakeMaxTurns } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { isCompactionRejection, type ConversationDelivery, type DeliveryMode } from "../conversation-delivery.js";
import { conversationIdentity } from "../conversation-identity.js";
import { pick, type ServerLang } from "../i18n.js";
import type { PendingQuestion } from "../pending-question.js";
import type { SubagentNoticeItem } from "../pi-session-helpers.js";
import type { ServerMessage } from "../protocol.js";
import { isSameOrSubpath } from "../sandbox-service.js";
import { promptSession, SessionRetiredError } from "../session-turns.js";
import type { SubagentSettleRegistry } from "../subagent-settle.js";
import { restartSubagentTask } from "../subagent-task.js";
import type { SubagentSteerReceipt } from "../subagents.js";
import type { SubagentWorktreeContext } from "../worktree-service.js";

/** 子代理生命周期宿主最小视图 */
export interface PiSubagentLifecycleOwnerLike {
	convs: Map<string, Conversation>;
	spawningSubagents: number;
	pendingQuestions?: Map<string, PendingQuestion>;
	getLang: () => ServerLang;
	getSubagentAutoWakeMaxTurns: () => number | undefined;
	settlePendingsForConv: (convId: string) => void;
	interruptRun: (conv: Conversation, reason: string) => Promise<void>;
	scheduleSubagentCompletionNotice: (conv: Conversation) => void;
	emitConversations: () => void;
	emit: (msg: ServerMessage) => void;
	finalizeSubagentWorktree: (conv: Conversation) => Promise<SubagentWorktreeContext | undefined>;
	conversationStreaming: (conv: Conversation) => boolean;
	communicationPending?: (conv: Conversation) => boolean;
	parkSubagentNotice: (parent: Conversation, children: Conversation[]) => void;
	resolveExecutionConv?: (id: string) => Conversation | undefined;
}

/** 子代理生命周期域依赖接口 */
export interface PiSubagentLifecycleDeps {
	convs: Map<string, Conversation>;
	subagentSettle: SubagentSettleRegistry;
	subagentNoticeTimers: Map<string, { timer: ReturnType<typeof setTimeout>; subagents: Set<Conversation> }>;
	getLang: () => ServerLang;
	allOwners: () => Iterable<PiSubagentLifecycleOwnerLike>;
	subagentOwnerOf: (convId: string | undefined) => PiSubagentLifecycleOwnerLike;
	subagentCurrentId: (convId: string) => string;
	resolveExecutionOwner: (id: string) => PiSubagentLifecycleOwnerLike | undefined;
	parentExecutionConv: (child: Conversation) => Conversation | undefined;
	parentExecutionKey: (child: Conversation) => string | undefined;
	subagentTaskPending: (conv: Conversation) => boolean;
	syncSubagentLedger: (conv: Conversation, patch: { state?: string; event?: string; restart?: boolean }) => void;
	deliveryModeOf: (conv: Conversation) => DeliveryMode;
	deliveryQueue: (conv: Conversation) => ConversationDelivery;
	drainDeliveries: (conv: Conversation) => Promise<void>;
	submitText: (conv: Conversation, text: string, mode?: DeliveryMode) => Promise<void>;
	parkSteer: (conv: Conversation, message: string) => void;
	emit: (msg: ServerMessage) => void;
	emitConversations: () => void;
	flushSubagentNoticeTimer: (parentKey: string) => void;
	refreshCompletionState: (parentId: string) => void;
	subagentNoticeStillWanted: (child: Conversation, generation: number) => boolean;
}

/** 收尾子代理隔离工作树 */
export async function runPiFinalizeSubagentWorktree(
	deps: PiSubagentLifecycleDeps,
	conv: Conversation,
): Promise<SubagentWorktreeContext | undefined> {
	if (deps.subagentTaskPending(conv)) return conv.subagentWorktree;
	const wt = conv.subagentWorktree;
	if (!wt) return undefined;
	if (wt.finalized) return wt;
	if (conv.subagentWorktreePromise) return conv.subagentWorktreePromise;
	const generation = conv.subagentRunGeneration ?? 0;
	const canCleanup = () => {
		if ((conv.subagentRunGeneration ?? 0) !== generation || runPiSubagentWorktreeHasHolders(deps, conv)) return false;
		return true;
	};
	if (!canCleanup()) return wt;

	conv.subagentWorktreePromise = (async () => {
		try {
			try {
				conv.terminals.killAll();
			} catch {}
			const { finalizeSubagentWorktree } = await import("../worktree-service.js");
			return await finalizeSubagentWorktree(wt, () => deps.getLang(), canCleanup);
		} finally {
			conv.subagentWorktreePromise = undefined;
		}
	})();
	void conv.subagentWorktreePromise.finally(() => deps.syncSubagentLedger(conv, { event: "worktree_finalized" }));
	return conv.subagentWorktreePromise;
}

/** 停止正在运行的子代理任务并触发收尾 */
export async function runPiStopSubagentTask(deps: PiSubagentLifecycleDeps, convId: string): Promise<void> {
	const owner = deps.subagentOwnerOf(convId);
	const conv = owner.convs.get(deps.subagentCurrentId(convId));
	if (!conv) return;
	conv.subagentTaskStopped = true;
	conv.promptInFlight = false;
	owner.settlePendingsForConv(conv.id);
	if (conv.session.isStreaming || !conv.session.isIdle) {
		await owner.interruptRun(
			conv,
			pick(owner.getLang(), "用户停止子代理", "User stopped the subagent", "agent.subagent.stop.user"),
		);
	}
	const currentOwner = deps.resolveExecutionOwner(conversationIdentity(conv));
	deps.syncSubagentLedger(conv, { state: "canceled", event: "stopped" });
	deps.subagentSettle.notify(conv.id);
	if (!currentOwner) return;
	currentOwner.scheduleSubagentCompletionNotice(conv);
	currentOwner.emitConversations();
	if (conv.subagentWorktree && !conv.subagentWorktree.finalized) {
		void currentOwner.finalizeSubagentWorktree(conv).catch(() => {});
	}
}

/** 校验目标目录是否位于正在清理或已删除的子代理工作树内 */
export function runPiAssertSubagentWorktreeAdmission(
	deps: PiSubagentLifecycleDeps,
	target: Conversation | string,
): void {
	const cwd = typeof target === "string" ? target : target.cwd;
	for (const owner of deps.allOwners()) {
		for (const holder of owner.convs.values()) {
			const wt = holder.subagentWorktree;
			if (wt && isSameOrSubpath(cwd, wt.worktreePath) && (holder.subagentWorktreePromise || wt.cleanedUp)) {
				throw new Error("Subagent worktree is being finalized or has been removed");
			}
		}
	}
}

/** 检查子代理工作树是否仍有活跃持有者 */
export function runPiSubagentWorktreeHasHolders(deps: PiSubagentLifecycleDeps, conv: Conversation): boolean {
	const path = conv.subagentWorktree?.worktreePath;
	if (!path) return false;
	for (const owner of deps.allOwners()) {
		if (owner.spawningSubagents > 0) return true;
		for (const holder of owner.convs.values()) {
			if (!holder.cwd || !isSameOrSubpath(holder.cwd, path)) continue;
			if (
				holder.promptInFlight ||
				owner.conversationStreaming(holder) ||
				holder.queueSteering?.length ||
				holder.queueFollowUp?.length ||
				owner.communicationPending?.(holder)
			)
				return true;
			for (const request of owner.pendingQuestions?.values() ?? []) {
				if (!request.settled && request.conversationId === holder.id) return true;
			}
		}
	}
	return false;
}

/** 向子代理发送返工/引导指令 */
export async function runPiSteerSubagentRound(
	deps: PiSubagentLifecycleDeps,
	conv: Conversation,
	message: string,
): Promise<SubagentSteerReceipt> {
	runPiAssertSubagentWorktreeAdmission(deps, conv);
	const mode = deps.deliveryModeOf(conv);
	if (mode === "closed") return { state: "missed" };
	if (mode === "live") {
		try {
			await deps.submitText(conv, message, mode);
		} catch (err) {
			if (err instanceof SessionRetiredError) return { state: "missed" };
			throw err;
		}
		return { state: "delivered" };
	}
	if (mode === "gated") {
		deps.parkSteer(conv, message);
		return { state: "queued" };
	}
	runPiStartSubagentRound(deps, conv, message);
	return { state: "restarted" };
}

/** 为子代理开启新一轮执行 */
export function runPiStartSubagentRound(deps: PiSubagentLifecycleDeps, conv: Conversation, message: string): void {
	runPiDetachSubagentNotice(deps, conv);
	const session = conv.session;
	const generation = (conv.subagentRunGeneration ?? 0) + 1;
	conv.subagentRunGeneration = generation;
	conv.subagentTaskStopped = false;
	if (conv.subagentTask) conv.subagentTask = restartSubagentTask(conv.subagentTask);
	conv.subagentDoneNotified = false;
	conv.subagentConsumedByParent = false;
	conv.subagentError = undefined;
	conv.subagentErrorNotified = undefined;
	deps.syncSubagentLedger(conv, { state: "running", event: "steer_restart", restart: true });
	deps.parentExecutionConv(conv)?.suspendedSubagents?.delete(conv);
	conv.promptInFlight = true;
	const isCurrent = () => conv.session === session && conv.subagentRunGeneration === generation;
	let requeued = false;
	conv.kickoff = (async () => {
		try {
			await promptSession(session, message);
		} catch (err) {
			if (!isCurrent()) return;
			if (isCompactionRejection(err)) {
				requeued = true;
				deps.parkSteer(conv, message);
				return;
			}
			const error = err instanceof Error ? err.message : String(err);
			conv.subagentError = error;
			conv.subagentErrorNotified = error;
			const holder = deps.resolveExecutionOwner(conversationIdentity(conv));
			if (!holder) return;
			holder.emit({
				type: "notice",
				level: "error",
				text: `子代理 ${conv.id.slice(0, 8)} 返工失败：${error}`,
				textEn: `Subagent ${conv.id.slice(0, 8)} revision failed: ${error}`,
			});
		} finally {
			if (isCurrent()) {
				conv.promptInFlight = false;
				const holder = deps.resolveExecutionOwner(conversationIdentity(conv));
				if (holder?.convs.get(conv.id) === conv) {
					if (!requeued) holder.scheduleSubagentCompletionNotice(conv);
					holder.emitConversations();
				}
			}
		}
	})();
	deps.emitConversations();
}

/** 调度子代理完成通知（400ms 去抖后交投递门） */
export function runPiScheduleSubagentCompletionNotice(deps: PiSubagentLifecycleDeps, conv: Conversation): void {
	const parentId = deps.parentExecutionKey(conv) ?? conv.parentId;
	if (!parentId || conv.notifyOnDone === false || deps.subagentTaskPending(conv)) return;
	if (conv.subagentDoneNotified || conv.subagentConsumedByParent) return;

	let entry = deps.subagentNoticeTimers.get(parentId);
	if (!entry) {
		entry = { timer: null as unknown as ReturnType<typeof setTimeout>, subagents: new Set() };
		deps.subagentNoticeTimers.set(parentId, entry);
	}
	entry.subagents.add(conv);
	if (entry.timer) clearTimeout(entry.timer);
	entry.timer = setTimeout(() => {
		deps.flushSubagentNoticeTimer(parentId);
	}, 400);
	deps.refreshCompletionState(parentId);
}

/** 取出并标记父对话中被挂起的子代理完成通知 */
export function drainSuspendedSubagents(conv: Conversation): Conversation[] {
	if (!conv.suspendedSubagents || conv.suspendedSubagents.size === 0) return [];
	const buffered = Array.from(conv.suspendedSubagents).filter(
		(c) => !c.subagentConsumedByParent && !c.subagentDoneNotified,
	);
	conv.suspendedSubagents.clear();
	for (const c of buffered) c.subagentDoneNotified = true;
	return buffered;
}

/** 子代理自动唤醒熔断检查（空转 / 单子代理震荡 / 最大自治轮数） */
export function checkSubagentWakeCircuitBreaker(
	targetConv: Conversation,
	configuredMaxTurns: number | undefined,
): {
	suspend: boolean;
	reason: "idle_loop" | "single_agent_oscillation" | "max_turns";
	messageZh: (count: number) => string;
	messageEn: (count: number) => string;
} | null {
	const idleTurns = targetConv.consecutiveIdleWakeTurns ?? 0;
	if (idleTurns >= 2) {
		return {
			suspend: true,
			reason: "idle_loop",
			messageZh: (count) =>
				`子代理协作检测到父对话已连续 ${idleTurns} 轮未执行任何操作（处于空转/等待状态），已挂起后续自动唤醒（${count} 个完成通知已暂存）。请查看结果并输入新指令。`,
			messageEn: (count) =>
				`Subagent orchestration detected ${idleTurns} consecutive idle wake turns (no tool actions performed); auto-wake suspended (${count} notice(s) buffered). Please inspect and reply.`,
		};
	}

	const recentIds = targetConv.recentWakeSubagentIds ?? [];
	if (recentIds.length >= 4) {
		const tail = recentIds.slice(-4);
		const first = tail[0];
		if (tail.every((id) => id === first)) {
			const short = first.slice(0, 8);
			return {
				suspend: true,
				reason: "single_agent_oscillation",
				messageZh: (count) =>
					`检测到同一个子代理 ${short} 连续反复唤醒父对话达到 4 次，可能陷入修改死循环，已挂起自动唤醒（${count} 个完成通知已暂存）。请查看结果并介入。`,
				messageEn: (count) =>
					`Subagent ${short} consecutively woke parent conversation 4 times (potential oscillation loop); auto-wake suspended (${count} notice(s) buffered). Please inspect.`,
			};
		}
	}

	const autoTurns = targetConv.autonomousTurnsWithoutUser ?? 0;
	const maxTurns = configuredMaxTurns ?? defaultSubagentAutoWakeMaxTurns();
	if (maxTurns > 0 && autoTurns >= maxTurns) {
		return {
			suspend: true,
			reason: "max_turns",
			messageZh: (count) =>
				`子代理协作已自动推进 ${autoTurns} 轮，已触发防死循环熔断（上限 ${maxTurns} 轮），已暂停自动唤醒（${count} 个完成通知已暂存）。请查看结果或输入新指令继续。`,
			messageEn: (count) =>
				`Subagent orchestration advanced ${autoTurns} autonomous rounds (limit ${maxTurns}); auto-wake suspended to prevent loops (${count} notice(s) buffered). Please inspect or reply to continue.`,
		};
	}

	return null;
}

/** 400ms 去抖到点：将同批完成通知送入父对话投递队列 */
export function runPiFlushSubagentNoticeTimer(deps: PiSubagentLifecycleDeps, parentKey: string): void {
	const entry = deps.subagentNoticeTimers.get(parentKey);
	if (!entry) return;
	deps.subagentNoticeTimers.delete(parentKey);
	if (entry.timer) clearTimeout(entry.timer);
	const owner = deps.subagentOwnerOf(parentKey);
	const parent =
		owner.convs.get(deps.subagentCurrentId(parentKey)) ??
		owner.convs.get(parentKey) ??
		owner.resolveExecutionConv?.(parentKey);
	if (!parent) {
		const children = [...entry.subagents].filter((child) =>
			deps.subagentNoticeStillWanted(child, child.subagentRunGeneration ?? 0),
		);
		for (const child of children) child.subagentDoneNotified = true;
		const ids = children.map((child) => child.id.slice(0, 8)).join(", ");
		if (ids) {
			deps.emit({
				type: "notice",
				level: "info",
				text: `子代理 ${ids} 已执行完毕（原父对话已关闭）。`,
				textEn: `Subagents ${ids} completed (originating conversation is closed).`,
			});
		}
		return;
	}
	owner.parkSubagentNotice(parent, [...entry.subagents]);
	deps.refreshCompletionState(parentKey);
}

/** 将一批完成通知合并入父对话的投递队列 */
export function runPiParkSubagentNotice(
	deps: PiSubagentLifecycleDeps,
	parent: Conversation,
	children: Conversation[],
): void {
	if (children.length === 0) return;
	const queue = deps.deliveryQueue(parent);
	const wrappers: SubagentNoticeItem[] = children.map((conv) => ({
		conv,
		generation: conv.subagentRunGeneration ?? 0,
	}));
	const existing = queue.pending.find((intent) => intent.kind === "subagent-notice");
	if (existing) {
		const items = (existing.items ??= []) as SubagentNoticeItem[];
		for (const wrapper of wrappers) {
			const hit = items.find((item) => item.conv === wrapper.conv);
			if (hit) hit.generation = wrapper.generation;
			else items.push(wrapper);
		}
	} else if (!queue.park({ tag: "subagent-notice", kind: "subagent-notice", items: wrappers, createdAt: Date.now() })) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: "子代理完成通知积压过多，最新一条未能入队。",
			textEn: "Too many pending subagent notices; the newest one was not queued.",
		});
		return;
	}
	void deps.drainDeliveries(parent);
}

/** 子代理重新开工：把它从父对话的待发完成通知中摘除 */
export function runPiDetachSubagentNotice(deps: PiSubagentLifecycleDeps, child: Conversation): void {
	const parentKey = deps.parentExecutionKey(child);
	if (parentKey) {
		const timer = deps.subagentNoticeTimers.get(parentKey);
		if (timer) {
			timer.subagents.delete(child);
			if (timer.subagents.size === 0) {
				clearTimeout(timer.timer);
				deps.subagentNoticeTimers.delete(parentKey);
			}
		}
	}
	const parent = deps.parentExecutionConv(child);
	if (!parent?.delivery) return;
	const queue = parent.delivery;
	for (const intent of queue.pending) {
		const items = (intent.items ?? []) as SubagentNoticeItem[];
		if (!items.some((item) => item.conv === child)) continue;
		intent.items = items.filter((item) => item.conv !== child);
	}
	queue.removeKind("subagent-notice", (intent) => ((intent.items ?? []) as SubagentNoticeItem[]).length === 0);
}
