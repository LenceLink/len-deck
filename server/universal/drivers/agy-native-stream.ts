/**
 * Antigravity (agy) 原生驱动长驻状态流子模块：
 * - 单会话长驻 `StreamAgentStateUpdates` 连接池与生命周期管理（建流、空闲淘汰、断线重连与外部旁观休眠探测）；
 * - 首帧基线判定纯函数 `classifyStreamBaselineFrame`，将复杂基线快进逻辑从驱动主类解耦便于单测；
 * - 本模块只单向依赖底层协议/投影/交互模块，绝不反向 import `agy-native.ts`。
 */
import type { UiQuestion } from "../../protocol.js";
import type { AgentEventSink } from "../driver-base.js";
import { createLogger } from "../../logger.js";
import {
	AgyConnectError,
	type AgyConnectClient,
	type AgyModelOrAlias,
	type AgyStateUpdateEnvelope,
} from "../agy/agy-connect-client.js";
import type { AgyPendingInteractionMeta } from "../agy/agy-interaction.js";
import type { AgyBackgroundTaskItem, AgyCascadeProjection, AgyProjectedSnapshot } from "../agy/agy-state-mapper.js";

const agyNativeLog = createLogger("agy-native");

/** 单驱动实例最多同时维持的长驻会话流数量（避免长周期切会话累积空闲连接） */
export const MAX_SESSION_STREAMS = 8;
/** 非活跃长驻流（含外部旁观流）空闲超时阈值（毫秒） */
export const IDLE_SESSION_STREAM_TTL_MS = 30 * 60 * 1000;
/** 长驻流异常断开后的重连退避参数（最大约 2 分钟窗口覆盖共享 cli-server 重启） */
export const STREAM_RECONNECT_BASE_MS = 500;
export const STREAM_RECONNECT_MAX_MS = 15_000;
export const STREAM_RECONNECT_MAX_ATTEMPTS = 10;
/** 外部旁观流快速退避耗尽后的低频保活探测间隔（覆盖 agy 1.6+ 无 transcript.jsonl 场景） */
export const STREAM_RECONNECT_DORMANT_MS = 30_000;
/** 外部原生 TUI 旁观状态推送节流间隔（ms） */
export const EXTERNAL_SNAPSHOT_DEBOUNCE_MS = 120;

/** 可恢复的底层传输断流特征（如 Node fetch/undici 抛出的 TypeError: terminated） */
const RECOVERABLE_STREAM_ERROR_RE =
	/\b(terminated|econnreset|socket hang up|fetch failed|epipe|etimedout|econnrefused|premature close|err_stream_premature_close|network error|connection reset|broken pipe)\b/i;

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** 原生单流外部旁观 / 后台唤醒副作用回调（由 UniversalSession 绑定） */
export interface AgyExternalSideEffectsListener {
	onBackgroundTasks?: (cascadeId: string, tasks: AgyBackgroundTaskItem[]) => void;
	onPlanSteps?: (cascadeId: string, rawSteps: unknown) => void;
	onApprovalRequest?: (
		cascadeId: string,
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
	) => boolean | void;
	onQuestionRequest?: (cascadeId: string, requestId: string, questions: UiQuestion[]) => boolean | void;
	onInteractionResolved?: (cascadeId: string, requestId: string, kind: "approval" | "question") => void;
	onSubagentSpawned?: (
		parentCascadeId: string,
		info: import("../agy/agy-side-effects.js").AgySubagentSpawnInfo,
	) => void;
	onStreamFallback?: (cascadeId: string) => void;
}

/** 单会话长驻状态流连接项（1 个 cascadeId 最多维持 1 条活跃订阅 + 1 份投影） */
export interface SessionStreamEntry {
	cascadeId: string;
	abortController: AbortController;
	needsInitialBaseline: boolean;
	baselineReady: boolean;
	baselineResolvers: Array<() => void>;
	externalTimer: NodeJS.Timeout | null;
	idleTimer: NodeJS.Timeout | null;
	manualStop: boolean;
	closed: boolean;
	lastActiveAt: number;
}

