import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/index.js";

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (val: T) => void;
	reject: (err: Error) => void;
};

function createDeferred<T>(): Deferred<T> {
	let resolve!: (val: T) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

type DriverInternals = {
	activeProcess: unknown;
	activeTurns: Map<string, Record<string, unknown>>;
	nextRpcId: number;
	turnSeq: number;
	sendRpc: (proc: unknown, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
	bindPromptRpc: (
		turn: Record<string, unknown>,
		promptRpcId: number,
		rpcPromise: Promise<unknown>,
		isEarlyRejected?: () => boolean,
	) => void;
	dispatchSessionUpdate: (update: Record<string, unknown>, turn: Record<string, unknown>) => void;
};

function setupActiveTurn(driver: AgyAcpDriver, sid = "sid-steer-1") {
	const d = driver as unknown as DriverInternals;
	const proc = { pid: 99999, exitCode: null, stdin: { destroyed: false, write: vi.fn() } };
	d.activeProcess = proc;
	d.turnSeq = 1;
	d.nextRpcId = 10;

	const onUserMessageChunk = vi.fn();
	const onTurnComplete = vi.fn();
	const onError = vi.fn();
	const resolveTurn = vi.fn();
	const turn: Record<string, unknown> = {
		seq: 1,
		sessionId: sid,
		model: "gemini-4-hydrogen-medium",
		sink: {
			onThinkingDelta: vi.fn(),
			onTextDelta: vi.fn(),
			onToolStart: vi.fn(),
			onToolEnd: vi.fn(),
			onUserMessageChunk,
			onTurnComplete,
			onError,
		},
		aborted: false,
		completed: false,
		hadText: false,
		inTextBlock: false,
		contextTokens: 0,
		contextWindow: 0,
		promptRpcId: 9,
		seenToolStarts: new Set<string>(),
		seenToolEnds: new Set<string>(),
		pendingToolOutputs: new Map<string, string>(),
		resolve: resolveTurn,
	};
	d.activeTurns.set(sid, turn);

	const rpc1 = createDeferred<Record<string, unknown>>();
	d.bindPromptRpc(turn, 9, rpc1.promise);

	return { d, proc, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn };
}

describe("AgyAcpDriver.steerTurn (官方 ACP 并发 session/prompt)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("发送并发 session/prompt 后旧 RPC 提前返回不结束 turn，新 RPC 完成时合并用量并去重 user_message_chunk", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const sendRpcSpy = vi.spyOn(d, "sendRpc").mockImplementation((_proc, method, params) => {
			expect(method).toBe("session/prompt");
			expect(params).toEqual({
				sessionId: sid,
				prompt: [{ type: "text", text: "补充一个条件" }],
			});
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "补充一个条件");
		// 模拟 agy acp 1.5.27 接管 steer 后立即返回旧的 session/prompt
		rpc1.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 800, totalTokens: 1050 },
		});

		const res = await steerPromise;
		expect(res).toEqual({ ok: true });
		expect(sendRpcSpy).toHaveBeenCalledTimes(1);
		expect(turn.promptRpcId).toBe(10);
		expect(onUserMessageChunk).toHaveBeenCalledTimes(1);
		expect(onUserMessageChunk).toHaveBeenCalledWith("补充一个条件");
		expect(onTurnComplete).not.toHaveBeenCalled();
		expect(resolveTurn).not.toHaveBeenCalled();

		// 若引擎随后又回推相同内容的 user_message_chunk，应去重忽略
		d.dispatchSessionUpdate(
			{
				sessionUpdate: "user_message_chunk",
				content: { text: "补充一个条件" },
			},
			turn,
		);
		expect(onUserMessageChunk).toHaveBeenCalledTimes(1);

		// 新 session/prompt 最终完成，触发唯一一次 onTurnComplete 且合并前段用量
		rpc2.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 300, outputTokens: 80, cachedReadTokens: 1000, totalTokens: 1380 },
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(onError).not.toHaveBeenCalled();
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onTurnComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: sid,
				model: "gemini-4-hydrogen-medium",
				stopReason: "end_turn",
				usage: { inputTokens: 1300, outputTokens: 130, cacheReadTokens: 1800 },
			}),
		);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("支持连续两次并发 steer，仅最后一次 session/prompt 结束时收尾", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, resolveTurn } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const rpc3 = createDeferred<Record<string, unknown>>();
		let callCount = 0;
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			callCount += 1;
			d.nextRpcId += 1;
			return callCount === 1 ? rpc2.promise : rpc3.promise;
		});

		const s1 = driver.steerTurn(sid, "第一次插话");
		rpc1.resolve({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0 } });
		expect(await s1).toEqual({ ok: true });
		expect(turn.promptRpcId).toBe(10);

		const s2 = driver.steerTurn(sid, "第二次插话");
		rpc2.resolve({ stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 100 } });
		expect(await s2).toEqual({ ok: true });
		expect(turn.promptRpcId).toBe(11);
		expect(onUserMessageChunk).toHaveBeenCalledTimes(2);
		expect(onTurnComplete).not.toHaveBeenCalled();

		rpc3.resolve({ stopReason: "end_turn", usage: { inputTokens: 300, outputTokens: 30, cachedReadTokens: 200 } });
		await Promise.resolve();
		await Promise.resolve();

		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onTurnComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				usage: { inputTokens: 600, outputTokens: 60, cacheReadTokens: 300 },
			}),
		);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("并发 session/prompt 在确认窗内被拒绝时回滚 promptRpcId 并返回失败，不破坏原轮次", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);

		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return Promise.reject(new Error("concurrent prompt not supported"));
		});

		const res = await driver.steerTurn(sid, "尝试插话");
		expect(res.ok).toBe(false);
		expect(res.reason).toContain("concurrent prompt not supported");
		expect(turn.promptRpcId).toBe(9);
		expect(onUserMessageChunk).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
		expect(onTurnComplete).not.toHaveBeenCalled();

		// 原轮次后续正常完成
		rpc1.resolve({ stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 40, cachedReadTokens: 400 } });
		await Promise.resolve();
		await Promise.resolve();

		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("无活跃轮次或空消息时直接返回失败", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		expect((await driver.steerTurn("nonexistent", "hello")).ok).toBe(false);

		const { sid } = setupActiveTurn(driver);
		expect((await driver.steerTurn(sid, "   ")).ok).toBe(false);
	});
});
