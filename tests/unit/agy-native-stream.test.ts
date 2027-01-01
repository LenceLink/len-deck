import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AgyConnectError,
	type AgyConnectClient,
	type AgyStateUpdateEnvelope,
} from "../../server/universal/agy/agy-connect-client.js";
import type { AgyCascadeProjection } from "../../server/universal/agy/agy-state-mapper.js";
import {
	AgyNativeStreamManager,
	type AgyNativeStreamHost,
	classifyStreamBaselineFrame,
	isRecoverableStreamError,
	isTerminalRunStatus,
} from "../../server/universal/drivers/agy-native-stream.js";

/** 构造最小状态帧（仅保留基线判定与重连测试所需字段） */
function frame(update: Record<string, unknown>): AgyStateUpdateEnvelope {
	return { update } as unknown as AgyStateUpdateEnvelope;
}

describe("agy-native-stream 基线判定纯函数", () => {
	it("非首帧基线阶段直接透传，不改写任何抑制标志", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({ status: "CASCADE_RUN_STATUS_RUNNING" }),
			needsInitialBaseline: false,
			dispatched: true,
		});
		expect(res).toEqual({
			needsInitialBaseline: false,
			baselineReady: false,
			suppressInitialDeltas: false,
			pureBaselineFastForward: false,
		});
	});

	it("完整基线（indices 覆盖 totalLength）判定基线就绪并静默快进历史", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: { stepsUpdate: { indices: [0, 1], steps: [{}, {}], totalLength: 2 } },
			}),
			needsInitialBaseline: true,
			dispatched: false,
		});
		expect(res.needsInitialBaseline).toBe(false);
		expect(res.baselineReady).toBe(true);
		expect(res.suppressInitialDeltas).toBe(true);
		expect(res.pureBaselineFastForward).toBe(true);
		expect(res.suppressUpToStepIndex).toBeUndefined();
	});

	it("空历史完整基线（totalLength=0）判定基线就绪", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: { stepsUpdate: { indices: [], steps: [], totalLength: 0 } },
			}),
			needsInitialBaseline: true,
		});
		expect(res.baselineReady).toBe(true);
		expect(res.needsInitialBaseline).toBe(false);
	});

	it("稀疏分片（indices 未覆盖 totalLength）保持等待基线并整帧静默快进", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: { stepsUpdate: { indices: [1], steps: [{}], totalLength: 3 } },
			}),
			needsInitialBaseline: true,
		});
		expect(res.needsInitialBaseline).toBe(true);
		expect(res.baselineReady).toBe(false);
		expect(res.suppressInitialDeltas).toBe(true);
		expect(res.pureBaselineFastForward).toBe(true);
	});

	it("命中本轮 clientMessageId 的用户步时基线就绪并抑制到该步", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [1],
						steps: [{ userInput: { clientMessageId: "cid-1" } }],
						totalLength: 3,
					},
				},
			}),
			needsInitialBaseline: true,
			dispatched: true,
			clientMessageId: "cid-1",
		});
		expect(res.needsInitialBaseline).toBe(false);
		expect(res.baselineReady).toBe(true);
		expect(res.suppressInitialDeltas).toBe(false);
		expect(res.suppressUpToStepIndex).toBe(1);
		expect(res.pureBaselineFastForward).toBe(false);
	});

	it("RUNNING 帧未命中 clientMessageId 时按 baselineStepWaterline 兜底抑制", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: { stepsUpdate: { indices: [0], steps: [{}], totalLength: 1 } },
			}),
			needsInitialBaseline: true,
			dispatched: true,
			clientMessageId: "cid-target",
			sawRunning: true,
			baselineStepWaterline: 7,
		});
		expect(res.baselineReady).toBe(true);
		expect(res.suppressInitialDeltas).toBe(false);
		expect(res.suppressUpToStepIndex).toBe(7);
	});

	it("非 RUNNING 迟到基线即使已 dispatched 也走纯基线快进", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0],
						steps: [{ userInput: {} }],
						totalLength: 1,
					},
				},
			}),
			needsInitialBaseline: true,
			dispatched: true,
			clientMessageId: "cid-target",
			sawRunning: false,
		});
		expect(res.needsInitialBaseline).toBe(false);
		expect(res.baselineReady).toBe(true);
		expect(res.suppressInitialDeltas).toBe(true);
		expect(res.pureBaselineFastForward).toBe(true);
		expect(res.suppressUpToStepIndex).toBeUndefined();
	});

	it("RUNNING 迟到基线有 clientMessageId 却未命中且无 waterline 时，绝不拿旧轮次 lastUserStep 当水位重放", () => {
		const res = classifyStreamBaselineFrame({
			envelope: frame({
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1, 2, 3],
						steps: [
							{ userInput: { clientMessageId: "cid-turn-1" } },
							{},
							{ userInput: { clientMessageId: "cid-turn-2" } },
							{},
						],
						totalLength: 4,
					},
				},
			}),
			needsInitialBaseline: true,
			dispatched: true,
			clientMessageId: "cid-turn-3",
			sawRunning: false,
			baselineStepWaterline: -1,
		});
		expect(res.needsInitialBaseline).toBe(false);
		expect(res.baselineReady).toBe(true);
		expect(res.suppressInitialDeltas).toBe(true);
		expect(res.pureBaselineFastForward).toBe(true);
		expect(res.suppressUpToStepIndex).toBeUndefined();
	});
});

