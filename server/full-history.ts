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
import { contentFingerprint } from "./agent-formatters.js";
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

/**
 * 落盘条目重新生成 ISO 时间戳（custom_message / compaction / branch_summary）时，
 * 可能与内存副本存在毫秒级漂移；只接受极小时间窗内的内容等价匹配。
 */
const PERSIST_TIMESTAMP_TOLERANCE_MS = 1000;

function agentMessageDedupeKey(m: AgentMessage): string {
	return m.role === "toolResult" ? `t:${m.toolCallId}` : `${m.role}:${m.timestamp}:${contentFingerprint(m)}`;
}

function customMessageIdentity(m: Extract<AgentMessage, { role: "custom" }>): string {
	let details = "";
	try {
		details = JSON.stringify(m.details ?? null);
	} catch {}
	return `${m.customType}:${contentFingerprint(m)}:${details}`;
}

function isSameCustomMessage(a: AgentMessage, b: AgentMessage): boolean {
	if (a.role !== "custom" || b.role !== "custom") return false;
	if (Math.abs((a.timestamp ?? 0) - (b.timestamp ?? 0)) > PERSIST_TIMESTAMP_TOLERANCE_MS) return false;
	return customMessageIdentity(a) === customMessageIdentity(b);
}

function summaryTextOf(m: AgentMessage): string | null {
	if (m.role !== "compactionSummary" && m.role !== "branchSummary") return null;
	const summary = (m as { summary?: unknown }).summary;
	return typeof summary === "string" ? summary : null;
}

function isSameSummaryMessage(a: AgentMessage, b: AgentMessage): boolean {
	if (a.role !== b.role) return false;
	const sa = summaryTextOf(a);
	const sb = summaryTextOf(b);
	if (sa === null || sb === null || sa !== sb) return false;
	return Math.abs((a.timestamp ?? 0) - (b.timestamp ?? 0)) <= PERSIST_TIMESTAMP_TOLERANCE_MS;
}

/**
 * 仅按“最后一个已落盘锚点之后”的增量策略拼接尚未落盘的尾部消息。
 *
 * 相比对整段 `agent.state.messages` 做全量差集，锚点截尾可避免：
 * - 中间已被 `context_edit` 删除/替换的旧消息在内存未同步瞬间被幽灵追加到最底部；
 * - 历史 `compactionSummary` / `branchSummary` / `custom` 因 ISO 时间戳漂移被重复拼尾。
 */
export function appendUnpersistedTail(
	base: readonly AgentMessage[],
	stateMessages: readonly AgentMessage[],
): AgentMessage[] {
	const candidates = stateMessages.filter((m) => m.role !== "system");
	if (candidates.length === 0) return base as AgentMessage[];
	if (base.length === 0) return candidates;

	const seenKeys = new Set<string>();
	const baseCustom: AgentMessage[] = [];
	const baseSummaries: AgentMessage[] = [];
	for (const m of base) {
		if (m.role === "custom") baseCustom.push(m);
		else if (m.role === "compactionSummary" || m.role === "branchSummary") baseSummaries.push(m);
		else seenKeys.add(agentMessageDedupeKey(m));
	}

	const usedCustom = new Set<AgentMessage>();
	const usedSummaries = new Set<AgentMessage>();
	let lastMatchedIdx = -1;

	for (let i = 0; i < candidates.length; i++) {
		const m = candidates[i]!;
		if (m.role === "custom") {
			const match = baseCustom.find((b) => !usedCustom.has(b) && isSameCustomMessage(b, m));
			if (match) {
				usedCustom.add(match);
				lastMatchedIdx = i;
			}
		} else if (m.role === "compactionSummary" || m.role === "branchSummary") {
			const match = baseSummaries.find((b) => !usedSummaries.has(b) && isSameSummaryMessage(b, m));
			if (match) {
				usedSummaries.add(match);
				lastMatchedIdx = i;
			}
		} else if (seenKeys.has(agentMessageDedupeKey(m))) {
			lastMatchedIdx = i;
		}
	}

	let tail: AgentMessage[];
	if (lastMatchedIdx >= 0) {
		tail = candidates.slice(lastMatchedIdx + 1);
	} else {
		// base 非空但 stateMessages 与其毫无重叠（如分支切换后的陈旧快照）：只接受时间戳严格晚于 base 末条的新消息
		const lastBaseTs = base[base.length - 1]?.timestamp;
		tail =
			typeof lastBaseTs === "number" && lastBaseTs > 0
				? candidates.filter((m) => typeof m.timestamp === "number" && m.timestamp > lastBaseTs)
				: [];
	}

	return tail.length > 0 ? [...base, ...tail] : (base as AgentMessage[]);
}