/** 活跃发送轮次上下文（挂载在对应会话的长驻流上，回合结束后仅摘除不关流） */
export interface ActiveTurnState {
	seq: number;
	cascadeId: string;
	sink: AgentEventSink;
	clientMessageId: string;
	baselineStepWaterline: number;
	userStepIndex?: number;
	lastTimingKey?: string;
	lastUsageKey?: string;
	lastCostKey?: string;
	dispatched: boolean;
	sawRunning: boolean;
	sawActivity: boolean;
	sawOutputDelta: boolean;
	sawForegroundBgTask: boolean;
	bgWakeupGraceTimer: NodeJS.Timeout | null;
	dispatchedSteerIds: Set<string>;
	reachedTerminal: boolean;
	aborted: boolean;
	stepError: string | null;
	streamError: string | null;
	finished: boolean;
	finish: () => void;
}

/** 判断状态字符串是否为非运行终态 */
export function isTerminalRunStatus(status: string): boolean {
	const upper = status.toUpperCase();
	return (
		upper === "CASCADE_RUN_STATUS_IDLE" ||
		upper === "IDLE" ||
		upper === "CASCADE_RUN_STATUS_DONE" ||
		upper === "DONE" ||
		upper === "CASCADE_RUN_STATUS_COMPLETED" ||
		upper === "COMPLETED" ||
		upper === "CASCADE_RUN_STATUS_CANCELLED" ||
		upper === "CANCELLED" ||
		upper === "CASCADE_RUN_STATUS_FAILED" ||
		upper === "FAILED" ||
		upper === "CASCADE_RUN_STATUS_ERROR" ||
		upper === "ERROR"
	);
}

/** 判断状态流中断错误是否属于可自动重连的传输抖动（排除无错误 EOF 与业务/协议终态错误） */
export function isRecoverableStreamError(err: unknown): boolean {
	if (!err) return false;
	if (err instanceof AgyConnectError) {
		if (!err.code) return false;
		const code = err.code.toLowerCase();
		return code === "unavailable" || code === "internal" || code === "unknown";
	}
	if (RECOVERABLE_STREAM_ERROR_RE.test(messageOf(err))) return true;
	const cause = (err as { cause?: unknown })?.cause;
	return Boolean(cause && RECOVERABLE_STREAM_ERROR_RE.test(messageOf(cause)));
}

/** 首帧基线分类输入 */
export interface StreamBaselineFrameInput {
	envelope: AgyStateUpdateEnvelope;
	needsInitialBaseline: boolean;
	dispatched?: boolean;
	clientMessageId?: string;
	sawRunning?: boolean;
	baselineStepWaterline?: number;
}

/** 首帧基线分类结果 */
export interface StreamBaselineFrameClassification {
	needsInitialBaseline: boolean;
	baselineReady: boolean;
	suppressInitialDeltas: boolean;
	suppressUpToStepIndex?: number;
	pureBaselineFastForward: boolean;
}

