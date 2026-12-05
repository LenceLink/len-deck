import type { ConversationSummary } from "../../types";

/**
 * 沿 parentId 链判断会话 c 是否落在 scopeId 的子树内。
 * 带 seen 去重，避免脏数据里的父链成环导致死循环。
 */
function isInScope(byId: Map<string, ConversationSummary>, c: ConversationSummary, scopeId: string): boolean {
	let cur: ConversationSummary | undefined = c;
	const seen = new Set<string>();
	while (cur?.parentId) {
		if (cur.parentId === scopeId) return true;
		if (seen.has(cur.parentId)) return false;
		seen.add(cur.parentId);
		cur = byId.get(cur.parentId);
		if (!cur) return false;
	}
	return false;
}

/**
 * 已结束的子代理数量（不含正在流式的，也不含当前会话自身）。
 * activeConversationId 由调用方传入，保持与拆分前 useCallback 依赖一致。
 */
export function countFinishedSubagents(
	list: ConversationSummary[],
	scopeId: string | undefined,
	activeConversationId: string | undefined,
): number {
	if (!scopeId) return list.filter((c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId).length;
	const byId = new Map(list.map((c) => [c.id, c]));
	const inScope = (c: ConversationSummary): boolean => {
		if (c.id === scopeId)
			return (byId.get(scopeId)?.isSubagent ?? false) && !c.isStreaming && c.id !== activeConversationId;
		return isInScope(byId, c, scopeId);
	};
	return list.filter((c) => c.isSubagent && !c.isStreaming && c.id !== activeConversationId && inScope(c)).length;
}

/** 作用域内的全部子代理数量（含运行中的）。 */
export function countScopeSubagents(list: ConversationSummary[], scopeId?: string): number {
	if (!scopeId) return list.filter((c) => c.isSubagent).length;
	const byId = new Map(list.map((c) => [c.id, c]));
	const inScope = (c: ConversationSummary): boolean => {
		if (c.id === scopeId) return byId.get(scopeId)?.isSubagent ?? false;
		return isInScope(byId, c, scopeId);
	};
	return list.filter((c) => c.isSubagent && inScope(c)).length;
}

/** 作用域内正在运行的子代理后代数量（不含作用域自身）。 */
export function countRunningSubagentDescendants(list: ConversationSummary[], scopeId?: string): number {
	if (!scopeId) return 0;
	const byId = new Map(list.map((c) => [c.id, c]));
	return list.filter((c) => c.isSubagent && c.isStreaming && isInScope(byId, c, scopeId)).length;
}
