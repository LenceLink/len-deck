/**
 * Pi 引擎 Layer 3（background 域）：子代理账本登记、终端/后台任务完成通知、子代理交接与结束态回收。
 *
 * 承载原 `ClientSession` 的 7 个后台/账本方法：
 * `recordSubagentRunStart`、`syncSubagentLedger`、`notifyTerminalIdle`、
 * `notifyTerminalBashDone`、`notifyBackgroundJobDone`、`handoffSubagent`、`recycleFinishedSubagents`。
 * 严禁反向导入 server/agent-service.ts，也不得跨业务域依赖其他 Layer 3 模块。
 */

import type { Conversation } from "../contracts/agent-contracts.js";
import type { CommunicationAction, CommunicationArgs } from "../conversation-communication.js";
import type { DeliveryMode } from "../conversation-delivery.js";
import { conversationIdentity } from "../conversation-identity.js";
import type { JobSnapshot } from "../job-runner.js";
import { SUBAGENT_RECYCLE_IDLE_MS } from "../pi-session-helpers.js";
import { steerSession } from "../session-turns.js";
import { subagentLedgerStateOf, subagentRunOutcome } from "../subagent-helpers.js";
import { ledgerBootId, toLedgerEvidence, type LedgerRunState } from "../subagent-ledger.js";
import { stripAnsi, type TerminalManager } from "../terminals.js";
import { cachedPiSessionCoreDeps, extendPiSessionCore, type PiSessionCore } from "./pi-session-core.js";

/** 后台桥接域依赖接口（由 ClientSession 组装注入，严禁反向依赖 ClientSession 类） */
export interface PiBackgroundBridgeDeps extends PiSessionCore {
	/** 父对话解析（同宿主与跨宿主统一由宿主方法完成） */
	parentExecutionConv: (conv: Conversation) => Conversation | undefined;
	/** 读取对话转录文件路径（会话未就绪时吞错返回 undefined） */
	sessionFileOfConversation: (conv: Conversation) => string | undefined;
	/** 子代理通信（交接走 send 通道） */
	communicate: (
		selfId: string,
		action: CommunicationAction,
		args: CommunicationArgs,
		signal?: AbortSignal,
	) => Promise<unknown>;
	/** 回收判定所需的宿主能力 */
	conversationsWithChildren: () => Set<Conversation>;
	hasLiveSubagentChild: (conv: Conversation, withChildren?: ReadonlySet<Conversation>) => boolean;
	deliveryModeOf: (conv: Conversation) => DeliveryMode;
	subagentTaskPending: (conv: Conversation) => boolean;
}

/** 派发时登记一条 running；进程死在这里，重启后它就是「被中断的运行」。 */
export function runPiRecordSubagentRunStart(
	deps: PiBackgroundBridgeDeps,
	conv: Conversation,
	info: { prompt: string; template?: string; persist: boolean },
): void {
	const ledger = deps.subagentLedger;
	if (!ledger.enabled) return;
	const runId = conversationIdentity(conv);
	const parent = deps.parentExecutionConv(conv);
	let sessionFile: string | undefined;
	try {
		sessionFile = conv.session.sessionFile ?? undefined;
	} catch {
		sessionFile = undefined;
	}
	let model: string | undefined;
	try {
		const m = conv.session.model;
		model = m ? `${m.provider}/${m.id}` : undefined;
	} catch {
		model = undefined;
	}
	const worktree = conv.subagentWorktree;
	ledger.upsert({
		runId,
		parentRunId: parent ? conversationIdentity(parent) : undefined,
		parentSessionFile: parent ? deps.sessionFileOfConversation(parent) : undefined,
		cwd: conv.cwd,
		type: conv.subagentType ?? "general",
		title: conv.title,
		template: info.template,
		model,
		thinking: conv.subagentThinking,
		prompt: info.prompt,
		state: "running",
		bootId: ledgerBootId(),
		createdAt: Date.now(),
		updatedAt: Date.now(),
		sessionFile,
		persisted: info.persist,
		worktree: worktree ? { path: worktree.worktreePath, branch: worktree.branch } : undefined,
	});
	ledger.event(runId, "spawned", { type: conv.subagentType ?? "general", persist: info.persist });
}

