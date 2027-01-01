/**
 * 回合收尾后的非阻塞副作用集合与通用后置钩子实现。
 * - 默认引擎的 Steer 设置读取与 codebuddy / bili claude 用量补刷；
 * - 通用首轮标题同步适配；
 * - `runPostTurnSideEffects`：逐项隔离异常与异步拒绝，保证任一后置失败不阻断主收口。
 */
import { normalizeAgySteerDelaySec, normalizePathKey } from "../client-state.js";
import { capEntries, MAX_MARKER_ORIGINS } from "../domains/session-common.js";
import { isBillionContextEnabled } from "../domains/billion-context-proxy.js";
import { finalizeTurnDiff, type TurnDiffCaptureState, type TurnDiffMeta } from "../domains/turn-diff.js";
import { upsertTurnDiff } from "../domains/turn-diff-store.js";
import { applyTokenBillingDelta, matchesTurnReceipt } from "../domains/turn-normalizer.js";
import { createLogger } from "../logger.js";
import type { MarkerService } from "../marker-service.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type {
	DriverHookHost,
	DriverSessionHooks,
	PostTurnUsageRefreshParams,
	SessionTitleSyncParams,
	SteerSettings,
	SteerSettingsHost,
} from "./driver-session-hooks.js";
import type { UniversalConversation } from "./universal-types.js";
import type { UniversalTurn } from "./universal-prompt-types.js";
import type { UiMessage } from "../protocol.js";
import { findCodebuddyTurnUsage, prefetchBiliCacheSamples } from "./agy/agy-session-sync.js";

const sessionLog = createLogger("universal-session");

/** 默认引擎的插队设置：始终允许发送即插话，延迟沿用客户端设置 */
export function resolveDefaultSteerSettings(host: SteerSettingsHost): SteerSettings {
	const snap = host.stateStore?.getSettingsSnapshot(host.clientId) as { agySteerDelaySec?: number } | undefined;
	return {
		steerOnSend: true,
		delayMs: Math.round(normalizeAgySteerDelaySec(snap?.agySteerDelaySec) * 1000),
	};
}

/**
 * 通用首轮标题同步：直接操作 DriverHookHost 活引用（绝不展开类实例，保留原型方法与动态 getter），
 * 所有实现 watchSessionTitle / fetchSessionTitle 的非 AGY 驱动共用该实现，并对异步回调异常做完整隔离。
 */
