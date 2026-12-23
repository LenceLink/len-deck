import { vi } from "vitest";
import type { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";
import { dispatchAgySessionUpdate, drainAgySteerState } from "../../server/universal/drivers/agy-acp-steer.js";
import { finalizeAgyTurn } from "../../server/universal/drivers/agy-acp-hooks.js";

export type Deferred<T> = {
	promise: Promise<T>;
	resolve: (val: T) => void;
	reject: (err: Error) => void;
};

export function createDeferred<T>(): Deferred<T> {
	let resolve!: (val: T) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** 向真实 AgyAcpDriver 注入假常驻连接（请求转发到可 spy 的 driver.sendRpc）。 */
export function attachFakePersistentConnection(driver: AgyAcpDriver, sid = "") {
	const d = driver as any;
	const proc = {
		pid: 99999,
		exitCode: null,
		signalCode: null,
		killed: false,
		stdin: { destroyed: false, writable: true, write: vi.fn(), end: vi.fn() },
		kill: vi.fn(),
	};
	if (typeof d.sendRpc !== "function") {
		d.sendRpc = vi.fn(() => Promise.reject(new Error("sendRpc not stubbed")));
	}
	const connection = {
		pid: 99999,
		pendingRequestCount: 0,
		isAlive: () => true,
		request: (method: string, params: unknown, timeoutMs?: number) => d.sendRpc(proc, method, params, timeoutMs),
		notify: vi.fn(),
		stop: vi.fn(async () => {}),
		cancel: vi.fn(),
		respond: vi.fn(() => true),
		initialize: vi.fn(async () => ({})),
	};
	d.slot.attachPersistent({
		connection,
		initResult: {},
		cwd: d.cwd,
		launchKey: "test-launch",
		mcpKey: "[]",
		loadedSessionId: sid,
		hasBoundSession: Boolean(sid),
		idleTimer: null,
		onUpdate: (msg: unknown) => (d.onIdleUpdate ? d.onIdleUpdate(msg) : undefined),
		onRequest: async () => ({}),
	});
	return { proc, connection };
}

/**
 * 在测试中模拟基类 runPromptLoop 的并发 prompt 接管行为：
 * 旧 RPC 返回时累加用量并触发 steer 交棒回调，新 RPC 结束时统一收尾。
 */
export function setupAgyActiveTurn(driver: AgyAcpDriver, sid = "sid-steer-1") {
	const d = driver as any;
	const { proc, connection } = attachFakePersistentConnection(driver, sid);
	Object.defineProperty(driver, "nextRpcId", {
		configurable: true,
		get: () => d.promptSeq + 1,
		set: (value: number) => {
			d.promptSeq = value - 1;
		},
	});
	d.turnSeq = 1;
	d.nextRpcId = 10;

	const onUserMessageChunk = vi.fn();
	const onTurnComplete = vi.fn();
	const onError = vi.fn();
	const resolveTurn = vi.fn();
	const turn: any = {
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

	let activeEntry: { promise: Promise<any> } | undefined;
	const callbacks = new WeakMap<Promise<any>, () => void>();
	const addUsage = (usage: any) => {
		if (!usage) return;
		const acc = (turn.accumulatedUsage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
		acc.inputTokens += usage.inputTokens ?? 0;
		acc.outputTokens += usage.outputTokens ?? 0;
		acc.cacheReadTokens += usage.cachedReadTokens ?? 0;
	};
	const watch = (entry: { promise: Promise<any> }) => {
		entry.promise.then(
			(res: any) => {
				if (activeEntry !== entry) {
					addUsage(res?.usage);
					const cb = callbacks.get(entry.promise);
					callbacks.delete(entry.promise);
					cb?.();
					return;
				}
				if (d.closingProcess) {
					turn.aborted = true;
					turn.sink?.onError("Antigravity ACP 进程已停止，本轮按中断处理");
					turn.resolve?.();
					return;
				}
				if (turn.aborted) {
					turn.resolve?.();
					return;
				}
				drainAgySteerState(turn);
				finalizeAgyTurn(turn);
				turn.completed = true;
				const usage = res?.usage;
				const acc = turn.accumulatedUsage;
				const hasUsage = Boolean(usage || acc);
				const inputTokens = (acc?.inputTokens ?? 0) + (usage?.inputTokens ?? 0);
				const outputTokens = (acc?.outputTokens ?? 0) + (usage?.outputTokens ?? 0);
				const cacheReadTokens = (acc?.cacheReadTokens ?? 0) + (usage?.cachedReadTokens ?? 0);
				const fallbackCtx =
					usage?.totalTokens ??
					(usage ? (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.outputTokens ?? 0) : 0);
				const contextTokens =
					(turn.contextTokens ?? 0) > 0 ? turn.contextTokens : fallbackCtx > 0 ? fallbackCtx : undefined;
				turn.sink?.onTurnComplete({
					usage: hasUsage ? { inputTokens, outputTokens, cacheReadTokens } : undefined,
					contextTokens,
					contextWindow: (turn.contextWindow ?? 0) > 0 ? turn.contextWindow : undefined,
					model: turn.model,
					sessionId: sid,
					stopReason: typeof res?.stopReason === "string" && res.stopReason ? res.stopReason : undefined,
				});
				turn.resolve?.();
			},
			(err: unknown) => {
				if (activeEntry !== entry) return;
				if (d.closingProcess) {
					turn.aborted = true;
					turn.sink?.onError("Antigravity ACP 进程已停止，本轮按中断处理");
					turn.resolve?.();
					return;
				}
				if (turn.aborted) {
					turn.resolve?.();
					return;
				}
				const msg = err instanceof Error ? err.message : String(err);
				turn.sink?.onError(`Antigravity ACP 执行失败: ${msg}`);
				turn.resolve?.();
			},
		);
	};
	const runtime = {
		replaceActivePrompt(promise: Promise<any>, onReplaced?: () => void) {
			const prev = activeEntry;
			if (prev && onReplaced) callbacks.set(prev.promise, onReplaced);
			const next = { promise };
			activeEntry = next;
			watch(next);
			return {
				restore: () => {
					if (activeEntry === next) {
						activeEntry = prev;
						if (prev) callbacks.delete(prev.promise);
					}
				},
			};
		},
	};
	d.bindPromptRpc = (targetTurn: any, _promptRpcId: number, rpcPromise: Promise<any>) => {
		const entry = { promise: rpcPromise };
		activeEntry = entry;
		watch(entry);
		void targetTurn;
	};
	d.dispatchSessionUpdate = (update: any, targetTurn: any) => {
		dispatchAgySessionUpdate(
			{
				completedElicitationOutputs: d.completedElicitationOutputs,
				onUsageUpdate: (used?: number, size?: number) => {
					if (typeof used === "number") d.lastContextTokens = used;
					if (typeof size === "number") d.lastContextWindow = size;
				},
			},
			update,
			targetTurn,
		);
	};
	d.active = {
		connection,
		runtime,
		sessionId: sid,
		pendingApprovals: new Map(),
		cancelled: false,
		sink: turn.sink,
	};
	d.activeProcess = proc;

	const rpc1 = createDeferred<Record<string, unknown>>();
	d.bindPromptRpc(turn, 9, rpc1.promise);

	return { d, proc, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn };
}
