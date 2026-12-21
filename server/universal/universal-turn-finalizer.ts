/**
 * UniversalSession 回合收尾逻辑（从 universal-session.ts 拆出）。
 *
 * 仅依赖 `UniversalTurnFinalizerHost` 显式宿主接口与纯工具函数，不反向 import universal-session.ts。
 * 保持原有收尾顺序：流式消息落盘 → 用量/统计结算 → 标题同步/补刷 → 快照与队列派发 → deliveryGate 收尾。
 */
import { randomUUID } from "node:crypto";
import { finishTurnTiming } from "../turn-timing.js";
import { capEntries, MAX_MARKER_ORIGINS } from "../domains/session-common.js";
import { finalizeTurnDiff } from "../domains/turn-diff.js";
import { upsertTurnDiff } from "../domains/turn-diff-store.js";
import {
	applyTokenBillingDelta,
	computeNormalizedContextUsage,
	matchesTurnReceipt,
	normalizeTurnUsage,
	reconcileHangingToolCallsOnTurnEnd,
} from "../domains/turn-normalizer.js";
import { isBillionContextEnabled } from "../domains/billion-context-proxy.js";
import { normalizePathKey } from "../client-state.js";
import { createQueuedEntry, type QueuedMessageEntry } from "../queue-utils.js";
import { createLogger } from "../logger.js";
import { findCodebuddyTurnUsage, prefetchBiliCacheSamples } from "./agy-session-sync.js";
import { scheduleAgySessionTitleSync } from "./agy-session-adapter.js";
import { formatMessageModelForEngine } from "./universal-model-stats.js";
import type { AgentTurnMeta, BaseAgentDriver } from "./driver-base.js";
import type { MarkerService } from "../marker-service.js";
import type { PlanState, PromptAttachment, UiMessage } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import type { UniversalPromptCallOpts, UniversalTurn } from "./universal-prompt-types.js";
import type { DriverSessionHooks, TurnFinalizeSyncHost } from "./driver-session-hooks.js";
import type { DriverFactory } from "./universal-service.js";

const sessionLog = createLogger("universal-session");