describe("agy-native-stream 状态与错误分类", () => {
	it("isTerminalRunStatus 仅识别终态状态", () => {
		for (const status of ["CASCADE_RUN_STATUS_IDLE", "IDLE", "completed", "FAILED", "CANCELLED"]) {
			expect(isTerminalRunStatus(status)).toBe(true);
		}
		for (const status of ["CASCADE_RUN_STATUS_RUNNING", "GENERATING", "UNKNOWN"]) {
			expect(isTerminalRunStatus(status)).toBe(false);
		}
	});

	it("isRecoverableStreamError 识别传输抖动与可重试 Connect 错误", () => {
		expect(isRecoverableStreamError(null)).toBe(false);
		expect(isRecoverableStreamError(new AgyConnectError("Stream", "unavailable", { code: "unavailable" }))).toBe(true);
		expect(isRecoverableStreamError(new AgyConnectError("Stream", "bad", { code: "invalid_argument" }))).toBe(false);
		expect(isRecoverableStreamError(new AgyConnectError("Stream", "no code"))).toBe(false);
		expect(isRecoverableStreamError(new Error("TypeError: terminated"))).toBe(true);
		expect(isRecoverableStreamError(new Error("socket hang up"))).toBe(true);
		expect(isRecoverableStreamError({ cause: new Error("ECONNRESET") })).toBe(true);
		expect(isRecoverableStreamError(new Error("bad request"))).toBe(false);
	});
});

/** 构造长驻流管理器最小宿主（投影与回调均为轻量假体） */
function makeHost(overrides: Partial<AgyNativeStreamHost> = {}): AgyNativeStreamHost {
	const projections = new Map<string, AgyCascadeProjection>();
	const projectionStub = {
		getMaxStepIndex: () => -1,
		isWorking: () => false,
		buildSnapshot: () => ({}),
	} as unknown as AgyCascadeProjection;
	const client = {
		streamAgentState: vi.fn(() => new Promise(() => {})),
	} as unknown as AgyConnectClient;
	const host: AgyNativeStreamHost = {
		client,
		projections,
		waitingKeysBySession: new Map(),
		pendingInteractions: new Map(),
		isDisposed: () => false,
		isAborted: () => false,
		getActiveSessionId: () => null,
		getActiveTurn: () => null,
		setConnected: vi.fn(),
		getExternalStateListener: () => null,
		getExternalSideEffectsListener: () => null,
		ensureProjection: (cascadeId) => {
			projections.set(cascadeId, projectionStub);
			return projectionStub;
		},
		getOrCreateWaitingKeys: () => new Set(),
		clearPendingInteractionsForSession: vi.fn(),
		handleStreamEnvelope: vi.fn(),
		deleteProjectionIfInactive: vi.fn(),
		resolveDisplayModelId: () => "default",
		...overrides,
	};
	return host;
}

