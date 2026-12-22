/**
 * 回合收尾后的非阻塞副作用集合与通用后置钩子实现。
 * - 默认引擎的 Steer 设置读取与 codebuddy / bili claude 用量补刷；
 * - 通用首轮标题同步适配；
 * - `runPostTurnSideEffects`：逐项隔离异常与异步拒绝，保证任一后置失败不阻断主收口。
 */
import { normalizeAgySteerDelaySec } from "../client-state.js";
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
import { scheduleAgySessionTitleSync, type AgySessionAdapterHost } from "./agy-session-adapter.js";
import { findCodebuddyTurnUsage, prefetchBiliCacheSamples } from "./agy-session-sync.js";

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
 * 将通用钩子宿主适配为标题同步函数所需的完整适配层宿主。
 * 单测/最小宿主可能缺少部分 AGY 专属字段，此处补齐无副作用兜底，避免标题同步失败。
 */
function adaptTitleSyncHost(host: DriverHookHost): AgySessionAdapterHost {
	const source = host as unknown as Partial<AgySessionAdapterHost>;
	const bgTasks = source.agyBgTasks ?? new Map<string, import("../protocol.js").BgServer>();
	return {
		...(source as AgySessionAdapterHost),
		cwd: host.cwd,
		engine: host.engine,
		driver: host.driver,
		activeConvId: host.activeConvId,
		disposed: host.disposed,
		conversations: host.conversations,
		stateStore: host.stateStore as unknown as AgySessionAdapterHost["stateStore"],
		store: host.store as unknown as AgySessionAdapterHost["store"],
		agyBgTasks: bgTasks,
		pushLocalBgTasksChanged: source.pushLocalBgTasksChanged ?? (() => {}),
		isConvStreaming: host.isConvStreaming,
		flushSnapshot: host.flushSnapshot,
		refreshSessions: host.refreshSessions,
		notifyPeerViewers: host.notifyPeerViewers,
		emitNotice: (level, text, textEn) => host.emitNotice(level, text, textEn),
	};
}

/** 通用首轮标题同步：所有实现 watchSessionTitle / fetchSessionTitle 的驱动共用同一实现 */
export function scheduleGenericSessionTitleSync(
	host: DriverHookHost,
	params: SessionTitleSyncParams,
): (() => void) | undefined {
	return scheduleAgySessionTitleSync(adaptTitleSyncHost(host), params);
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

	// 后置用量 / bili 缓存样本补刷（各引擎实现自行判定适用范围）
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

	// 收尾后监听 transcript（后台任务完成后的自动唤醒回复依赖该监听）
	runSync("watch_turn_end", () => {
		host.driverHooks.watchTurnEnd(hookHost, conv, turnDriver.id, turn.cwd);
	});
}
