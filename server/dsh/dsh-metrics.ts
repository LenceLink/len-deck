import type { UiContentBlock, UiMessage, UiState } from "../protocol.js";
import { normalizeDshUsage, type DshTokens } from "./dsh-usage.js";

export type DshStepUsage = NonNullable<UiMessage["stepUsages"]>[number];
export type DshMessageUsage = NonNullable<UiMessage["usage"]>;
type DshTimingUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };

/** 从 DSH assistant/message 的 stream 记录中提取首字时间戳（毫秒） */
export function extractDshStreamFirstTokenAt(stream: unknown): number | undefined {
	if (!Array.isArray(stream)) return undefined;
	let earliest: number | undefined;
	for (const item of stream) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { type?: unknown; time?: unknown; time0?: unknown; chunk?: { type?: unknown } };
		let ts: number | undefined;
		if (rec.type === "reasoning-chunks" || rec.type === "text-chunks" || rec.type === "tool-call-chunks") {
			if (typeof rec.time0 === "number" && Number.isFinite(rec.time0)) ts = rec.time0;
		} else if (
			rec.type === "chunk" &&
			(rec.chunk?.type === "text-delta" ||
				rec.chunk?.type === "reasoning-delta" ||
				rec.chunk?.type === "block-start") &&
			typeof rec.time === "number" &&
			Number.isFinite(rec.time)
		) {
			ts = rec.time;
		}
		if (ts !== undefined && (earliest === undefined || ts < earliest)) earliest = ts;
	}
	return earliest;
}

/** 将 DSH 原始 usage 转为前端 UiMessage.usage 口径 */
export function dshUsageToUiMessageUsage(usage: unknown): DshMessageUsage | undefined {
	const n = normalizeDshUsage(usage);
	if (!n) return undefined;
	if (n.input + n.output + n.cacheRead + n.cacheWrite <= 0) return undefined;
	return {
		inputTokens: n.input,
		outputTokens: n.output,
		...(n.cacheRead > 0 ? { cacheReadTokens: n.cacheRead } : {}),
		...(n.cacheWrite > 0 ? { cacheWriteTokens: n.cacheWrite } : {}),
	};
}

/** 与 PI 引擎对齐的步骤标签：含工具调用时拼接工具名，否则标记为"回复" */
export function buildDshStepLabel(content: UiContentBlock[] | undefined): string {
	const toolNames: string[] = [];
	if (Array.isArray(content)) {
		for (const b of content) {
			if (b && b.type === "toolCall" && typeof b.name === "string" && b.name) {
				toolNames.push(b.name);
			}
		}
	}
	return toolNames.length > 0 ? toolNames.join(" + ") : "回复";
}

function hasToolCalls(content: UiContentBlock[] | undefined): boolean {
	return Array.isArray(content) && content.some((b) => b && b.type === "toolCall");
}

function calcTokensPerSec(outputTokens: number, activeGenMs: number): number | undefined {
	if (outputTokens <= 0 || activeGenMs <= 0) return undefined;
	return Math.round((outputTokens / (activeGenMs / 1000)) * 10) / 10;
}

/**
 * DSH 轮次指标追踪器（实时事件流与磁盘历史重放共用单源口径）：
 * 统一计算并回填 durationMs、ttftMs、genDurationMs、tokensPerSec、usage、stepUsages、model/provider 与工具耗时。
 */
export class DshTurnMetricTracker {
	model?: string;
	provider?: string;
	private turnStartAt?: number;
	private stepStartAt?: number;
	private firstTokenAt?: number;
	private ttftMs?: number;
	private turnGenAccumMs = 0;
	private outputTokens = 0;
	private turnUsage?: DshTimingUsage;
	private lastRequestUsage?: DshTimingUsage;
	private stepUsages: DshStepUsage[] = [];
	private lastAssistantMsg: UiMessage | null = null;
	private readonly toolStartTimes = new Map<string, number>();

