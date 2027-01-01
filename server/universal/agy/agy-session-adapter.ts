import type { BaseAgentDriver } from "../driver-base.js";
import { normalizePathKey } from "../../client-state.js";
import type { BgServer, PlanStep, PlanStepStatus, ServerMessage, UiQuestion } from "../../protocol.js";
import { applyTokenBillingDelta, matchesTurnReceipt } from "../../domains/turn-normalizer.js";
import { isBillionContextEnabled } from "../../domains/billion-context-proxy.js";
import { getAgyMagpieDualRoute, isMagpieGatewayModelId } from "../../domains/agy-magpie-route.js";
import { stripAgyEnginePrefix } from "../drivers/agy.js";
import type { AgyProjectedSnapshot } from "./agy-state-mapper.js";
import type { AgySubagentSpawnInfo } from "./agy-side-effects.js";
import {
	backfillAgyThinkingTimestamps,
	findAgyTurnLiveUsage,
	findCodebuddyTurnUsage,
	findAgyTurnWatermark,
	getAgyTranscriptFingerprint,
	isAgyOneShotTimerText,
	prefetchAgyBiliSamples,
	prefetchBiliCacheSamples,
} from "./agy-session-sync.js";
import {
	hasActiveAgyNativeSessionStream,
	isAgyCodingEngineId,
	isAgyEngineId,
	onAgyExternalInteractionResolved,
	type AgyToolCallMeta,
} from "./agy-session-helpers.js";
import type { UniversalConversation } from "../universal-types.js";
import { createLogger } from "../../logger.js";

const agyAdapterLog = createLogger("agy-adapter");

export type { AgyModelEntry, AgyToolCallMeta } from "./agy-session-helpers.js";
export {
	appendAgyDiscoveredSkills,
	onAgyExternalInteractionResolved,
	onAgyExternalModelChanged,
	syncAgyTurnWatermark,
	watchAgyTurnEnd,
	maybeStartAgyBgPollForTool,
	onAgyToolEndBackgroundTask,
	onAgyToolUpdateBackgroundTask,
	onAgyUserMessageChunkBgCleanup,
	hasActiveAgyNativeSessionStream,
	isAgyCodingEngineId,
	isAgyDriverId,
	isAgyEngineId,
	isAgyMirrorConversationId,
	notifyAgyAvailability,
	resolveAgyDriverRouteKey,
	resolveAgySteerSettings,
	resolveEngineRuleEngineId,
	seedDefaultAgyModels,
	shouldAdoptAgyConversationEngine,
	shouldWatchAgyTranscript,
} from "./agy-session-helpers.js";

/** agy 会话适配层与 UniversalSession 交互所需的最小宿主视图 */
export interface AgySessionAdapterHost {
	cwd: string;
	engine?: string;
	driver: {
		id: string;
		hasActiveSessionStream?: (sessionId: string) => boolean;
		attachExternalSession?: (sessionId: string, options?: { autoSubagent?: boolean }) => boolean | void;
	};
	activeConvId: string;
	disposed: boolean;
	isStreaming: boolean;
	turnConvId: string | null;
	currentModel: string;
	thinkingLevel: string;
	clientId: string;
	conversations: Map<string, UniversalConversation>;
	agyBgTasks: Map<string, BgServer>;
	agyOneShotTimers: Set<string>;
	agyRollbackSyncSuppressed: Set<string>;
	stateStore?: {
		getSettingsSnapshot(clientId: string): { agySteerOnSend?: boolean; agySteerDelaySec?: number } | undefined;
		saveSessionTitle?(cwd: string, convId: string, title: string): void;
	};
	store: {
		queueWrite(cwd: string, conv: UniversalConversation): void;
		saveConversation(cwd: string, conv: UniversalConversation): void;
		deleteConversation(cwd: string, id: string): Promise<void> | void;
	};
	approvalCoordinator: {
		resolve(
			id: string,
			decision: "approve" | "edit" | "deny",
			editedParams?: Record<string, unknown>,
			reason?: string,
		): boolean;
	};
	pendingQuestions: Map<string, unknown>;
	isConvStreaming(convId: string): boolean;
	pushLocalBgTasksChanged(): void;
	ensureAgyBgPoll(): void;
	applyPlanStepsToBoard(convId: string, turn: { planTouched?: boolean; cwd: string }, steps: PlanStep[]): void;
	convCwdFor(convId: string): string;
	emitConvEvent(cwd: string, convId: string, msg: ServerMessage, opts?: { local?: boolean }): void;
	emitQuestionQueue(): void;
	pushSessionsForCwd(cwd: string): Promise<void> | void;
	notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	findConversationByDriverSessionId(
		sid: string,
		opts?: { includeAgySubagent?: boolean },
	): UniversalConversation | undefined;
	requestApproval(
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		driver: BaseAgentDriver,
		opts: { idPrefix: string; conversationId: string; conversationTitle?: string },
	): void;
	requestQuestion(
		requestId: string,
		questions: UiQuestion[],
		driver: BaseAgentDriver,
		opts: { idPrefix: string; conversationId: string; conversationTitle?: string },
	): void;
	applyAgyNativeExternalSnapshot(
		cascadeId: string,
		snapshot: AgyProjectedSnapshot,
		sourceDriver?: { detachExternalSession?: (sessionId: string) => void },
	): void;
	watchAgyTranscript(conv: UniversalConversation, cwd: string, opts?: { forceTranscriptFallback?: boolean }): void;
	syncAgyWakeupForConv(conv: UniversalConversation, cwd: string, force?: boolean): boolean;
	isConvStreamingLocal(convId: string): boolean;
	scheduleThrottledSnapshot(): void;
	applyContextUsageUpdate(conv: UniversalConversation, patch: { contextTokens: number }): void;
	restoreConversationModel(conv: UniversalConversation, opts?: { silent?: boolean }): Promise<void>;
	reconcileAgyStatsFromMessages(conv: UniversalConversation | null | undefined): boolean;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions?(): Promise<void> | void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn: string): void;
}

