/**
 * Pi 引擎全量历史投影（issue: 压缩后仍显示此前消息）。
 *
 * SDK 的 `buildSessionContext()` 是「模型上下文」：压缩后只保留最新摘要 + firstKeptEntryId 之后的条目。
 * 本模块走 `getBranch()`（当前叶链的全部条目），为 UI 生成一份只读的全量展示消息：
 * - compaction 条目按真实位置内联成压缩卡；
 * - `context_edit` 的删除（replacement=null）与内容替换照常生效；
 * - branch_summary / custom_message 等仍由 SDK 的 `sessionEntryToContextMessages` 统一投影。
 *
 * 纯函数 + 按叶链缓存的薄封装，不触碰文件系统，也不改变 SDK 的模型上下文。
 */
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "./serialize.js";

export interface FullHistoryManagerLike {
	getBranch?: (fromId?: string) => SessionEntry[];
	getLeafId?: () => string | null;
	getSessionFile?: () => string | undefined;
}

interface FullHistoryCacheEntry {
	leafId: string | null;
	branchLength: number;
	sessionFile: string | undefined;
	messages: AgentMessage[];
}

/** 每个 SessionManager 一份缓存：叶 id / 条目数变化即失效（压缩、编辑、删除都会追加条目）。 */
const projectionCache = new WeakMap<object, FullHistoryCacheEntry>();

/**
 * 对单条消息应用 `context_edit` 的内容替换（与 SDK `projectContextEntry` 同口径）。
 * 删除由调用方在投影前过滤，不进入这里。
 */
function applyContextReplacement(
	message: AgentMessage,
	replacement: NonNullable<ContextEditEntry["replacement"]>,
): AgentMessage {
	if (
		message.role !== "user" &&
		message.role !== "assistant" &&
		message.role !== "toolResult" &&
		message.role !== "custom"
	) {
		return message;
	}
	const content =
		(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
			? [{ type: "text" as const, text: replacement.content }]
			: replacement.content;
	return { ...message, content } as AgentMessage;
}

/**
 * 将当前叶链的全部条目投影为展示消息。
 *
 * 注意：`sessionEntryToContextMessages` 对 `compaction` 会返回摘要消息（可能带 systemMessage），
 * 对 `branch_summary` 返回分支摘要消息，对普通 `custom` / 状态类条目返回空数组。
 */
export function buildFullHistoryMessages(branch: readonly SessionEntry[]): AgentMessage[] {
	// 同一目标可能被编辑多次：按叶链顺序应用，最后一条说了算（与 SDK 投影同口径）。
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of branch) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}

	const out: AgentMessage[] = [];
	for (const entry of branch) {
		if (entry.type === "context_edit") continue;
		let messages = sessionEntryToContextMessages(entry);
		const edit = edits.get(entry.id);
		if (edit) {
			if (edit.replacement === null) continue;
			messages = messages.map((message) => applyContextReplacement(message, edit.replacement!));
		}
		// systemMessage 只属于模型请求，不进 UI 消息流（压缩条目每条都带一份）。
		out.push(...messages.filter((message) => message.role !== "system"));
	}
	return out;
}

/** 读取全量历史投影；同一条叶链（叶 id + 条目数 + 会话文件不变）直接命中缓存。 */
export function getFullHistoryMessages(manager: FullHistoryManagerLike): AgentMessage[] {
	if (typeof manager.getBranch !== "function") return [];
	const branch = manager.getBranch();
	const leafId = typeof manager.getLeafId === "function" ? manager.getLeafId() : null;
	const sessionFile = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined;
	const cached = projectionCache.get(manager as object);
	if (
		cached &&
		cached.leafId === leafId &&
		cached.branchLength === branch.length &&
		cached.sessionFile === sessionFile
	) {
		return cached.messages;
	}
	const messages = buildFullHistoryMessages(branch);
	projectionCache.set(manager as object, { leafId, branchLength: branch.length, sessionFile, messages });
	return messages;
}

/** 测试 / 会话重置时清掉缓存。 */
export function clearFullHistoryCache(manager: object): void {
	projectionCache.delete(manager);
}
