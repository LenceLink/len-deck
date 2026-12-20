import { useSyncExternalStore } from "react";
import type { UiHostMetrics } from "./types";

/** 高频心跳遥测快照：仅保留 BarItem 关心的宿主指标与 WS 延迟 */
export interface HostTelemetrySnapshot {
	hostMetrics: UiHostMetrics | null;
	latencyMs: number | null;
}

export interface HostTelemetryPatch {
	hostMetrics?: UiHostMetrics | null;
	latencyMs?: number | null;
}

export interface ResetHostTelemetryOptions {
	clearMetrics?: boolean;
	clearLatency?: boolean;
}

let snapshot: HostTelemetrySnapshot = { hostMetrics: null, latencyMs: null };

// 分离监听集合：指标变化只通知指标订阅者，延迟变化只通知延迟订阅者
const metricsListeners = new Set<() => void>();
const latencyListeners = new Set<() => void>();

function emitMetrics(): void {
	for (const fn of metricsListeners) fn();
}

function emitLatency(): void {
	for (const fn of latencyListeners) fn();
}

/** 判断两份宿主资源指标数值上是否等价（浅字段级比较，避免心跳重复触发订阅且兼容未来扩字段） */
function sameHostMetrics(a: UiHostMetrics | null, b: UiHostMetrics | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const aEntries = Object.entries(a);
	const bMap = new Map<string, unknown>(Object.entries(b));
	if (aEntries.length !== bMap.size) return false;
	for (const [key, value] of aEntries) {
		if (!bMap.has(key) || !Object.is(value, bMap.get(key))) return false;
	}
	return true;
}

/** 写入心跳遥测：仅当字段值真实变化时才替换快照并通知对应订阅者 */
export function updateHostTelemetry(patch: HostTelemetryPatch): void {
	let nextMetrics = snapshot.hostMetrics;
	let metricsChanged = false;
	if (patch.hostMetrics !== undefined && !sameHostMetrics(snapshot.hostMetrics, patch.hostMetrics)) {
		nextMetrics = patch.hostMetrics;
		metricsChanged = true;
	}
	let nextLatency = snapshot.latencyMs;
	let latencyChanged = false;
	if (patch.latencyMs !== undefined && !Object.is(snapshot.latencyMs, patch.latencyMs)) {
		nextLatency = patch.latencyMs;
		latencyChanged = true;
	}
	if (!metricsChanged && !latencyChanged) return;
	snapshot = {
		hostMetrics: metricsChanged ? nextMetrics : snapshot.hostMetrics,
		latencyMs: latencyChanged ? nextLatency : snapshot.latencyMs,
	};
	if (metricsChanged) emitMetrics();
	if (latencyChanged) emitLatency();
}

/** 重置心跳遥测：不传参默认全量清空；传入 opts 时只清显式指定的字段 */
export function resetHostTelemetry(opts?: ResetHostTelemetryOptions): void {
	const clearMetrics = opts ? opts.clearMetrics === true : true;
	const clearLatency = opts ? opts.clearLatency === true : true;
	updateHostTelemetry({
		...(clearMetrics ? { hostMetrics: null } : {}),
		...(clearLatency ? { latencyMs: null } : {}),
	});
}

export function getHostTelemetrySnapshot(): HostTelemetrySnapshot {
	return snapshot;
}

function subscribeMetrics(listener: () => void): () => void {
	metricsListeners.add(listener);
	return () => {
		metricsListeners.delete(listener);
	};
}

function subscribeLatency(listener: () => void): () => void {
	latencyListeners.add(listener);
	return () => {
		latencyListeners.delete(listener);
	};
}

/** 细粒度订阅：仅宿主资源指标变化时触发重渲染 */
export function useHostMetrics(): UiHostMetrics | null {
	return useSyncExternalStore(
		subscribeMetrics,
		() => snapshot.hostMetrics,
		() => null,
	);
}

/** 细粒度订阅：仅 WS 延迟变化时触发重渲染 */
export function useWsLatencyMs(): number | null {
	return useSyncExternalStore(
		subscribeLatency,
		() => snapshot.latencyMs,
		() => null,
	);
}