/** 历史 agy 合并消息缺少块级时间时，从 transcript 精确回填并落盘（不伪造结束/耗时） */
export function ensureAgyThinkingTimestamps(
	host: AgySessionAdapterHost,
	conv: UniversalConversation | undefined | null,
	cwd = host.cwd,
): void {
	if (!conv?.driverSessionId || !Array.isArray(conv.messages) || conv.messages.length === 0) return;
	const convEngine = conv.engine || host.engine || host.driver.id;
	if (!isAgyEngineId(convEngine)) return;
	if (backfillAgyThinkingTimestamps(conv.messages, conv.driverSessionId) && !conv.isEphemeral) {
		host.store.queueWrite(cwd, conv);
	}
}

/** 外部原生会话/后台唤醒流推送 update_steps 时同步任务面板 */
export function syncAgyPlanSteps(host: AgySessionAdapterHost, convId: string, rawSteps: unknown): void {
	const steps = parseUpdateStepsArgs(rawSteps);
	if (steps.length > 0) {
		host.applyPlanStepsToBoard(convId, { cwd: host.cwd }, steps);
	}
}

/**
 * 屏蔽被回滚/编辑重发（含 session/fork）淘汰的旧 AGY 底层会话 ID，
 * 避免 agy-session-sync 在下次刷新时把旧分叉重新扫成独立的 agy-* 会话。
 */
export async function retireSupersededAgyDriverSession(
	host: AgySessionAdapterHost,
	conv: UniversalConversation,
	oldDriverSessionId: string | undefined,
): Promise<void> {
	if (!oldDriverSessionId) return;
	if (!isAgyEngineId(host.driver.id)) return;
	const mirrorId = `agy-${oldDriverSessionId}`;
	// 若当前会话自身就是导入的原生 agy-* 会话，不得将其自身标记删除
	if (conv.id === mirrorId) return;
	if (host.activeConvId !== mirrorId && !host.isConvStreaming(mirrorId)) {
		host.conversations.delete(mirrorId);
	}
	try {
		await host.store.deleteConversation(host.cwd, mirrorId);
	} catch (err) {
		console.warn(`[universal] 屏蔽被回滚淘汰的旧 AGY 分叉 ${mirrorId} 失败:`, err);
	}
}

/** 同步原生引擎与外部旁观流推送的后台任务快照 */
export function syncAgyBackgroundTasks(
	host: AgySessionAdapterHost,
	convId: string,
	tasks: Array<{
		taskId: string;
		name: string;
		command?: string;
		logPath?: string;
		since?: number;
		isDaemon?: boolean;
	}>,
	originCwd?: string,
): void {
	const conv = host.conversations.get(convId);
	const activeIds = new Set<string>();
	let changed = false;
	for (const t of Array.isArray(tasks) ? tasks : []) {
		if (!t.taskId) continue;
		activeIds.add(t.taskId);
		const existing = host.agyBgTasks.get(t.taskId);
		const nextItem: BgServer = {
			taskId: t.taskId,
			kind: "job",
			name: t.name || existing?.name || t.taskId,
			...(t.command || existing?.command ? { command: t.command || existing?.command } : {}),
			since: t.since ?? existing?.since ?? Date.now(),
			status: "agy-readonly",
			origin: convId,
			originTitle: conv?.title || existing?.originTitle || undefined,
			originCwd: originCwd || existing?.originCwd || host.cwd,
			...(t.logPath || existing?.logPath ? { logPath: t.logPath || existing?.logPath } : {}),
		};
		if (
			!existing ||
			existing.name !== nextItem.name ||
			existing.command !== nextItem.command ||
			existing.logPath !== nextItem.logPath ||
			existing.originTitle !== nextItem.originTitle ||
			existing.originCwd !== nextItem.originCwd
		) {
			host.agyBgTasks.set(t.taskId, nextItem);
			changed = true;
		}
	}
	for (const [tid, item] of [...host.agyBgTasks.entries()]) {
		if (item.origin === convId && !activeIds.has(tid)) {
			host.agyBgTasks.delete(tid);
			host.agyOneShotTimers.delete(tid);
			changed = true;
		}
	}
	if (changed) {
		host.pushLocalBgTasksChanged();
	}
}