/** 判定长驻流单帧在首帧基线阶段的处理策略： - 完整基线（空历史 / 覆盖全部 totalLength / 无 totalLength 时包含首步 0）或命中本轮 clientMessageId → 基线就绪； - 命中本轮用户步 → 抑制到该步；RUNNING 帧按 waterline 兜底（仅无 clientMessageId 时才允许按 lastUserStep 兜底）； - 未命中本轮 clientMessageId 且无 waterline 的迟到基线，或非 RUNNING 基线/稀疏分片 → 整帧纯基线静默快进，绝不重放旧历史。 */
export function classifyStreamBaselineFrame(input: StreamBaselineFrameInput): StreamBaselineFrameClassification {
	const { envelope, needsInitialBaseline } = input;
	const passthrough: StreamBaselineFrameClassification = {
		needsInitialBaseline,
		baselineReady: false,
		suppressInitialDeltas: false,
		pureBaselineFastForward: false,
	};
	if (!needsInitialBaseline) return passthrough;

	const stepsUpdate = envelope.update?.mainTrajectoryUpdate?.stepsUpdate;
	const indices = Array.isArray(stepsUpdate?.indices) ? stepsUpdate.indices : [];
	const totalLength = typeof stepsUpdate?.totalLength === "number" ? stepsUpdate.totalLength : undefined;
	const hasBaselineSteps = Boolean(
		stepsUpdate &&
		(totalLength === 0 ||
			(indices.length > 0 &&
				((totalLength !== undefined && indices.length >= totalLength) ||
					(totalLength === undefined && indices.includes(0))))),
	);

	let localUserStep = -1;
	let lastUserStep = -1;
	if (input.dispatched && indices.length > 0 && Array.isArray(stepsUpdate?.steps)) {
		const count = Math.min(indices.length, stepsUpdate.steps.length);
		for (let i = 0; i < count; i++) {
			const st = stepsUpdate.steps[i] as Record<string, unknown> | undefined;
			const ui = st?.userInput as Record<string, unknown> | undefined;
			const idx = Number(indices[i]);
			if (!Number.isInteger(idx) || idx < 0) continue;
			if (ui) lastUserStep = idx;
			if (input.clientMessageId && ui?.clientMessageId === input.clientMessageId) localUserStep = idx;
		}
	}

	if (hasBaselineSteps || localUserStep >= 0) {
		const result: StreamBaselineFrameClassification = {
			needsInitialBaseline: false,
			baselineReady: true,
			suppressInitialDeltas: false,
			pureBaselineFastForward: false,
		};
		if (input.dispatched) {
			const frameStatus = typeof envelope.update?.status === "string" ? envelope.update.status.toUpperCase() : "";
			const isRunningFrame = frameStatus.includes("RUNNING") || frameStatus.includes("GENERATING");
			if (localUserStep >= 0) {
				result.suppressUpToStepIndex = localUserStep;
			} else if ((isRunningFrame || input.sawRunning) && (input.baselineStepWaterline ?? -1) >= 0) {
				result.suppressUpToStepIndex = input.baselineStepWaterline;
			} else if (!input.clientMessageId && (isRunningFrame || input.sawRunning) && lastUserStep >= 0) {
				// 仅在调用方未提供 clientMessageId 时才允许按 lastUserStep 兜底；
				// 有 clientMessageId 却未命中且无 waterline 时，基线帧尚不含本轮 USER_INPUT，禁止拿上一轮的 lastUserStep 当水位重放旧历史。
				result.suppressUpToStepIndex = lastUserStep;
			} else {
				result.suppressInitialDeltas = true;
				result.pureBaselineFastForward = true;
			}
		} else {
			result.suppressInitialDeltas = true;
			result.pureBaselineFastForward = true;
		}
		return result;
	}
	if (stepsUpdate && indices.length > 0) {
		return {
			needsInitialBaseline: true,
			baselineReady: false,
			suppressInitialDeltas: true,
			pureBaselineFastForward: true,
		};
	}
	return passthrough;
}

/** 长驻流管理器所需的驱动宿主接口（由 AgyNativeDriver 以闭包方式实现） */
export interface AgyNativeStreamHost {
	readonly client: AgyConnectClient;
	readonly projections: Map<string, AgyCascadeProjection>;
	readonly waitingKeysBySession: Map<string, Set<string>>;
	readonly pendingInteractions: Map<string, AgyPendingInteractionMeta>;
	isDisposed(): boolean;
	isAborted(): boolean;
	getActiveSessionId(): string | null;
	getActiveTurn(): ActiveTurnState | null;
	setConnected(connected: boolean): void;
	getExternalStateListener(): ((cascadeId: string, snapshot: AgyProjectedSnapshot) => void) | null;
	getExternalSideEffectsListener(): AgyExternalSideEffectsListener | null;
	ensureProjection(cascadeId: string): AgyCascadeProjection;
	getOrCreateWaitingKeys(cascadeId: string): Set<string>;
	clearPendingInteractionsForSession(
		cascadeId: string,
		notifyResolved: boolean,
		options?: { preserveWaitingKeys?: boolean },
	): void;
	handleStreamEnvelope(entry: SessionStreamEntry, envelope: AgyStateUpdateEnvelope): void;
	deleteProjectionIfInactive(cascadeId: string): void;
	resolveDisplayModelId(usedModel: AgyModelOrAlias | null): string;
}