	onRequestContext(model?: unknown, provider?: unknown): void {
		if (typeof model === "string" && model.trim()) this.model = model.trim();
		if (typeof provider === "string" && provider.trim()) this.provider = provider.trim();
	}

	onTurnStart(time: number): void {
		this.turnStartAt = time;
		this.stepStartAt = undefined;
		this.firstTokenAt = undefined;
		this.ttftMs = undefined;
		this.turnGenAccumMs = 0;
		this.outputTokens = 0;
		this.turnUsage = undefined;
		this.lastRequestUsage = undefined;
		this.stepUsages = [];
		this.lastAssistantMsg = null;
		this.toolStartTimes.clear();
	}

	onStepStart(time: number): void {
		if (this.turnStartAt === undefined) this.onTurnStart(time);
		this.stepStartAt = time;
	}

	onFirstToken(time: number): { firstTokenAt: number; ttftMs: number } | null {
		if (this.turnStartAt === undefined) this.turnStartAt = time;
		if (this.firstTokenAt !== undefined) return null;
		this.firstTokenAt = time;
		this.ttftMs = Math.max(1, time - this.turnStartAt);
		return { firstTokenAt: this.firstTokenAt, ttftMs: this.ttftMs };
	}

	onToolCall(callId: string | undefined, time: number): void {
		if (callId) this.toolStartTimes.set(callId, time);
	}

	onToolResult(msg: UiMessage, eventTime?: number): number | undefined {
		const callId = msg.toolCallId;
		const startedAt = callId ? this.toolStartTimes.get(callId) : undefined;
		if (callId) this.toolStartTimes.delete(callId);
		const endTs = typeof eventTime === "number" && Number.isFinite(eventTime) ? eventTime : msg.timestamp;
		if (startedAt !== undefined && endTs !== undefined && endTs >= startedAt) {
			const dur = Math.max(1, endTs - startedAt);
			msg.durationMs = dur;
			return dur;
		}
		return undefined;
	}