/** 回合收尾所需的最小宿主视图：仅暴露 finalizeTurn 实际读写的状态与回调 */
export interface UniversalTurnFinalizerHost {
	readonly cwd: string;
	readonly engine: string;
	disposed: boolean;
	activeConvId: string;
	readonly activeConv: UniversalConversation;
	turn: UniversalTurn | null;
	turnConvId: string | null;
	readonly bgTurns: Map<string, UniversalTurn>;
	readonly conversations: Map<string, UniversalConversation>;
	readonly store: {
		queueWrite(cwd: string, conv: UniversalConversation): void;
		saveConversation(cwd: string, conv: UniversalConversation): Promise<void>;
	};
	readonly convStateStore: {
		readonly convPlans: Map<string, PlanState>;
		getPlanVersion(convId: string): number;
		deletePlan(convId: string): void;
	};
	readonly deliveryGate: { onTurnFinalized(conv: UniversalConversation): void };
	readonly markerOrigins: Map<string, { conv: UniversalConversation; cwd: string }>;
	readonly markerSvc: Pick<MarkerService, "handleAssistantText">;
	readonly deferredFollowUpTimers: Map<string, ReturnType<typeof setTimeout>>;
	readonly driver: BaseAgentDriver;
	readonly driverFactory?: DriverFactory;
	readonly driverHooks: DriverSessionHooks;
	readonly agyHost: TurnFinalizeSyncHost;
	currentModel: string;
	dynamicModelsLoaded: boolean;
	refreshingModels: boolean;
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
	applyContextUsageUpdate(
		conv: UniversalConversation,
		usage: { contextTokens?: number; contextWindow?: number },
		fallbackWin?: number,
	): void;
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
	listModels(): Promise<void>;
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
	// 一律按原序转入 followUp 队列自动续跑，避免静默丢失；停止或异常结束时，已提交条目落为孤儿 user 气泡，不自动重跑。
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
			});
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
	// 本轮结束时同步刷新一次后台任务列表，确保已完成的 agy 后台任务自动从输入框上方状态条消失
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
	const applyStatsTokenDelta = (
		billed: { input: number; output: number; cacheRead: number; cacheWrite: number },
		next: { input: number; output: number; cacheRead: number; cacheWrite: number },
	) => {
		applyTokenBillingDelta(conv.stats?.tokens, billed, next);
	};
	// 锁定本轮收尾时算出的 agySyncedStep 作为异步补刷上界，防止 350ms 内新触发的后台唤醒步被误并入旧消息 stepUsages
	const turnMaxStepRef = { value: -1 };
	if (host.driverHooks.isAgyEngine(convEngine) && streamMsg) {
		host.driverHooks.scheduleTurnFinalizeRefresh(host.agyHost, conv, streamMsg, turn.cwd, turnSid, turnMaxStepRef);
	}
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
	// 新建会话首轮正常结束后若尚未发起标题同步（如未走 onSessionStarted 或仅支持轮询），兜底同步底层自动标题
	if (
		turn.isFirstTurn &&
		!turn.titleSyncStarted &&
		!opts?.aborted &&
		!opts?.errorMessage &&
		turnSid &&
		(typeof turnDriver.watchSessionTitle === "function" || typeof turnDriver.fetchSessionTitle === "function")
	) {
		turn.titleSyncStarted = true;
		const watchTitle =
			typeof turnDriver.watchSessionTitle === "function" ? turnDriver.watchSessionTitle.bind(turnDriver) : undefined;
		const fetchTitle =
			typeof turnDriver.fetchSessionTitle === "function" ? turnDriver.fetchSessionTitle.bind(turnDriver) : undefined;
		scheduleAgySessionTitleSync(host.agyHost, {
			conv,
			turnCwd: turn.cwd,
			sessionId: turnSid,
			watchTitle,
			fetchTitle,
		});
	}
	if (
		(convEngine === "codebuddy-acp" ||
			((convEngine === "claude-code" || convEngine === "claude") && isBillionContextEnabled())) &&
		streamMsg
	) {
		// cb 与启用 bili 的 claude/claude-code 的 ACP 只上报回合聚合 usage，改用 bili samples 重建逐次调用与代理内部重发
		const sid = turnSid || conv.driverSessionId;
		const userMsg = turn.userMessageId ? conv.messages.find((m) => m.id === turn.userMessageId) : null;
		const turnStartMs = typeof userMsg?.timestamp === "number" ? userMsg.timestamp : null;
		if (sid && turnStartMs !== null) {
			const finalizedMsgId = streamMsg.id;
			const cbCurSteps = streamMsg.stepUsages?.length ?? 0;
			const cbCurOut = streamMsg.usage?.outputTokens ?? 0;
			const billedCb = {
				input: streamMsg.usage?.inputTokens ?? 0,
				output: cbCurOut,
				cacheRead: streamMsg.usage?.cacheReadTokens ?? 0,
				cacheWrite: streamMsg.usage?.cacheWriteTokens ?? 0,
			};
			const retryDelays = [350, 1000, 2500];
			const scheduleCbRefresh = (attempt: number) => {
				setTimeout(() => {
					void (async () => {
						if (host.disposed || host.isConvStreaming(conv.id)) return;
						await prefetchBiliCacheSamples(sid, true);
						if (host.disposed || host.isConvStreaming(conv.id)) return;
						if (!matchesTurnReceipt({ sessionId: sid }, { sessionId: conv.driverSessionId })) return;
						const targetIdx = conv.messages.findIndex((m) => m.id === finalizedMsgId);
						if (targetIdx < 0) return;
						// 用下一条 user 消息时间戳作为本轮样本上界，防止把后续轮次并入本轮；
						// 不能因用户已发新消息就跳过回写——历史轮同样需要在点开时展示逐步缓存明细。
						let endMs: number | undefined;
						for (let i = targetIdx + 1; i < conv.messages.length; i++) {
							const ts = conv.messages[i]?.timestamp;
							if (conv.messages[i]?.role === "user" && typeof ts === "number") {
								endMs = ts;
								break;
							}
						}
						const live = findCodebuddyTurnUsage(sid, turnStartMs, endMs);
						if (
							!live ||
							live.stepUsages.length < cbCurSteps ||
							(live.stepUsages.length === cbCurSteps && live.turnOutputTokens <= cbCurOut)
						) {
							if (attempt + 1 < retryDelays.length) scheduleCbRefresh(attempt + 1);
							return;
						}
						const targetMsg = conv.messages[targetIdx];
						if (targetMsg) {
							targetMsg.stepUsages = live.stepUsages;
							targetMsg.usage = {
								...live.turnUsage,
								...(targetMsg.usage?.costUSD !== undefined ? { costUSD: targetMsg.usage.costUSD } : {}),
							};
							const genMs = targetMsg.genDurationMs ?? 0;
							if (live.turnOutputTokens > 0 && genMs >= 250) {
								targetMsg.tokensPerSec = Number((live.turnOutputTokens / (genMs / 1000)).toFixed(1));
							}
						}
						applyStatsTokenDelta(billedCb, {
							input: live.turnUsage.inputTokens ?? 0,
							output: live.turnUsage.outputTokens ?? 0,
							cacheRead: live.turnUsage.cacheReadTokens ?? 0,
							cacheWrite: live.turnUsage.cacheWriteTokens ?? 0,
						});
						// 若本轮仍是最新轮，同步用最后一次真实请求的上下文占用刷新 contextUsage，避免首轮展示旧值或估算偏差
						if (endMs === undefined) {
							const latestPrompt =
								(live.latest.inputTokens ?? 0) +
								(live.latest.cacheReadTokens ?? 0) +
								(live.latest.cacheWriteTokens ?? 0);
							if (latestPrompt > 0) {
								host.applyContextUsageUpdate(conv, {
									contextTokens: latestPrompt + (live.latest.outputTokens ?? 0),
								});
							}
						}
						// 仅当本轮仍是最新轮时更新 turnTiming，避免污染新一轮的实时指标
						if (endMs === undefined && conv.turnTiming && !host.isConvStreaming(conv.id)) {
							conv.turnTiming.stepUsages = live.stepUsages;
							conv.turnTiming.lastRequestUsage = live.latest;
							conv.turnTiming.turnUsage = live.turnUsage;
							if (live.turnOutputTokens > 0) conv.turnTiming.outputTokens = live.turnOutputTokens;
							if (typeof targetMsg?.tokensPerSec === "number") {
								conv.turnTiming.tokensPerSec = targetMsg.tokensPerSec;
							}
						}
						if (!conv.isEphemeral) host.store.saveConversation(turn.cwd, conv);
						if (host.activeConvId === conv.id) host.flushSnapshot(true);
						host.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
					})().catch(() => {});
				}, retryDelays[attempt]);
			};
			scheduleCbRefresh(0);
		}
	}
	if (turn.turnDiffCapture) {
		const diffCapture = turn.turnDiffCapture;
		const userMessageId = turn.userMessageId;
		const anchorUserMessageId = turn.turnDiffAnchorUserMessageId ?? userMessageId;
		const userPreview = turn.userPreview;
		turn.turnDiffCapture = null;
		void finalizeTurnDiff(diffCapture, { userMessageId, anchorUserMessageId, userPreview })
			.then((finalizedDiff) => {
				if (host.disposed) return;
				const nextList = upsertTurnDiff(conv.turnDiffs, finalizedDiff, diffCapture.turnId);
				if (nextList === conv.turnDiffs) return;
				conv.turnDiffs = nextList;
				if (!conv.isEphemeral) {
					host.store.saveConversation(turn.cwd, conv);
				}
				if (host.activeConvId === conv.id) {
					host.flushSnapshot();
				}
				host.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
			})
			.catch(() => {});
	}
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
	const isAgyEngine = host.driverHooks.isAgyEngine(turnDriver.id);
	host.driverHooks.syncTurnWatermark(
		conv,
		turnDriver,
		finalText,
		host.extractLastStreamingAssistantStepUsage(conv),
		turnMaxStepRef,
	);
	// 新回合已用新尾部覆盖 transcript：解除回滚期的一次性同步抑制，恢复正常后台同步
	host.driverHooks.clearRollbackSyncSuppression(host.agyHost, conv.id);
	if (!conv.isEphemeral) {
		// 收尾是同步契约（sink 的 onTurnComplete 不 await）：排队落盘，顺序由 store 写链保证。
		host.store.queueWrite(turn.cwd, conv);
	}
	if (!isFg) {
		// 后台轮次虽已切走，仍需监听其 transcript.jsonl 以捕获后台任务完成后的自动唤醒回复
		host.driverHooks.watchTurnEnd(host.agyHost, conv, turnDriver.id, turn.cwd);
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
		} catch {
			// 后台轮次已落盘，driver 释放失败不影响主链路状态
		}
	} else {
		host.driverHooks.watchTurnEnd(host.agyHost, conv, turnDriver.id, turn.cwd);
		if (finalText && finalText.includes("[[")) {
			host.markerOrigins.set(conv.id, turn);
			// 只增不减会逐会话累积并吊住整份 conv/turn 对象：超限按插入序汰最老
			capEntries(host.markerOrigins, MAX_MARKER_ORIGINS);
			void host.markerSvc.handleAssistantText(conv.id, finalText);
		}
		// 若流式期间用户曾切走并在浏览其他会话，后台完成后静默把底层 driver/model 同步到当前查看会话
		if (host.activeConvId && host.activeConvId !== conv.id && !host.disposed) {
			const viewed = host.activeConv;
			if (host.pendingResumeConvId === viewed.id) {
				host.pendingResumeConvId = null;
				// 用户正停留在仍在后台运行的会话上：前台轮次结束后把它接回前台，避免 activeConvId 指向后台会话但 isStreaming=false
				if (host.bgTurns.has(viewed.id) && host.driverFactory) {
					host.attachBgTurnToForeground(viewed.id);
				} else if (viewed.driverSessionId) {
					void host.driver.resumeSession(viewed.driverSessionId).catch(() => {});
					if (isAgyEngine && !viewed.isEphemeral) {
						host.driverHooks.syncConversationTranscript(host.agyHost, viewed, host.cwd);
					}
				}
			}
			if (host.pendingModelRestoreConvId === viewed.id) {
				host.pendingModelRestoreConvId = null;
				void host.restoreConversationModel(viewed, { flushAfter: true }).catch(() => {});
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

	// 若连接初期仅拿到了静态兜底表，首轮正常完成后底层服务已就绪，异步补拉一次真实在线模型列表
	if (
		!host.disposed &&
		!opts?.aborted &&
		!opts?.errorMessage &&
		!host.dynamicModelsLoaded &&
		!host.refreshingModels &&
		host.driver.listModels
	) {
		void host.listModels().catch(() => {});
	}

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
		const steerDelayMs = host.driverHooks.resolveSteerSettings(host.agyHost).delayMs;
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
	host.deliveryGate.onTurnFinalized(conv);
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