/** 把当前运行态同步进账本；没登记过的对话（普通对话）直接跳过。 */
export function runPiSyncSubagentLedger(
	deps: PiBackgroundBridgeDeps,
	conv: Conversation,
	opts: { state?: LedgerRunState; event?: string; restart?: boolean } = {},
): void {
	const ledger = deps.subagentLedger;
	if (!ledger.enabled) return;
	const runId = conversationIdentity(conv);
	const previous = ledger.read(runId);
	if (!previous) return;
	const outcome = subagentRunOutcome(conv);
	// 判态单源：默认交给 `subagentLedgerStateOf`（而不是“不是 error 就是 running”）。
	const state: LedgerRunState = opts.state ?? subagentLedgerStateOf(conv);
	let outputTail: string | undefined;
	try {
		outputTail = conv.session.getLastAssistantText() ?? undefined;
	} catch {
		outputTail = undefined;
	}
	const worktree = conv.subagentWorktree;
	ledger.upsert(
		{
			...previous,
			runId,
			cwd: conv.cwd,
			type: conv.subagentType ?? previous.type,
			title: conv.title || previous.title,
			state,
			updatedAt: Date.now(),
			finishedAt: state === "running" ? previous.finishedAt : (previous.finishedAt ?? Date.now()),
			error: outcome.error ?? previous.error,
			outputTail: outputTail ?? previous.outputTail,
			evidence: toLedgerEvidence(conv.subagentEvidence) ?? previous.evidence,
			worktree: worktree
				? { path: worktree.worktreePath, branch: worktree.branch, cleanedUp: Boolean(worktree.cleanedUp) }
				: previous.worktree,
		},
		{ restart: opts.restart === true || state === "running" },
	);
	if (opts.event) ledger.event(runId, opts.event);
}

/** 终端长时间无新输出时向仍在流式的会话注入系统提醒。 */
export function runPiNotifyTerminalIdle(
	deps: PiBackgroundBridgeDeps,
	conversationId: string,
	terminalId: string,
	idleMs: number,
	title: string,
	lastLines = "",
): void {
	const conv = deps.convs.get(conversationId);
	if (!conv || deps.disposed) return;
	if (!conv.runtime.session.isStreaming) return;
	const seconds = Math.max(1, Math.round(idleMs / 1000));
	// 流式态必须走 steerSession，否则无 streamingBehavior 的 promptSession 必然抛 Agent is already processing
	void steerSession(
		conv.runtime.session,
		`（系统自动提醒：你启动的终端「${title}」（id=${terminalId}）已连续 ${seconds} 秒没有任何新输出。` +
			`进程可能在等待输入、卡住或已挂起。\n最近输出：\n${lastLines || "（无输出）"}\n` +
			`请用 terminal(action="read", terminalId="${terminalId}") 查看/搜索它的当前状态；` +
			`若在等交互就用 terminal(action="input"/"key") 回应；确认不再需要就 terminal(action="close") 关掉它。）`,
	).catch(() => {});
}

/** 终端后台命令结束时通知其归属对话（流式中走 steer，否则投递到下一轮）。 */
export function runPiNotifyTerminalBashDone(
	deps: PiBackgroundBridgeDeps,
	terminals: TerminalManager,
	info: { terminalId: string; command: string; exitCode: number | null },
): void {
	const conv = [...deps.convs.values()].find((c) => c.terminals === terminals);
	if (!conv || deps.disposed) return;
	let tail = "";
	try {
		const end = terminals.endCursor(info.terminalId);
		if (end !== null) {
			tail = terminals.read(info.terminalId, Math.max(0, end - 4000))?.data ?? "";
		}
	} catch {}
	const exitText = info.exitCode === null ? "终端已关闭" : `退出码 ${info.exitCode}`;
	const cmdShort = info.command.length > 120 ? `${info.command.slice(0, 120)}…` : info.command;
	const text =
		`（系统：你之前在终端 ${info.terminalId} 后台运行的命令已结束（${exitText}）：${cmdShort}\n` +
		`最后输出：\n${stripAnsi(tail).trim() || "（无输出）"}）`;
	const session = conv.runtime.session;
	if (session.isStreaming) {
		void steerSession(session, text).catch(() => {});
	} else {
		void session
			.sendCustomMessage(
				{
					customType: "terminal-bash-done",
					content: [{ type: "text", text }],
					display: true,
				},
				{ deliverAs: "nextTurn" },
			)
			.catch(() => {});
	}
}

/** 后台任务结束时先发可见 notice，再在有归属对话时补一条系统消息。 */
export function runPiNotifyBackgroundJobDone(deps: PiBackgroundBridgeDeps, job: JobSnapshot): void {
	if (deps.disposed) return;
	const conv = job.origin ? deps.convs.get(job.origin) : undefined;
	const reasonText =
		job.reason === "timeout"
			? "超时被强杀"
			: job.reason === "idle"
				? "静默卡死被强杀"
				: job.reason === "killed"
					? "被手动停止"
					: job.reason === "spawn-error"
						? "启动失败"
						: "正常退出";
	const reasonEn =
		job.reason === "timeout"
			? "killed on hard timeout"
			: job.reason === "idle"
				? "killed as idle"
				: job.reason === "killed"
					? "stopped manually"
					: job.reason === "spawn-error"
						? "failed to start"
						: "exited";
	const cmdShort = job.command.length > 120 ? `${job.command.slice(0, 120)}…` : job.command;
	const tail = (job.tail ?? "").trim() || "（无输出）";
	const ok = job.exitCode === 0 || job.reason === "killed";
	// 先发一条可见 notice（面板/提示区），再在有归属对话时补一条系统消息。
	deps.emit({
		type: "notice",
		level: ok ? "info" : "warning",
		text: `后台任务 ${job.id} 已结束（${reasonText}，退出码 ${job.exitCode ?? "null"}）：${cmdShort}`,
		textEn: `Background job ${job.id} ended (${reasonEn}, exit ${job.exitCode ?? "null"}): ${cmdShort}`,
	});
	if (!conv) return;
	const text =
		`（系统：你之前用 background=true 起的后台任务 ${job.id} 已结束（${reasonText}，退出码 ${job.exitCode ?? "null"}）：${cmdShort}\n` +
		`日志：${job.logPath}\n最后输出：\n${tail}）`;
	const session = conv.runtime.session;
	if (session.isStreaming) {
		void steerSession(session, text).catch(() => {});
	} else {
		void session
			.sendCustomMessage(
				{
					customType: "background-job-done",
					content: [{ type: "text", text }],
					display: true,
					// 聊天卡片渲染用结构化字段（无 details 的老会话回落到纯文本）。
					details: {
						jobId: job.id,
						ok,
						exitCode: job.exitCode,
						reason: job.reason ?? "exit",
						reasonText,
						reasonEn,
						command: cmdShort,
						logPath: job.logPath,
						tail: (job.tail ?? "").trim(),
					},
				},
				{ deliverAs: "nextTurn" },
			)
			.catch(() => {});
	}
}