/** 回滚成功后重置 agy transcript 水位、监听器与回滚期同步抑制指纹 */
export function resetAgyRollbackSyncState(
	host: AgySessionAdapterHost,
	conv: UniversalConversation,
	switchedSession: boolean,
	stopWatcher: (convId: string) => void,
): void {
	conv.agySyncedStep = -1;
	stopWatcher(conv.id);
	// 底层 transcript 已裁剪：同步刷新指纹，并在该会话下一轮收尾前抑制后台同步，
	// 避免回滚后、新回合覆盖 transcript 前把旧尾部重新拉回（P2-3）
	if (isAgyCodingEngineId(host.driver.id) && conv.driverSessionId) {
		const fp = getAgyTranscriptFingerprint(conv.driverSessionId);
		if (fp) {
			conv.agyTranscriptFingerprint = fp.fingerprint;
		} else if (switchedSession) {
			delete conv.agyTranscriptFingerprint;
		}
		host.agyRollbackSyncSuppressed.add(conv.id);
	}
}

/**
 * 收尾后短退避补刷 agy 的 bili 样本与逐步骤用量（350/1000/2500ms），
 * 覆盖单步回复收尾竞态导致当轮缓存率与步骤明细缺失。
 */
/** 汇总步骤明细中由 bili 代理内部循环产生的额外 token（agy 的 meta.usage 不含被覆盖的中间轮次） */
function sumBiliStepTokens(
	steps?: Array<{
		source?: string;
		inputTokens?: number;
		outputTokens?: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
	}>,
): { input: number; output: number; cacheRead: number; cacheWrite: number } {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	if (Array.isArray(steps)) {
		for (const s of steps) {
			if (s.source !== "bili") continue;
			input += s.inputTokens ?? 0;
			output += s.outputTokens ?? 0;
			cacheRead += s.cacheReadTokens ?? 0;
			cacheWrite += s.cacheWriteTokens ?? 0;
		}
	}
	return { input, output, cacheRead, cacheWrite };
}

/**
 * AGY 回合收尾主路径同步统计结算：
 * 必须在 queueWrite / flushSnapshot 之前同步执行（即使 host.disposed 也需落盘）。
 */
export function reconcileAgyTurnFinalizeStats(
	host: AgySessionAdapterHost,
	conv: UniversalConversation,
	streamMsg: {
		stepUsages?: Array<{
			source?: string;
			inputTokens?: number;
			outputTokens?: number;
			cacheReadTokens?: number;
			cacheWriteTokens?: number;
		}>;
	},
): void {
	const billedBili = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	applyTokenBillingDelta(conv.stats?.tokens, billedBili, sumBiliStepTokens(streamMsg.stepUsages));
	host.reconcileAgyStatsFromMessages?.(conv);
}

/**
 * 收尾后短退避补刷 agy 的 bili 样本与逐步骤用量（350/1000/2500ms），
 * 覆盖单步回复收尾竞态导致当轮缓存率与步骤明细缺失。
 */
