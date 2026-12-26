/// <reference lib="dom" />

import { useSyncExternalStore } from "react";
import { appSend } from "./app-globals";
import type { ServerMessage, UiTurnDiff } from "./types";

type TurnDiffResultPayload = Extract<ServerMessage, { type: "turn_diff_result" }>;

export type TurnDiffLoadStatus = "idle" | "loading" | "ready" | "error";

export interface TurnDiffCacheEntry {
	status: TurnDiffLoadStatus;
	turnDiff?: UiTurnDiff;
	error?: string;
}

const IDLE_ENTRY: TurnDiffCacheEntry = Object.freeze({ status: "idle" });

const cache = new Map<string, TurnDiffCacheEntry>();
const listeners = new Set<() => void>();
let storeVersion = 0;

/** 最多保留 32 轮完整 patch 缓存，避免长期切换大对话占用过多前端内存。 */
const MAX_TURN_DIFF_CACHE = 32;

function pruneCache(): void {
	while (cache.size > MAX_TURN_DIFF_CACHE) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

function notify(): void {
	storeVersion++;
	for (const l of listeners) l();
}

/**
 * 按需向服务端请求指定轮次的完整 `UiTurnDiff`（含各文件完整 patch）。
 * 已在加载中或已就绪时幂等跳过；`force` 为 true 时允许失败后重试。
 */
export function fetchTurnDiff(turnId: string, conversationId?: string, force = false): void {
	const id = (turnId ?? "").trim();
	if (!id) return;

	const existing = cache.get(id);
	if (!force && existing && (existing.status === "loading" || existing.status === "ready")) {
		return;
	}

	cache.set(id, {
		status: "loading",
		turnDiff: existing?.turnDiff,
	});
	pruneCache();
	notify();

	const sent = appSend({
		type: "get_turn_diff",
		turnId: id,
		conversationId,
	});
	if (!sent) {
		// 连接不可用时直接置 error，保留已有 turnDiff 避免重拉失败丢失已加载内容
		cache.set(id, {
			status: "error",
			turnDiff: existing?.turnDiff,
			error: "WebSocket connection unavailable",
		});
		notify();
	}
}

/** 断线/重连时把所有仍在 loading 的条目转为 error（保留已有 turnDiff），便于抽屉展示重试按钮而非永久 loading。 */
export function resetLoadingTurnDiffs(): void {
	let changed = false;
	for (const [id, entry] of cache) {
		if (entry.status !== "loading") continue;
		cache.set(id, {
			status: "error",
			turnDiff: entry.turnDiff,
			error: "WebSocket connection unavailable",
		});
		changed = true;
	}
	if (changed) notify();
}

/** 接收服务端返回的 `turn_diff_result` 并更新缓存。 */
export function receiveTurnDiff(payload: TurnDiffResultPayload): void {
	const id = payload.turnId;
	if (!id) return;

	if (payload.error || !payload.turnDiff) {
		cache.set(id, {
			status: "error",
			error: payload.error || "Turn diff not found",
		});
	} else {
		cache.set(id, {
			status: "ready",
			turnDiff: payload.turnDiff,
		});
	}
	pruneCache();
	notify();
}

/** 读取指定轮次的缓存状态（不触发副作用）。 */
export function getTurnDiffEntry(turnId: string): TurnDiffCacheEntry {
	return cache.get(turnId) ?? IDLE_ENTRY;
}

function subscribeTurnDiffs(cb: () => void): () => void {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

function getTurnDiffStoreVersion(): number {
	return storeVersion;
}

/** 订阅 turnDiff 缓存变更，配合 `getTurnDiffEntry(turnId)` 读取多轮状态。 */
export function useTurnDiffStoreVersion(): number {
	return useSyncExternalStore(subscribeTurnDiffs, getTurnDiffStoreVersion, getTurnDiffStoreVersion);
}

/** 仅用于测试重置缓存。 */
export function resetTurnDiffCacheForTest(): void {
	cache.clear();
	notify();
}
