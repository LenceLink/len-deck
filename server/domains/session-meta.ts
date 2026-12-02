/**
 * 跨引擎共享的会话元数据、搜索结果归并、标题持久化与草稿缓存辅助模块。
 */

import type { ServerMessage, SessionSearchResult } from "../protocol.js";

export interface SessionDraftEntry {
	text: string;
	ts: number;
}

/** 轻量级内存会话草稿缓存（供 universal / dsh 共用，替代各自重复的 Map + saveDraft 逻辑） */
export class SessionDraftCache {
	private readonly drafts = new Map<string, SessionDraftEntry>();

	get(sessionId: string): SessionDraftEntry | null {
		return this.drafts.get(sessionId) ?? null;
	}

	save(sessionId: string, text: string, ts?: number): void {
		if (!text) {
			this.drafts.delete(sessionId);
		} else {
			this.drafts.set(sessionId, { text, ts: ts || Date.now() });
		}
	}

	delete(sessionId: string): void {
		this.drafts.delete(sessionId);
	}

	clear(): void {
		this.drafts.clear();
	}
}

/** 统一计算会话展示标题：优先显式标题，否则折叠首条消息空白字符 */
export function sessionDisplayName(name?: string, firstMessage?: string): string | undefined {
	const explicit = name?.trim();
	if (explicit) return explicit;
	const fallback = firstMessage?.trim().replace(/\s+/g, " ");
	return fallback || undefined;
}

/** 统一按修改时间降序排列并截断会话搜索结果 */
export function finalizeSessionSearchResults(results: SessionSearchResult[], limit = 50): SessionSearchResult[] {
	return [...results].sort((a, b) => b.modified - a.modified).slice(0, limit);
}

/** 统一发送会话搜索结果消息 */
export function emitSessionSearchResults(
	emit: (msg: ServerMessage) => void,
	reqId: number,
	query: string,
	ok: boolean,
	results: SessionSearchResult[],
): void {
	emit({ type: "session_search_results", reqId, query, ok, results });
}

export interface SessionTitleStoreLike {
	saveSessionTitle(cwd: string, key: string, title: string): void;
}

/** 将重命名标题批量持久化到 stateStore（自动去重空值与重复 key） */
export function persistSessionTitles(
	stateStore: SessionTitleStoreLike | undefined,
	cwd: string,
	keys: ReadonlyArray<string | undefined>,
	title: string,
): void {
	if (!stateStore) return;
	const seen = new Set<string>();
	for (const raw of keys) {
		const key = raw?.trim();
		if (!key || seen.has(key)) continue;
		seen.add(key);
		stateStore.saveSessionTitle(cwd, key, title);
	}
}
