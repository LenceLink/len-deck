/**
 * Universal prompt 的 AgentEventSink 构造器（从 universal-session.ts 拆分）。
 *
 * 只依赖 `UniversalPromptRunnerHost` 强类型宿主接口与纯工具函数，不反向 import universal-session.ts。
 */
import { randomUUID } from "node:crypto";
import { appendStreamingThinkingDelta, isAgyCodingEngineId } from "./agy/agy-session-helpers.js";
import {
	handleAgySubagentSpawned,
	parseUpdateStepsArgs,
	scheduleAgySessionTitleSync,
	type AgySessionAdapterHost,
} from "./agy/agy-session-adapter.js";
import { getAgyMagpieDualRoute, isMagpieGatewayModelId } from "../domains/agy-magpie-route.js";
import { stripAgyEnginePrefix } from "./drivers/agy.js";
import {
	extractAgySubagentSpawnInfo,
	extractPendingSubagentArgs,
	isAgyInvokeSubagentTool,
} from "./agy/agy-side-effects.js";
import { insertHookEventIntoStream } from "./hook-stream-anchor.js";
import { upsertStreamingToolCall } from "../domains/turn-normalizer.js";
import { recordToolPreEdit, isPotentialFileMutatingTool, scheduleLiveTurnDiff } from "../domains/turn-diff.js";
import { upsertTurnDiff } from "../domains/turn-diff-store.js";
import { clampThinkingLevelToAvailable } from "../model-admin.js";
import type { AgentEventSink, BaseAgentDriver, DriverHookEvent } from "./driver-base.js";
import type { QuestionResult } from "../pending-question.js";
import type { UniversalConversation } from "./universal-types.js";
import type {
	PlanStep,
	PlanStepStatus,
	QuestionAnswer,
	ServerMessage,
	UiContentBlock,
	UiMessage,
	UiTextBlock,
} from "../protocol.js";
import type {
	QuestionResponder,
	UniversalPromptRunnerHost,
	UniversalToolCallMeta,
	UniversalTurn,
} from "./universal-prompt-types.js";

export interface PromptSinkContext {
	turn: UniversalTurn;
	conv: UniversalConversation;
	turnDriver: BaseAgentDriver;
	isForeground: () => boolean;
}