describe("AgyNativeStreamManager 流池状态机", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("达到 maxStreams 时优先淘汰最久未活跃且非当前会话/非活跃轮次的流", () => {
		const host = makeHost();
		const manager = new AgyNativeStreamManager(host, { maxStreams: 2, idleTtlMs: 60_000 });
		const e1 = manager.openSessionStream("s1", { autoStart: false, expectBaseline: false });
		vi.advanceTimersByTime(10);
		manager.openSessionStream("s2", { autoStart: false, expectBaseline: false });
		vi.advanceTimersByTime(10);
		expect(e1.closed).toBe(false);
		expect(manager.sessionStreams.size).toBe(2);

		manager.openSessionStream("s3", { autoStart: false, expectBaseline: false });
		expect(manager.sessionStreams.has("s1")).toBe(false);
		expect(e1.closed).toBe(true);
		expect(manager.sessionStreams.has("s2")).toBe(true);
		expect(manager.sessionStreams.has("s3")).toBe(true);
		expect(host.deleteProjectionIfInactive).toHaveBeenCalledWith("s1");
		manager.disposeStreams();
	});

	it("空闲流超过 idleTtlMs 后自动关闭并回收投影", () => {
		const host = makeHost();
		const manager = new AgyNativeStreamManager(host, { maxStreams: 4, idleTtlMs: 1_000 });
		const entry = manager.openSessionStream("s-idle", { autoStart: false, expectBaseline: false });
		vi.advanceTimersByTime(999);
		expect(manager.sessionStreams.has("s-idle")).toBe(true);
		vi.advanceTimersByTime(1);
		expect(entry.closed).toBe(true);
		expect(manager.sessionStreams.has("s-idle")).toBe(false);
		expect(host.deleteProjectionIfInactive).toHaveBeenCalledWith("s-idle");
		manager.disposeStreams();
	});

	it("外部旁观断流按指数退避重连，耗尽后转为低频休眠探测并仅触发一次 fallback", () => {
		const onStreamFallback = vi.fn();
		const host = makeHost({
			getExternalSideEffectsListener: () => ({ onStreamFallback }),
		});
		const manager = new AgyNativeStreamManager(host, {
			maxStreams: 4,
			idleTtlMs: 60_000,
			reconnectBaseMs: 100,
			reconnectMaxMs: 1_000,
			reconnectMaxAttempts: 2,
			dormantMs: 5_000,
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		manager.externalWatchedSessions.add("ext-1");
		const first = manager.openSessionStream("ext-1", { autoStart: false, expectBaseline: true });

		// 第 1 次断流：attempt 0 → 延迟 100ms 重连
		manager.handleStreamClosed(first, new Error("terminated"));
		expect(manager.streamReconnectAttempts.get("ext-1")).toBe(1);
		expect(manager.streamReconnectTimers.has("ext-1")).toBe(true);
		expect(onStreamFallback).not.toHaveBeenCalled();
		vi.advanceTimersByTime(99);
		expect(manager.sessionStreams.has("ext-1")).toBe(false);
		vi.advanceTimersByTime(1);
		const second = manager.sessionStreams.get("ext-1");
		expect(second).toBeDefined();

		// 第 2 次断流：attempt 1 → 延迟 200ms 重连
		manager.handleStreamClosed(second!, new Error("terminated"));
		expect(manager.streamReconnectAttempts.get("ext-1")).toBe(2);
		vi.advanceTimersByTime(199);
		expect(manager.sessionStreams.has("ext-1")).toBe(false);
		vi.advanceTimersByTime(1);
		const third = manager.sessionStreams.get("ext-1");
		expect(third).toBeDefined();

		// 第 3 次断流：快速退避耗尽 → 延迟 dormantMs 并触发一次 onStreamFallback
		manager.handleStreamClosed(third!, new Error("terminated"));
		expect(manager.streamReconnectAttempts.get("ext-1")).toBe(3);
		expect(onStreamFallback).toHaveBeenCalledTimes(1);
		expect(onStreamFallback).toHaveBeenCalledWith("ext-1");
		vi.advanceTimersByTime(4_999);
		expect(manager.sessionStreams.has("ext-1")).toBe(false);
		vi.advanceTimersByTime(1);
		const fourth = manager.sessionStreams.get("ext-1");
		expect(fourth).toBeDefined();

		// 休眠探测再次断流：保持 5s 间隔，不重复触发 fallback
		manager.handleStreamClosed(fourth!, new Error("terminated"));
		expect(onStreamFallback).toHaveBeenCalledTimes(1);
		expect(manager.streamReconnectAttempts.get("ext-1")).toBe(3);
		manager.disposeStreams();
	});

	it("活跃轮次可恢复断流按上限重连，超限后置入 streamError 并调用 finish 结束等待", () => {
		const finish = vi.fn();
		const turn = {
			seq: 1,
			cascadeId: "act-1",
			aborted: false,
			finished: false,
			streamError: null as string | null,
			finish,
		} as any;
		const host = makeHost({
			getActiveTurn: () => turn,
		});
		const manager = new AgyNativeStreamManager(host, {
			maxStreams: 4,
			idleTtlMs: 60_000,
			reconnectBaseMs: 50,
			reconnectMaxMs: 200,
			reconnectMaxAttempts: 1,
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const first = manager.openSessionStream("act-1", { autoStart: false, expectBaseline: false });

		// 第 1 次可恢复断流：自动排期重连，不立即 finish
		manager.handleStreamClosed(first, new Error("ECONNRESET"));
		expect(finish).not.toHaveBeenCalled();
		expect(manager.streamReconnectTimers.has("act-1")).toBe(true);
		vi.advanceTimersByTime(50);
		const second = manager.sessionStreams.get("act-1");
		expect(second).toBeDefined();

		// 第 2 次断流：超过 reconnectMaxAttempts(1)，记录 streamError 并调用 turn.finish 终止回合
		manager.handleStreamClosed(second!, new Error("ECONNRESET"));
		expect(finish).toHaveBeenCalledTimes(1);
		expect(turn.streamError).toContain("ECONNRESET");
		manager.disposeStreams();
	});

	it("waitForStreamBaseline 超时自动 resolve 并清理监听，收到基线信号后立刻 resolve", async () => {
		const host = makeHost();
		const manager = new AgyNativeStreamManager(host, { maxStreams: 4, idleTtlMs: 60_000 });
		const entry = manager.openSessionStream("base-1", { autoStart: false, expectBaseline: true });

		// 超时分支：未到 timeoutMs 前挂起，到期后 resolve 并清理 baselineResolvers
		let timedOut = false;
		const timeoutPromise = manager.waitForStreamBaseline(entry, 200).then(() => {
			timedOut = true;
		});
		expect(entry.baselineResolvers).toHaveLength(1);
		vi.advanceTimersByTime(199);
		await Promise.resolve();
		expect(timedOut).toBe(false);
		vi.advanceTimersByTime(1);
		await timeoutPromise;
		expect(timedOut).toBe(true);
		expect(entry.baselineResolvers).toHaveLength(0);

		// 基线就绪分支
		const entry2 = manager.openSessionStream("base-2", { autoStart: false, expectBaseline: true });
		let resolved = false;
		const readyPromise = manager.waitForStreamBaseline(entry2, 500).then(() => {
			resolved = true;
		});
		entry2.baselineReady = true;
		for (const done of entry2.baselineResolvers.splice(0)) done();
		await readyPromise;
		expect(resolved).toBe(true);
		expect(entry2.baselineResolvers).toHaveLength(0);
		manager.disposeStreams();
	});

	it("disposeStreams 清理全部活跃流、重连定时器与外部监听集", () => {
		const host = makeHost();
		const manager = new AgyNativeStreamManager(host, {
			maxStreams: 4,
			idleTtlMs: 60_000,
			reconnectBaseMs: 500,
			reconnectMaxAttempts: 3,
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		manager.externalWatchedSessions.add("ext-dispose");
		const entry = manager.openSessionStream("ext-dispose", { autoStart: false, expectBaseline: true });
		manager.handleStreamClosed(entry, new Error("terminated"));
		expect(manager.streamReconnectTimers.has("ext-dispose")).toBe(true);

		manager.disposeStreams();
		expect(manager.sessionStreams.size).toBe(0);
		expect(manager.streamReconnectTimers.size).toBe(0);
		expect(manager.streamReconnectAttempts.size).toBe(0);
		expect(manager.externalWatchedSessions.size).toBe(0);
		// 推进时间不应重新拉起已销毁的流
		vi.advanceTimersByTime(10_000);
		expect(manager.sessionStreams.size).toBe(0);
	});
});