	/** 处理单步 assistant/message，补齐消息指标并返回最新的 turnTiming 快照 */
	onAssistantMessage(
		msg: UiMessage,
		opts: {
			eventTime?: number;
			rawUsage?: unknown;
			rawStream?: unknown;
			fallbackModel?: string;
			fallbackProvider?: string;
			baseTiming?: UiState["turnTiming"];
		},
	): UiState["turnTiming"] | undefined {
		const now = typeof opts.eventTime === "number" && Number.isFinite(opts.eventTime) ? opts.eventTime : Date.now();
		if (!msg.timestamp) msg.timestamp = now;
		if (!msg.model) msg.model = this.model || opts.fallbackModel;
		if (!msg.provider) msg.provider = this.provider || opts.fallbackProvider;

		if (this.turnStartAt === undefined) {
			this.turnStartAt = opts.baseTiming?.startedAt ?? this.stepStartAt ?? now;
		}

		// 若实时流未捕捉到首字（或磁盘历史重放），从 stream 数组提取精确首字时间
		if (this.firstTokenAt === undefined) {
			const streamFirst = extractDshStreamFirstTokenAt(opts.rawStream);
			if (streamFirst !== undefined && streamFirst >= this.turnStartAt) {
				this.firstTokenAt = streamFirst;
				this.ttftMs = Math.max(1, streamFirst - this.turnStartAt);
			} else if (opts.baseTiming?.firstTokenAt !== undefined) {
				this.firstTokenAt = opts.baseTiming.firstTokenAt;
				this.ttftMs = opts.baseTiming.ttftMs ?? Math.max(1, this.firstTokenAt - this.turnStartAt);
			}
		}

		const stepStart = this.stepStartAt ?? this.firstTokenAt ?? this.turnStartAt;
		const stepGenMs = Math.max(1, now - stepStart);
		this.stepStartAt = undefined;
		this.turnGenAccumMs += stepGenMs;

		const norm: DshTokens | null = normalizeDshUsage(opts.rawUsage);
		const uiUsage = dshUsageToUiMessageUsage(opts.rawUsage);
		if (uiUsage && !msg.usage) msg.usage = uiUsage;

		if (norm && norm.input + norm.output + norm.cacheRead + norm.cacheWrite > 0) {
			this.outputTokens += norm.output;
			const reqUsage: DshTimingUsage = {
				inputTokens: norm.input,
				outputTokens: norm.output,
				cacheReadTokens: norm.cacheRead,
				cacheWriteTokens: norm.cacheWrite,
			};
			this.lastRequestUsage = reqUsage;
			this.turnUsage = {
				inputTokens: (this.turnUsage?.inputTokens ?? 0) + norm.input,
				outputTokens: (this.turnUsage?.outputTokens ?? 0) + norm.output,
				cacheReadTokens: (this.turnUsage?.cacheReadTokens ?? 0) + norm.cacheRead,
				cacheWriteTokens: (this.turnUsage?.cacheWriteTokens ?? 0) + norm.cacheWrite,
			};
			this.stepUsages = [
				...this.stepUsages,
				{
					label: buildDshStepLabel(msg.content),
					inputTokens: norm.input,
					outputTokens: norm.output,
					cacheReadTokens: norm.cacheRead,
					cacheWriteTokens: norm.cacheWrite,
				},
			];
		}

		const tokensPerSec = calcTokensPerSec(this.outputTokens, this.turnGenAccumMs);
		const durationMs = Math.max(1, now - this.turnStartAt);

		msg.durationMs = durationMs;
		if (this.firstTokenAt !== undefined) msg.firstTokenAt = this.firstTokenAt;
		if (this.ttftMs !== undefined) msg.ttftMs = this.ttftMs;
		msg.genDurationMs = this.turnGenAccumMs;
		if (tokensPerSec !== undefined) msg.tokensPerSec = tokensPerSec;
		if (this.stepUsages.length > 0) msg.stepUsages = [...this.stepUsages];
		this.lastAssistantMsg = msg;

		return {
			...(opts.baseTiming ?? { startedAt: this.turnStartAt }),
			startedAt: this.turnStartAt,
			...(this.firstTokenAt !== undefined ? { firstTokenAt: this.firstTokenAt } : {}),
			...(this.ttftMs !== undefined ? { ttftMs: this.ttftMs } : {}),
			activeGenMs: this.turnGenAccumMs,
			genDurationMs: this.turnGenAccumMs,
			outputTokens: this.outputTokens,
			...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
			inToolWait: hasToolCalls(msg.content),
			...(this.lastRequestUsage ? { lastRequestUsage: this.lastRequestUsage } : {}),
			...(this.turnUsage ? { turnUsage: this.turnUsage } : {}),
			...(this.stepUsages.length > 0 ? { stepUsages: [...this.stepUsages] } : {}),
		};
	}

	/** 统一处理非消息生命周期事件（turn/start、step/start、request/context、tool/call、turn/end） */
	onLifecycleEvent(type: string, data: Record<string, unknown> | undefined, time?: number): void {
		const ts = typeof time === "number" && Number.isFinite(time) ? time : Date.now();
		if (type === "request/context") this.onRequestContext(data?.model, data?.provider);
		else if (type === "turn/start") this.onTurnStart(ts);
		else if (type === "step/start") this.onStepStart(ts);
		else if (type === "tool/call") this.onToolCall(typeof data?.callId === "string" ? data.callId : undefined, ts);
		else if (type === "turn/end") this.onTurnEnd(ts);
	}

	/** 轮次结束时用精确 turn/end 时间回填整轮 durationMs */
	onTurnEnd(eventTime?: number): void {
		if (
			this.lastAssistantMsg &&
			this.turnStartAt !== undefined &&
			typeof eventTime === "number" &&
			Number.isFinite(eventTime) &&
			eventTime >= this.turnStartAt
		) {
			this.lastAssistantMsg.durationMs = Math.max(1, eventTime - this.turnStartAt);
		}
		this.lastAssistantMsg = null;
	}
}
