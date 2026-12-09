/**
 * 前端服务端时钟校准工具：
 * 借助 WS 握手 `ready` 与周期性 `heartbeat` 附带的 `serverNow` + `latencyMs`，
 * 维护本地 `Date.now()` 到服务器时间的平滑偏移量，确保流式读秒与乐观气泡时间戳
 * 在不同设备间保持一致且在开始/服务端接管/结束时不出现时钟差跳秒。
 */

let clockOffsetMs = 0;
let initialized = false;
let baselineRttMs = Number.POSITIVE_INFINITY;

const MAX_VALID_RTT_MS = 10_000;
const JUMP_RESET_THRESHOLD_MS = 5_000;

/**
 * 用服务端推送的时间戳与往返延迟样本更新时钟偏移。
 * 不依赖任何 UI 组件挂载，由 WS 协议层统一驱动。
 */
export function syncServerClock(
	serverNow: number | undefined,
	latencyMs?: number | null,
	localNow: number = Date.now(),
): void {
	if (typeof serverNow !== "number" || !Number.isFinite(serverNow)) return;
	const hasValidRtt =
		typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0 && latencyMs <= MAX_VALID_RTT_MS;
	const halfRtt = hasValidRtt ? latencyMs / 2 : 0;
	const sampleOffset = serverNow + halfRtt - localNow;

	if (!initialized || Math.abs(sampleOffset - clockOffsetMs) >= JUMP_RESET_THRESHOLD_MS) {
		clockOffsetMs = sampleOffset;
		initialized = true;
		baselineRttMs = hasValidRtt ? latencyMs : Number.POSITIVE_INFINITY;
		return;
	}

	if (hasValidRtt && latencyMs < baselineRttMs) {
		baselineRttMs = latencyMs;
	}
	// 低延迟样本权重更高，高抖动样本权重更低，防止偶发网络卡顿拉偏时钟
	const isLowJitter = !hasValidRtt || !Number.isFinite(baselineRttMs) || latencyMs <= baselineRttMs * 1.5 + 30;
	const alpha = isLowJitter ? 0.35 : 0.12;
	clockOffsetMs = clockOffsetMs + (sampleOffset - clockOffsetMs) * alpha;
}

/** 返回经服务端时钟校准后的当前毫秒时间戳（未收到校准前退化为本地 Date.now()）。 */
export function getServerNow(localNow: number = Date.now()): number {
	return Math.round(localNow + clockOffsetMs);
}

/** 读取当前估算的时钟偏移量（serverNow - localNow，毫秒）。 */
export function getServerClockOffsetMs(): number {
	return clockOffsetMs;
}

/** 重置时钟校准状态（仅用于测试）。 */
export function resetServerClock(): void {
	clockOffsetMs = 0;
	initialized = false;
	baselineRttMs = Number.POSITIVE_INFINITY;
}
