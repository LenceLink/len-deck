/**
 * Pi Prompt 执行、中断与重试协调器（Layer 2）。
 *
 * 承载 `prompt()`、`abort()`、`retryLast()` 完整流程，包括：
 * - Bot 私聊校验与租约互斥、入站投递门控与意图队列暂存；
 * - 附件/引用/`@` 提及构建、软上限预压缩、流式 steer/followUp 与空闲 runTurn；
 * - 硬中断（清队列 + `interruptRun`）与手动重试。
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONV_TITLE, RUN_TASK_CAP, truncRun } from "../agent-formatters.js";
import { buildAttachmentMessages } from "../attachments.js";
import { isPseudoClientId } from "../client-id-utils.js";
import type { ComposerDraftsStore } from "../composer-drafts.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { DeliveryMode } from "../conversation-delivery.js";
import type { ConversationViewerHub } from "../conversation-viewer-hub.js";
import { acquireBotChatLease, BOT_CHAT_ENTRY, botChatBusy, resolveBotChatBot } from "../device-center/bot-chat.js";
import type { BotExecutionCapability } from "../device-center/bot-execution.js";
import { scanAtMentions } from "../domains/attachments.js";
import { shouldDeferPromptForReview } from "../goal-review-gate.js";
import type { GoalConversation } from "../goal-service.js";
import type { ServerLang } from "../i18n.js";
import type { MarkerService } from "../marker-service.js";
import type { PromptAttachment, SamplingOverrides, ServerMessage, UiState } from "../protocol.js";
import { setConversationSamplingOverrides } from "../provider-payload-overrides.js";
import { createQueuedEntry, rollbackQueuedEntry } from "../queue-utils.js";
import { isRetiredSession, runTurn } from "../session-turns.js";
import { parseSlash, type SlashCommandsService } from "../slash-commands.js";
import { formatSubagentsCompletionNotice } from "../subagent-notify.js";
import type { TerminalManager } from "../terminals.js";
import { extractStreamingPayload, formatQuotedPrompt, formatStreamingPrompt, readTextQuote } from "../text-quote.js";
import { finishTurnTiming, startTurnTiming } from "../turn-timing.js";
import {
	emitParallelWorkReminderIfNeeded,
	healDanglingToolCallsBeforePrompt,
	runPiAbort,
	runPiRetryLast,
	type PiPromptControlDeps,
	type PiPromptPreflightDeps,
} from "./pi-prompt-preflight.js";

export { runPiAbort, runPiRetryLast };

/** Prompt 执行器依赖接口 */
export interface PiPromptRunnerDeps extends PiPromptPreflightDeps, PiPromptControlDeps {
	markerSvc: MarkerService;
	drafts: ComposerDraftsStore;
	slash: SlashCommandsService;
	getClientId: () => string;
	getActiveId: () => string;
	peekActive: () => Conversation | undefined;
	isDisposed: () => boolean;
	getLang: () => ServerLang;
	getClientBotExecution: () => BotExecutionCapability | undefined;
	getConversationViewers: () => ConversationViewerHub<Conversation, UiState> | undefined;
	botOf: (conversationId?: string) => BotExecutionCapability | undefined;
	memoryQuotaFor: (conversationId: string) => { beginTurn: () => void };
	assertSubagentWorktreeAdmission: (conv: Conversation) => void;
	deliveryModeOf: (conv: Conversation) => DeliveryMode;
	parkGatedPrompt: (conv: Conversation, text: string, attachments?: PromptAttachment[]) => boolean;
	drainSuspendedSubagents: (conv: Conversation) => Parameters<typeof formatSubagentsCompletionNotice>[0];
	markProjectConversationActivity: (cwd: string) => void;
	applyToolGating: (session: AgentSession) => void;
	dispatchToDelegate: (conv: Conversation, text: string) => Promise<boolean>;
	dispatchToGoalExecutor: (conv: Conversation, text: string, queue: boolean) => Promise<boolean>;
	emitNotice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	activeSessionFileResolved: () => string | undefined;
	findSessionOwner?: (file: string) => { title: string; isStreaming: boolean } | null | undefined;
	emitConversations: () => void;
	notificationTurn: (conv: Conversation) => { settled: boolean; error: boolean; aborted: boolean };
	findTerminalManager: (terminalId: string) => TerminalManager | undefined;
	prepareCanvasReference: (session: AgentSession, conv: Conversation) => void;
	triggerSoftCapCompactionIfExceeded: (conv: Conversation) => Promise<boolean>;
	consumeCancelledInFlightQueue: (
		conv: Conversation,
		kind: "steer" | "followUp",
		rawText: string,
		fullPromptText: string,
	) => boolean;
	startWorkspaceSnapshot: (conv: Conversation) => Promise<unknown> | undefined;
	releaseConversationClaims: (conv: Conversation) => void;
	notifyHomeConversations: (session: AgentSession) => void;
}