/** 构造单轮执行的事件 sink：流式文本/思考/工具/审批/问卷/后台任务与收尾回调。 */
export function buildPromptEventSink(host: UniversalPromptRunnerHost, ctx: PromptSinkContext): AgentEventSink {
	const { turn, conv, turnDriver, isForeground } = ctx;
	const recordInvocationAnchor = (block: UiContentBlock) => {
		if (!turn.awaitingInvocationAnchor) return;
		turn.awaitingInvocationAnchor = false;
		turn.invocationAnchors.push({ startedAt: Date.now(), anchorBlock: block });
	};

	const sink: AgentEventSink = {
		onSessionStarted: (sessionId) => {
			if (sessionId) turn.driverSessionId = sessionId;
			host.setDriverSessionId(conv, sessionId);
			if (!conv.isEphemeral) host.store.queueWrite(turn.cwd, conv);
			// 新建会话首轮拿到 sessionId 后立即按需订阅自动标题推送，长对话运行中途即可实时出标题（绝不影响历史会话）
			if (
				turn.isFirstTurn &&
				sessionId &&
				!turn.titleSyncStarted &&
				typeof turnDriver.watchSessionTitle === "function" &&
				turnDriver.supportsSessionTitleSync?.() !== false
			) {
				turn.titleSyncStarted = true;
				turn.cancelTitleWatch = scheduleAgySessionTitleSync(host as unknown as AgySessionAdapterHost, {
					conv,
					turnCwd: turn.cwd,
					sessionId,
					watchTitle: turnDriver.watchSessionTitle.bind(turnDriver),
					...(typeof turnDriver.fetchSessionTitle === "function"
						? { fetchTitle: turnDriver.fetchSessionTitle.bind(turnDriver) }
						: {}),
				});
			}
		},
		onTurnStatus: (level, text) => {
			host.emitNotice(level, text, text);
		},
		onThinkingLevelsChanged: () => {
			const supported = host.getAvailableThinkingLevels(host.currentModel);
			if (supported.length > 0 && !supported.includes(host.thinkingLevel)) {
				host.thinkingLevel = clampThinkingLevelToAvailable(host.thinkingLevel, supported);
				if (typeof turnDriver.setThinkingLevel === "function") {
					turnDriver.setThinkingLevel(host.thinkingLevel);
				}
			}
			if (isForeground()) host.scheduleThrottledSnapshot();
		},
		onThinkingDelta: (delta: string) => {
			turn.streamingThinking += delta;
			const sm = turn.streamingMessage;
			if (!sm) return;
			host.recordStreamDeltaTiming(turn, conv, delta);
			const insertedBeforeText = appendStreamingThinkingDelta(turn, sm, delta, {
				driverId: turnDriver.id,
				finishActiveThinking: () => host.finishActiveThinking(turn),
				recordInvocationAnchor: (block) => recordInvocationAnchor(block as UiContentBlock),
			});
			if (insertedBeforeText) {
				if (isForeground()) {
					host.streamingThinking = turn.streamingThinking;
					host.scheduleThrottledSnapshot();
				} else {
					host.notifyPeerViewers?.(turn.cwd, conv.id);
				}
				return;
			}
			if (isForeground()) {
				host.streamingThinking = turn.streamingThinking;
				host.emitDelta({ type: "thinking_delta", delta });
			} else {
				host.emitPeerDeltaForTurn(turn, conv.id, { type: "thinking_delta", delta });
			}
		},
		onTextDelta: (delta: string) => {
			turn.streamingText += delta;
			const sm = turn.streamingMessage;
			if (!sm) return;
			host.recordStreamDeltaTiming(turn, conv, delta);
			// 正文开始吐字说明上一段思考已结束：之后到达的思考必须新起一块，不能续写进它前面那块
			host.finishActiveThinking(turn);
			turn.pendingThinkingBlock = null;
			const lastBlock = sm.content[sm.content.length - 1];
			if (lastBlock && lastBlock.type === "text" && !lastBlock.truncated) {
				(lastBlock as UiTextBlock).text += delta;
			} else {
				const textBlock: UiContentBlock = { type: "text", text: delta };
				sm.content.push(textBlock);
				recordInvocationAnchor(textBlock);
			}
			if (isForeground()) {
				host.streamingText = turn.streamingText;
				host.emitDelta({ type: "text_delta", delta });
			} else {
				host.emitPeerDeltaForTurn(turn, conv.id, { type: "text_delta", delta });
			}
		},
		onToolStart: (callId: string, toolName: string, args: Record<string, unknown>) => {
			const sm = turn.streamingMessage;
			if (!sm) return;
			host.finishActiveThinking(turn);
			recordToolPreEdit(turn.turnDiffCapture, toolName, args);
			// 记录工具调用元数据，供 onToolEnd 识别 agy / Claude 后台任务标题与命令
			const toolStartedAt = Date.now();
			host.toolCallMeta.set(callId, {
				name: toolName,
				summary: typeof args.toolSummary === "string" ? args.toolSummary : undefined,
				command:
					typeof args.CommandLine === "string"
						? args.CommandLine
						: typeof args.command === "string"
							? args.command
							: undefined,
				action: typeof args.Action === "string" ? args.Action : undefined,
				taskId: typeof args.TaskId === "string" ? args.TaskId : undefined,
				runInBackground: args.run_in_background === true,
				description: typeof args.description === "string" ? args.description : undefined,
				taskStopId: typeof args.task_id === "string" ? args.task_id : undefined,
				startedAt: toolStartedAt,
				...(isAgyInvokeSubagentTool(toolName) ? { subagentArgs: extractPendingSubagentArgs(args) ?? undefined } : {}),
			});
			// agy 的 run_command 超时转后台或 schedule 定时器启动后 ACP 可能不推文本，按需启动 transcript 轮询
			host.maybeStartAgyBgPollForTool(turnDriver, toolName, conv, turn.driverSessionId);
			// 将 agy 的 update_steps 或 Claude 的 TodoWrite 同步到现有 PlanBoard（保留原工具调用行）
			if (toolName === "update_steps" && Array.isArray(args.steps)) {
				const steps = parseUpdateStepsArgs(args.steps);
				host.applyPlanStepsToBoard(conv.id, turn, steps);
			} else if (toolName === "TodoWrite" && Array.isArray(args.todos)) {
				const steps: PlanStep[] = args.todos
					.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
					.map((item, idx) => {
						const rawStatus = String(item.status ?? "pending");
						const status: PlanStepStatus =
							rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "failed"
								? rawStatus
								: rawStatus === "completed" || rawStatus === "skipped"
									? "done"
									: "pending";
						const title =
							status === "in_progress" && typeof item.activeForm === "string" && item.activeForm.trim()
								? item.activeForm.trim()
								: String(item.content ?? item.title ?? "");
						return { id: `step-${idx + 1}`, title, status };
					})
					.filter((s) => s.title.length > 0);
				host.applyPlanStepsToBoard(conv.id, turn, steps);
			}
			host.markFirstToken(turn, conv, Date.now(), false);
			host.pauseStreamGenTiming(turn, conv);
			const usageUpdated = host.refreshLiveRequestUsage(turn, conv, false);
			if (!usageUpdated && isAgyCodingEngineId(turnDriver.id)) {
				// agy 可能在发出 tool_call 事件后才异步落盘 PLANNER_RESPONSE，延迟补查两次以免首轮缓存率与 t/s 滞后
				for (const delayMs of [150, 450]) {
					const timer = setTimeout(() => {
						if (host.disposed || (host.turn !== turn && host.bgTurns.get(conv.id) !== turn)) return;
						if (host.refreshLiveRequestUsage(turn, conv, true)) {
							if (host.turn === turn && host.activeConvId === conv.id) {
								host.scheduleThrottledSnapshot();
							} else {
								host.notifyPeerViewers?.(turn.cwd, conv.id);
							}
						}
					}, delayMs);
					timer.unref?.();
				}
			}
			upsertStreamingToolCall(sm.content, {
				id: callId,
				name: toolName,
				args,
			});
			if (toolName !== "hook" && turn.awaitingInvocationAnchor) {
				const tcBlock = sm.content.find((b) => b.type === "toolCall" && b.id === callId);
				if (tcBlock) recordInvocationAnchor(tcBlock);
			}
			if (isForeground()) host.scheduleThrottledSnapshot();
			else host.notifyPeerViewers?.(turn.cwd, conv.id);
		},
		onToolArgsUpdate: (callId: string, args: Record<string, unknown>, toolName?: string) => {
			const sm = turn.streamingMessage;
			if (!sm) return;
			const existed = sm.content.some((b) => b.type === "toolCall" && b.id === callId);
			if (!existed) return;
			upsertStreamingToolCall(sm.content, {
				id: callId,
				name: toolName,
				args,
			});
			if (toolName !== "hook" && turn.awaitingInvocationAnchor) {
				const tcBlock = sm.content.find((b) => b.type === "toolCall" && b.id === callId);
				if (tcBlock) recordInvocationAnchor(tcBlock);
			}
			if (isForeground()) host.scheduleThrottledSnapshot();
			else host.notifyPeerViewers?.(turn.cwd, conv.id);
		},
		onToolUpdate: (callId: string, outputDelta: string) => {
			if (!outputDelta) return;
			const sm = turn.streamingMessage;
			const matched = sm?.content.find((b) => b.type === "toolCall" && b.id === callId);
			const toolName =
				matched && matched.type === "toolCall" && typeof matched.name === "string" ? matched.name : "tool";
			const safeText = outputDelta.length > 64 * 1024 ? outputDelta.slice(outputDelta.length - 64 * 1024) : outputDelta;
			// agy-acp 转后台任务时会在 in_progress 阶段通过 onToolUpdate 推送 task id 与日志路径
			// 必须锚定在输出开头且 taskId 归属当前会话，避免 grep/read_file 读到日志文本时误判为后台任务
			const toolMeta = host.toolCallMeta.get(callId);
			if (host.onAgyToolUpdateBackgroundTask(conv, toolName, callId, safeText, toolMeta)) {
				// 工具转后台后即将开启下一轮模型调用，标记等待新一步锚点并记录因果下界
				turn.awaitingInvocationAnchor = true;
				if (matched && toolName !== "hook") {
					turn.lastCompletedToolBoundary = {
						block: matched,
						startedAt: toolMeta?.startedAt ?? Date.now(),
					};
				}
			}
			const deltaMsg: ServerMessage = {
				type: "tool_delta",
				conversationId: conv.id,
				seq: ++host.deltaSeq,
				toolCallId: callId,
				toolName,
				delta: safeText,
			};
			host.emitConvEvent(turn.cwd, conv.id, deltaMsg, { local: isForeground() });
		},
		onToolEnd: (callId: string, result: { output?: string; error?: string }) => {
			turn.inToolWait = false;
			if (conv.turnTiming) {
				conv.turnTiming.inToolWait = false;
			}
			host.refreshLiveRequestUsage(turn, conv, false);
			const text = result.output ?? result.error ?? "";
			const isError = Boolean(result.error);
			// 识别 agy 转后台任务与 manage_task kill，同步到现有 BgTasksModal
			const meta = host.toolCallMeta.get(callId);
			if (meta) {
				host.toolCallMeta.delete(callId);
				host.onAgyToolEndBackgroundTask(conv, text, meta);
				// Magpie 路由、agy-acp 或后台独立 driver（未绑定 externalSideEffectsListener）均在此复用统一建单挂流入口；
				// 仅当前台常规 ConnectRPC agy 驱动已由 dispatchAgySideEffects 触发时跳过，避免重复调用。
				const effectiveModel = turn.model || conv.lastModel || "";
				const isMagpieTurn = Boolean(
					getAgyMagpieDualRoute() && effectiveModel && isMagpieGatewayModelId(stripAgyEnginePrefix(effectiveModel)),
				);
				const isDetachedBgDriver = turnDriver !== (host as { driver?: BaseAgentDriver }).driver;
				if (
					!isError &&
					isAgyInvokeSubagentTool(meta.name) &&
					(turnDriver.id !== "agy" || isMagpieTurn || isDetachedBgDriver) &&
					(turn.driverSessionId || conv.driverSessionId)
				) {
					const parentSid = (turn.driverSessionId || conv.driverSessionId || "").trim();
					const spawnInfo = extractAgySubagentSpawnInfo(meta.name, text, meta.subagentArgs, callId);
					if (parentSid && spawnInfo) {
						handleAgySubagentSpawned(host as unknown as AgySessionAdapterHost, parentSid, spawnInfo, {
							turnModel: turn.model,
							driver: turnDriver as AgySessionAdapterHost["driver"],
						});
					}
				}
			}
			if (turn.turnDiffCapture && isPotentialFileMutatingTool(meta?.name)) {
				scheduleLiveTurnDiff(
					turn.turnDiffCapture,
					() => ({
						userMessageId: turn.userMessageId,
						anchorUserMessageId: turn.turnDiffAnchorUserMessageId ?? turn.userMessageId,
						userPreview: turn.userPreview,
					}),
					(liveDiff, liveTurnId) => {
						if (host.disposed) return;
						conv.turnDiffs = upsertTurnDiff(conv.turnDiffs, liveDiff, liveTurnId);
						if (host.activeConvId === conv.id) host.scheduleThrottledSnapshot();
						host.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
					},
				);
			}
			const existingPending = turn.pendingToolResults.find((m) => m?.toolCallId === callId);
			if (existingPending) {
				existingPending.content = [{ type: "text", text }];
				existingPending.isError = isError;
				host.markMessagesMutated(isForeground());
				if (!isForeground()) host.notifyPeerViewers?.(turn.cwd, conv.id);
				return;
			}
			const existingSaved = conv.messages.find((m) => m?.role === "toolResult" && m?.toolCallId === callId);
			if (existingSaved) {
				existingSaved.content = [{ type: "text", text }];
				existingSaved.isError = isError;
				if (!conv.isEphemeral) host.store.saveConversation(turn.cwd, conv);
				host.markMessagesMutated(isForeground());
				if (!isForeground()) host.notifyPeerViewers?.(turn.cwd, conv.id);
				return;
			}
			const toolMsg: UiMessage = {
				id: `t-${callId}`,
				role: "toolResult",
				toolCallId: callId,
				content: [{ type: "text", text }],
				isError,
				timestamp: Date.now(),
			};
			turn.pendingToolResults.push(toolMsg);
			if (meta?.name !== "hook") {
				turn.awaitingInvocationAnchor = true;
				const tcBlock = turn.streamingMessage?.content.find((b) => b.type === "toolCall" && b.id === callId);
				if (tcBlock) {
					turn.lastCompletedToolBoundary = {
						block: tcBlock,
						startedAt: meta?.startedAt ?? Date.now(),
					};
				}
			}
			if (isForeground()) host.scheduleThrottledSnapshot();
			else host.notifyPeerViewers?.(turn.cwd, conv.id);
		},
		onHookEvent: (hook: DriverHookEvent) => {
			const sm = turn.streamingMessage;
			if (!sm) return;
			const inserted = insertHookEventIntoStream(
				sm.content,
				turn.invocationAnchors,
				hook,
				turn.awaitingInvocationAnchor,
				turn.lastCompletedToolBoundary,
			);
			const existingPending = turn.pendingToolResults.find((m) => m?.toolCallId === hook.callId);
			if (!existingPending) {
				turn.pendingToolResults.push({
					id: `t-${hook.callId}`,
					role: "toolResult",
					toolCallId: hook.callId,
					content: [{ type: "text", text: hook.message }],
					isError: false,
					timestamp: hook.timestamp ?? Date.now(),
				});
			}
			if (inserted) {
				// 原地 splice 插入到正在流式的块之前，必须立刻 flushSnapshot 让前端同步新顺序；
				// 末尾正在吐字的 text/thinking 块保持在 content 末尾，后续 delta 无缝续写
				if (isForeground()) host.flushSnapshot();
				else host.notifyPeerViewers?.(turn.cwd, conv.id);
			}
		},
		onUserMessageChunk: (chunkText: string) => {
			// 识别 agy 后台任务完成/取消/失败等终态通知，及时从 BgTasksModal 移除
			host.onAgyUserMessageChunkBgCleanup(conv, chunkText);
			host.handleUserMessageChunk(turn, chunkText);
		},
		onContextUsageUpdate: (usage) => {
			if (typeof usage.contextWindow === "number" && usage.contextWindow > 0) {
				turn.contextWindow = usage.contextWindow;
			}
			host.applyContextUsageUpdate(conv, usage, turn.contextWindow);
			if (conv.turnTiming && typeof usage.ttftMs === "number" && usage.ttftMs >= 0) {
				turn.driverTtftMs = usage.ttftMs;
				conv.turnTiming.ttftMs = usage.ttftMs;
			}
			if (conv.turnTiming && typeof usage.genDurationMs === "number" && usage.genDurationMs > 0) {
				turn.driverGenDurationMs = usage.genDurationMs;
				conv.turnTiming.genDurationMs = usage.genDurationMs;
				conv.turnTiming.activeGenMs = usage.genDurationMs;
			}
			const effectiveGenMs = turn.driverGenDurationMs ?? turn.activeGenMs;
			if (conv.turnTiming && (usage.lastRequestUsage || usage.turnUsage || usage.stepUsages)) {
				if (usage.lastRequestUsage) conv.turnTiming.lastRequestUsage = usage.lastRequestUsage;
				if (usage.turnUsage) {
					conv.turnTiming.turnUsage = usage.turnUsage;
					if (usage.turnUsage.outputTokens > 0 && effectiveGenMs >= 100) {
						conv.turnTiming.outputTokens = usage.turnUsage.outputTokens;
						conv.turnTiming.tokensPerSec = Number(((usage.turnUsage.outputTokens * 1000) / effectiveGenMs).toFixed(1));
					}
				}
				if (usage.stepUsages) conv.turnTiming.stepUsages = usage.stepUsages;
				// codebuddy-acp 的 usage_update 会用同 requestId 覆盖前步，优先用 bili 样本保持实时分步与真实速度
				if ((conv.engine || host.engine || host.driver.id) === "codebuddy-acp") {
					host.refreshLiveRequestUsage(turn, conv, false);
				}
			} else {
				host.refreshLiveRequestUsage(turn, conv, false);
			}
			if (typeof usage.costUSD === "number" && Number.isFinite(usage.costUSD) && usage.costUSD >= 0) {
				if (!conv.stats) {
					conv.stats = {
						tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						cost: 0,
						contextUsage: { tokens: null, contextWindow: turn.contextWindow, percent: null },
					};
				}
				const prevLiveCost = turn.liveCostUSD ?? 0;
				const costDelta = usage.costUSD - prevLiveCost;
				if (costDelta !== 0) {
					conv.stats.cost = Math.max(0, conv.stats.cost + costDelta);
				}
				turn.liveCostUSD = usage.costUSD;
				if (conv.turnTiming) conv.turnTiming.costUSD = usage.costUSD;
			}
			if (
				conv.turnTiming &&
				conv.turnTiming.outputTokens &&
				conv.turnTiming.outputTokens > 0 &&
				effectiveGenMs >= 100
			) {
				conv.turnTiming.tokensPerSec = Number(((conv.turnTiming.outputTokens * 1000) / effectiveGenMs).toFixed(1));
			}
			if (isForeground()) host.scheduleThrottledSnapshot();
			else host.notifyPeerViewers?.(turn.cwd, conv.id);
		},
		onPlanUpdate: (entries) => {
			const steps: PlanStep[] = entries
				.filter((item) => item && typeof item.content === "string" && item.content.trim().length > 0)
				.map((item, idx) => {
					const rawStatus = String(item.status ?? "pending");
					const status: PlanStepStatus =
						rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "failed"
							? rawStatus
							: rawStatus === "completed" || rawStatus === "skipped"
								? "done"
								: "pending";
					return {
						id: `step-${idx + 1}`,
						title: item.content.trim(),
						status,
					};
				});
			host.applyPlanStepsToBoard(conv.id, turn, steps);
		},
		onBackgroundTasksUpdate: (tasks) => {
			host.syncAgyBackgroundTasks(conv.id, tasks, turn.cwd);
		},
		onTurnComplete: (meta) => {
			host.finalizeTurn(meta, turn);
		},
		onError: (err) => {
			const errText = typeof err === "string" ? err : err.message;
			if (isForeground()) {
				host.emitNotice("error", `执行出错: ${errText}`, `Execution error: ${errText}`);
			}
			host.finalizeTurn(undefined, turn, { errorMessage: `执行出错: ${errText}`, stopReason: "error" });
		},
		onSteerRejected: (rejectedText, reason) => {
			// 迟到拒绝时若已提交条目仍在 steeringQueue 中，降级回 followUp 队列避免消息丢失
			const trimmed = rejectedText.trim();
			const matched =
				turn.steeringQueue.find((q) => q.committed && (q.text === rejectedText || q.text.trim() === trimmed)) ??
				turn.steeringQueue.find((q) => q.committed);
			if (matched) {
				host.fallbackSteerToFollowUp(turn, matched.id, `插话未被引擎受理（${reason}），已自动降级为排队发送`);
				return;
			}
			if (isForeground()) {
				host.emitNotice(
					"warning",
					`插话未被引擎受理，请稍后重发：${reason}`,
					`Steer message rejected by engine: ${reason}`,
				);
			}
		},
		// Engine permission request (Claude Code `can_use_tool`) -> reuse the same
		// tool_approval_* messages the pi engine already drives the approval dialog with.
		// NOTE: 挂起的审批现在会写进 snapshot.pendingApproval/pendingApprovals，
		// 所以随后任何一次 snapshot 都不会再把弹窗抹掉（旧实现不写快照，才会被抹）。
		// An engine prompt has no durable rule store behind it, so the answer is always
		// one-shot: "always allow for this conversation" would be a lie (scopeless).
		supportsApproval: true,
		onApprovalRequest: (requestId, toolName, params, options) => {
			host.requestApproval(requestId, toolName, params, turnDriver, {
				idPrefix: "ua-",
				conversationId: conv.id,
				conversationTitle: conv.title,
				suggestions: options?.suggestions,
				disableEdit: options?.disableEdit,
			});
		},
		supportsQuestion: true,
		onQuestionRequest: (requestId, questions) => {
			host.requestQuestion(requestId, questions, turnDriver, {
				idPrefix: "uq-",
				conversationId: conv.id,
				conversationTitle: conv.title,
			});
		},
		onAskUserQuestions: (questions, signal) => {
			return new Promise((resolve) => {
				const reqId = `aq-${Date.now()}-${randomUUID().slice(0, 6)}`;
				let settled = false;
				const finish = (value: QuestionResult) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					resolve(value);
				};
				const onAbort = () => {
					const id = `uq-${reqId}`;
					if (host.pendingQuestions.delete(id)) {
						const retractedMsg: ServerMessage = { type: "question_retracted", id };
						const targetCwd = host.convCwdFor(conv.id);
						host.emitConvEvent(targetCwd, conv.id, retractedMsg, { local: true });
						host.emitQuestionQueue();
						void host.pushSessionsForCwd(host.cwd).catch(() => {});
						host.notifyPeerViewers?.(targetCwd, conv.id);
					}
					finish(null);
				};
				if (signal.aborted) {
					finish(null);
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
				// 复用通用 pendingQuestions / question_pending / resolveQuestion 链路
				const bridgeDriver: QuestionResponder = {
					respondQuestion: async (_requestId: string, answers: QuestionAnswer[], cancelled?: boolean) => {
						finish(cancelled ? null : answers);
						return true;
					},
				};
				host.requestQuestion(reqId, questions, bridgeDriver, {
					idPrefix: "uq-",
					conversationId: conv.id,
					conversationTitle: conv.title,
				});
			});
		},
	};
	return sink;
}

// 保持与原始 sink 相同的类型可见性，避免类型丢失。
export type { UniversalToolCallMeta, UniversalTurn };