export function scheduleAgyTurnFinalizeRefresh(
	host: AgySessionAdapterHost,
	conv: UniversalConversation,
	streamMsg: {
		id: string;
		stepUsages?: Array<{
			label?: string;
			source?: string;
			inputTokens?: number;
			outputTokens?: number;
			cacheReadTokens?: number;
			cacheWriteTokens?: number;
		}>;
	},
	turnCwd: string,
	turnSid: string | null | undefined,
	turnMaxStepRef: { value: number },
	opts?: { skipSyncReconcile?: boolean },
): void {
	const initialBili = sumBiliStepTokens(streamMsg.stepUsages);
	const billedBili = opts?.skipSyncReconcile
		? { ...initialBili }
		: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const applyBiliStatsDelta = (next: { input: number; output: number; cacheRead: number; cacheWrite: number }) => {
		applyTokenBillingDelta(conv.stats?.tokens, billedBili, next);
	};
	// 主路径尚未做同步结算时（如 steer 分段封口或旧直接调用），先将差值计入会累计统计
	if (!opts?.skipSyncReconcile) {
		applyBiliStatsDelta(initialBili);
		host.reconcileAgyStatsFromMessages?.(conv);
	}

	const sid = turnSid || conv.driverSessionId;
	const curSteps = streamMsg.stepUsages?.length ?? 0;
	const curLabels = (streamMsg.stepUsages ?? []).map((s) => s.label);
	if (!sid) return;
	const finalizedMsgId = streamMsg.id;
	const retryDelays = [350, 1000, 2500];
	const scheduleRefresh = (attempt: number) => {
		setTimeout(() => {
			void (async () => {
				if (host.disposed) return;
				const hasExplicitBound = turnMaxStepRef.value >= 0;
				// 未锁定 transcript 上界时，流式期跳过以防把新一轮 step 误并入旧消息；
				// 已锁定上界（如 steer 分段封口或水位线已推进）则可安全回写该历史消息自身。
				if (!hasExplicitBound && host.isConvStreaming(conv.id)) return;
				const liveOpts = hasExplicitBound ? { maxStepIndex: turnMaxStepRef.value } : undefined;
				// 带本轮 transcript 探针预取 bili 样本：agy-quick 经 magpie 转发时可按样本签名反查真实 bili 会话
				await prefetchAgyBiliSamples(sid, true, liveOpts);
				if (host.disposed) return;
				if (!hasExplicitBound && host.isConvStreaming(conv.id)) return;
				if (!matchesTurnReceipt({ sessionId: sid }, { sessionId: conv.driverSessionId })) return;
				const targetIdx = conv.messages.findIndex((m) => m.id === finalizedMsgId);
				if (targetIdx < 0) return;
				// 检查等待期间是否已出现新 user 或独立 agy-wakeup-* 消息
				let hasLaterTurn = false;
				for (let i = targetIdx + 1; i < conv.messages.length; i++) {
					const after = conv.messages[i];
					if (after?.role === "user" || (after?.role === "assistant" && after.id.startsWith("agy-wakeup-"))) {
						hasLaterTurn = true;
						break;
					}
				}
				// 未锁定 transcript 上界且已有后续轮次时跳过，防止串台；已锁定上界则继续仅回写 targetMsg
				if (hasLaterTurn && !hasExplicitBound) return;
				const live = findAgyTurnLiveUsage(sid, liveOpts);
				const labelsChanged =
					Boolean(live) &&
					live!.stepUsages.length === curSteps &&
					live!.stepUsages.some((s, i) => s.label !== curLabels[i]);
				if (!live || (live.stepUsages.length <= curSteps && !labelsChanged)) {
					if (attempt + 1 < retryDelays.length) scheduleRefresh(attempt + 1);
					return;
				}
				const targetMsg = conv.messages[targetIdx];
				if (targetMsg) {
					targetMsg.stepUsages = live.stepUsages;
					targetMsg.usage = {
						inputTokens: live.turnUsage.inputTokens ?? 0,
						outputTokens: live.turnUsage.outputTokens ?? 0,
						cacheReadTokens: live.turnUsage.cacheReadTokens ?? 0,
						cacheWriteTokens: live.turnUsage.cacheWriteTokens ?? 0,
						...(targetMsg.usage?.costUSD !== undefined ? { costUSD: targetMsg.usage.costUSD } : {}),
					};
					const genMs = targetMsg.genDurationMs ?? 0;
					if (live.turnOutputTokens > 0 && genMs >= 250) {
						targetMsg.tokensPerSec = Number((live.turnOutputTokens / (genMs / 1000)).toFixed(1));
					}
				}
				applyBiliStatsDelta(sumBiliStepTokens(live.stepUsages));
				host.reconcileAgyStatsFromMessages(conv);
				// 仅当本消息仍是最新轮且未在流式时才同步刷新 turnTiming，避免污染新一轮实时指标
				if (!hasLaterTurn && conv.turnTiming && !host.isConvStreaming(conv.id)) {
					conv.turnTiming.stepUsages = live.stepUsages;
					conv.turnTiming.lastRequestUsage = {
						inputTokens: live.latest.inputTokens ?? 0,
						outputTokens: live.latest.outputTokens ?? 0,
						cacheReadTokens: live.latest.cacheReadTokens ?? 0,
						cacheWriteTokens: live.latest.cacheWriteTokens ?? 0,
					};
					conv.turnTiming.turnUsage = {
						inputTokens: live.turnUsage.inputTokens ?? 0,
						outputTokens: live.turnUsage.outputTokens ?? 0,
						cacheReadTokens: live.turnUsage.cacheReadTokens ?? 0,
						cacheWriteTokens: live.turnUsage.cacheWriteTokens ?? 0,
					};
				}
				if (!conv.isEphemeral) host.store.saveConversation(turnCwd, conv);
				if (host.activeConvId === conv.id) host.flushSnapshot(true);
				host.notifyPeerViewers?.(turnCwd, conv.id, { conv });
			})().catch(() => {});
		}, retryDelays[attempt]);
	};
	scheduleRefresh(0);
}

/**
 * 新建会话首轮收尾后同步底层自动标题：
 * - 优先使用共享摘要长流（JetboxSubscribeToSummaries）按需一次性订阅（严格白名单，绝不影响历史会话）；
 * - 若驱动不支持订阅流，则回退到 fetchSessionTitle 按 3s / 8s 两档退避补查。
 * 调度与落盘挂在会话层而非 driver 实例，不受后台轮次 turnDriver.dispose() 影响，
 * 且固定按 turnCwd 写回原会话文件与标题索引，兼容跨会话与跨工作区切换。
 */
