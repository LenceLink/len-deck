/// <reference lib="dom" />
import { useSyncExternalStore } from "react";
import { appSend } from "./app-globals";
import type { ServerMessage, UiToolPromptOverride } from "./types";

export type ToolPromptPayload = Extract<ServerMessage, { type: "tool_prompt" }>;

export interface ToolPromptView {
	name: string;
	status: "loading" | "ready" | "missing" | "unsupported";
	defaultDescription?: string;
	defaultPromptSnippet?: string;
	defaultPromptGuidelines?: string[];
	override?: UiToolPromptOverride;
}

export function toolPromptView(payload: ToolPromptPayload): ToolPromptView {
	const name = typeof payload.name === "string" ? payload.name : "";
	if (payload.unsupported === true) return { name, status: "unsupported" };
	if (payload.found !== true) return { name, status: "missing" };
	const view: ToolPromptView = { name, status: "ready" };
	if (payload.defaultDescription) view.defaultDescription = payload.defaultDescription;
	if (payload.defaultPromptSnippet) view.defaultPromptSnippet = payload.defaultPromptSnippet;
	if (Array.isArray(payload.defaultPromptGuidelines) && payload.defaultPromptGuidelines.length > 0) {
		view.defaultPromptGuidelines = payload.defaultPromptGuidelines;
	}
	if (payload.override) view.override = payload.override;
	return view;
}

let cache: Record<string, ToolPromptView> = {};
const listeners = new Set<() => void>();

function notify(): void {
	for (const l of listeners) l();
}

export function requestToolPrompt(name: string): void {
	const toolName = (name ?? "").trim();
	if (!toolName) return;
	if (cache[toolName] && cache[toolName].status !== "loading") return;
	cache = { ...cache, [toolName]: { name: toolName, status: "loading" } };
	notify();
	const sent = appSend({ type: "get_tool_prompt", name: toolName });
	if (!sent) {
		// 连接不可用时移除 loading 条目，下次打开可重新请求
		const next = { ...cache };
		delete next[toolName];
		cache = next;
		notify();
	}
}

/** 断线/重连时清理仍停在 loading 的工具提示词缓存，允许下次打开重新拉取。 */
export function resetLoadingToolPrompts(): void {
	let changed = false;
	const next: Record<string, ToolPromptView> = {};
	for (const [key, view] of Object.entries(cache)) {
		if (view.status === "loading") {
			changed = true;
			continue;
		}
		next[key] = view;
	}
	if (!changed) return;
	cache = next;
	notify();
}

export function receiveToolPrompt(payload: ToolPromptPayload): void {
	const name = typeof payload.name === "string" ? payload.name : "";
	if (!name || !cache[name]) return;
	cache = { ...cache, [name]: toolPromptView(payload) };
	notify();
}

export function invalidateToolPrompt(name: string): void {
	if (!cache[name]) return;
	const next = { ...cache };
	delete next[name];
	cache = next;
	notify();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function useToolPromptView(name: string | null): ToolPromptView | null {
	return useSyncExternalStore(subscribe, () => (name ? (cache[name] ?? null) : null));
}
