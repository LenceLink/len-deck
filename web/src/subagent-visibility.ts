/// <reference lib="dom" />

import { useSyncExternalStore } from "react";

const SHOW_SUBAGENTS_KEY = "pi-web-ui:show-subagents";

/** 默认不在左侧栏显示子代理会话 */
export const DEFAULT_SHOW_SUBAGENTS = false;

function loadShowSubagents(): boolean {
	try {
		const raw = localStorage.getItem(SHOW_SUBAGENTS_KEY);
		if (raw === null) return DEFAULT_SHOW_SUBAGENTS;
		return JSON.parse(raw) === true;
	} catch {
		return DEFAULT_SHOW_SUBAGENTS;
	}
}

let cached: boolean | null = null;
const listeners = new Set<() => void>();

/** 保存全局「显示子代理」开关状态并通知订阅组件实时刷新 */
export function saveShowSubagents(enabled: boolean): void {
	const value = Boolean(enabled);
	try {
		localStorage.setItem(SHOW_SUBAGENTS_KEY, JSON.stringify(value));
	} catch {}
	cached = value;
	for (const l of listeners) l();
}

function subscribe(onStoreChange: () => void): () => void {
	listeners.add(onStoreChange);
	return () => {
		listeners.delete(onStoreChange);
	};
}

function getSnapshot(): boolean {
	if (cached === null) cached = loadShowSubagents();
	return cached;
}

/** 订阅全局「显示子代理」开关状态（默认关闭） */
export function useShowSubagents(): boolean {
	return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_SHOW_SUBAGENTS);
}