/** 把子代理的交接消息经通信通道投递给目标运行。 */
export async function runPiHandoffSubagent(
	deps: PiBackgroundBridgeDeps,
	fromRunId: string,
	toRunId: string,
	payload: string,
): Promise<void> {
	await deps.communicate(fromRunId, "send", { to: toRunId, message: payload });
}

/**
 * issue #944 根因 3：子代理结束后永不回收——每个子代理是一整份 AgentSession + 终端 + 扩展绑定。
 * 这里只回收「完全落定且空闲够久」的：无流式/压缩/投递/终端/存活后代，任务已结算且结果已交付或消费。
 * 已持久化的转录与左栏历史行不受影响，点一下就能重新打开。
 */
export function runPiRecycleFinishedSubagents(deps: PiBackgroundBridgeDeps, now = Date.now()): number {
	const removed: string[] = [];
	const withChildren = deps.conversationsWithChildren();
	// 直接遍历 map：删除当前项在 Map 迭代中是安全的（已删的不再被访问）。
	for (const conv of deps.convs.values()) {
		if (!conv.isSubagent || conv.id === deps.activeId || conv.pinned) continue;
		if (now - (conv.lastSdkEventAt || conv.lastActiveAt || 0) < SUBAGENT_RECYCLE_IDLE_MS) continue;
		if (conv.promptInFlight) continue;
		try {
			if (conv.session.isStreaming) continue;
		} catch {
			continue;
		}
		try {
			if (deps.deliveryModeOf(conv) !== "idle") continue;
		} catch {
			continue;
		}
		if (conv.terminals.countBlockingLive() > 0) continue;
		if (deps.hasLiveSubagentChild(conv, withChildren)) continue;
		// 完成结果还没送到父对话：继续留着，别让父代理等一个已被回收的执行体。
		if (conv.notifyOnDone !== false && !conv.subagentDoneNotified && !conv.subagentConsumedByParent) continue;
		if (deps.subagentTaskPending(conv)) continue;
		deps.removeConversation(conv.id);
		removed.push(conv.title || conv.id);
	}
	if (removed.length > 0) {
		deps.emitConversations();
		deps.emit({
			type: "notice",
			level: "info",
			text: `已自动回收 ${removed.length} 个结束很久的子代理运行（已持久化的转录与历史行保留，可在左栏重新打开）`,
			textEn: `Auto-released ${removed.length} long-finished subagent runtime(s); persisted transcripts and history rows stay available.`,
		});
	}
	return removed.length;
}

const backgroundBridgeCache = new WeakMap<object, PiBackgroundBridgeDeps>();

/** 构造子代理后台桥接协作者依赖（宿主属性由 PiSessionCore getter 实时透传） */
export function createPiBackgroundBridgeDeps(core: PiSessionCore, host: any): PiBackgroundBridgeDeps {
	return cachedPiSessionCoreDeps(backgroundBridgeCache, host, () => {
		const specific: Partial<PiBackgroundBridgeDeps> = {
			parentExecutionConv: (conv) => host.parentExecution(conv)?.conv,
			sessionFileOfConversation: (conv) => host.sessionFileOfConversation(conv),
			communicate: (selfId, action, args, signal) => host.communicate(selfId, action, args, signal),
			conversationsWithChildren: () => host.conversationsWithChildren(),
			hasLiveSubagentChild: (conv, withChildren) => host.hasLiveSubagentChild(conv, withChildren),
			deliveryModeOf: (conv) => host.deliveryModeOf(conv),
			subagentTaskPending: (conv) => host.subagentTaskPending(conv),
		};
		return extendPiSessionCore<PiBackgroundBridgeDeps, Record<string, unknown>>(
			core,
			specific as unknown as Record<string, unknown>,
		);
	});
}