/** 长驻流管理器可调参数（默认值与生产常量一致，单测可注入短阈值） */
export interface AgyNativeStreamManagerOptions {
	maxStreams?: number;
	idleTtlMs?: number;
	reconnectBaseMs?: number;
	reconnectMaxMs?: number;
	reconnectMaxAttempts?: number;
	dormantMs?: number;
	snapshotDebounceMs?: number;
}

/** 单会话长驻流池管理器： 负责 `sessionStreams` / 重连定时器 / 重连计数 / 外部旁观集合的全部状态机操作， 通过宿主接口读取驱动活跃状态并回调投影与帧分发，避免反向依赖驱动类。 */
export class AgyNativeStreamManager {
	readonly sessionStreams = new Map<string, SessionStreamEntry>();
	readonly streamReconnectTimers = new Map<string, NodeJS.Timeout>();
	readonly streamReconnectAttempts = new Map<string, number>();
	readonly externalWatchedSessions = new Set<string>();
	/** 因父会话派发 invoke_subagent 而自动挂载的子代理流（淘汰优先级介于普通空闲流与手动外部流之间） */
	readonly autoWatchedSubagents = new Set<string>();
	private readonly opts: Required<AgyNativeStreamManagerOptions>;

	constructor(
		private readonly host: AgyNativeStreamHost,
		options: AgyNativeStreamManagerOptions = {},
	) {
		this.opts = {
			maxStreams: options.maxStreams ?? MAX_SESSION_STREAMS,
			idleTtlMs: options.idleTtlMs ?? IDLE_SESSION_STREAM_TTL_MS,
			reconnectBaseMs: options.reconnectBaseMs ?? STREAM_RECONNECT_BASE_MS,
			reconnectMaxMs: options.reconnectMaxMs ?? STREAM_RECONNECT_MAX_MS,
			reconnectMaxAttempts: options.reconnectMaxAttempts ?? STREAM_RECONNECT_MAX_ATTEMPTS,
			dormantMs: options.dormantMs ?? STREAM_RECONNECT_DORMANT_MS,
			snapshotDebounceMs: options.snapshotDebounceMs ?? EXTERNAL_SNAPSHOT_DEBOUNCE_MS,
		};
	}

	/** 标记流首帧基线就绪并唤醒等待方 */
	markStreamBaselineReady(entry: SessionStreamEntry): void {
		if (entry.baselineReady) return;
		entry.baselineReady = true;
		const resolvers = entry.baselineResolvers.splice(0, entry.baselineResolvers.length);
		for (const resolve of resolvers) resolve();
	}

	/** 清理指定会话的重连定时器 */
	clearReconnectTimer(cascadeId: string): void {
		const timer = this.streamReconnectTimers.get(cascadeId);
		if (timer) {
			clearTimeout(timer);
			this.streamReconnectTimers.delete(cascadeId);
		}
	}

	/** 判断会话当前是否持有未关闭且未中止的活跃长驻流 */
	hasActiveSessionStream(sessionId: string): boolean {
		const cascadeId = (sessionId || "").trim();
		if (!cascadeId) return false;
		const entry = this.sessionStreams.get(cascadeId);
		return Boolean(entry && !entry.closed && !entry.abortController.signal.aborted);
	}

	/** 主动关闭指定会话长驻流（清定时器、摘投影交互并 abort 连接） */
	closeSessionStream(cascadeId: string): void {
		this.clearReconnectTimer(cascadeId);
		this.streamReconnectAttempts.delete(cascadeId);
		const entry = this.sessionStreams.get(cascadeId);
		if (!entry) return;
		this.sessionStreams.delete(cascadeId);
		entry.manualStop = true;
		entry.closed = true;
		if (entry.externalTimer) {
			clearTimeout(entry.externalTimer);
			entry.externalTimer = null;
		}
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		if (this.host.getActiveTurn()?.cascadeId !== cascadeId)
			this.host.clearPendingInteractionsForSession(cascadeId, true);
		this.markStreamBaselineReady(entry);
		try {
			entry.abortController.abort();
		} catch (error) {
			agyNativeLog.debug("agy_native.stream.abort_failed", { cascadeId, error: messageOf(error) });
		}
	}