/** 执行一次用户/系统 prompt 投递 */
export async function runPiPrompt(
	deps: PiPromptRunnerDeps,
	text: string,
	attachments?: PromptAttachment[],
	queue = false,
	targetConversationOrTurnId?: Conversation | string,
	samplingOverrides?: SamplingOverrides,
	clientTurnIdOverride?: string,
): Promise<void> {
	const clientTurnId =
		clientTurnIdOverride ?? (typeof targetConversationOrTurnId === "string" ? targetConversationOrTurnId : undefined);
	const targetConversation = typeof targetConversationOrTurnId === "string" ? undefined : targetConversationOrTurnId;
	// 私聊会话的能力挂在会话上（`conv.bot`）；无头设备任务才有客户端级能力。
	(deps.botOf(targetConversation?.id) ?? deps.getClientBotExecution())?.assertActive();
	const conv = targetConversation ?? deps.getActiveConv();
	const clientId = deps.getClientId();
	// 记录本轮真正发起请求的 Web 客户端 ID；伪客户端（定时任务/代理）留空，确保无归属来源不触发提醒
	conv.lastTurnClientId = isPseudoClientId(clientId ?? "") ? undefined : clientId;
	if (samplingOverrides) setConversationSamplingOverrides(conv.id, samplingOverrides);
	// 私聊会话的能力挂在会话上（`conv.bot`），无头设备任务挂在客户端上：两处都要认。
	const botCapability = deps.botOf(conv.id);
	// 已开的私聊也要按"当前注册表"复核：Bot 可能刚被停用/删除，冻结的能力不能继续当授权用。
	if (conv.bot) {
		const currentBot = await resolveBotChatBot(conv.bot.bot.id);
		if (!currentBot) {
			deps.emit({
				type: "notice",
				level: "error",
				text: "这个智能体已停用或删除：这条私聊只能查看历史，不能再发言。",
				textEn: "This agent is disabled or deleted: this chat is read-only history and cannot continue.",
			});
			deps.emitPromptRejected(conv, clientTurnId, text);
			return;
		}
	}
	// 私聊发消息前做一次忙检查：群/设备任务在跑时让用户看到一句能懂的话，而不是并发抢同一个工作区。
	// 只查会话级绑定（conv.bot）；无头设备任务本身就是租约持有者，不能拦自己。
	if (conv.bot && !conv.session.isStreaming) deps.memoryQuotaFor(conv.id).beginTurn();
	if (conv.bot && botChatBusy(conv.bot.bot.id))
		throw new Error(
			"这个智能体正在执行任务：等它结束后再发。 / This agent is executing a task; send again after it finishes.",
		);
	if (botCapability && text.trimStart().startsWith("/"))
		throw new Error(
			"私聊不支持斜杠命令：需要压缩请用上下文压缩按钮，换模型请到设备中心改 Bot。 / Bot slash commands are disabled",
		);
	if (conv.nativeCli) {
		deps.emit({
			type: "notice",
			level: "error",
			text: "CLI 对话请通过终端发送输入",
			textEn: "Send CLI conversation input through its terminal",
		});
		deps.emitPromptRejected(conv, clientTurnId, text);
		return;
	}
	if (botCapability) {
		// 长会话里刚 promote/写入的记忆，这一轮就要出现在 system prompt 里（不是等重开）。
		await botCapability.refreshMemory();
		await botCapability.assertWorkspace(conv.cwd);
	}
	deps.assertSubagentWorktreeAdmission(conv);
	if (
		!botCapability &&
		conv.session.sessionManager
			?.getEntries?.()
			.some(
				(entry: { type?: string; customType?: string }) =>
					entry.type === "custom" && entry.customType === BOT_CHAT_ENTRY,
			)
	)
		throw new Error("Bot transcripts are inspection-only outside their execution capability");
	if (targetConversation && deps.convs.get(conv.id) !== conv) {
		throw new Error("Prompt conversation is no longer available");
	}
	// 串行化非流式 prompt() 的前置异步准备阶段，避免并发进入两条 prompt 时同时越过门禁并互相覆盖 activePromptAc/runGeneration
	while (!conv.session.isStreaming && conv.promptStartGate) {
		await conv.promptStartGate;
		if (deps.isDisposed() || deps.convs.get(conv.id) !== conv) {
			return;
		}
	}
	let releaseStartGate: (() => void) | undefined;
	let startGate: Promise<void> | undefined;
	const finishStartGate = () => {
		if (startGate && conv.promptStartGate === startGate) {
			conv.promptStartGate = undefined;
		}
		const rel = releaseStartGate;
		releaseStartGate = undefined;
		rel?.();
	};
	if (!conv.session.isStreaming) {
		startGate = new Promise<void>((resolve) => {
			releaseStartGate = resolve;
		});
		conv.promptStartGate = startGate;
	}
	try {
		if (deps.deliveryModeOf(conv) === "gated") {
			// 退役窗口（#958）：旧 session 已 dispose、新的还没绑上（force reset / reload 的换会话接缝）。
			// 此刻撞 SDK 只会换来一句英文 `SessionRetiredError`。这里**不**排队：这个窗口可能
			// 以 reset 失败告终（那时没有任何排空点），排了就成了一句看不见的承诺；如实说「正在重置」。
			if (isRetiredSession(conv.session)) {
				deps.emit({
					type: "notice",
					level: "warning",
					text: "对话正在重置：这条消息没有送出，等它恢复后再发一次。",
					textEn: "This conversation is being reset, so the message was not sent. Send it again once it is ready.",
				});
				deps.emitPromptRejected(conv, clientTurnId, text);
				return;
			}
			// 压缩期间 pi 的 prompt() 会直接抛英文异常。这里提前用一句话说清楚，
			// 不让用户看到 pi 抛出的那句英文异常。
			let compacting = !!conv.compaction;
			try {
				compacting = compacting || conv.session.isCompacting === true;
			} catch {}
			// 压缩只是「等一会儿就能投」的门：文本进意图队列，compaction_end 排空时自动开一轮。
			// 带附件/引用/图片、斜杠命令、派活路由不能在排空时重放，仍然如实拒绝。
			if (compacting && deps.parkGatedPrompt(conv, text, attachments)) return;
			deps.emitPromptRejected(conv, clientTurnId, text);
			const needsLiveContext = Boolean(attachments && attachments.length > 0) || (text ?? "").trim().startsWith("/");
			deps.emit({
				type: "notice",
				level: "warning",
				text: compacting
					? needsLiveContext
						? "上下文压缩进行中：带附件、引用或斜杠命令的消息无法排队，请等压缩结束后再发。"
						: "上下文压缩进行中，这条消息没有送出；等压缩结束后再发一次。"
					: "这个对话正在等回话或过户，暂时不能接收新消息；稍后再发。",
				textEn: compacting
					? needsLiveContext
						? "Context compaction is in progress: messages with attachments, quotes or slash commands cannot be queued — please resend them once compaction finishes."
						: "Context compaction is in progress, so this message was not sent. Send it again once compaction finishes."
					: "This conversation is waiting on a reply or being transferred and cannot accept new messages right now; try again shortly.",
			});
			return;
		}
		conv.autonomousTurnsWithoutUser = 0;
		conv.consecutiveIdleWakeTurns = 0;
		conv.recentWakeSubagentIds = [];
		conv.wakeReason = "user";
		conv.wakeTurnHadAction = undefined;

		const bufferedSubagents = deps.drainSuspendedSubagents(conv);
		const rawTrimmed = (text ?? "").trim();
		const hasAttachments = Boolean(attachments && attachments.length > 0);
		if (bufferedSubagents.length > 0) {
			const bufferedNotice = formatSubagentsCompletionNotice(bufferedSubagents, deps.getLang());
			if (!rawTrimmed && !hasAttachments) {
				text = bufferedNotice;
			} else {
				const prefixZh = `[在自动唤醒挂起期间已完成的子代理通知]：\n\n${bufferedNotice}\n\n---\n[用户最新指令]：\n`;
				const prefixEn = `[Buffered subagent completion notice(s) during suspended auto-wake]:\n\n${bufferedNotice}\n\n---\n[User instruction]:\n`;
				text = `${deps.getLang() === "zh" ? prefixZh : prefixEn}${text}`;
			}
		}

		const trimmedText = (text ?? "").trim();
		if (!trimmedText && !hasAttachments) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: "发送已忽略：提示词为空且未附带文件或上下文引用。",
				textEn: "Prompt ignored: text is empty and no attachments were provided.",
			});
			deps.emitPromptRejected(conv, clientTurnId, text);
			deps.flushSnapshot();
			return;
		}

		deps.markProjectConversationActivity(conv.cwd);

		const promptAc = new AbortController();
		conv.activePromptAc = promptAc;
		// 轮次身份（issue #983）：本函数跨多次 await，收尾前必须能证明「这一轮还是我的」。
		// 只有真正提交轮次时才自增代次（早退的斜杠命令等不碰它，否则会把在跑的轮次误判成陈旧）。
		const turnRuntime = conv.runtime;
		let turnGeneration = -1;
		const isCurrentTurn = (): boolean =>
			turnGeneration >= 0 &&
			!deps.isDisposed() &&
			conv.runtime === turnRuntime &&
			conv.runGeneration === turnGeneration;
		deps.markerSvc.clearActions(conv.id);
		if (conv.planMode === true) {
			deps.applyToolGating(conv.session);
		}
		if (conv.delegateMode === true && (await deps.dispatchToDelegate(conv, text))) {
			deps.emitPromptRejected(conv, clientTurnId, text);
			conv.presetLocked = true;
			return;
		}
		if (await deps.dispatchToGoalExecutor(conv, text, queue)) {
			deps.emitPromptRejected(conv, clientTurnId, text);
			conv.presetLocked = true;
			return;
		}
		if (
			shouldDeferPromptForReview({
				queue,
				text,
				hasAttachments: !!attachments && attachments.length > 0,
				awaitingVerdict: (conv as unknown as GoalConversation | undefined)?.awaitingVerdict != null,
			})
		) {
			const gc = conv as unknown as GoalConversation;
			(gc.deferredPrompts ??= []).push(text);
			// 审查结束前不会落账：先把回显标成「已入队」，否则 15 秒 TTL 会让气泡先消失再冒出来。
			deps.emit({ type: "prompt_queued", conversationId: conv.id, text: (text ?? "").trim() });
			deps.emit({
				type: "notice",
				level: "info",
				text: "审查回合进行中，你的消息已排队（审查结束后自动发送，不会打断审查）。",
				textEn:
					"A review round is running; your message is queued and will be sent automatically when it ends (without interrupting the review).",
			});
			deps.flushSnapshot();
			return;
		}
		if (
			!queue &&
			!text.trim().startsWith("/") &&
			!!attachments &&
			attachments.length > 0 &&
			(conv as unknown as GoalConversation | undefined)?.awaitingVerdict != null
		) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: "审查回合进行中：带附件/图片的消息请等审查结束后再发（文本草稿已保留）。",
				textEn:
					"A review round is running; please resend messages with attachments/images after it ends (your draft is kept).",
			});
			deps.flushSnapshot();
			return;
		}
		try {
			deps.drafts.clear(conv.session.sessionId);
			deps.getConversationViewers()?.invalidate(conv);
		} catch {
			deps.emitNotice(
				"warning",
				"消息将继续发送，但已发送草稿未能从磁盘清理。",
				"The message will still be sent, but its saved draft could not be cleared.",
			);
		}
		const s = conv.session;
		let botTurnLease: { release(): void } | undefined;
		try {
			// 私聊回合与群任务共用同一把 Bot 租约：同一 Bot 不并发。
			// 群任务侧遇 BOT_BUSY 会有界等待（runtime 最多 2 分钟），所以这里不必排队。
			if (conv.bot && !s.isStreaming) {
				try {
					botTurnLease = await acquireBotChatLease(conv.bot.bot.id);
				} catch (error) {
					const busy = (error as { code?: string } | undefined)?.code === "BOT_BUSY";
					throw new Error(
						busy
							? "这个智能体正在执行任务：等它结束后再发。 / This agent is executing a task; send again after it finishes."
							: (error as Error).message,
					);
				}
			}
			const slash = parseSlash(text);
			if (slash && (await deps.slash.exec(slash.name, slash.args))) {
				deps.flushSnapshot();
				return;
			}
			if (deps.quiesceBlocked()) {
				deps.emitPromptRejected(conv, clientTurnId, text);
				return;
			}

			conv.presetLocked = true;
			if (conv.transcriptBlocked && !s.isStreaming) {
				deps.emit({
					type: "notice",
					level: "error",
					text: `发送已拒绝：该对话的记录尾是一个没有结果的工具调用（上次运行被强制终止），且自动修复失败。请从历史记录重新打开该对话，或新建对话后重试。`,
					textEn: `Prompt refused: this transcript ends with a tool call that never got a result (last run was force-terminated) and auto-repair failed. Reopen it from history or start a new conversation.`,
				});
				deps.emitPromptRejected(conv, clientTurnId, text);
				deps.flushSnapshot();
				return;
			}
			const healedOk = await healDanglingToolCallsBeforePrompt(deps, conv, s, clientTurnId, text);
			if (!healedOk) return;
			const activeFile = deps.activeSessionFileResolved();
			if (activeFile) {
				const owner = deps.findSessionOwner?.(activeFile);
				if (owner && owner.isStreaming) {
					deps.emit({
						type: "notice",
						level: "warning",
						text: `发送已拦截：该对话正在另一处运行中（「${owner.title}」）。请等它结束后再发，或回到原窗口继续 —— 否则两个 agent 会同时写同一份记录，其中一支事后不可见。`,
						textEn: `Prompt blocked: this conversation is running in another window ("${owner.title}"). Wait for it to finish or continue there — two writers on one transcript would leave one run permanently invisible.`,
					});
					deps.emitPromptRejected(conv, clientTurnId, text);
					deps.flushSnapshot();
					return;
				}
			}
			await emitParallelWorkReminderIfNeeded(deps, conv, s, activeFile);

			conv.pendingTask = text.trim() ? truncRun(text.trim(), RUN_TASK_CAP) : undefined;
			if (conv.title === DEFAULT_CONV_TITLE && text.trim() && !conv.session.sessionName?.trim()) {
				const trimmed = text.trim().replace(/\s+/g, " ");
				conv.title = trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed;
				deps.emitConversations();
			}
			startTurnTiming(conv);
			conv.promptInFlight = true;
			conv.runGeneration = (conv.runGeneration ?? 0) + 1;
			turnGeneration = conv.runGeneration;
			deps.notificationTurn(conv);
			conv.viewOnly = false;
			deps.flushSnapshot();
			const scan = scanAtMentions(trimmedText, conv.cwd, [], attachments ?? []);
			const effectiveAttachments =
				scan.detectedAttachments.length > 0 ? [...(attachments ?? []), ...scan.detectedAttachments] : attachments;
			const streamingQuotes = s.isStreaming
				? (effectiveAttachments ?? [])
						.filter((a) => a.mode === "quote")
						.map((a) => readTextQuote(a.quote))
						.filter((q) => q !== null)
				: [];
			const nonQuoteAttachments = streamingQuotes.length
				? effectiveAttachments?.filter((a) => a.mode !== "quote")
				: effectiveAttachments;
			const asides =
				nonQuoteAttachments && nonQuoteAttachments.length > 0
					? await buildAttachmentMessages(
							{
								cwd: conv.cwd,
								clientId,
								emit: (msg) => deps.emit(msg),
								settings: deps.settingsSvc.current,
								session: s,
								getLang: () => deps.getLang(),
								resolveTerminal: (terminalId) =>
									deps
										.findTerminalManager(terminalId)
										?.list()
										.find((item) => item.id === terminalId),
							},
							nonQuoteAttachments,
						)
					: [];
			if (promptAc.signal.aborted) {
				conv.activePromptAc = undefined;
				deps.emit({
					type: "notice",
					level: "warning",
					text: `消息未送达：该对话已被关闭或运行已被停止`,
					textEn: `Message not delivered: the conversation was closed or the run was stopped`,
				});
				return;
			}

			if (asides.some((aside) => (aside.message.details as { mode?: string } | undefined)?.mode === "canvas")) {
				deps.prepareCanvasReference(s, conv);
			}

			if (!s.isStreaming) {
				await deps.triggerSoftCapCompactionIfExceeded(conv);
			}

			if (promptAc.signal.aborted) {
				conv.activePromptAc = undefined;
				if (Array.isArray((s as unknown as { _pendingNextTurnMessages?: unknown[] })._pendingNextTurnMessages)) {
					(s as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
				}
				deps.emit({
					type: "notice",
					level: "warning",
					text: `消息未送达：该对话已被关闭或运行已被停止`,
					textEn: `Message not delivered: the conversation was closed or the run was stopped`,
				});
				return;
			}
			conv.activePromptAc = undefined;
			if (conv.id !== deps.getActiveId()) {
				deps.emit({
					type: "notice",
					level: "info",
					text: `消息已投递到「${conv.title}」——你刚切换了对话，它不在当前对话里`,
					textEn: `Message delivered to "${conv.title}" — you switched conversations before it landed`,
				});
			}

			const mainSupportsVision = s.model?.input?.includes("image") ?? false;
			const modelLabel = s.model?.name ?? s.model?.id ?? "unknown";

			const deliverStreamingPrompt = async () => {
				if (Array.isArray((s as unknown as { _pendingNextTurnMessages?: unknown[] })._pendingNextTurnMessages)) {
					(s as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
				}

				const { promptImages, textAsides, imageNames, quotes } = extractStreamingPayload(
					asides,
					streamingQuotes,
					mainSupportsVision,
					modelLabel,
				);

				const kind = queue ? "followUp" : "steer";
				const fullPromptText = formatStreamingPrompt(text, textAsides, quotes, imageNames);
				if (deps.consumeCancelledInFlightQueue(conv, kind, text, fullPromptText)) {
					deps.flushSnapshot();
					return;
				}
				const entry = createQueuedEntry(fullPromptText, {
					images: promptImages.length > 0 ? promptImages : undefined,
					attachments: effectiveAttachments,
				});
				if (kind === "steer") {
					(conv.queuedSteeringEntries ??= []).push(entry);
				} else {
					(conv.queuedFollowUpEntries ??= []).push(entry);
				}
				try {
					deps.assertSubagentWorktreeAdmission(conv);
					await runTurn(s, fullPromptText, {
						streamingBehavior: kind,
						images: promptImages.length > 0 ? promptImages : undefined,
					});
				} catch (err) {
					if (kind === "steer") {
						conv.queuedSteeringEntries = rollbackQueuedEntry(conv.queuedSteeringEntries ?? [], fullPromptText);
					} else {
						conv.queuedFollowUpEntries = rollbackQueuedEntry(conv.queuedFollowUpEntries ?? [], fullPromptText);
					}
					throw err;
				}
			};

			if (s.isStreaming) {
				await deliverStreamingPrompt();
			} else {
				let attIdx = 0;
				for (const aside of asides) {
					let message = aside.message;
					if (clientTurnId && message.customType === "file") {
						const baseDetails =
							typeof message.details === "object" && message.details !== null
								? (message.details as Record<string, unknown>)
								: {};
						message = {
							...message,
							details: { ...baseDetails, clientTurnId, clientAttachmentIndex: attIdx++ },
						};
					}
					await s.sendCustomMessage(message, { deliverAs: "nextTurn" });
				}

				if (s.isStreaming) {
					await deliverStreamingPrompt();
					return;
				}

				const snapshotPromise = deps.startWorkspaceSnapshot(conv);
				conv.activeClientTurnId = clientTurnId;
				// 即将进入真实 runTurn，释放前置启动门禁，允许流式期间的 steer/followUp 正常进入
				finishStartGate();
				try {
					deps.assertSubagentWorktreeAdmission(conv);
					await runTurn(s, formatQuotedPrompt(text, streamingQuotes));
				} finally {
					if (conv.activeClientTurnId === clientTurnId) {
						conv.activeClientTurnId = undefined;
					}
					if (conv.pendingWorkspaceSnapshot === snapshotPromise) {
						conv.pendingWorkspaceSnapshot = undefined;
					}
				}
			}
		} catch (err) {
			if (isCurrentTurn()) {
				Object.assign(conv.notificationTurn ?? deps.notificationTurn(conv), {
					settled: true,
					error: !conv.activePromptAc?.signal.aborted,
					aborted: !!conv.activePromptAc?.signal.aborted,
				});
				conv.activePromptAc = undefined;
				if (!conv.session.isStreaming) finishTurnTiming(conv);
				if (
					Array.isArray((conv.session as unknown as { _pendingNextTurnMessages?: unknown[] })?._pendingNextTurnMessages)
				) {
					(conv.session as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages = [];
				}
			}
			deps.emit({
				type: "notice",
				level: "error",
				text: `提示发送失败：${(err as Error).message}`,
				textEn: `Failed to send prompt: ${(err as Error).message}`,
			});
		} finally {
			finishStartGate();
			try {
				botTurnLease?.release();
			} catch {}
			// 陈旧续体不得改新轮的状态（issue #983）：只清自己的刹车，不碰 promptInFlight / 计时 / 认领。
			if (isCurrentTurn()) {
				conv.promptInFlight = false;
				if (!conv.session.isStreaming && !conv.retryState) {
					finishTurnTiming(conv);
					if (conv.session.isIdle) deps.releaseConversationClaims(conv);
				}
			}
			deps.notifyHomeConversations(s);
			deps.emitConversations();
			if (deps.peekActive() === conv) deps.flushSnapshot();
		}
		conv.promptedSinceActive = true;
		conv.viewOnly = false;
		conv.lastActiveAt = Date.now();
		conv.lastSdkEventAt = Date.now();
		conv.stallNoticed = false;
		deps.flushSnapshot();
	} finally {
		finishStartGate();
	}
}
