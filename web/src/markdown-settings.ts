/// <reference lib="dom" />

import { useSyncExternalStore } from "react";

const SINGLE_TILDE_KEY = "pi-web-ui:single-tilde-strikethrough";

export interface MarkdownSettings {
	/** 是否将成对单波浪号（~text~）解析为删除线；默认关闭，仅保留双波浪号 ~~text~~ */
	singleTildeStrikethrough: boolean;
}

export const DEFAULT_MARKDOWN_SETTINGS: MarkdownSettings = {
	singleTildeStrikethrough: false,
};

export function normalizeMarkdownSettings(raw: unknown): MarkdownSettings {
	if (!raw || typeof raw !== "object") return { ...DEFAULT_MARKDOWN_SETTINGS };
	const o = raw as Record<string, unknown>;
	return {
		singleTildeStrikethrough:
			typeof o.singleTildeStrikethrough === "boolean"
				? o.singleTildeStrikethrough
				: DEFAULT_MARKDOWN_SETTINGS.singleTildeStrikethrough,
	};
}

function loadMarkdownSettings(): MarkdownSettings {
	try {
		const raw = localStorage.getItem(SINGLE_TILDE_KEY);
		if (!raw) return { ...DEFAULT_MARKDOWN_SETTINGS };
		return normalizeMarkdownSettings(JSON.parse(raw));
	} catch {
		return { ...DEFAULT_MARKDOWN_SETTINGS };
	}
}

let cached: MarkdownSettings | null = null;
const listeners = new Set<() => void>();

export function saveSingleTildeStrikethrough(enabled: boolean): void {
	const norm = normalizeMarkdownSettings({ singleTildeStrikethrough: enabled });
	try {
		localStorage.setItem(SINGLE_TILDE_KEY, JSON.stringify(norm));
	} catch {}
	cached = norm;
	for (const l of listeners) l();
}

function subscribe(onStoreChange: () => void): () => void {
	listeners.add(onStoreChange);
	return () => {
		listeners.delete(onStoreChange);
	};
}

function getSnapshot(): boolean {
	if (!cached) cached = loadMarkdownSettings();
	return cached.singleTildeStrikethrough;
}

export function useSingleTildeStrikethrough(): boolean {
	return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_MARKDOWN_SETTINGS.singleTildeStrikethrough);
}
