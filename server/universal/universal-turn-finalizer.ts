/**
 * UniversalSession 回合收尾逻辑（从 universal-session.ts 拆出）。
 *
 * 仅依赖 `UniversalTurnFinalizerHost` 显式宿主接口与纯工具函数，不反向 import universal-session.ts。
 * 收尾明确分为两段：
 * - 主收口路径（同步完成）：流式消息落盘 → 用量/统计结算 → 状态归位 → 落盘与队列派发 → deliveryGate 收尾；
 * - 独立非阻塞后置阶段（runPostTurnSideEffects）：标题同步、用量补刷、turn diff、marker、模型补拉与 transcript 监听。
 */
import { randomUUID } from "node:crypto";
import { finishTurnTiming } from "../turn-timing.js";
import {
	computeNormalizedContextUsage,
	normalizeTurnUsage,
	reconcileHangingToolCallsOnTurnEnd,
} from "../domains/turn-normalizer.js";
import { normalizePathKey } from "../client-state.js";
import { createQueuedEntry, type QueuedMessageEntry } from "../queue-utils.js";
import { createLogger } from "../logger.js";
import { classifyModelError, modelErrorReport } from "../model-error.js";
import { formatMessageModelForEngine } from "./universal-model-stats.js";
import type { AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import type { PlanState, PromptAttachment, UiMessage } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import type { UniversalPromptCallOpts, UniversalTurn } from "./universal-prompt-types.js";
import type { DriverHookHost, DriverSessionHooks } from "./driver-session-hooks.js";
import type { DriverFactory } from "./universal-service.js";
import { runPostTurnSideEffects, type PostTurnSideEffectsHost } from "./universal-turn-post-effects.js";

const sessionLog = createLogger("universal-session");

/** 回合收尾所需的最小宿主视图：仅暴露 finalizeTurn 实际读写的状态与回调 */
export interface UniversalTurnFinalizerHost extends PostTurnSideEffectsHost {
	readonly cwd: string;
	readonly engine: string;
	readonly activeConv: UniversalConversation;
	turn: UniversalTurn | null;
	turnConvId: string | null;
	readonly bgTurns: Map<string, UniversalTurn>;
	readonly conversations: Map<string, UniversalConversation>;
	readonly store: {
		queueWrite(cwd: string, conv: UniversalConversation): void;
	};
	readonly convStateStore: {
		readonly convPlans: Map<string, PlanState>;
		getPlanVersion(convId: string): number;
		deletePlan(convId: string): void;
	};
	readonly deliveryGate: { onTurnFinalized(conv: UniversalConversation): void };
	readonly deferredFollowUpTimers: Map<string, ReturnType<typeof setTimeout>>;
	readonly driverFactory?: DriverFactory;
	readonly hookHost: DriverHookHost;
	currentModel: string;
	switchingProject: boolean;
	abortPromise: Promise<void> | null;
	pendingResumeConvId: string | null;
	pendingModelRestoreConvId: string | null;
	isStreaming: boolean;
	streamingMessage: UiMessage | null;
	streamingThinking: string;
	streamingText: string;
	pendingToolResults: UiMessage[];
	readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	finishActiveThinking(turn: UniversalTurn): void;
	clearSnapshotTimer(): void;
	cancelPendingQuestions(reason: string, convId?: string): void;
	denyPendingApprovals(reason: string, convId?: string): void;
	resolveCurrentModelContextWindow(): number;
	refreshLiveRequestUsage(turn: UniversalTurn, conv: UniversalConversation, force?: boolean): boolean;
	setDriverSessionId(conv: UniversalConversation | null | undefined, sessionId: string | undefined): void;
	pushSlashCommands(): Promise<void>;
	hasRunningBgTaskForConv(conv: UniversalConversation): boolean;
	clearPlanClearTimer(convId: string): void;
	emitPlanUpdated(convId: string, plan: PlanState | null, cwd?: string): void;
	refreshBgTasks(): void;
	extractLastStreamingAssistantStepUsage(
		conv: UniversalConversation | null | undefined,
	): { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	isConvStreaming(convId: string): boolean;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	unshiftFollowUpQueue(convId: string, entries: QueuedMessageEntry[]): void;
	shiftFollowUpQueue(convId: string): QueuedMessageEntry | undefined;
	clearDeferredFollowUpTimer(convId: string): void;
	restoreConversationModel(
		conv: UniversalConversation,
		opts?: { silent?: boolean; flushAfter?: boolean },
	): Promise<void>;
	attachBgTurnToForeground(convId: string, disposeCurrentDriver?: boolean): UniversalTurn | null;
	prompt(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConvOrTurnId?: UniversalConversation | string,
		rebuiltContext?: string,
		opts?: UniversalPromptCallOpts,
	): Promise<void>;
}

export function finalizeUniversalTurn(
	host: UniversalTurnFinalizerHost,
	meta?: AgentTurnMeta,
	targetTurn?: UniversalTurn,
	opts?: { errorMessage?: string; stopReason?: string; aborted?: boolean },
): void {
	const turn = targetTurn ?? host.turn;
	if (!turn) return;
	host.finishActiveThinking(turn);
	const isFg = host.turn === turn;
	if (isFg) {
		host.clearSnapshotTimer();
		host.turn = null;
		host.turnConvId = null;
	} else {
		if (host.bgTurns.get(turn.conv.id) === turn) {
			host.bgTurns.delete(turn.conv.id);
		}
	}
	// 正常结束时，steeringQueue 中所有尚未收到 user_message_chunk 落气泡的条目（含已提交但刚好撞上本轮结束未被消费的插话）
	// 一律按原序转入 followUp 队列自动续跑，避免静默丢失；异常结束时保留未提交条目进 followUp 队列；
	// 用户手动停止（aborted）时未提交条目由前端 handleAbort 回填输入框草稿，不再塞入 followUp 队列。
	const pendingUncommittedSteers = !opts?.aborted
		? opts?.errorMessage
			? turn.steeringQueue.filter((item) => !item.committed)
			: [...turn.steeringQueue]
		: [];
	// 停止或异常结束时，保留已提交但尚未收到 user_message_chunk 落气泡的插话，避免静默丢失
	const orphanCommittedSteers =
		opts?.aborted || opts?.errorMessage ? turn.steeringQueue.filter((item) => item.committed) : [];
	clearTurnSteeringTimers(turn);
	turn.steeringQueue = [];
	const conv = turn.conv;
	host.cancelPendingQuestions(opts?.aborted ? "aborted" : "turn_finished", conv.id);
	host.denyPendingApprovals(opts?.aborted ? "aborted" : "turn_finished", conv.id);
	const turnDriver = turn.driver;
	const turnModel = meta?.model ?? turn.model ?? host.currentModel;
	// 仅允许剥离单层 provider 前缀（如 agy/gemini-neon-medium → gemini-neon-medium），并做 trim 与大小写归一
	const stripSingleProviderPrefix = (id: string): string => {
		const trimmed = id.trim().toLowerCase();
		const idx = trimmed.indexOf("/");
		return idx > 0 ? trimmed.slice(idx + 1) : trimmed;
	};
	const expectedNorm = turn.model?.trim().toLowerCase() ?? "";
	const actualNorm = meta?.model?.trim().toLowerCase() ?? "";
	const modelEquivalent =
		!expectedNorm ||
		!actualNorm ||
		expectedNorm === actualNorm ||
		stripSingleProviderPrefix(expectedNorm) === actualNorm ||
		expectedNorm === stripSingleProviderPrefix(actualNorm);
	if (!modelEquivalent) {
		sessionLog.warn("model_drift", {
			convId: conv.id,
			sid: conv.driverSessionId || undefined,
			expected: turn.model,
			actual: meta?.model,
		});
	}
	const turnWin =
		meta?.contextWindow ?? meta?.usage?.contextWindow ?? turn.contextWindow ?? host.resolveCurrentModelContextWindow();
	const streamMsg = turn.streamingMessage;

	if (streamMsg) {
		// 记录本轮助手回复实际总耗时（毫秒）、TTFT 与纯活跃生成速率（OTPS），供前端持久化展示
		const nowTs = Date.now();
		if (turn.segStartAt != null) {
			turn.activeGenMs += Math.max(0, nowTs - turn.segStartAt);
			turn.segStartAt = null;
			turn.segLastAt = null;
		}
		const startTs = conv.turnTiming?.startedAt ?? streamMsg.timestamp ?? nowTs;
		if (typeof streamMsg.durationMs !== "number") {
			streamMsg.durationMs = Math.max(0, nowTs - startTs);
		}
		const firstTokenAt = conv.turnTiming?.firstTokenAt ?? turn.firstTokenAt ?? streamMsg.firstTokenAt ?? null;
		if (typeof turn.driverTtftMs === "number") {
			streamMsg.ttftMs = turn.driverTtftMs;
		} else if (firstTokenAt) {
			streamMsg.ttftMs = Math.max(0, firstTokenAt - startTs);
		}
		const genDurationMs =
			typeof turn.driverGenDurationMs === "number"
				? turn.driverGenDurationMs
				: firstTokenAt
					? turn.activeGenMs > 0
						? turn.activeGenMs
						: Math.max(0, nowTs - firstTokenAt)
					: 0;
		if (genDurationMs > 0) {
			streamMsg.genDurationMs = genDurationMs;
		}
		const isReliableGenSpan = (genMs: number) =>
			typeof turn.driverGenDurationMs === "number"
				? genMs >= 250
				: genMs >= 250 && (turn.streamChunkCount >= 2 || genMs >= 500);
		if (meta?.usage) {
			const u = meta.usage;
			const turnCostUSD = meta.costUSD ?? u.costUSD;
			const outTok = u.outputTokens ?? 0;
			streamMsg.usage = {
				inputTokens: u.inputTokens ?? 0,
				outputTokens: outTok,
				cacheReadTokens: u.cacheReadTokens ?? 0,
				cacheWriteTokens: u.cacheWriteTokens ?? 0,
				...(typeof turnCostUSD === "number" ? { costUSD: turnCostUSD } : {}),
			};
			const genMs = streamMsg.genDurationMs ?? 0;
			// 仅当活跃流式跨度可靠（>=250ms 且有增量跨度或存在服务端原生 genDurationMs）时计算 tok/s
			if (outTok > 0 && isReliableGenSpan(genMs)) {
				streamMsg.tokensPerSec = Number((outTok / (genMs / 1000)).toFixed(1));
			} else {
				delete streamMsg.tokensPerSec;
			}
			if (conv.turnTiming) {
				conv.turnTiming.outputTokens = outTok;
				conv.turnTiming.inToolWait = false;
				if (typeof streamMsg.ttftMs === "number") conv.turnTiming.ttftMs = streamMsg.ttftMs;
				if (genMs > 0) {
					conv.turnTiming.genDurationMs = genMs;
					conv.turnTiming.activeGenMs = genMs;
				}
				if (typeof streamMsg.tokensPerSec === "number") conv.turnTiming.tokensPerSec = streamMsg.tokensPerSec;
				else delete conv.turnTiming.tokensPerSec;
			}
			// 以本轮实际执行模型为准，避免 streamMsg.model 残留旧值而 conv.lastModel 被覆盖造成分裂
			streamMsg.model = formatMessageModelForEngine(turnModel || streamMsg.model, host.engine);
		} else if (conv.turnTiming) {
			conv.turnTiming.inToolWait = false;
			if (typeof streamMsg.ttftMs === "number") conv.turnTiming.ttftMs = streamMsg.ttftMs;
			if (typeof streamMsg.genDurationMs === "number") {
				conv.turnTiming.genDurationMs = streamMsg.genDurationMs;
				conv.turnTiming.activeGenMs = streamMsg.genDurationMs;
			}
		}
		if (conv.turnTiming) {
			host.refreshLiveRequestUsage(turn, conv, true);
			if (Array.isArray(conv.turnTiming.stepUsages) && conv.turnTiming.stepUsages.length > 0) {
				streamMsg.stepUsages = conv.turnTiming.stepUsages;
			}
			if (conv.turnTiming.turnUsage) {
				const tu = conv.turnTiming.turnUsage;
				const totalTuIn = (tu.inputTokens ?? 0) + (tu.cacheReadTokens ?? 0) + (tu.cacheWriteTokens ?? 0);
				if (totalTuIn > 0) {
					streamMsg.usage = {
						inputTokens: tu.inputTokens ?? 0,
						outputTokens: tu.outputTokens ?? 0,
						cacheReadTokens: tu.cacheReadTokens ?? 0,
						cacheWriteTokens: tu.cacheWriteTokens ?? 0,
						...(streamMsg.usage?.costUSD !== undefined ? { costUSD: streamMsg.usage.costUSD } : {}),
					};
					const genMs = streamMsg.genDurationMs ?? 0;
					const outTok = tu.outputTokens ?? 0;
					if (outTok > 0 && isReliableGenSpan(genMs)) {
						streamMsg.tokensPerSec = Number((outTok / (genMs / 1000)).toFixed(1));
						conv.turnTiming.tokensPerSec = streamMsg.tokensPerSec;
					}
				}
			}
			if (!conv.turnTiming.lastRequestUsage && meta?.usage) {
				const u = meta.usage;
				const totalIn = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
				if (totalIn > 0) {
					conv.turnTiming.lastRequestUsage = {
						inputTokens: u.inputTokens ?? 0,
						outputTokens: u.outputTokens ?? 0,
						cacheReadTokens: u.cacheReadTokens ?? 0,
						cacheWriteTokens: u.cacheWriteTokens ?? 0,
					};
				}
			}
		}
		let skipEmptyPlaceholder = false;
		if (opts?.aborted) {
			streamMsg.stopReason = opts.stopReason ?? "aborted";
		} else if (opts?.errorMessage) {
			streamMsg.stopReason = opts.stopReason ?? "error";
			streamMsg.errorMessage = opts.errorMessage;
		} else {
			// 兜底检测“0 实质内容异常结束”（例如上游首字节超时断连但底层驱动未抛错），持久化可见错误提示与重试入口；
			// 若本轮前段（steer 落位前）已有实质回复，只是末尾落位用户插话后正常结束，则跳过空占位不误报零输出
			const hasSubstantive =
				turn.pendingToolResults.length > 0 ||
				streamMsg.content.some((b) => {
					if (!b || typeof b !== "object") return false;
					if (b.type === "text") return typeof b.text === "string" && b.text.trim().length > 0;
					if (b.type === "thinking") return typeof b.thinking === "string" && b.thinking.trim().length > 0;
					return true;
				});
			if (!hasSubstantive) {
				if (turn.hadPriorSegmentOutput) {
					skipEmptyPlaceholder = true;
				} else {
					const durSec = Math.max(1, Math.round((streamMsg.durationMs ?? 0) / 1000));
					const reason = meta?.stopReason && meta.stopReason !== "end_turn" ? meta.stopReason : "";
					const errZh = reason
						? `本轮异常结束（${reason}，耗时 ${durSec}s），未收到模型任何输出，请点击重试或切换模型`
						: `本轮未收到模型任何输出（可能因上游超时、连接中断或空响应，耗时 ${durSec}s），请点击重试或切换模型`;
					const errEn = reason
						? `Turn ended abnormally (${reason}, ${durSec}s) with no model output. Please retry or switch models.`
						: `No model output received (upstream timeout, dropped connection, or empty response after ${durSec}s). Please retry or switch models.`;
					streamMsg.stopReason = "error";
					streamMsg.errorMessage = errZh;
					if (isFg) {
						host.emitNotice("error", errZh, errEn);
					}
				}
			}
		}
		if (!skipEmptyPlaceholder) {
			reconcileHangingToolCallsOnTurnEnd(streamMsg, turn.pendingToolResults, {
				aborted: opts?.aborted,
				errorMessage: opts?.errorMessage,
				existingMessages: conv.messages,
			});
			// 错误分类单源（issue #978）：与 Pi / DSH 气泡同口径，原文保留在 errorMessage，分类投影写入 errorInfo。
			if (typeof streamMsg.errorMessage === "string" && streamMsg.errorMessage.trim()) {
				streamMsg.errorInfo = modelErrorReport(classifyModelError(streamMsg.errorMessage));
			}
			conv.messages.push(streamMsg);
		}
		turn.streamingMessage = null;
		if (isFg) host.streamingMessage = null;
	}

	if (turn.pendingToolResults && turn.pendingToolResults.length > 0) {
		conv.messages.push(...turn.pendingToolResults);
		turn.pendingToolResults = [];
		if (isFg) host.pendingToolResults = [];
	}

	if (!conv.stats) {
		conv.stats = {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: turnWin, percent: null },
		};
	}

	if (meta?.usage) {
		const nu = normalizeTurnUsage({
			...meta.usage,
			contextTokens: meta.contextTokens ?? meta.usage.contextTokens,
			costUSD: meta.costUSD ?? meta.usage.costUSD,
		});
		if (nu) {
			conv.stats.tokens.input += nu.input;
			conv.stats.tokens.output += nu.output;
			conv.stats.tokens.cacheRead += nu.cachedRead;
			conv.stats.tokens.cacheWrite += nu.cacheWrite;
			conv.stats.tokens.total =
				conv.stats.tokens.input + conv.stats.tokens.output + conv.stats.tokens.cacheRead + conv.stats.tokens.cacheWrite;
			if (nu.costUSD !== undefined) {
				// 流式阶段已按 costSummary 增量写入实时费用，收尾时先扣回再按最终费用入账，避免重复累加
				conv.stats.cost = Math.max(0, conv.stats.cost - (turn.liveCostUSD ?? 0)) + nu.costUSD;
			}
			conv.stats.contextUsage = computeNormalizedContextUsage(nu.contextUsed, turnWin);
		}
	}

	// 使用本轮锁定的 driverSessionId（或回调显式返回的 sessionId），禁止读取可能已被 switchConversation 切换掉的全局 activeSessionId
	const turnSid = meta?.sessionId || turn.driverSessionId;
	if (turnSid && conv.driverSessionId !== turnSid) {
		host.setDriverSessionId(conv, turnSid);
	}
	if (isFg && turnDriver.consumeSlashCommandsChanged?.()) void host.pushSlashCommands();

	finishTurnTiming(conv);
	// 本轮结束时同步刷新一次后台任务列表，确保已完成的后台任务自动从输入框上方状态条消失
	host.refreshBgTasks();
	// 本轮结束时，若进度看板已全部完成，或跨轮未被任何端更新且无运行中后台任务，自动关闭看板
	const currentPlan = host.convStateStore.convPlans.get(conv.id);
	if (currentPlan) {
		const allDone = currentPlan.steps.length > 0 && currentPlan.steps.every((s) => s.status === "done");
		const planUntouchedGlobally =
			!turn.planTouched &&
			(turn.planVersionAtStart === undefined ||
				host.convStateStore.getPlanVersion(conv.id) === turn.planVersionAtStart);
		const staleAcrossTurn = planUntouchedGlobally && !host.hasRunningBgTaskForConv(conv);
		if (allDone || staleAcrossTurn) {
			host.clearPlanClearTimer(conv.id);
			host.convStateStore.deletePlan(conv.id);
			host.emitPlanUpdated(conv.id, null, turn.cwd);
		}
	}
	const convEngine = conv.engine || host.engine || turnDriver.id;
	// 锁定本轮收尾时算出的 syncedStep 作为异步补刷上界，防止 350ms 内新触发的后台唤醒步被误并入旧消息 stepUsages
	const turnMaxStepRef = { value: -1 };
	const turnEvent = opts?.aborted ? "turn_aborted" : opts?.errorMessage ? "turn_error" : "turn_complete";
	const startedUserMsg = turn.userMessageId ? conv.messages.find((m) => m.id === turn.userMessageId) : null;
	const turnDurMs =
		typeof startedUserMsg?.timestamp === "number" ? Math.max(0, Date.now() - startedUserMsg.timestamp) : undefined;
	const turnLogFields = {
		convId: conv.id,
		sid: turnSid || conv.driverSessionId || undefined,
		engine: convEngine,
		cwd: turn.cwd,
		model: turnModel,
		isFg,
		isFirstTurn: Boolean(turn.isFirstTurn),
		...(turnDurMs !== undefined ? { durMs: turnDurMs } : {}),
		...(opts?.stopReason ? { stopReason: opts.stopReason } : {}),
		...(opts?.errorMessage ? { err: opts.errorMessage } : {}),
	};
	if (turnEvent === "turn_error") {
		sessionLog.warn(turnEvent, turnLogFields);
	} else {
		sessionLog.info(turnEvent, turnLogFields);
	}
	// 首轮中止或出错时清理提前注册的摘要推送订阅，避免无意义等待
	if (opts?.aborted || opts?.errorMessage) {
		turn.cancelTitleWatch?.();
		turn.cancelTitleWatch = undefined;
	}
	// 捕获本轮文件变更快照并立即摘除，后置阶段异步结算不影响主收口
	const diffCapture = turn.turnDiffCapture;
	const diffMeta = {
		userMessageId: turn.userMessageId,
		anchorUserMessageId: turn.turnDiffAnchorUserMessageId ?? turn.userMessageId,
		userPreview: turn.userPreview,
	};
	turn.turnDiffCapture = null;
	const finalText = turn.streamingText;
	turn.streamingThinking = "";
	turn.streamingText = "";
	if (isFg) {
		host.isStreaming = false;
		host.streamingThinking = "";
		host.streamingText = "";
	}
	conv.updatedAt = Date.now();
	conv.lastModel = turnModel;
	conv.lastThinking = turn.thinking;
	const turnPermMode = turnDriver.currentPermissionMode?.();
	if (turnPermMode) conv.lastPermissionMode = turnPermMode;
	const supportsTranscriptSync = host.driverHooks.supportsEngineTranscriptSync(turnDriver.id);
	host.driverHooks.syncTurnWatermark(
		conv,
		turnDriver,
		finalText,
		host.extractLastStreamingAssistantStepUsage(conv),
		turnMaxStepRef,
	);
	// 主路径同步统计结算：必须在 queueWrite / flushSnapshot 之前执行（即使 host.disposed 也需落盘）
	if (streamMsg) {
		try {
			host.driverHooks.reconcileTurnFinalizeStats(host.hookHost, conv, convEngine, streamMsg);
		} catch (err) {
			sessionLog.warn("reconcile_turn_finalize_stats_failed", {
				convId: conv.id,
				sid: turnSid || conv.driverSessionId || undefined,
				err: err instanceof Error ? err.message : String(err),
			});
		}
	}
	// 新回合已用新尾部覆盖 transcript：解除回滚期的一次性同步抑制，恢复正常后台同步
	try {
		host.driverHooks.clearRollbackSyncSuppression(host.hookHost, conv.id);
	} catch (err) {
		sessionLog.warn("clear_rollback_sync_suppression_failed", {
			convId: conv.id,
			err: err instanceof Error ? err.message : String(err),
		});
	}
	if (!conv.isEphemeral) {
		// 收尾是同步契约（sink 的 onTurnComplete 不 await）：排队落盘，顺序由 store 写链保证。
		host.store.queueWrite(turn.cwd, conv);
	}
	const runWatchTurnEnd = () => {
		if (host.disposed) return;
		try {
			host.driverHooks.watchTurnEnd(host.hookHost, conv, turnDriver.id, turn.cwd);
		} catch (err) {
			sessionLog.warn("watch_turn_end_failed", {
				convId: conv.id,
				sid: turnSid || conv.driverSessionId || undefined,
				err: err instanceof Error ? err.message : String(err),
			});
		}
	};
	if (!isFg) {
		runWatchTurnEnd();
		// 若后台轮次结束时用户正好停留在同工作区的该会话视图上，立即同步内存副本与前端快照
		if (!host.disposed && normalizePathKey(turn.cwd) === normalizePathKey(host.cwd)) {
			host.conversations.set(conv.id, conv);
			if (host.activeConvId === conv.id) {
				host.flushSnapshot(true);
			}
		}
		// 跨工作区后台轮次结束时也必须刷新会话列表与引擎运行态上报，避免漏报 finished
		if (!host.disposed) {
			void host.refreshSessions();
		}
		host.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });
		// 后台轮次已落盘完成，释放不再使用的后台 driver 进程
		sessionLog.info("bg_driver_dispose", {
			convId: conv.id,
			sid: turnSid || conv.driverSessionId || undefined,
			engine: convEngine,
			driverId: turnDriver.id,
			reason: "bg_turn_complete",
		});
		try {
			void turnDriver.dispose();
		} catch (err) {
			sessionLog.warn("bg_driver_dispose_failed", {
				convId: conv.id,
				driverId: turnDriver.id,
				err: err instanceof Error ? err.message : String(err),
			});
		}
	} else {
		runWatchTurnEnd();
		// 若流式期间用户曾切走并在浏览其他会话，后台完成后静默把底层 driver/model 同步到当前查看会话
		if (host.activeConvId && host.activeConvId !== conv.id && !host.disposed) {
			const viewed = host.activeConv;
			if (host.pendingResumeConvId === viewed.id) {
				host.pendingResumeConvId = null;
				// 用户正停留在仍在后台运行的会话上：前台轮次结束后把它接回前台，避免 activeConvId 指向后台会话但 isStreaming=false
				if (host.bgTurns.has(viewed.id) && host.driverFactory) {
					host.attachBgTurnToForeground(viewed.id);
				} else if (viewed.driverSessionId) {
					void host.driver.resumeSession(viewed.driverSessionId).catch((err) => {
						sessionLog.warn("resume_session_failed", {
							convId: viewed.id,
							sid: viewed.driverSessionId || undefined,
							err: err instanceof Error ? err.message : String(err),
						});
					});
					if (supportsTranscriptSync && !viewed.isEphemeral) {
						try {
							host.driverHooks.syncConversationTranscript(host.hookHost, viewed, host.cwd);
						} catch (err) {
							sessionLog.warn("sync_conversation_transcript_failed", {
								convId: viewed.id,
								err: err instanceof Error ? err.message : String(err),
							});
						}
					}
				}
			}
			if (host.pendingModelRestoreConvId === viewed.id) {
				host.pendingModelRestoreConvId = null;
				void host.restoreConversationModel(viewed, { flushAfter: true }).catch((err) => {
					sessionLog.warn("restore_model_failed", {
						convId: viewed.id,
						err: err instanceof Error ? err.message : String(err),
					});
				});
			}
		}
	}
	if (orphanCommittedSteers.length > 0) {
		const fallbackTs = Date.now();
		for (const item of orphanCommittedSteers) {
			const content: UiMessage["content"] = [];
			if (item.text) {
				content.push({ type: "text", text: item.text });
			}
			if (Array.isArray(item.attachments)) {
				for (const att of item.attachments) {
					if (att.imageData) {
						content.push({ type: "image", data: att.imageData, mimeType: att.mimeType || "image/png" });
					}
				}
			}
			if (content.length === 0) {
				content.push({ type: "text", text: "" });
			}
			conv.messages.push({
				id: `u-${fallbackTs}-${randomUUID().slice(0, 6)}`,
				role: "user",
				content,
				timestamp: item.createdAt || fallbackTs,
			});
		}
	}
	if (pendingUncommittedSteers.length > 0 && !host.disposed) {
		const converted = pendingUncommittedSteers.map((item) =>
			createQueuedEntry(item.text, { id: item.id, attachments: item.attachments, createdAt: item.createdAt }),
		);
		host.unshiftFollowUpQueue(conv.id, converted);
	}
	// 追加了已提交插话或未提交插话转入 followUp 后再补一次落盘，避免之前的冻结快照丢失这些变更
	if (orphanCommittedSteers.length > 0 || pendingUncommittedSteers.length > 0) {
		host.store.queueWrite(turn.cwd, conv);
	}
	if (isFg) {
		host.flushSnapshot();
		void host.refreshSessions();
		host.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });
	} else if (pendingUncommittedSteers.length > 0 && !host.disposed) {
		if (host.activeConvId === conv.id && normalizePathKey(turn.cwd) === normalizePathKey(host.cwd)) {
			host.flushSnapshot();
		}
		void host.refreshSessions();
		host.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });
	}

	// 先释放本轮投递闸门再派发下一条 followUp，避免 followUp 启动窗口被 onTurnFinalized 清锁并与 drain 并发撞轮
	host.deliveryGate.onTurnFinalized(conv);
	if (!host.disposed && !opts?.aborted && !host.switchingProject && !host.abortPromise) {
		const dispatchNextFollowUp = () => {
			if (host.disposed || host.switchingProject || host.abortPromise || host.isConvStreaming(conv.id)) return;
			const next = host.shiftFollowUpQueue(conv.id);
			if (!next) return;
			const shouldRunBg = host.activeConvId !== conv.id || normalizePathKey(turn.cwd) !== normalizePathKey(host.cwd);
			if (!shouldRunBg) {
				host.flushSnapshot(true);
			} else {
				host.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
			}
			void host.prompt(next.text, next.attachments, undefined, conv, "", {
				background: shouldRunBg,
				cwd: turn.cwd,
				requeueEntry: next,
			});
		};
		// 若队首是刚发不久、尚未过缓冲窗的 !committed 插话，保留剩余缓冲时间供用户撤回/删除；
		// 已 committed 的插话或原本就在 followUpQueue 中的排队消息仍立即续跑。
		const firstPending = pendingUncommittedSteers[0];
		const steerDelayMs = host.driverHooks.resolveSteerSettings(host.hookHost).delayMs;
		const remainingGraceMs =
			firstPending && !firstPending.committed && steerDelayMs > 0
				? Math.max(0, (firstPending.createdAt ?? Date.now()) + steerDelayMs - Date.now())
				: 0;
		if (remainingGraceMs > 0) {
			if (isFg) host.flushSnapshot(true);
			host.clearDeferredFollowUpTimer(conv.id);
			const timer = setTimeout(() => {
				host.deferredFollowUpTimers.delete(conv.id);
				dispatchNextFollowUp();
			}, remainingGraceMs);
			timer.unref?.();
			host.deferredFollowUpTimers.set(conv.id, timer);
		} else {
			dispatchNextFollowUp();
		}
	}

	// 主收口完成后才启动非阻塞后置阶段：任一后置失败/慢 I/O 不得影响落盘、队列派发与 deliveryGate
	try {
		runPostTurnSideEffects(host, {
			conv,
			turn,
			turnDriver,
			streamMsg,
			turnSid,
			turnMaxStepRef,
			convEngine,
			finalText,
			isFg,
			opts,
			diffCapture,
			diffMeta,
		});
	} catch (err) {
		sessionLog.warn("post_turn_side_effects_failed", {
			convId: conv.id,
			sid: turnSid || conv.driverSessionId || undefined,
			err: err instanceof Error ? err.message : String(err),
		});
	}
}

/** 清理轮次 steeringQueue 中尚未触发的缓冲定时器 */
export function clearTurnSteeringTimers(turn: UniversalTurn | null | undefined): void {
	if (!turn) return;
	for (const item of turn.steeringQueue) {
		if (item.timer) {
			clearTimeout(item.timer);
			item.timer = null;
		}
	}
}
