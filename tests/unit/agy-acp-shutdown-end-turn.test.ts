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
	closingProcess: boolean;
	turnSeq: number;
	bindPromptRpc: (turn: Record<string, unknown>, promptRpcId: number, rpcPromise: Promise<unknown>) => void;
	stopPersistentProcess: () => void;
};

function setupActiveTurn(driver: AgyAcpDriver, sid = "sid-shutdown-1") {
	const d = driver as unknown as DriverInternals;
	// 已退出形态的假子进程：stopPersistentProcess 的兜底 killTimer 不会真正发信号
	const proc = {
		pid: undefined,
		exitCode: 0,
		signalCode: null,
		stdin: { destroyed: true, end: vi.fn() },
		kill: vi.fn(),
	};
	d.activeProcess = proc;
	d.turnSeq = 1;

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
		segmentHasOutput: true,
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

	return { d, turn, rpc1, onTurnComplete, onError, resolveTurn };
}

describe("AgyAcpDriver 关闭期 end_turn 防御", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stopPersistentProcess 后底层返回 end_turn 按中断处理，不调用 onTurnComplete", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, turn, rpc1, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);
		expect(d.closingProcess).toBe(false);

		d.stopPersistentProcess();
		expect(d.closingProcess).toBe(true);
		// 模拟 systemd 先向子进程发 SIGTERM，ACP 将进行中的 prompt 以 end_turn 返回
		rpc1.resolve({ stopReason: "end_turn" });
		await rpc1.promise;
		await Promise.resolve();

		expect(turn.aborted).toBe(true);
		expect(onTurnComplete).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledWith("Antigravity ACP 进程已停止，本轮按中断处理");
		expect(resolveTurn).toHaveBeenCalled();
	});

	it("未关闭进程时正常 end_turn 仍走 onTurnComplete", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { turn, rpc1, onTurnComplete, onError } = setupActiveTurn(driver);

		rpc1.resolve({ stopReason: "end_turn" });
		await rpc1.promise;
		await Promise.resolve();

		expect(turn.completed).toBe(true);
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
	});
});