export function scheduleAgySessionTitleSync(
	host: AgySessionAdapterHost,
	params: {
		conv: UniversalConversation;
		turnCwd: string;
		sessionId: string;
		fetchTitle?: (sessionId: string) => Promise<string | null>;
		watchTitle?: (sessionId: string, onTitle: (title: string) => void) => () => void;
		/** 摘要长流订阅超时时间（毫秒），默认 90s，防止底层未生成标题时白名单长驻不释放 */
		watchTimeoutMs?: number;
	},
): (() => void) | undefined {
	const { conv, turnCwd, fetchTitle, watchTitle } = params;
	const watchTimeoutMs =
		typeof params.watchTimeoutMs === "number" && params.watchTimeoutMs > 0 ? params.watchTimeoutMs : 90_000;
	const sessionId = params.sessionId.trim();
	if (!sessionId || host.disposed || conv.titleManual || conv.isSubagent || !conv.id.startsWith("uconv-")) {
		agyAdapterLog.debug("title_sync_skip", {
			convId: conv.id,
			sid: sessionId || undefined,
			reason: !sessionId
				? "empty_sid"
				: host.disposed
					? "host_disposed"
					: conv.titleManual
						? "title_manual"
						: conv.isSubagent
							? "subagent"
							: "non_uconv",
		});
		return undefined;
	}

	const applyTitle = (rawTitle: string | null, source: "summary_stream" | "summary"): boolean => {
		if (host.disposed || conv.titleManual) {
			agyAdapterLog.debug("title_sync_skip", {
				convId: conv.id,
				sid: sessionId,
				reason: host.disposed ? "host_disposed" : "title_manual",
			});
			return true;
		}
		if (conv.driverSessionId && conv.driverSessionId !== sessionId) {
			agyAdapterLog.debug("title_sync_skip", {
				convId: conv.id,
				sid: sessionId,
				reason: "sid_changed",
				currentSid: conv.driverSessionId,
			});
			return true;
		}
		const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
		if (!title) return false;
		if (conv.title !== title) {
			conv.title = title;
			if (!conv.isEphemeral) {
				host.store.queueWrite(turnCwd, conv);
			}
			host.stateStore?.saveSessionTitle?.(turnCwd, conv.id, title);
			// 若该会话已有在跑的后台任务，同步刷新来源会话名，避免底栏任务条停留在空标题/旧标题
			let bgTitleChanged = false;
			for (const [tid, item] of host.agyBgTasks.entries()) {
				if (item.origin === conv.id && item.originTitle !== title) {
					host.agyBgTasks.set(tid, { ...item, originTitle: title });
					bgTitleChanged = true;
				}
			}
			if (bgTitleChanged) {
				host.pushLocalBgTasksChanged();
			}
			if (host.activeConvId === conv.id && normalizePathKey(turnCwd) === normalizePathKey(host.cwd)) {
				host.flushSnapshot();
			}
			void host.refreshSessions?.();
			host.notifyPeerViewers?.(turnCwd, conv.id, { conv, refreshSessions: true });
			agyAdapterLog.debug("title_updated", {
				convId: conv.id,
				sid: sessionId,
				cwd: turnCwd,
				title,
				source,
			});
		}
		return true;
	};

	if (typeof watchTitle === "function") {
		let unsub: (() => void) | null = null;
		let timeoutTimer: NodeJS.Timeout | null = null;
		const cleanup = () => {
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = null;
			}
			if (unsub) {
				const fn = unsub;
				unsub = null;
				fn();
			}
		};
		unsub = watchTitle(sessionId, (title) => {
			cleanup();
			applyTitle(title, "summary_stream");
		});
		// 超时自动退订释放摘要长流，并尝试做一次无状态兜底查询
		timeoutTimer = setTimeout(() => {
			timeoutTimer = null;
			cleanup();
			agyAdapterLog.info("title_sync_watch_timeout", {
				convId: conv.id,
				sid: sessionId,
				timeoutMs: watchTimeoutMs,
			});
			if (typeof fetchTitle !== "function" || host.disposed || conv.titleManual) return;
			if (conv.driverSessionId && conv.driverSessionId !== sessionId) return;
			void fetchTitle(sessionId)
				.then((rawTitle) => {
					applyTitle(rawTitle, "summary");
				})
				.catch((err) => {
					agyAdapterLog.warn("title_fetch_failed", { convId: conv.id, sid: sessionId, err });
				});
		}, watchTimeoutMs);
		timeoutTimer.unref?.();
		agyAdapterLog.debug("title_sync_watch", { convId: conv.id, sid: sessionId, cwd: turnCwd });
		return cleanup;
	}

	if (typeof fetchTitle !== "function") return undefined;
	const retryDelays = [3000, 8000];

	const attempt = async (retryIndex: number): Promise<void> => {
		if (host.disposed || conv.titleManual) {
			agyAdapterLog.debug("title_sync_skip", {
				convId: conv.id,
				sid: sessionId,
				reason: host.disposed ? "host_disposed" : "title_manual",
			});
			return;
		}
		if (conv.driverSessionId && conv.driverSessionId !== sessionId) {
			agyAdapterLog.debug("title_sync_skip", {
				convId: conv.id,
				sid: sessionId,
				reason: "sid_changed",
				currentSid: conv.driverSessionId,
			});
			return;
		}
		let rawTitle: string | null = null;
		try {
			rawTitle = await fetchTitle(sessionId);
		} catch (err) {
			agyAdapterLog.warn("title_fetch_failed", { convId: conv.id, sid: sessionId, err });
			return;
		}
		if (applyTitle(rawTitle, "summary")) return;
		const delayMs = retryDelays[retryIndex];
		if (typeof delayMs === "number") {
			agyAdapterLog.debug("title_sync_retry", {
				convId: conv.id,
				sid: sessionId,
				delayMs,
				attempt: retryIndex + 1,
			});
			const timer = setTimeout(() => {
				void attempt(retryIndex + 1);
			}, delayMs);
			timer.unref?.();
		} else {
			agyAdapterLog.info("title_sync_empty", { convId: conv.id, sid: sessionId });
		}
	};

	void attempt(0);
}