	/** 流池达到上限时优先淘汰最久未活跃的非当前/非活跃轮次流（保护主会话与手动打开的外部流） */
	evictIdleSessionStreamsIfNeeded(keepCascadeId: string): void {
		if (this.sessionStreams.size < this.opts.maxStreams) return;
		const activeTurn = this.host.getActiveTurn();
		const activeSessionId = this.host.getActiveSessionId();
		const pickOldest = (mode: "unwatched" | "autoSubagent" | "any"): string | null => {
			let oldestKey: string | null = null;
			let oldestAt = Infinity;
			for (const [cid, entry] of this.sessionStreams) {
				if (cid === keepCascadeId || cid === activeSessionId || activeTurn?.cascadeId === cid) continue;
				if (mode === "unwatched" && this.externalWatchedSessions.has(cid)) continue;
				if (mode === "autoSubagent" && !this.autoWatchedSubagents.has(cid)) continue;
				if (entry.lastActiveAt < oldestAt) {
					oldestAt = entry.lastActiveAt;
					oldestKey = cid;
				}
			}
			return oldestKey;
		};
		const candidate = pickOldest("unwatched") ?? pickOldest("autoSubagent") ?? pickOldest("any");
		if (candidate) {
			const wasAutoSubagent = this.autoWatchedSubagents.has(candidate);
			this.externalWatchedSessions.delete(candidate);
			this.autoWatchedSubagents.delete(candidate);
			this.closeSessionStream(candidate);
			this.host.deleteProjectionIfInactive(candidate);
			if (wasAutoSubagent) {
				// 自动子代理流被淘汰时立刻通知宿主降级 transcript 监听，避免状态永久冻结
				this.host.getExternalSideEffectsListener()?.onStreamFallback?.(candidate);
			}
		}
	}

	/** 为长驻流挂载空闲超时定时器（活跃会话/活跃轮次自动续期） */
	armIdleStreamTimer(entry: SessionStreamEntry): void {
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		if (entry.closed || this.host.isDisposed()) return;
		const timer = setTimeout(() => {
			entry.idleTimer = null;
			if (entry.closed || this.host.isDisposed() || this.sessionStreams.get(entry.cascadeId) !== entry) return;
			if (
				entry.cascadeId === this.host.getActiveSessionId() ||
				this.host.getActiveTurn()?.cascadeId === entry.cascadeId
			) {
				this.armIdleStreamTimer(entry);
				return;
			}
			agyNativeLog.debug("agy_native.stream.idle_closed", {
				cascadeId: entry.cascadeId,
				idleMs: Date.now() - entry.lastActiveAt,
			});
			this.externalWatchedSessions.delete(entry.cascadeId);
			this.autoWatchedSubagents.delete(entry.cascadeId);
			this.closeSessionStream(entry.cascadeId);
			this.host.deleteProjectionIfInactive(entry.cascadeId);
		}, this.opts.idleTtlMs);
		timer.unref?.();
		entry.idleTimer = timer;
	}

	/** 建立或复用单会话长驻状态流，并启动帧分发与断流回调 */
	openSessionStream(cascadeId: string, options: { autoStart: boolean; expectBaseline: boolean }): SessionStreamEntry {
		const existing = this.sessionStreams.get(cascadeId);
		if (existing && !existing.closed && !existing.abortController.signal.aborted) {
			existing.lastActiveAt = Date.now();
			this.armIdleStreamTimer(existing);
			return existing;
		}
		this.clearReconnectTimer(cascadeId);
		this.evictIdleSessionStreamsIfNeeded(cascadeId);
		this.host.ensureProjection(cascadeId);

		const abortController = new AbortController();
		const entry: SessionStreamEntry = {
			cascadeId,
			abortController,
			needsInitialBaseline: options.expectBaseline,
			baselineReady: !options.expectBaseline,
			baselineResolvers: [],
			externalTimer: null,
			idleTimer: null,
			manualStop: false,
			closed: false,
			lastActiveAt: Date.now(),
		};
		this.sessionStreams.set(cascadeId, entry);
		this.armIdleStreamTimer(entry);

		void this.host.client
			.streamAgentState(
				cascadeId,
				(envelope) => {
					if (entry.closed || entry.abortController.signal.aborted || this.host.isDisposed()) return;
					entry.lastActiveAt = Date.now();
					this.armIdleStreamTimer(entry);
					this.host.setConnected(true);
					this.streamReconnectAttempts.delete(cascadeId);
					this.host.handleStreamEnvelope(entry, envelope);
				},
				{ signal: abortController.signal, autoStart: options.autoStart },
			)
			.then(
				() => this.handleStreamClosed(entry, null),
				(err) => this.handleStreamClosed(entry, err),
			);
		return entry;
	}