export function scheduleGenericSessionTitleSync(
	host: DriverHookHost,
	params: SessionTitleSyncParams,
): (() => void) | undefined {
	const { conv, turnCwd, sessionId, watchTitle, fetchTitle, watchTimeoutMs = 90_000 } = params;
	if (!sessionId || host.disposed || conv.titleManual) return undefined;

	const applyTitle = (rawTitle: string | null | undefined, source: "summary_stream" | "poll"): boolean => {
		try {
			if (host.disposed || conv.titleManual) return true;
			if (conv.driverSessionId && conv.driverSessionId !== sessionId) return true;
			const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
			if (!title) return false;
			if (conv.title !== title) {
				conv.title = title;
				if (!conv.isEphemeral) {
					host.store.queueWrite(turnCwd, conv);
				}
				host.stateStore?.saveSessionTitle?.(turnCwd, conv.id, title);
				if (host.activeConvId === conv.id && normalizePathKey(turnCwd) === normalizePathKey(host.cwd)) {
					host.flushSnapshot();
				}
				void Promise.resolve(host.refreshSessions?.()).catch((err) => {
					sessionLog.warn("generic_title_sync_refresh_failed", {
						convId: conv.id,
						sid: sessionId,
						source,
						err: err instanceof Error ? err.message : String(err),
					});
				});
				host.notifyPeerViewers?.(turnCwd, conv.id, { conv, refreshSessions: true });
			}
			return true;
		} catch (err) {
			sessionLog.warn("generic_title_sync_apply_failed", {
				convId: conv.id,
				sid: sessionId,
				source,
				err: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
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
				try {
					fn();
				} catch (err) {
					sessionLog.warn("generic_title_sync_unsub_failed", {
						convId: conv.id,
						sid: sessionId,
						err: err instanceof Error ? err.message : String(err),
					});
				}
			}
		};
		unsub = watchTitle(sessionId, (title) => {
			cleanup();
			applyTitle(title, "summary_stream");
		});
		timeoutTimer = setTimeout(() => {
			timeoutTimer = null;
			cleanup();
			if (typeof fetchTitle !== "function" || host.disposed || conv.titleManual) return;
			if (conv.driverSessionId && conv.driverSessionId !== sessionId) return;
			void fetchTitle(sessionId)
				.then((title) => {
					applyTitle(title, "poll");
				})
				.catch((err) => {
					sessionLog.warn("generic_title_sync_fallback_fetch_failed", {
						convId: conv.id,
						sid: sessionId,
						err: err instanceof Error ? err.message : String(err),
					});
				});
		}, watchTimeoutMs);
		timeoutTimer.unref?.();
		return cleanup;
	}

	if (typeof fetchTitle !== "function") return undefined;
	const delays = [1500, 5000, 12000];
	let cancelled = false;
	let timer: NodeJS.Timeout | null = null;
	const scheduleFetch = (attempt: number) => {
		if (cancelled || host.disposed || conv.titleManual) return;
		timer = setTimeout(() => {
			timer = null;
			if (cancelled || host.disposed || conv.titleManual) return;
			void fetchTitle(sessionId)
				.then((title) => {
					if (cancelled) return;
					if (applyTitle(title, "poll")) return;
					if (attempt + 1 < delays.length) scheduleFetch(attempt + 1);
				})
				.catch((err) => {
					sessionLog.warn("generic_title_sync_poll_failed", {
						convId: conv.id,
						sid: sessionId,
						attempt,
						err: err instanceof Error ? err.message : String(err),
					});
					if (!cancelled && attempt + 1 < delays.length) scheduleFetch(attempt + 1);
				});
		}, delays[attempt]);
		timer.unref?.();
	};
	scheduleFetch(0);
	return () => {
		cancelled = true;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	};
}

/**
 * 默认引擎的后置用量补刷：codebuddy-acp 与启用 bili 的 claude-code/claude 只上报回合聚合 usage，
 * 改用 bili samples 重建逐次调用与代理内部重发。
 */
export function scheduleDefaultPostTurnUsageRefresh(host: DriverHookHost, params: PostTurnUsageRefreshParams): void {
	const { conv, convEngine, streamMsg, turnCwd } = params;
	const isCb = convEngine === "codebuddy-acp";
	const isClaudeBili = (convEngine === "claude-code" || convEngine === "claude") && isBillionContextEnabled();
	if (!isCb && !isClaudeBili) return;
	const sid = params.turnSid || conv.driverSessionId;
	const userMsg = params.turnUserMessageId ? conv.messages.find((m) => m.id === params.turnUserMessageId) : null;
	const turnStartMs = typeof userMsg?.timestamp === "number" ? userMsg.timestamp : null;
	if (!sid || turnStartMs === null) return;
	const finalizedMsgId = streamMsg.id;
	const cbCurSteps = streamMsg.stepUsages?.length ?? 0;
	const cbCurOut = streamMsg.usage?.outputTokens ?? 0;
	const billedCb = {
		input: streamMsg.usage?.inputTokens ?? 0,
		output: cbCurOut,
		cacheRead: streamMsg.usage?.cacheReadTokens ?? 0,
		cacheWrite: streamMsg.usage?.cacheWriteTokens ?? 0,
	};
	const applyStatsTokenDelta = (
		billed: { input: number; output: number; cacheRead: number; cacheWrite: number },
		next: { input: number; output: number; cacheRead: number; cacheWrite: number },
	) => {
		applyTokenBillingDelta(conv.stats?.tokens, billed, next);
	};
	const retryDelays = [350, 1000, 2500];
	const scheduleCbRefresh = (attempt: number) => {
		const timer = setTimeout(() => {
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
						(live.latest.inputTokens ?? 0) + (live.latest.cacheReadTokens ?? 0) + (live.latest.cacheWriteTokens ?? 0);
					if (latestPrompt > 0) {
						host.applyContextUsageUpdate?.(conv, {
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
				if (!conv.isEphemeral) {
					void Promise.resolve()
						.then(() => host.store.saveConversation(turnCwd, conv))
						.catch((err) => {
							sessionLog.warn("post_turn_usage_refresh_save_failed", {
								convId: conv.id,
								sid,
								err: err instanceof Error ? err.message : String(err),
							});
						});
				}
				if (host.activeConvId === conv.id) host.flushSnapshot(true);
				host.notifyPeerViewers?.(turnCwd, conv.id, { conv });
			})().catch((err) => {
				sessionLog.warn("post_turn_usage_refresh_failed", {
					convId: conv.id,
					sid,
					engine: convEngine,
					err: err instanceof Error ? err.message : String(err),
				});
			});
		}, retryDelays[attempt]);
		timer.unref?.();
	};
	scheduleCbRefresh(0);
}

/** 后置副作用宿主视图：仅暴露非阻塞后置阶段实际读写的字段与回调 */
export interface PostTurnSideEffectsHost {
	readonly disposed: boolean;
	readonly activeConvId: string;
	readonly driver: BaseAgentDriver;
	readonly driverHooks: DriverSessionHooks;
	readonly hookHost: DriverHookHost;
	readonly markerOrigins: Map<string, { conv: UniversalConversation; cwd: string }>;
	readonly markerSvc: Pick<MarkerService, "handleAssistantText">;
	dynamicModelsLoaded: boolean;
	refreshingModels: boolean;
	listModels(): Promise<void>;
}

/** 后置副作用参数：全部来自主收口阶段已结算并捕获的只读快照 */
export interface PostTurnSideEffectsParams {
	conv: UniversalConversation;
	turn: UniversalTurn;
	turnDriver: BaseAgentDriver;
	streamMsg: UiMessage | null | undefined;
	turnSid: string | null | undefined;
	turnMaxStepRef: { value: number };
	convEngine: string;
	finalText: string;
	isFg: boolean;
	opts?: { errorMessage?: string; stopReason?: string; aborted?: boolean };
	diffCapture?: TurnDiffCaptureState | null;
	diffMeta?: TurnDiffMeta;
}

/**
 * 回合收尾后的非阻塞副作用阶段：
 * 标题同步、后置用量/bili 补刷、turn diff 结算、marker 处理、模型列表补拉与 transcript 监听。
 * 每项独立 try/catch 与异步 catch；任一项失败或慢 I/O 不得影响主收口与队列派发。
 */
export function runPostTurnSideEffects(host: PostTurnSideEffectsHost, params: PostTurnSideEffectsParams): void {
	const { conv, turn, turnDriver, streamMsg, turnSid, turnMaxStepRef, convEngine, finalText, isFg, opts, diffCapture } =
		params;
	const hookHost = host.hookHost;
	const logFailure = (effect: string, err: unknown) => {
		sessionLog.warn("post_turn_side_effect_failed", {
			effect,
			convId: conv.id,
			sid: turnSid || conv.driverSessionId || undefined,
			err: err instanceof Error ? err.message : String(err),
		});
	};
	const runSync = (effect: string, fn: () => void) => {
		if (host.disposed) return;
		try {
			fn();
		} catch (err) {
			logFailure(effect, err);
		}
	};

	// 新建会话首轮正常结束后若尚未发起标题同步（如未走 onSessionStarted 或仅支持轮询），兜底同步底层自动标题
	runSync("title_sync", () => {
		if (opts?.aborted || opts?.errorMessage) return;
		if (!turn.isFirstTurn || turn.titleSyncStarted) return;
		if (turnDriver.supportsSessionTitleSync?.() === false) return;
		const sid = turnSid;
		if (!sid) return;
		const watchTitle =
			typeof turnDriver.watchSessionTitle === "function" ? turnDriver.watchSessionTitle.bind(turnDriver) : undefined;
		const fetchTitle =
			typeof turnDriver.fetchSessionTitle === "function" ? turnDriver.fetchSessionTitle.bind(turnDriver) : undefined;
		if (!watchTitle && !fetchTitle) return;
		turn.titleSyncStarted = true;
		host.driverHooks.scheduleSessionTitleSync(hookHost, {
			conv,
			turnCwd: turn.cwd,
			sessionId: sid,
			...(watchTitle ? { watchTitle } : {}),
			...(fetchTitle ? { fetchTitle } : {}),
		});
	});

	// 后置异步用量 / bili 缓存样本补刷（同步统计已在主收口完成，此处跳过重复同步重算）
	if (streamMsg) {
		runSync("post_turn_usage_refresh", () => {
			host.driverHooks.schedulePostTurnUsageRefresh(hookHost, {
				conv,
				convEngine,
				streamMsg,
				turnCwd: turn.cwd,
				turnSid,
				turnMaxStepRef,
				turnUserMessageId: turn.userMessageId,
				skipSyncReconcile: true,
			});
		});
	}

	// 本轮文件变更汇总结算
	if (diffCapture) {
		runSync("turn_diff", () => {
			void finalizeTurnDiff(diffCapture, params.diffMeta ?? {})
				.then((finalizedDiff) => {
					if (host.disposed) return;
					const nextList = upsertTurnDiff(conv.turnDiffs, finalizedDiff, diffCapture.turnId);
					if (nextList === conv.turnDiffs) return;
					conv.turnDiffs = nextList;
					if (!conv.isEphemeral) {
						void Promise.resolve()
							.then(() => hookHost.store.saveConversation(turn.cwd, conv))
							.catch((err) => logFailure("turn_diff_save", err));
					}
					if (hookHost.activeConvId === conv.id) {
						hookHost.flushSnapshot();
					}
					hookHost.notifyPeerViewers?.(turn.cwd, conv.id, { conv });
				})
				.catch((err) => logFailure("turn_diff", err));
		});
	}

	// 前台回合的 [[marker]] 解析（异步执行，不阻塞收尾）
	if (isFg && finalText && finalText.includes("[[")) {
		runSync("marker", () => {
			host.markerOrigins.set(conv.id, turn);
			// 只增不减会逐会话累积并吊住整份 conv/turn 对象：超限按插入序汰最老
			capEntries(host.markerOrigins, MAX_MARKER_ORIGINS);
			void Promise.resolve(host.markerSvc.handleAssistantText(conv.id, finalText)).catch((err) =>
				logFailure("marker", err),
			);
		});
	}

	// 若连接初期仅拿到了静态兜底表，首轮正常完成后底层服务已就绪，异步补拉一次真实在线模型列表
	if (
		!opts?.aborted &&
		!opts?.errorMessage &&
		!host.dynamicModelsLoaded &&
		!host.refreshingModels &&
		host.driver.listModels
	) {
		runSync("list_models", () => {
			void Promise.resolve(host.listModels()).catch((err) => logFailure("list_models", err));
		});
	}
}