/** 处理父会话派发原生子代理（invoke_subagent tool_end）：幂等建单 agy-<subId>、自动挂流并刷新侧栏 */
export function handleAgySubagentSpawned(
	host: AgySessionAdapterHost,
	parentCascadeId: string,
	info: AgySubagentSpawnInfo,
	options?: { turnModel?: string; driver?: AgySessionAdapterHost["driver"] },
): void {
	if (host.disposed) return;
	const subId = (info.conversationId || "").trim();
	if (!subId || subId === parentCascadeId) return;
	const parentConv = host.findConversationByDriverSessionId(parentCascadeId, { includeAgySubagent: true });
	if (!parentConv || parentConv.isEphemeral) return;

	const subConvId = `agy-${subId}`;
	const cwd = parentConv.cwd || host.cwd;
	let subConv = host.conversations.get(subConvId);
	const subType = info.typeName || info.role;
	const now = Date.now();
	const effectiveParentModel = options?.turnModel || parentConv.lastModel || "";
	const parentIsMagpie = Boolean(
		getAgyMagpieDualRoute() &&
		effectiveParentModel &&
		isMagpieGatewayModelId(stripAgyEnginePrefix(effectiveParentModel)),
	);
	let mutated = false;
	let createdNow = false;

	if (!subConv) {
		const title =
			info.role?.trim() || (info.typeName?.trim() ? `${info.typeName.trim()} 子代理` : `Subagent ${subId.slice(0, 8)}`);
		subConv = {
			id: subConvId,
			title,
			cwd,
			engine: parentConv.engine || host.engine || "agy",
			driverSessionId: subId,
			isSubagent: true,
			subagentParentId: parentConv.id,
			...(subType ? { subagentType: subType } : {}),
			...(effectiveParentModel ? { lastModel: effectiveParentModel } : {}),
			externalWorking: true,
			agySyncedStep: -1,
			messages: [],
			createdAt: now,
			updatedAt: now,
		};
		host.conversations.set(subConvId, subConv);
		// 同步入队落盘并显式记录异步失败日志（新子代理随后即启动监听）
		if (typeof host.store.saveConversation === "function") {
			void Promise.resolve(host.store.saveConversation(cwd, subConv)).catch((err) => {
				agyAdapterLog.warn("subagent_persist_failed", {
					subConvId,
					parentConvId: parentConv.id,
					err: err instanceof Error ? err.message : String(err),
				});
			});
		} else {
			host.store.queueWrite(cwd, subConv);
		}
		mutated = true;
		createdNow = true;
	} else if (subConv.isSubagent) {
		if (!subConv.subagentParentId) {
			subConv.subagentParentId = parentConv.id;
			mutated = true;
		}
		if (!subConv.subagentType && subType) {
			subConv.subagentType = subType;
			mutated = true;
		}
		if (!subConv.driverSessionId) {
			subConv.driverSessionId = subId;
			mutated = true;
		}
		if (!subConv.lastModel && effectiveParentModel) {
			subConv.lastModel = effectiveParentModel;
			mutated = true;
		}
		const alreadySynced = typeof subConv.agySyncedStep === "number" && subConv.agySyncedStep >= 0;
		if (!alreadySynced && !subConv.externalWorking && !host.isConvStreaming(subConv.id)) {
			subConv.externalWorking = true;
			subConv.updatedAt = Math.max(subConv.updatedAt || 0, now);
			mutated = true;
		}
		if (mutated) {
			host.store.queueWrite(subConv.cwd || cwd, subConv);
		}
	}

	// 若子代理已同步完毕且不在运行中，避免迟到/重复的派发事件将其重新挂回监听
	const shouldWatch = createdNow || Boolean(subConv.externalWorking) || (subConv.agySyncedStep ?? -1) < 0;
	if (!shouldWatch) return;

	const nativeDriver = options?.driver ?? (host.driver as AgySessionAdapterHost["driver"]);
	let attached = false;
	if (!parentIsMagpie && nativeDriver.id === "agy" && typeof nativeDriver.attachExternalSession === "function") {
		attached = nativeDriver.attachExternalSession(subId, { autoSubagent: true }) !== false;
	}
	// Magpie 路由或 standalone agy-acp 无法挂 ConnectRPC 长驻流时，降级到 transcript.jsonl 实时监听
	if (!attached && subConv.isSubagent) {
		host.watchAgyTranscript(subConv, subConv.cwd || cwd, { forceTranscriptFallback: true });
	}
	if (mutated) {
		agyAdapterLog.info("subagent_auto_attached", {
			parentConvId: parentConv.id,
			parentSid: parentCascadeId,
			subConvId,
			subSid: subId,
			subType: subType || undefined,
			mode: attached ? "native_stream" : "transcript_watch",
		});
		void host.refreshSessions?.();
	}
}