	/** 处理长驻流关闭：活跃轮次指数退避重连、外部旁观低频休眠探测与状态回收 */
	handleStreamClosed(entry: SessionStreamEntry, err: unknown): void {
		const { cascadeId } = entry;
		const isCurrentStream = this.sessionStreams.get(cascadeId) === entry;
		entry.closed = true;
		if (entry.externalTimer) {
			clearTimeout(entry.externalTimer);
			entry.externalTimer = null;
		}
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = null;
		}
		this.markStreamBaselineReady(entry);
		if (isCurrentStream) this.sessionStreams.delete(cascadeId);
		if (err && !entry.manualStop && !entry.abortController.signal.aborted && this.sessionStreams.size === 0) {
			this.host.setConnected(false);
		}

		const turn = this.host.getActiveTurn();
		const disposed = this.host.isDisposed();
		const aborted = this.host.isAborted();
		if (isCurrentStream && !entry.manualStop && turn && turn.cascadeId === cascadeId && !turn.finished) {
			const canReconnectTurn =
				!turn.reachedTerminal && !turn.aborted && !disposed && !aborted && isRecoverableStreamError(err);
			if (canReconnectTurn) {
				const attempt = this.streamReconnectAttempts.get(cascadeId) ?? 0;
				if (attempt < this.opts.reconnectMaxAttempts) {
					this.streamReconnectAttempts.set(cascadeId, attempt + 1);
					const delayMs = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectBaseMs * Math.pow(2, attempt));
					this.clearReconnectTimer(cascadeId);
					agyNativeLog.debug("active_turn_stream_reconnect", {
						sid: cascadeId,
						attempt: attempt + 1,
						maxAttempts: this.opts.reconnectMaxAttempts,
						delayMs,
						error: messageOf(err),
					});
					const timer = setTimeout(() => {
						this.streamReconnectTimers.delete(cascadeId);
						if (this.host.isDisposed() || this.host.isAborted() || turn.finished || turn.aborted) return;
						if (this.host.getActiveTurn() !== turn) return;
						this.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
					}, delayMs);
					timer.unref?.();
					this.streamReconnectTimers.set(cascadeId, timer);
					return;
				}
				this.streamReconnectAttempts.delete(cascadeId);
				agyNativeLog.warn("active_turn_stream_reconnect_exhausted", {
					sid: cascadeId,
					attempt,
					maxAttempts: this.opts.reconnectMaxAttempts,
					error: messageOf(err),
				});
			}
			if (!turn.reachedTerminal && !turn.aborted && !disposed && !aborted) {
				turn.streamError = turn.streamError ?? (err ? messageOf(err) : "Antigravity 状态流意外中断");
			}
			turn.finish();
		}

		if (isCurrentStream && !disposed && this.host.getActiveTurn()?.cascadeId !== cascadeId) {
			this.host.clearPendingInteractionsForSession(cascadeId, true);
			const listener = this.host.getExternalStateListener();
			if (listener) {
				const projection = this.host.projections.get(cascadeId);
				if (projection && projection.isWorking()) {
					projection.status = "CASCADE_RUN_STATUS_IDLE";
					projection.fullyIdle = true;
					const snapshot = projection.buildSnapshot({
						resolveModelId: (rawId) => this.host.resolveDisplayModelId({ model: rawId }),
					});
					listener(cascadeId, snapshot);
				}
			}
		}

		if (!isCurrentStream || entry.manualStop || disposed || !this.externalWatchedSessions.has(cascadeId)) return;
		const attempt = this.streamReconnectAttempts.get(cascadeId) ?? 0;
		const errMsg = err ? messageOf(err) : "stream ended";
		let delayMs: number;
		if (attempt >= this.opts.reconnectMaxAttempts) {
			delayMs = this.opts.dormantMs;
			if (attempt === this.opts.reconnectMaxAttempts) {
				this.streamReconnectAttempts.set(cascadeId, this.opts.reconnectMaxAttempts + 1);
				agyNativeLog.warn("external_stream_dormant_probe", {
					sid: cascadeId,
					attempt,
					probeIntervalMs: this.opts.dormantMs,
					error: errMsg,
				});
				this.host.getExternalSideEffectsListener()?.onStreamFallback?.(cascadeId);
			}
		} else {
			this.streamReconnectAttempts.set(cascadeId, attempt + 1);
			delayMs = Math.min(this.opts.reconnectMaxMs, this.opts.reconnectBaseMs * Math.pow(2, attempt));
			const isColdStartNotRunning = attempt < 2 && /shared agy server is not running/i.test(errMsg);
			const logFields = {
				sid: cascadeId,
				attempt: attempt + 1,
				maxAttempts: this.opts.reconnectMaxAttempts,
				delayMs,
				coldStart: isColdStartNotRunning,
				error: errMsg,
			};
			agyNativeLog.debug("external_stream_reconnect", logFields);
		}
		this.clearReconnectTimer(cascadeId);
		const timer = setTimeout(() => {
			this.streamReconnectTimers.delete(cascadeId);
			if (this.host.isDisposed() || !this.externalWatchedSessions.has(cascadeId)) return;
			this.openSessionStream(cascadeId, { autoStart: false, expectBaseline: true });
		}, delayMs);
		timer.unref?.();
		this.streamReconnectTimers.set(cascadeId, timer);
	}

	/** 等待首帧基线就绪（带超时兜底，避免阻塞发消息） */
	waitForStreamBaseline(entry: SessionStreamEntry, timeoutMs: number): Promise<void> {
		if (entry.baselineReady || entry.closed) return Promise.resolve();
		return new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const idx = entry.baselineResolvers.indexOf(done);
				if (idx >= 0) entry.baselineResolvers.splice(idx, 1);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			timer.unref?.();
			entry.baselineResolvers.push(done);
		});
	}

	/** 节流推送外部旁观会话投影快照（活跃轮次不推送） */
	scheduleExternalSnapshot(entry: SessionStreamEntry, immediate = false): void {
		if (!this.host.getExternalStateListener() || this.host.isDisposed()) return;
		const emitNow = () => {
			if (entry.externalTimer) {
				clearTimeout(entry.externalTimer);
				entry.externalTimer = null;
			}
			const listener = this.host.getExternalStateListener();
			if (!listener || this.host.isDisposed() || this.host.getActiveTurn()?.cascadeId === entry.cascadeId) return;
			const projection = this.host.projections.get(entry.cascadeId);
			if (!projection || (projection.getMaxStepIndex() < 0 && !projection.isWorking())) return;
			const snapshot = projection.buildSnapshot({
				resolveModelId: (rawId) => this.host.resolveDisplayModelId({ model: rawId }),
			});
			listener(entry.cascadeId, snapshot);
		};
		if (immediate) {
			emitNow();
			return;
		}
		if (entry.externalTimer) return;
		entry.externalTimer = setTimeout(emitNow, this.opts.snapshotDebounceMs);
		entry.externalTimer.unref?.();
	}

	/** 释放全部长驻流、重连定时器与外部旁观集合 */
	disposeStreams(): void {
		for (const cid of [...this.sessionStreams.keys()]) this.closeSessionStream(cid);
		for (const cid of [...this.streamReconnectTimers.keys()]) this.clearReconnectTimer(cid);
		this.streamReconnectAttempts.clear();
		this.externalWatchedSessions.clear();
		this.autoWatchedSubagents.clear();
	}
}
