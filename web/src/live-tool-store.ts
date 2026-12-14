import { useSyncExternalStore } from "react";
import type { ToolStatus, UiState } from "./types";

export interface LiveToolOutput {
	toolName: string;
	text: string;
}

const MAX_LIVE_OUTPUT = 200_000;
const LIVE_OMIT_MARK = "LIVE_OMIT";
const EMPTY_LIVE_MAP: ReadonlyMap<string, LiveToolOutput> = new Map();
const EMPTY_STATUS_MAP: ReadonlyMap<string, ToolStatus> = new Map();

let liveOutputsMap = new Map<string, LiveToolOutput>();
let toolStatusesMap = new Map<string, ToolStatus>();

const outputListeners = new Set<() => void>();
const statusListeners = new Set<() => void>();

function emitOutputs(): void {
	for (const fn of outputListeners) fn();
}

function emitStatuses(): void {
	for (const fn of statusListeners) fn();
}

/** 增量写入流式工具输出，仅通知订阅了实时输出的列表组件（避免触发 App 顶层重渲染） */
export function pushToolDelta(toolCallId: string, toolName: string, delta: string, mode?: "append" | "replace"): void {
	const prev = liveOutputsMap.get(toolCallId);
	const prevText = prev?.text ?? "";
	let text: string;
	if (mode === "replace") {
		text = delta;
	} else if (prevText.length > 0 && delta.startsWith(prevText)) {
		text = delta;
	} else {
		text = prevText + delta;
	}
	const capped =
		text.length > MAX_LIVE_OUTPUT
			? `…[${LIVE_OMIT_MARK}:${text.length - MAX_LIVE_OUTPUT}]…\n` + text.slice(text.length - MAX_LIVE_OUTPUT)
			: text;
	const next = new Map(liveOutputsMap);
	next.set(toolCallId, { toolName, text: capped });
	liveOutputsMap = next;
	emitOutputs();
}

/** 更新工具实时状态 */
export function pushToolStatus(status: ToolStatus): void {
	const next = new Map(toolStatusesMap);
	next.set(status.toolCallId, status);
	toolStatusesMap = next;
	emitStatuses();
}

/** 快照或增量消息落地后清理已完成的工具流式缓存 */
export function pruneLiveTools(state: Pick<UiState, "messages">): void {
	if (liveOutputsMap.size > 0) {
		const completed = new Set<string>();
		for (const m of state.messages) {
			if (m.role === "toolResult" && m.toolCallId) completed.add(m.toolCallId);
			if (m.role === "bashExecution") completed.add(`bash-${m.id}`);
		}
		let changed = false;
		const nextOut = new Map(liveOutputsMap);
		for (const id of nextOut.keys()) {
			if (completed.has(id)) {
				nextOut.delete(id);
				changed = true;
			}
		}
		if (changed) {
			liveOutputsMap = nextOut;
			emitOutputs();
		}
	}

	if (toolStatusesMap.size > 0) {
		const landed = new Set<string>();
		for (const m of state.messages) {
			if (m.role === "toolResult" && m.toolCallId) landed.add(m.toolCallId);
		}
		let changed = false;
		const nextSt = new Map(toolStatusesMap);
		for (const id of nextSt.keys()) {
			if (landed.has(id)) {
				nextSt.delete(id);
				changed = true;
			}
		}
		if (changed) {
			toolStatusesMap = nextSt;
			emitStatuses();
		}
	}
}

export function clearLiveTools(): void {
	if (liveOutputsMap.size > 0) {
		liveOutputsMap = new Map();
		emitOutputs();
	}
	if (toolStatusesMap.size > 0) {
		toolStatusesMap = new Map();
		emitStatuses();
	}
}

const noopSubscribe = () => () => {};

function subscribeOutputs(listener: () => void): () => void {
	outputListeners.add(listener);
	return () => outputListeners.delete(listener);
}

function subscribeStatuses(listener: () => void): () => void {
	statusListeners.add(listener);
	return () => statusListeners.delete(listener);
}

export function useLiveOutputs(enabled = true): ReadonlyMap<string, LiveToolOutput> {
	return useSyncExternalStore(
		enabled ? subscribeOutputs : noopSubscribe,
		() => (enabled ? liveOutputsMap : EMPTY_LIVE_MAP),
		() => EMPTY_LIVE_MAP,
	);
}

export function useToolStatuses(enabled = true): ReadonlyMap<string, ToolStatus> {
	return useSyncExternalStore(
		enabled ? subscribeStatuses : noopSubscribe,
		() => (enabled ? toolStatusesMap : EMPTY_STATUS_MAP),
		() => EMPTY_STATUS_MAP,
	);
}
