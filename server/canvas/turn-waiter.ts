import { cpus } from "node:os";
import { CanvasRuntimeError } from "./canvas-runtime-messages.js";

/** 可订阅「一轮对话结束」事件的会话形状（引擎会话可选实现）。 */
export interface TurnCompleteSubscribable {
	onTurnComplete?: (listener: () => void) => () => void;
}
export interface CanvasTurnState {
	isStreaming: boolean;
	turnError?: string;
}
export interface WaitForCanvasTurnCompleteOptions {
	signal: AbortSignal;
	maxWaitMs: number;
	/** 兜底轮询间隔；有事件订阅时默认 2000ms，无事件时默认 1200ms。 */
	fallbackPollMs?: number;
	/** 非事件触发的轮询至少等待多久才接受「非流式」为完成（防 prompt 刚返回时的假空闲）。 */
	minSettleMs?: number;
	checkState: () => CanvasTurnState;
}
const abortError = () => new CanvasRuntimeError("任务已被手动中止", "error.aborted");
const timeoutError = () => new CanvasRuntimeError("任务执行超时 (15分钟)", "error.timeout");
/**
 * 等待画布节点一轮执行结束。
 * - 会话支持 `onTurnComplete` 时事件触发立刻评估，消除 1200ms 轮询延迟，并保留兜底轮询防丢事件；
 * - 不支持时退回可取消的定时轮询；
 * - `signal` 中止立即退出，不等待当前定时周期。
 */
export async function waitForCanvasTurnComplete(
	cs: TurnCompleteSubscribable,
	options: WaitForCanvasTurnCompleteOptions,
): Promise<void> {
	const { signal, maxWaitMs, checkState } = options;
	const hasEvent = typeof cs.onTurnComplete === "function";
	const fallbackPollMs = options.fallbackPollMs ?? (hasEvent ? 2000 : 1200);
	const minSettleMs = options.minSettleMs ?? 0;
	const startedAt = Date.now();
	if (signal.aborted) throw abortError();
	let pendingEvent = false;
	let wakeCurrent: ((reason: "event") => void) | null = null;
	let unsubscribe: (() => void) | undefined;
	const onEvent = () => {
		if (wakeCurrent) wakeCurrent("event");
		else pendingEvent = true;
	};
	const waitNext = (ms: number): Promise<"event" | "poll" | "abort"> => {
		if (signal.aborted) return Promise.resolve("abort");
		if (pendingEvent) {
			pendingEvent = false;
			return Promise.resolve("event");
		}
		return new Promise((resolve) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (reason: "event" | "poll" | "abort") => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				if (wakeCurrent === wake) wakeCurrent = null;
				resolve(reason);
			};
			const wake = (reason: "event") => finish(reason);
			const onAbort = () => finish("abort");
			timer = setTimeout(() => finish("poll"), Math.max(0, ms));
			signal.addEventListener("abort", onAbort, { once: true });
			wakeCurrent = wake;
		});
	};
	try {
		if (hasEvent) {
			try {
				const off = cs.onTurnComplete!(onEvent);
				if (typeof off === "function") unsubscribe = off;
			} catch {}
		}
		for (;;) {
			if (signal.aborted) throw abortError();
			const elapsed = Date.now() - startedAt;
			const delay = Math.max(0, Math.min(fallbackPollMs, maxWaitMs - elapsed));
			const reason = await waitNext(delay);
			if (reason === "abort" || signal.aborted) throw abortError();
			const state = checkState();
			if (state.turnError) {
				throw new CanvasRuntimeError(`引擎执行失败：${state.turnError}`, "error.engineFailed", {
					error: state.turnError,
				});
			}
			const after = Date.now() - startedAt;
			if (!state.isStreaming && (reason === "event" || after >= minSettleMs)) return;
			if (after >= maxWaitMs) throw timeoutError();
		}
	} finally {
		try {
			unsubscribe?.();
		} catch {}
	}
}
/** 解析画布全局并发上限：`PI_CANVAS_MAX_CONCURRENCY` 优先，默认 min(2, CPU 核数)，钳制到 [1, 16]。 */
export function resolveCanvasMaxConcurrency(
	env: NodeJS.ProcessEnv = process.env,
	cpuCount: number = cpus().length,
): number {
	const cores = Math.floor(Number(cpuCount)) || 1;
	const fallback = Math.min(16, Math.max(1, Math.min(2, Math.max(1, cores))));
	const raw = env.PI_CANVAS_MAX_CONCURRENCY;
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(16, Math.max(1, parsed));
}
interface PoolWaiter {
	workspaceKey: string;
	signal?: AbortSignal;
	resolve: (release: () => void) => void;
	reject: (reason: unknown) => void;
	onAbort?: () => void;
}
/** 画布并发池：同 workspaceKey 互斥串行 + 全局并发槽上限，排队支持 AbortSignal 取消。 */
export class CanvasConcurrencyPool {
	private readonly limit: number;
	private active = 0;
	private readonly activeKeys = new Set<string>();
	private readonly waiters: PoolWaiter[] = [];
	constructor(maxConcurrency: number) {
		const n = Math.floor(Number(maxConcurrency));
		this.limit = Number.isFinite(n) && n >= 1 ? n : 1;
	}
	/** 申请一个执行槽；返回幂等释放函数。 */
	acquire(workspaceKey: string, signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
		return new Promise<() => void>((resolve, reject) => {
			const waiter: PoolWaiter = { workspaceKey, signal, resolve, reject };
			if (signal) {
				waiter.onAbort = () => {
					const idx = this.waiters.indexOf(waiter);
					if (idx >= 0) this.waiters.splice(idx, 1);
					reject(signal.reason ?? abortError());
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			this.waiters.push(waiter);
			this.drain();
		});
	}
	/** 在并发槽内执行任务，自动释放。 */
	async run<T>(workspaceKey: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const release = await this.acquire(workspaceKey, signal);
		try {
			return await fn();
		} finally {
			release();
		}
	}
	private drain(): void {
		for (let i = 0; i < this.waiters.length && this.active < this.limit;) {
			const waiter = this.waiters[i]!;
			if (this.activeKeys.has(waiter.workspaceKey)) {
				i++;
				continue;
			}
			this.waiters.splice(i, 1);
			if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
			this.active++;
			this.activeKeys.add(waiter.workspaceKey);
			let released = false;
			waiter.resolve(() => {
				if (released) return;
				released = true;
				this.active--;
				this.activeKeys.delete(waiter.workspaceKey);
				this.drain();
			});
		}
	}
}