/** 为原生 agy 驱动绑定单流外部状态与副作用监听（后台任务/计划/审批/提问/子代理/旁观兜底） */
export function bindAgyNativeDriverListeners(host: AgySessionAdapterHost, driver: BaseAgentDriver): void {
	const nativeDriver = driver as BaseAgentDriver & {
		setExternalStateListener?: (listener: ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null) => void;
		setExternalSideEffectsListener?: (
			listener: import("../drivers/agy-native.js").AgyExternalSideEffectsListener | null,
		) => void;
	};
	if (driver.id === "agy" && typeof nativeDriver.setExternalStateListener === "function") {
		nativeDriver.setExternalStateListener((cascadeId, snapshot) => {
			host.applyAgyNativeExternalSnapshot(
				cascadeId,
				snapshot,
				nativeDriver as { detachExternalSession?: (sessionId: string) => void },
			);
		});
	}
	if (driver.id === "agy" && typeof nativeDriver.setExternalSideEffectsListener === "function") {
		nativeDriver.setExternalSideEffectsListener({
			onBackgroundTasks: (cascadeId, tasks) => {
				const conv = host.findConversationByDriverSessionId(cascadeId, { includeAgySubagent: true });
				if (!conv || conv.isEphemeral || host.isConvStreaming(conv.id)) return;
				syncAgyBackgroundTasks(host, conv.id, tasks);
			},
			onPlanSteps: (cascadeId, rawSteps) => {
				const conv = host.findConversationByDriverSessionId(cascadeId, { includeAgySubagent: true });
				if (!conv || conv.isEphemeral || host.isConvStreaming(conv.id)) return;
				syncAgyPlanSteps(host, conv.id, rawSteps);
			},
			onApprovalRequest: (cascadeId, requestId, toolName, params) => {
				const conv = host.findConversationByDriverSessionId(cascadeId, { includeAgySubagent: true });
				if (!conv || conv.isEphemeral || host.isConvStreaming(conv.id)) return false;
				host.requestApproval(requestId, toolName, params, driver, {
					idPrefix: "ua-",
					conversationId: conv.id,
					conversationTitle: conv.title,
				});
				return true;
			},
			onQuestionRequest: (cascadeId, requestId, questions) => {
				const conv = host.findConversationByDriverSessionId(cascadeId, { includeAgySubagent: true });
				if (!conv || conv.isEphemeral || host.isConvStreaming(conv.id)) return false;
				host.requestQuestion(requestId, questions, driver, {
					idPrefix: "uq-",
					conversationId: conv.id,
					conversationTitle: conv.title,
				});
				return true;
			},
			onInteractionResolved: (cascadeId, requestId, kind) => {
				const conv = host.findConversationByDriverSessionId(cascadeId, { includeAgySubagent: true });
				if (!conv) return;
				onAgyExternalInteractionResolved(host, conv.id, requestId, kind);
			},
			onSubagentSpawned: (parentCascadeId, info) => {
				handleAgySubagentSpawned(host, parentCascadeId, info, {
					driver: nativeDriver as AgySessionAdapterHost["driver"],
				});
			},
			onStreamFallback: (cascadeId) => {
				const conv = host.findConversationByDriverSessionId(cascadeId, { includeAgySubagent: true });
				if (!conv || conv.isEphemeral || host.disposed) return;
				host.watchAgyTranscript(conv, conv.cwd || host.cwd, { forceTranscriptFallback: true });
			},
		});
	}
}

/** 实时请求用量刷新所需的轮次视图（避免适配层反向依赖 UniversalSession 内部类型） */
export interface AgyLiveUsageTurn {
	driverSessionId?: string | null;
	userMessageId?: string;
	lastUsageCheckAt?: number;
	cwd: string;
	driverGenDurationMs?: number;
	activeGenMs: number;
}

const cbLastBiliPrefetchAt = new WeakMap<object, number>();

