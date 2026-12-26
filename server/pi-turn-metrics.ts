import type { UiMessage, UiState } from "./protocol.js";

type TurnTimingLike = NonNullable<UiState["turnTiming"]>;

/** Pi 引擎回合耗时与速率指标的自定义持久化条目类型 */
export const PI_TURN_METRICS_TYPE = "pi-web-ui/turn-metrics";

export interface PiTurnMetricsPayload {
	/** 本轮最后一条 assistant 消息的时间戳，用于历史回放时精准挂载 */
	assistantTimestamp?: number;
	durationMs?: number;
	firstTokenAt?: number;
	ttftMs?: number;
	genDurationMs?: number;
	tokensPerSec?: number;
}

type SessionManagerLike = {
	appendCustomEntry?: (customType: string, data?: unknown) => unknown;
	getBranch?: () => unknown[];
};

/**
 * 已回填指标的消息缓存：以源消息对象为弱引用键，
 * 源对象相同且 5 个指标签名一致时复用同一个派生对象引用，
 * 保证 `SnapshotEmitter` 的逐项引用相等增量判定成立；源消息被 GC 后缓存自动回收。
 */
const appliedMetricsCache = new WeakMap<UiMessage, { key: string; msg: UiMessage }>();

function finitePositive(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** 判断一段 PI 回合计时是否已产生模型输出（无输出的空段不落盘，避免污染上一条 assistant 消息）。 */
export function hasPiTurnOutput(turnTiming: TurnTimingLike | null | undefined): boolean {
	if (!turnTiming) return false;
	return (
		typeof turnTiming.firstTokenAt === "number" ||
		(typeof turnTiming.outputTokens === "number" && turnTiming.outputTokens > 0) ||
		(Array.isArray(turnTiming.stepUsages) && turnTiming.stepUsages.length > 0)
	);
}

/**
 * Pi 引擎回合正常结束时，将内存态 TurnTiming 的 TTFT / tokensPerSec / durationMs 落盘为轻量 custom entry，
 * 避免会话退出后作为历史回放打开时丢失首字延迟与输出速率。
 *
 * `assistantTimestampOverride` 用于运行中插队（steer/follow-up）把上一段指标封口到指定的最后一条 assistant 消息；
 * 不传时仍从 `eventMessages` 中取最后一条 assistant 消息。
 */
export function recordPiTurnMetrics(
	sessionManager: SessionManagerLike | undefined,
	turnTiming: TurnTimingLike | null | undefined,
	eventMessages: unknown,
	assistantTimestampOverride?: number,
): void {
	if (!sessionManager?.appendCustomEntry || !turnTiming) return;
	const ttftMs = finitePositive(turnTiming.ttftMs);
	const tokensPerSec = finitePositive(turnTiming.tokensPerSec);
	const durationMs =
		typeof turnTiming.finishedAt === "number" &&
		typeof turnTiming.startedAt === "number" &&
		turnTiming.finishedAt > turnTiming.startedAt
			? Math.round(turnTiming.finishedAt - turnTiming.startedAt)
			: undefined;
	const genDurationMs = finitePositive(turnTiming.genDurationMs);
	const firstTokenAt = finitePositive(turnTiming.firstTokenAt);
	if (ttftMs === undefined && tokensPerSec === undefined && durationMs === undefined) return;

	let assistantTimestamp =
		typeof assistantTimestampOverride === "number" && Number.isFinite(assistantTimestampOverride)
			? assistantTimestampOverride
			: undefined;
	if (assistantTimestamp === undefined && Array.isArray(eventMessages)) {
		for (let i = eventMessages.length - 1; i >= 0; i--) {
			const m = eventMessages[i] as { role?: unknown; timestamp?: unknown } | undefined;
			if (m?.role === "assistant" && typeof m.timestamp === "number" && Number.isFinite(m.timestamp)) {
				assistantTimestamp = m.timestamp;
				break;
			}
		}
	}

	const payload: PiTurnMetricsPayload = {
		...(assistantTimestamp !== undefined ? { assistantTimestamp } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
		...(ttftMs !== undefined ? { ttftMs } : {}),
		...(genDurationMs !== undefined ? { genDurationMs } : {}),
		...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
	};
	try {
		sessionManager.appendCustomEntry(PI_TURN_METRICS_TYPE, payload);
	} catch {}
}

/**
 * 从 sessionManager.getBranch() 提取已落盘的回合指标，回填到对应的 assistant UiMessage 上。
 * 若分支中无指标条目，直接原样返回输入数组（零分配）。
 */
export function applyPiTurnMetrics(
	messages: UiMessage[],
	sessionManager: Pick<SessionManagerLike, "getBranch"> | undefined,
): UiMessage[] {
	if (messages.length === 0 || !sessionManager?.getBranch) return messages;
	let branch: unknown[];
	try {
		branch = sessionManager.getBranch();
	} catch {
		return messages;
	}
	if (!Array.isArray(branch) || branch.length === 0) return messages;

	const byTimestamp = new Map<number, PiTurnMetricsPayload>();
	let lastAssistantTs: number | undefined;
	for (const raw of branch) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as {
			type?: unknown;
			customType?: unknown;
			data?: unknown;
			message?: { role?: unknown; timestamp?: unknown };
		};
		if (entry.type === "message" && entry.message?.role === "assistant") {
			if (typeof entry.message.timestamp === "number" && Number.isFinite(entry.message.timestamp)) {
				lastAssistantTs = entry.message.timestamp;
			}
			continue;
		}
		if (entry.type !== "custom" || entry.customType !== PI_TURN_METRICS_TYPE) continue;
		if (!entry.data || typeof entry.data !== "object") continue;
		const data = entry.data as PiTurnMetricsPayload;
		const targetTs =
			typeof data.assistantTimestamp === "number" && Number.isFinite(data.assistantTimestamp)
				? data.assistantTimestamp
				: lastAssistantTs;
		if (targetTs !== undefined) {
			byTimestamp.set(targetTs, data);
		}
	}
	if (byTimestamp.size === 0) return messages;

	let changed = false;
	const next = messages.map((msg) => {
		if (msg.role !== "assistant" || typeof msg.timestamp !== "number") return msg;
		const metrics = byTimestamp.get(msg.timestamp);
		if (!metrics) return msg;
		const ttftMs = msg.ttftMs ?? finitePositive(metrics.ttftMs);
		const tokensPerSec = msg.tokensPerSec ?? finitePositive(metrics.tokensPerSec);
		const durationMs = msg.durationMs ?? finitePositive(metrics.durationMs);
		const genDurationMs = msg.genDurationMs ?? finitePositive(metrics.genDurationMs);
		const firstTokenAt = msg.firstTokenAt ?? finitePositive(metrics.firstTokenAt);
		if (
			ttftMs === msg.ttftMs &&
			tokensPerSec === msg.tokensPerSec &&
			durationMs === msg.durationMs &&
			genDurationMs === msg.genDurationMs &&
			firstTokenAt === msg.firstTokenAt
		) {
			return msg;
		}
		changed = true;
		// 指标签名：字段取值或有无变化时生成新对象，否则复用缓存引用
		const key = `${ttftMs ?? ""}|${tokensPerSec ?? ""}|${durationMs ?? ""}|${genDurationMs ?? ""}|${firstTokenAt ?? ""}`;
		const cached = appliedMetricsCache.get(msg);
		if (cached && cached.key === key) return cached.msg;
		const merged: UiMessage = {
			...msg,
			...(ttftMs !== undefined ? { ttftMs } : {}),
			...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(genDurationMs !== undefined ? { genDurationMs } : {}),
			...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
		};
		appliedMetricsCache.set(msg, { key, msg: merged });
		return merged;
	});
	return changed ? next : messages;
}

/**
 * 补齐被多次压缩折叠掉的历史 compactionSummary 消息，供 Pi 会话投影与历史预览共用。
 */
export function withHistoricalCompactions<T extends { role?: unknown; timestamp?: unknown }>(
	agentMessages: T[],
	sessionManager: Pick<SessionManagerLike, "getBranch"> | undefined,
): T[] {
	if (!sessionManager?.getBranch) return agentMessages;
	try {
		const branch = sessionManager.getBranch();
		const compEntries = branch.filter(
			(e): e is { type: "compaction"; timestamp?: string; summary?: string; tokensBefore?: number } =>
				Boolean(e && typeof e === "object" && (e as { type?: unknown }).type === "compaction"),
		);
		if (compEntries.length > 1) {
			const existingCompKeys = new Set(
				agentMessages
					.filter((m) => m.role === "compactionSummary")
					.map((m) => `${m.timestamp}:${(m as { summary?: string }).summary ?? ""}`),
			);
			const missingComps: T[] = [];
			for (const ce of compEntries) {
				const ts = ce.timestamp ? new Date(ce.timestamp).getTime() : 0;
				const key = `${ts}:${ce.summary ?? ""}`;
				if (!existingCompKeys.has(key)) {
					missingComps.push({
						role: "compactionSummary",
						summary: ce.summary ?? "",
						tokensBefore: ce.tokensBefore,
						timestamp: ts,
					} as unknown as T);
				}
			}
			if (missingComps.length > 0) return [...missingComps, ...agentMessages];
		}
	} catch {}
	return agentMessages;
}
