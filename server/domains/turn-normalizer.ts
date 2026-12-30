import type { UiContentBlock, UiMessage } from "../protocol.js";

/** 标准化的单轮 / 累计 Usage 口径（独立于具体驱动 SDK） */
export interface NormalizedTurnUsage {
	input: number;
	cachedRead: number;
	cacheWrite: number;
	output: number;
	total: number;
	/** 当前上下文占用总量（优先取显式 contextTokens，否则 input + cachedRead + cacheWrite + output） */
	contextUsed: number | null;
	costUSD?: number;
}

/** 标准上下文窗口占用摘要 */
export interface NormalizedContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

/** 原始驱动上报的 Usage 兼容输入 */
export interface RawUsageInput {
	input?: number | null;
	inputTokens?: number | null;
	output?: number | null;
	outputTokens?: number | null;
	cacheRead?: number | null;
	cacheReadTokens?: number | null;
	cachedReadTokens?: number | null;
	cacheWrite?: number | null;
	cacheWriteTokens?: number | null;
	cacheCreationTokens?: number | null;
	contextTokens?: number | null;
	costUSD?: number | null;
}

/** 累计账本计数器（用于流式多步增量差值记账防重） */
export interface TokenBillingLedger {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ConversationStatsTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

function nonNegInt(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/**
 * 归一化各引擎（universal ACP / dsh / pi）上报的原始 Usage 字段为统一口径。
 * @param opts.inputExcludesCached 若为 false 且 raw.inputTokens 包含缓存读，会自动扣减 cachedRead 以避免重复计入 total
 */
export function normalizeTurnUsage(
	raw: RawUsageInput | null | undefined,
	opts?: { inputExcludesCached?: boolean },
): NormalizedTurnUsage | null {
	if (!raw || typeof raw !== "object") return null;
	const rawIn = nonNegInt(raw.inputTokens ?? raw.input);
	const cachedRead = nonNegInt(raw.cacheReadTokens ?? raw.cachedReadTokens ?? raw.cacheRead);
	const cacheWrite = nonNegInt(raw.cacheWriteTokens ?? raw.cacheCreationTokens ?? raw.cacheWrite);
	const output = nonNegInt(raw.outputTokens ?? raw.output);

	// 当驱动明确声明 input 包含 cachedRead 且值不小于 cachedRead 时，拆出净 input
	const input =
		opts?.inputExcludesCached === false && cachedRead > 0 && rawIn >= cachedRead ? rawIn - cachedRead : rawIn;

	const promptTokens = input + cachedRead + cacheWrite;
	const total = promptTokens + output;
	const explicitCtx =
		typeof raw.contextTokens === "number" && Number.isFinite(raw.contextTokens) && raw.contextTokens > 0
			? Math.round(raw.contextTokens)
			: null;
	const contextUsed = explicitCtx ?? (promptTokens > 0 ? total : null);
	const costUSD =
		typeof raw.costUSD === "number" && Number.isFinite(raw.costUSD) && raw.costUSD >= 0 ? raw.costUSD : undefined;

	return {
		input,
		cachedRead,
		cacheWrite,
		output,
		total,
		contextUsed,
		...(costUSD !== undefined ? { costUSD } : {}),
	};
}

/**
 * 计算单源上下文占用百分比（默认四舍五入为整数 0..100，支持精确模式）
 */
export function computeNormalizedContextUsage(
	tokens: number | null | undefined,
	contextWindow: number,
	opts?: { roundPercent?: boolean },
): NormalizedContextUsage {
	const validTokens = typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? Math.round(tokens) : null;
	if (validTokens === null) {
		return { tokens: null, contextWindow, percent: null };
	}
	if (!(contextWindow > 0)) {
		return { tokens: validTokens, contextWindow, percent: null };
	}
	const rawPct = Math.min(100, (validTokens / contextWindow) * 100);
	const percent = opts?.roundPercent === false ? rawPct : Math.round(rawPct);
	return { tokens: validTokens, contextWindow, percent };
}

/**
 * 按差值将新增 token 增量计入会话统计并推进已记账账本（防多步/补刷重复累加）。
 */
export function applyTokenBillingDelta(
	statsTokens: ConversationStatsTokens | undefined,
	billed: TokenBillingLedger,
	next: { input: number; output: number; cacheRead: number; cacheWrite: number },
): boolean {
	const dIn = Math.max(0, next.input - billed.input);
	const dOut = Math.max(0, next.output - billed.output);
	const dCr = Math.max(0, next.cacheRead - billed.cacheRead);
	const dCw = Math.max(0, next.cacheWrite - billed.cacheWrite);
	if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0) return false;
	if (statsTokens) {
		statsTokens.input += dIn;
		statsTokens.output += dOut;
		statsTokens.cacheRead += dCr;
		statsTokens.cacheWrite += dCw;
		statsTokens.total = statsTokens.input + statsTokens.output + statsTokens.cacheRead + statsTokens.cacheWrite;
	}
	billed.input += dIn;
	billed.output += dOut;
	billed.cacheRead += dCr;
	billed.cacheWrite += dCw;
	return true;
}

/**
 * 合并工具参数流式文本：支持完整 JSON 覆盖更新与增量分片拼接，避免重复或截断。
 */
export function mergeToolArgumentsText(prevText: string | undefined, nextChunk: string): string {
	if (!nextChunk) return prevText ?? "";
	if (!prevText) return nextChunk;
	if (nextChunk === prevText) return prevText;
	// 若新串已包含旧前缀，或新串为完整 JSON 对象且旧串并非未闭合 JSON 前缀，则直接替换
	const trimmed = nextChunk.trim();
	const isCompleteJsonObject =
		trimmed.startsWith("{") &&
		trimmed.endsWith("}") &&
		(() => {
			try {
				JSON.parse(trimmed);
				return true;
			} catch {
				return false;
			}
		})();
	const prevTrimmed = prevText.trimStart();
	const prevIncompleteJson =
		prevTrimmed.startsWith("{") &&
		(() => {
			try {
				JSON.parse(prevTrimmed);
				return false;
			} catch {
				return true;
			}
		})();
	if (nextChunk.startsWith(prevText) || (isCompleteJsonObject && !prevIncompleteJson)) {
		return nextChunk;
	}
	return prevText + nextChunk;
}

/**
 * 幂等插入或更新流式助手消息中的 toolCall 块，避免 tool_call_update 重复推入同 ID 工具块。
 */
export function upsertStreamingToolCall(
	content: UiContentBlock[],
	input: {
		id: string;
		name?: string;
		args?: Record<string, unknown>;
		argumentsText?: string;
	},
): UiContentBlock {
	const existing = content.find((b) => b.type === "toolCall" && b.id === input.id);
	const nextArgsText =
		input.argumentsText !== undefined
			? input.argumentsText
			: input.args && Object.keys(input.args).length > 0
				? JSON.stringify(input.args, null, 2)
				: undefined;

	if (existing && existing.type === "toolCall") {
		if (input.name && input.name !== "tool" && (!existing.name || existing.name === "tool")) {
			existing.name = input.name;
		}
		if (nextArgsText !== undefined) {
			const prevArgsText = typeof existing.argumentsText === "string" ? existing.argumentsText : undefined;
			existing.argumentsText = mergeToolArgumentsText(prevArgsText, nextArgsText);
		}
		return existing;
	}

	const created: UiContentBlock = {
		type: "toolCall",
		id: input.id,
		name: input.name || "tool",
		argumentsText: nextArgsText ?? (input.args ? JSON.stringify(input.args, null, 2) : "{}"),
	};
	content.push(created);
	return created;
}

/**
 * 轮次结束时强制收敛所有未收到 tool_end 的残留挂起工具，补齐终态 toolResult，
 * 根治中止/异常断连后前端停止按钮残留与 working cluster 误判仍在运行的问题。
 */
export function reconcileHangingToolCallsOnTurnEnd(
	streamMsg: UiMessage | null | undefined,
	pendingToolResults: UiMessage[],
	opts?: {
		aborted?: boolean;
		errorMessage?: string;
		fallbackText?: string;
		now?: number;
		/** 会话中已落盘/已存在的消息列表；若某 toolCallId 已有对应 toolResult，则不再重复合成 */
		existingMessages?: readonly UiMessage[];
	},
): number {
	if (!streamMsg || !Array.isArray(streamMsg.content) || streamMsg.content.length === 0) return 0;
	const resolvedIds = new Set<string>();
	for (const r of pendingToolResults) {
		if (r?.role === "toolResult" && r.toolCallId) {
			resolvedIds.add(r.toolCallId);
		}
	}
	if (opts?.existingMessages) {
		for (const m of opts.existingMessages) {
			if (m?.role === "toolResult" && m.toolCallId) {
				resolvedIds.add(m.toolCallId);
			}
		}
	}

	const isAbortOrError = Boolean(opts?.aborted || opts?.errorMessage);
	const defaultText =
		opts?.fallbackText ??
		(opts?.aborted
			? "Aborted before tool completed"
			: opts?.errorMessage
				? `Interrupted: ${opts.errorMessage}`
				: "Tool completed without output");
	const ts = opts?.now ?? Date.now();

	let reconciled = 0;
	for (const b of streamMsg.content) {
		if (!b || b.type !== "toolCall") continue;
		const tcId = typeof b.id === "string" ? b.id : "";
		if (!tcId || resolvedIds.has(tcId)) continue;
		resolvedIds.add(tcId);
		pendingToolResults.push({
			id: `t-${tcId}`,
			role: "toolResult",
			toolCallId: tcId,
			content: [{ type: "text", text: defaultText }],
			isError: isAbortOrError,
			timestamp: ts,
		});
		reconciled++;
	}
	return reconciled;
}

/**
 * 校验并行回执是否归属当前活跃轮次/会话，防止跨会话串台或过期回执污染当前状态。
 */
export function matchesTurnReceipt(
	expected: { sessionId?: string; requestId?: string; turnId?: string },
	actual: { sessionId?: string; requestId?: string; turnId?: string },
): boolean {
	if (expected.requestId && actual.requestId && expected.requestId !== actual.requestId) {
		return false;
	}
	if (expected.sessionId && actual.sessionId && expected.sessionId !== actual.sessionId) {
		return false;
	}
	if (expected.turnId && actual.turnId && expected.turnId !== actual.turnId) {
		return false;
	}
	return true;
}