/** 流式期间刷新实时请求/分步用量与缓存率（agy 走 bili 样本，codebuddy/bili claude 走 bili 缓存样本） */
export function refreshLiveRequestUsage(
	host: AgySessionAdapterHost,
	turn: AgyLiveUsageTurn,
	conv: UniversalConversation,
	force = false,
): boolean {
	const convEngine = conv.engine || host.engine || host.driver.id;
	const isAgy = isAgyEngineId(convEngine);
	const isCb = convEngine === "codebuddy-acp";
	const isClaudeBili = (convEngine === "claude-code" || convEngine === "claude") && isBillionContextEnabled();
	if (!conv.turnTiming || (!isAgy && !isCb && !isClaudeBili)) return false;
	const sessionId = turn.driverSessionId ?? conv.driverSessionId;
	if (!sessionId) return false;
	const now = Date.now();
	if (!force && typeof turn.lastUsageCheckAt === "number" && now - turn.lastUsageCheckAt < 200) {
		return false;
	}
	turn.lastUsageCheckAt = now;
	let live: {
		latest: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
		turnOutputTokens: number;
		turnUsage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
		stepUsages: Array<{
			label: string;
			source?: "bili";
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			cacheWriteTokens: number;
		}>;
	} | null = null;
	if (isCb || isClaudeBili) {
		const userMsg = turn.userMessageId ? conv.messages.find((m) => m.id === turn.userMessageId) : null;
		const turnStartMs = typeof userMsg?.timestamp === "number" ? userMsg.timestamp : null;
		if (turnStartMs === null) return false;
		// 流式期间节流预取 bili 样本，拉取完成后立即刷新实时分步与 tokensPerSec
		const lastPrefetch = cbLastBiliPrefetchAt.get(turn) ?? 0;
		if (now - lastPrefetch >= 800) {
			cbLastBiliPrefetchAt.set(turn, now);
			void prefetchBiliCacheSamples(sessionId, true)
				.then(() => {
					if (host.disposed || !host.isConvStreamingLocal(conv.id)) return;
					if (refreshLiveRequestUsage(host, turn, conv, true)) {
						if (host.activeConvId === conv.id) host.scheduleThrottledSnapshot();
						else host.notifyPeerViewers?.(turn.cwd, conv.id);
					}
				})
				.catch(() => {});
		}
		live = findCodebuddyTurnUsage(sessionId, turnStartMs);
	} else {
		live = findAgyTurnLiveUsage(sessionId);
	}
	if (!live) return false;
	const stepUsage = live.latest;
	const nextUsage = {
		inputTokens: stepUsage.inputTokens ?? 0,
		outputTokens: stepUsage.outputTokens ?? 0,
		cacheReadTokens: stepUsage.cacheReadTokens ?? 0,
		cacheWriteTokens: stepUsage.cacheWriteTokens ?? 0,
	};
	const nextTurnUsage = {
		inputTokens: live.turnUsage.inputTokens ?? 0,
		outputTokens: live.turnUsage.outputTokens ?? 0,
		cacheReadTokens: live.turnUsage.cacheReadTokens ?? 0,
		cacheWriteTokens: live.turnUsage.cacheWriteTokens ?? 0,
	};
	const prev = conv.turnTiming.lastRequestUsage;
	const prevTurn = conv.turnTiming.turnUsage;
	const prevSteps = conv.turnTiming.stepUsages;
	const nextSteps = live.stepUsages;
	const stepsChanged =
		!prevSteps ||
		prevSteps.length !== nextSteps.length ||
		prevSteps.some(
			(s, idx) =>
				s.label !== nextSteps[idx]?.label ||
				s.source !== nextSteps[idx]?.source ||
				s.inputTokens !== nextSteps[idx]?.inputTokens ||
				s.outputTokens !== nextSteps[idx]?.outputTokens ||
				s.cacheReadTokens !== nextSteps[idx]?.cacheReadTokens ||
				s.cacheWriteTokens !== nextSteps[idx]?.cacheWriteTokens,
		);
	const usageChanged =
		!prev ||
		prev.inputTokens !== nextUsage.inputTokens ||
		prev.outputTokens !== nextUsage.outputTokens ||
		prev.cacheReadTokens !== nextUsage.cacheReadTokens ||
		prev.cacheWriteTokens !== nextUsage.cacheWriteTokens ||
		!prevTurn ||
		prevTurn.inputTokens !== nextTurnUsage.inputTokens ||
		prevTurn.outputTokens !== nextTurnUsage.outputTokens ||
		prevTurn.cacheReadTokens !== nextTurnUsage.cacheReadTokens ||
		prevTurn.cacheWriteTokens !== nextTurnUsage.cacheWriteTokens ||
		stepsChanged;
	if (isCb || isClaudeBili) {
		const nextCtx =
			nextUsage.inputTokens + nextUsage.cacheReadTokens + nextUsage.cacheWriteTokens + nextUsage.outputTokens;
		if (nextCtx > 0 && conv.stats?.contextUsage?.tokens !== nextCtx) {
			host.applyContextUsageUpdate(conv, { contextTokens: nextCtx });
		}
	}
	let speedChanged = false;
	const effectiveGenMs = turn.driverGenDurationMs ?? turn.activeGenMs;
	if (turn.driverGenDurationMs !== undefined) {
		conv.turnTiming.genDurationMs = turn.driverGenDurationMs;
		conv.turnTiming.activeGenMs = turn.driverGenDurationMs;
	}
	if (live.turnOutputTokens > 0 && effectiveGenMs >= 100) {
		const nextTps = Number(((live.turnOutputTokens * 1000) / effectiveGenMs).toFixed(1));
		if (conv.turnTiming.outputTokens !== live.turnOutputTokens || conv.turnTiming.tokensPerSec !== nextTps) {
			conv.turnTiming.outputTokens = live.turnOutputTokens;
			conv.turnTiming.tokensPerSec = nextTps;
			speedChanged = true;
		}
	}
	if (!usageChanged && !speedChanged) {
		return false;
	}
	conv.turnTiming.lastRequestUsage = nextUsage;
	conv.turnTiming.turnUsage = nextTurnUsage;
	conv.turnTiming.stepUsages = nextSteps;
	return true;
}

/** 解析 update_steps 参数为 PlanStep 列表 */
export function parseUpdateStepsArgs(rawSteps: unknown): PlanStep[] {
	if (!Array.isArray(rawSteps)) return [];
	return rawSteps
		.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
		.map((item, idx) => {
			const rawStatus = String(item.status ?? "pending");
			const status: PlanStepStatus =
				rawStatus === "in_progress" || rawStatus === "done" || rawStatus === "failed"
					? rawStatus
					: rawStatus === "skipped" || rawStatus === "completed"
						? "done"
						: "pending";
			return {
				id: `step-${idx + 1}`,
				title: String(item.title ?? ""),
				status,
			};
		});
}
