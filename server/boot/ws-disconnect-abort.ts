/**
 * 委托/非交互 WS 客户端断连宽限自动中止（Disconnect-Abort）注册表。
 *
 * 浏览器端默认不传 `abortOnDisconnectMs`，断连不中止会话（支持刷新页面/网络闪断）；
 * 仅由非交互客户端（如 `pi-ws.mjs`）在 `hello` 握手时显式声明宽限时间（ms）：
 * - 连接异常断开后启动宽限计时器；
 * - 若客户端在宽限内以同一 `clientId` 重连发 `hello`，立即取消计时器无缝续跑；
 * - 若宽限到期仍未重连（例如外层进程被 SIGKILL/OOM 强杀），自动调用服务端会话的 `abort()`，
 *   避免孤儿任务继续在服务端内存空跑消耗算力与 token。
 */

import { createLogger } from "../logger.js";

const abortLog = createLogger("ws");

export const MIN_ABORT_ON_DISCONNECT_MS = 1_000;
export const MAX_ABORT_ON_DISCONNECT_MS = 120_000;

/** 校验并钳制客户端声明的断连中止宽限（毫秒）；未声明或非法值返回 null（不启用）。 */
export function clampAbortOnDisconnectMs(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
	return Math.min(MAX_ABORT_ON_DISCONNECT_MS, Math.max(MIN_ABORT_ON_DISCONNECT_MS, Math.round(raw)));
}

export interface DisconnectAbortRegistry {
	/** 取消指定 clientId 挂起的断连中止定时器（重连成功时调用）。返回是否命中并取消了定时器。 */
	cancel(clientId: string): boolean;
	/** 为断连的 clientId 挂起延时中止定时器；若同 clientId 已有旧定时器则先替换。 */
	schedule(clientId: string, delayMs: number, onExpire: () => void | Promise<void>): void;
	/** 清理全部挂起定时器（测试或服务退出时调用）。 */
	clear(): void;
	/** 当前挂起中的 clientId 数量（供观测与单测）。 */
	pendingCount(): number;
}

export function createDisconnectAbortRegistry(): DisconnectAbortRegistry {
	const timers = new Map<string, ReturnType<typeof setTimeout>>();

	const cancel = (clientId: string): boolean => {
		const timer = timers.get(clientId);
		if (!timer) return false;
		clearTimeout(timer);
		timers.delete(clientId);
		return true;
	};

	const schedule = (clientId: string, delayMs: number, onExpire: () => void | Promise<void>): void => {
		cancel(clientId);
		const clamped = clampAbortOnDisconnectMs(delayMs);
		if (clamped === null) return;
		const timer = setTimeout(() => {
			// 仅当仍是当前登记的定时器时移除，避免竞态删掉后续新登记项
			if (timers.get(clientId) === timer) {
				timers.delete(clientId);
			}
			try {
				const ret = onExpire();
				if (ret && typeof (ret as Promise<unknown>).catch === "function") {
					void (ret as Promise<unknown>).catch((err: unknown) => {
						console.error(`[ws-disconnect-abort] abort failed for clientId=${clientId}:`, err);
						abortLog.warn("ws_disconnect_abort_failed", {
							clientId,
							error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
						});
					});
				}
			} catch (err) {
				console.error(`[ws-disconnect-abort] abort threw for clientId=${clientId}:`, err);
				abortLog.warn("ws_disconnect_abort_failed", {
					clientId,
					error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
				});
			}
		}, clamped);
		timer.unref?.();
		timers.set(clientId, timer);
	};

	const clear = (): void => {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	};

	return {
		cancel,
		schedule,
		clear,
		pendingCount: () => timers.size,
	};
}
