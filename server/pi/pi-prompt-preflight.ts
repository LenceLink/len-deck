/**
 * Pi Prompt 前置检查与自愈辅助（Layer 2）。
 *
 * 承载 `prompt()` 的两段独立前置检查：
 * 1. `healDanglingToolCallsBeforePrompt`：检测并合成修复上次强杀残留的无结果工具调用；
 * 2. `emitParallelWorkReminderIfNeeded`：同项目多会话并行运行提醒与文件认领冲突提示。
 */

import { resolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { ClaimStore, matchClaims } from "../claim-store.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { extractTouches, formatTouchesCompact, intersectTouches } from "../conversation-touches.js";
import { danglingToolResultText, findDanglingToolCalls, type DanglingCause } from "../dangling-tools.js";
import type { GoalConversation } from "../goal-service.js";
import type { ServerMessage } from "../protocol.js";
import type { SettingsService } from "../settings-service.js";
import { presetHasQuestionnaire } from "../tool-manager.js";

/** Prompt 前置检查依赖接口 */
export interface PiPromptPreflightDeps {
	readonly settingsSvc: SettingsService;
	readonly convs: Map<string, Conversation>;
	emit: (msg: ServerMessage) => void;
	emitPromptRejected: (conv: Conversation, clientTurnId: string | undefined, text: string) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	danglingCauseFor: (sessionFile: string | undefined) => DanglingCause;
	applySessionOverrides: (conv: Conversation) => void;
	getClaimStore?: () => ClaimStore;
	conversationStreaming: (conv: Conversation) => boolean;
	parentExecution: (conv: Conversation) => { conv: Conversation } | undefined;
	convTranscript: (conv: Conversation) => Parameters<typeof extractTouches>[0];
	listProjectRunners?: (cwd: string) => { sessionFile?: string; title: string }[];
	notifyExternalClients?: (msg: {
		type: "notice";
		level: "info" | "warning" | "error";
		text: string;
		textEn?: string;
	}) => void;
}

/**
 * 在非流式 prompt 前检测并自愈悬挂的工具调用。
 * 返回 `false` 表示自动修复失败且已拒绝本次 prompt，调用方应直接 return。
 */
export async function healDanglingToolCallsBeforePrompt(
	deps: PiPromptPreflightDeps,
	conv: Conversation,
	s: AgentSession,
	clientTurnId: string | undefined,
	text: string,
): Promise<boolean> {
	if (s.isStreaming) return true;
	try {
		const live = s.agent.state.messages as unknown[];
		const dangling = Array.isArray(live) ? findDanglingToolCalls(live) : [];
		if (dangling.length > 0) {
			let healed = 0;
			try {
				const sm = s.sessionManager as unknown as {
					appendMessage?: (m: unknown) => void;
				};
				if (typeof sm?.appendMessage === "function") {
					for (const d of dangling) {
						sm.appendMessage({
							role: "toolResult",
							toolCallId: d.toolCallId,
							toolName: d.toolName,
							content: [
								{
									type: "text",
									text: danglingToolResultText(deps.danglingCauseFor(s.sessionFile)),
								},
							],
							isError: true,
							timestamp: Date.now(),
						});
						healed += 1;
					}
				}
			} catch {}
			if (healed === dangling.length && healed > 0) {
				conv.transcriptBlocked = false;
				try {
					await s.reload();
					deps.applySessionOverrides(conv);
				} catch {}
				deps.emit({
					type: "notice",
					level: "warning",
					text: `检测到上次运行残留的 ${dangling.length} 个无结果工具调用，已自动填入合成结果后继续。如任务未完成请重新执行该工具。`,
					textEn: `Found ${dangling.length} tool call(s) without results from the last run; synthetic results were inserted automatically before continuing. Re-run the tool if the task is incomplete.`,
				});
			} else {
				conv.transcriptBlocked = true;
				deps.emit({
					type: "notice",
					level: "error",
					text: `发送已拒绝：该对话的记录尾是一个没有结果的工具调用（上次运行被强制终止），且自动修复失败。请从历史记录重新打开该对话，或新建对话后重试。`,
					textEn: `Prompt refused: this transcript ends with a tool call that never got a result (last run was force-terminated) and auto-repair failed. Reopen it from history or start a new conversation.`,
				});
				deps.emitPromptRejected(conv, clientTurnId, text);
				deps.flushSnapshot();
				return false;
			}
		} else {
			conv.transcriptBlocked = false;
		}
	} catch {}
	return true;
}

/**
 * 同项目多会话并行运行提醒：检查同 cwd 其他在跑会话与文件认领冲突，
 * 向用户发 notice、向模型注入 `parallel-work-reminder` 隐藏消息，并通知外部窗口。
 */
export async function emitParallelWorkReminderIfNeeded(
	deps: PiPromptPreflightDeps,
	conv: Conversation,
	s: AgentSession,
	activeFile: string | undefined,
): Promise<void> {
	if (conv.isSubagent || s.isStreaming || deps.settingsSvc.current.parallelReminderEnabled === false) return;
	try {
		void deps.getClaimStore?.().touch(conv.id);
	} catch {}
	let projectClaims: { path: string; ownerConvId: string; ownerTitle: string; note?: string }[] = [];
	try {
		projectClaims = deps.getClaimStore?.().list(conv.cwd) ?? [];
	} catch {
		projectClaims = [];
	}
	const localRunners = [...deps.convs.values()]
		.filter((c) => c.id !== conv.id && c.cwd === conv.cwd && deps.conversationStreaming(c))
		.map((c) => {
			let label: string;
			if (c.isSubagent) {
				const parent = deps.parentExecution(c)?.conv;
				label = parent ? `本窗口「${parent.title}」的子代理「${c.title}」` : `本窗口子代理「${c.title}」`;
			} else {
				label = `本窗口「${c.title}」`;
			}
			return { label, touches: extractTouches(deps.convTranscript(c)) };
		});
	const externalRunners = (deps.listProjectRunners?.(conv.cwd) ?? []).filter(
		(r) => r.sessionFile === undefined || (activeFile !== undefined && resolve(r.sessionFile) !== activeFile),
	);
	const capItem = (st: string): string => (st.length <= 60 ? st : `${st.slice(0, 59)}…`);
	const noticeTitles = [...localRunners.map((r) => r.label), ...externalRunners.map((r) => `另一处「${r.title}」`)].map(
		capItem,
	);
	const aiItems = [
		...localRunners.map((r) => `${r.label}·${r.touches.length} files`),
		...externalRunners.map((r) => `另一处「${r.title}」·touches unknown`),
	].map(capItem);
	if (noticeTitles.length === 0) return;

	const shown = noticeTitles.slice(0, 3).join("、");
	const more = noticeTitles.length > 3 ? `等 ${noticeTitles.length} 处` : "";
	deps.emit({
		type: "notice",
		level: "info",
		text: `同项目并行提醒：${shown}${more}正在同一项目运行。你可以继续（适合改不同文件），改动同一文件前请先确认；拿不准就等它跑完。`,
		textEn: `Parallel-work notice: ${shown}${more ? " and more" : ""} running in the same project. You may continue (fine for different files); confirm before touching the same files, or wait for it to finish when unsure.`,
	});
	const mine = extractTouches(deps.convTranscript(conv));
	const othersClaims = projectClaims.filter((c) => c.ownerConvId !== conv.id);
	const myClaimed = matchClaims(
		mine,
		othersClaims.map((c) => ({
			path: c.path,
			ownerConvId: c.ownerConvId,
			ownerTitle: c.ownerTitle,
			claimedAt: 0,
			expiresAt: 0,
		})),
		conv.cwd,
	);
	const claimHitEn = myClaimed
		.slice(0, 3)
		.map((h) => `${h.touch.path} (claimed by ${h.claim.ownerTitle})`)
		.join("; ");
	const claimHitZh = myClaimed
		.slice(0, 3)
		.map((h) => `${h.touch.path}（${h.claim.ownerTitle}已认领）`)
		.join("、");
	const claimMore = myClaimed.length > 3 ? ` (+${myClaimed.length - 3})` : "";
	const claimsSummaryEn =
		othersClaims.length > 0
			? ` Claimed by others (steer clear): ${othersClaims
					.slice(0, 3)
					.map((c) => `${c.path} ("${c.ownerTitle}")`)
					.join("; ")}${othersClaims.length > 3 ? ` (+${othersClaims.length - 3})` : ""}.`
			: "";
	const claimsSummaryZh =
		othersClaims.length > 0
			? ` 对方认领（绕行）：${othersClaims
					.slice(0, 3)
					.map((c) => `${c.path}（「${c.ownerTitle}」）`)
					.join("、")}${othersClaims.length > 3 ? `（等 ${othersClaims.length - 3} 处）` : ""}。`
			: "";
	const clashes = localRunners
		.map((r) => ({ label: r.label, hits: intersectTouches(r.touches, mine) }))
		.filter((r) => r.hits.length > 0);
	const extNoteEn = externalRunners.length > 0 ? ` Touched files of external run(s) are unknown.` : "";
	const extNoteZh = externalRunners.length > 0 ? `外部运行的文件触碰未知。` : "";
	const canAsk = presetHasQuestionnaire(conv.agentPreset ?? deps.settingsSvc.current.defaultAgentPreset ?? "standard");
	const askClauseEn = canAsk ? "use ask_user_question when unsure " : "ask the user in your reply text when unsure ";
	const askClauseZh = canAsk ? "拿不准就用 ask_user_question 让用户选择：" : "拿不准就在回复正文里直接问用户：";
	let aiReminder: string;
	if (clashes.length === 0 && myClaimed.length === 0) {
		aiReminder =
			`(System reminder: ${aiItems.length} other run(s) [${aiItems.join("; ")}] ` +
			`are currently running in the same project directory. No file written by both you and them was detected, ` +
			`so working on different files in parallel is fine; before writing the same files or running project-wide ` +
			`commands, assess the conflict risk first, and ${askClauseEn}` +
			`(continue in parallel / wait / watch read-only).${extNoteEn}${claimsSummaryEn})\n` +
			`（系统提醒：同一项目另有 ${aiItems.length} 处运行（${shown}${more}）。未发现双方都写过的文件，` +
			`改不同文件可并行；动同一文件或跑全局命令前先评估冲突，${askClauseZh}` +
			`并行 / 等它跑完 / 只读围观。${extNoteZh}${claimsSummaryZh}）`;
	} else {
		const clashPartsEn = clashes.map((h) => `${h.label} — you both wrote: ${formatTouchesCompact(h.hits)}`);
		if (myClaimed.length > 0) {
			clashPartsEn.push(
				`⚠ you touched and others claimed: ${claimHitEn}${claimMore} — ask the user before touching these again`,
			);
		}
		const clashEn = clashPartsEn.join("; ");
		const clashPartsZh = clashes.map((h) => `⚠ ${h.label}双方都动过：${formatTouchesCompact(h.hits)}`);
		if (myClaimed.length > 0) {
			clashPartsZh.push(`⚠ 你动过、对方已认领：${claimHitZh}${claimMore} —— 动之前先问用户`);
		}
		const clashZh = clashPartsZh.join("；");
		aiReminder =
			`(System reminder: ${aiItems.length} other run(s) [${aiItems.join("; ")}] ` +
			`are currently running in the same project directory. ⚠ ${clashEn} — re-read these files before ` +
			`touching them again, and ${askClauseEn}` +
			`(continue in parallel / wait / watch read-only).${extNoteEn})\n` +
			`（系统提醒：同一项目另有 ${aiItems.length} 处运行（${shown}${more}）。` +
			`${clashZh} —— 再动这些文件前先读最新内容，${askClauseZh}` +
			`并行 / 等它跑完 / 只读围观。${extNoteZh}）`;
	}
	try {
		await s.sendCustomMessage(
			{
				customType: "parallel-work-reminder",
				content: [{ type: "text", text: aiReminder }],
				display: false,
			},
			{ deliverAs: "nextTurn" },
		);
	} catch {}
	if (externalRunners.length > 0) {
		deps.notifyExternalClients?.({
			type: "notice",
			level: "info",
			text: `同项目并行提醒：另一处在「${conv.cwd}」开始了对话（「${conv.title}」），可能与你正在跑的任务并行改动同一项目。`,
			textEn: `Parallel-work notice: another window started a conversation ("${conv.title}") in "${conv.cwd}", possibly editing the same project in parallel with your running task.`,
		});
	}
}

/** 中断与重试控制依赖接口 */
export interface PiPromptControlDeps {
	readonly convs: Map<string, Conversation>;
	getActiveConv: () => Conversation;
	conversationStreaming: (conv: Conversation) => boolean;
	quiesceBlocked: () => boolean;
	emit: (msg: ServerMessage) => void;
	flushSnapshot: (forceFull?: boolean) => void;
	interruptRun: (conv: Conversation, reason: string) => Promise<void>;
}

/** 硬中断当前活跃对话 */
export async function runPiAbort(deps: PiPromptControlDeps): Promise<void> {
	const conv = deps.getActiveConv();
	if (conv.activePromptAc) {
		conv.activePromptAc.abort();
		conv.activePromptAc = undefined;
	}
	if (Array.isArray((conv.session as unknown as { _pendingNextTurnMessages?: unknown[] })?._pendingNextTurnMessages)) {
		(conv.session as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
	}
	try {
		(conv.session as unknown as { clearQueue?: () => { steering: string[]; followUp: string[] } }).clearQueue?.();
	} catch (err) {
		console.error("[agent-service] clearQueue failed during abort:", err);
	}
	conv.queueSteering = [];
	conv.queueFollowUp = [];
	conv.queuedSteeringEntries = [];
	conv.queuedFollowUpEntries = [];
	conv.delivery?.removeKind("user-prompt");
	(conv as unknown as GoalConversation).deferredPrompts = undefined;
	conv.queuedSteeringRequestIds?.clear();
	// 「已提交未 streaming」也算在跑（issue #983）：prompt 的 preflight 窗口里 session 仍是 idle，
	// 旧判据会直接 return，停止按钮就静默失效。
	const isRunning = conv.promptInFlight === true || deps.conversationStreaming(conv) || !conv.session.isIdle;
	if (!isRunning) {
		deps.flushSnapshot();
		return;
	}
	await deps.interruptRun(conv, "已停止");
	deps.flushSnapshot();
}

/** 手动重试上一轮失败的模型请求 */
export async function runPiRetryLast(deps: PiPromptControlDeps, targetConversation?: Conversation): Promise<void> {
	const conv = targetConversation ?? deps.getActiveConv();
	if (targetConversation && deps.convs.get(conv.id) !== conv)
		throw new Error("Retry conversation is no longer available");
	const runtime = conv.runtime;
	const s = conv.session;
	const current = () => deps.convs.get(conv.id) === conv && conv.runtime === runtime && conv.session === s;

	try {
		if (deps.quiesceBlocked()) return;
		if (s.isStreaming) {
			deps.emit({
				type: "notice",
				level: "info",
				text: "对话正在生成中，无需重试",
				textEn: "The conversation is still generating — no need to retry",
			});
			return;
		}
		if (conv.retryState) {
			deps.emit({
				type: "notice",
				level: "info",
				text: "正在自动重试中，稍候即可",
				textEn: "Auto-retry is in progress — please wait",
			});
			return;
		}
		let failed: { errorMessage?: unknown; stopReason?: unknown } | null = null;
		try {
			const msgs = s.agent.state.messages;
			for (let i = msgs.length - 1; i >= 0; i--) {
				const m = msgs[i] as { role?: unknown; errorMessage?: unknown; stopReason?: unknown };
				if (m.role !== "assistant") continue;
				if ((typeof m.errorMessage === "string" && m.errorMessage.trim()) || m.stopReason === "error") {
					failed = m;
				}
				break;
			}
		} catch {}
		if (!failed) {
			deps.emit({
				type: "notice",
				level: "info",
				text: "没有可重试的失败：上一轮没有报错结束",
				textEn: "Nothing to retry: the last turn did not end with an error",
			});
			return;
		}
		conv.pendingTask = "手动重试上次失败的模型请求";
		// 重试也是一轮（issue #983）：提交时置在飞，避免投递门在窗口里判 idle 又开一轮。
		conv.promptInFlight = true;
		conv.runGeneration = (conv.runGeneration ?? 0) + 1;
		try {
			await s.sendCustomMessage(
				{
					customType: "manual-retry",
					content: [
						{
							type: "text",
							text: "（系统：用户点击了「重试」。请基于完整上下文重新发起上一次失败的模型请求，继续完成用户的任务。）",
						},
					],
					display: false,
				},
				{ triggerTurn: true },
			);
		} catch (err) {
			conv.promptInFlight = false;
			throw err;
		}
		if (!current()) return;
		conv.promptedSinceActive = true;
		conv.viewOnly = false;
		conv.lastActiveAt = Date.now();
		conv.lastSdkEventAt = Date.now();
		conv.stallNoticed = false;
	} catch (err) {
		deps.emit({
			type: "notice",
			level: "error",
			text: `手动重试失败：${(err as Error).message}`,
			textEn: `Manual retry failed: ${(err as Error).message}`,
		});
	}
	deps.flushSnapshot();
}
