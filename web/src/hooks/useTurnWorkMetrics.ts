import { useMemo } from "react";

import type { UiMessage, UiState } from "../types";
import { cacheMetrics } from "../cache-stats";
import { translateForLocale } from "../i18n";
import type { MessageKey } from "../i18n/catalog";

function tr(key: MessageKey, vars?: Record<string, string | number>): string {
	const lang = typeof document !== "undefined" ? document.documentElement.lang : "zh";
	return translateForLocale(lang, key, vars);
}

/** 格式化工作耗时（秒级四舍五入，与底部状态栏口径一致） */
export function formatWorkDuration(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return rem ? `${min}m ${rem}s` : `${min}m`;
}

// ───────────────────────── 工作聚类头部指标（纯计算，零行为变化） ─────────────────────────

export interface TurnWorkMetricsInput {
	msgs: readonly UiMessage[];
	isWorking: boolean;
	isLatestTurn: boolean;
	turnTiming?: UiState["turnTiming"];
	prevUserTs?: number;
	firstMsg?: UiMessage;
	lastMsg?: UiMessage;
	nowTick: number;
	hasWork: boolean;
}

/**
 * 同一轮工作聚类头部/缓存浮层所需的全部派生指标（原 TurnWorkCluster 内的 useMemo 集合）。
 * 只做纯计算，不含任何副作用，调用方保持原有依赖与渲染顺序。
 */
export function useTurnWorkMetrics({
	msgs,
	isWorking,
	isLatestTurn,
	turnTiming,
	prevUserTs,
	firstMsg,
	lastMsg,
	nowTick,
	hasWork,
}: TurnWorkMetricsInput) {
	// 取本轮带有性能指标或耗时的最后一条助手消息
	const metricMsg = useMemo(() => {
		for (let i = msgs.length - 1; i >= 0; i--) {
			const m = msgs[i];
			if (
				m.role === "assistant" &&
				(typeof m.tokensPerSec === "number" || typeof m.ttftMs === "number" || typeof m.durationMs === "number")
			) {
				return m;
			}
		}
		return null;
	}, [msgs]);

	// 多工具累计耗时兜底（当本轮缺少整轮 turnTiming 时使用）
	const summedDurMs = useMemo(() => {
		let sum = 0;
		for (const m of msgs) {
			if (typeof m.durationMs === "number" && m.durationMs > 0) sum += m.durationMs;
		}
		return sum;
	}, [msgs]);

	// 校验 turnTiming 是否确实属于本轮（避免上一轮未收尾或服务重启后残留更早的 startedAt 错挂到最新一轮）
	const validTurnTiming = useMemo(() => {
		if (!isLatestTurn || !turnTiming) return null;
		if (
			typeof prevUserTs === "number" &&
			typeof turnTiming.startedAt === "number" &&
			turnTiming.startedAt + 2000 < prevUserTs
		) {
			return null;
		}
		if (!isWorking) {
			if (
				typeof firstMsg?.timestamp === "number" &&
				typeof turnTiming.finishedAt === "number" &&
				turnTiming.finishedAt + 2000 < firstMsg.timestamp
			) {
				return null;
			}
		}
		return turnTiming;
	}, [isLatestTurn, turnTiming, isWorking, prevUserTs, firstMsg?.timestamp]);

	const durLabel = useMemo(() => {
		if (isWorking) {
			const startTs = validTurnTiming?.startedAt ?? prevUserTs ?? firstMsg?.timestamp ?? nowTick;
			return `Working ${formatWorkDuration(Math.max(0, nowTick - startTs))}`;
		}
		let ms: number | null = null;
		if (
			validTurnTiming &&
			typeof validTurnTiming.startedAt === "number" &&
			typeof validTurnTiming.finishedAt === "number" &&
			validTurnTiming.finishedAt >= validTurnTiming.startedAt
		) {
			ms = validTurnTiming.finishedAt - validTurnTiming.startedAt;
		} else {
			// 非最新轮或缺少整轮 turnTiming 时，单步 assistant 的 durationMs 之和会漏掉工具执行耗时；
			// 取「单步/累计 durationMs」与「墙钟时间差」中的较大值，既保留单步精确耗时又避免多步长工具回合少算。
			const wallMs =
				typeof prevUserTs === "number" && typeof lastMsg?.timestamp === "number" && lastMsg.timestamp >= prevUserTs
					? lastMsg.timestamp - prevUserTs
					: typeof firstMsg?.timestamp === "number" &&
						  typeof lastMsg?.timestamp === "number" &&
						  lastMsg.timestamp >= firstMsg.timestamp
						? lastMsg.timestamp - firstMsg.timestamp
						: null;
			const metricMs =
				typeof metricMsg?.durationMs === "number" && metricMsg.durationMs > 0
					? Math.max(metricMsg.durationMs, summedDurMs)
					: summedDurMs > 0
						? summedDurMs
						: typeof lastMsg?.durationMs === "number" && lastMsg.durationMs > 0
							? lastMsg.durationMs
							: null;
			if (wallMs !== null && metricMs !== null) {
				ms = Math.max(wallMs, metricMs);
			} else if (metricMs !== null) {
				ms = metricMs;
			} else if (wallMs !== null && wallMs > 0) {
				ms = wallMs;
			}
		}
		if (ms !== null) return `Worked ${formatWorkDuration(ms)}`;
		return hasWork ? "Worked" : "";
	}, [isWorking, validTurnTiming, prevUserTs, firstMsg, lastMsg, metricMsg, summedDurMs, nowTick, hasWork]);

	// 整理本轮每次上游调用（优先取实时 stepUsages，其次取消息持久化 stepUsages，最后回退到带 usage 的助手消息）
	const stepUsages = useMemo(() => {
		const buildFromSteps = (
			steps: Array<{
				label: string;
				source?: "bili";
				inputTokens?: number;
				outputTokens?: number;
				cacheReadTokens?: number;
				cacheWriteTokens?: number;
			}>,
			prefix: string,
		) => {
			const out: Array<{
				id: string;
				label: string;
				source?: "bili";
				hitRate: number;
				input: number;
				cacheRead: number;
				cacheWrite: number;
				totalInput: number;
				output: number;
			}> = [];
			for (let idx = 0; idx < steps.length; idx++) {
				const st = steps[idx];
				const input = st.inputTokens ?? 0;
				const cacheRead = st.cacheReadTokens ?? 0;
				const cacheWrite = st.cacheWriteTokens ?? 0;
				const output = st.outputTokens ?? 0;
				const metrics = cacheMetrics({ input, cacheRead, cacheWrite });
				if (metrics.totalInput <= 0) continue;
				out.push({
					id: `${prefix}-${idx}`,
					label: st.label || tr("turnStepReply"),
					...(st.source ? { source: st.source } : {}),
					hitRate: metrics.hitRate,
					input,
					cacheRead,
					cacheWrite,
					totalInput: metrics.totalInput,
					output,
				});
			}
			return out;
		};
		const liveSteps = validTurnTiming?.stepUsages;
		if (Array.isArray(liveSteps) && liveSteps.length > 0) {
			const list = buildFromSteps(liveSteps, "live-step");
			if (list.length > 0) return list;
		}
		const msgSteps: Array<{
			id: string;
			label: string;
			source?: "bili";
			hitRate: number;
			input: number;
			cacheRead: number;
			cacheWrite: number;
			totalInput: number;
			output: number;
		}> = [];
		// 记录同工作簇内已由前序流式消息 stepUsages（仅原生步，排除 source==="bili"）展开的 token 四元组计数，
		// 过滤历史会话中因水位线滞后重复补录的 agy-wakeup-a-* 单步消息（不依赖 label，避免英文 locale 或 bili 标签改写导致失效）。
		const expandedStepSigCounts = new Map<string, number>();
		const makeStepSig = (input: number, cacheRead: number, cacheWrite: number, output: number) =>
			`${input}|${cacheRead}|${cacheWrite}|${output}`;
		for (const m of msgs) {
			if (m.role === "user") {
				expandedStepSigCounts.clear();
				continue;
			}
			if (m.role !== "assistant") continue;
			if (Array.isArray(m.stepUsages) && m.stepUsages.length > 0) {
				const built = buildFromSteps(m.stepUsages, m.id);
				for (const item of built) {
					if (item.source === "bili") continue;
					const sig = makeStepSig(item.input, item.cacheRead, item.cacheWrite, item.output);
					expandedStepSigCounts.set(sig, (expandedStepSigCounts.get(sig) ?? 0) + 1);
				}
				msgSteps.push(...built);
				continue;
			}
			if (!m.usage) continue;
			const input = m.usage.inputTokens ?? 0;
			const cacheRead = m.usage.cacheReadTokens ?? 0;
			const cacheWrite = m.usage.cacheWriteTokens ?? 0;
			const output = m.usage.outputTokens ?? 0;
			const metrics = cacheMetrics({ input, cacheRead, cacheWrite });
			if (metrics.totalInput <= 0) continue;
			const toolNames: string[] = [];
			if (Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b && typeof b === "object" && b.type === "toolCall" && "name" in b && typeof b.name === "string") {
						toolNames.push(b.name);
					}
				}
			}
			const label = toolNames.length > 0 ? toolNames.join(" + ") : tr("turnStepReply");
			if (m.id.startsWith("agy-wakeup-a-") && expandedStepSigCounts.size > 0) {
				const sig = makeStepSig(input, cacheRead, cacheWrite, output);
				const remain = expandedStepSigCounts.get(sig) ?? 0;
				if (remain > 0) {
					expandedStepSigCounts.set(sig, remain - 1);
					continue;
				}
			}
			msgSteps.push({
				id: m.id,
				label,
				hitRate: metrics.hitRate,
				input,
				cacheRead,
				cacheWrite,
				totalInput: metrics.totalInput,
				output,
			});
		}
		return msgSteps;
	}, [validTurnTiming?.stepUsages, msgs]);

	// 缓存命中率：无论进行中还是结束后，统一按本轮全部步骤实时累计汇总（每完成一步调用即刷新总缓存率）
	const cacheHitRate = useMemo(() => {
		const turnUsage = validTurnTiming?.turnUsage;
		if (turnUsage) {
			const turnMetrics = cacheMetrics({
				input: turnUsage.inputTokens ?? 0,
				cacheRead: turnUsage.cacheReadTokens ?? 0,
				cacheWrite: turnUsage.cacheWriteTokens ?? 0,
			});
			if (turnMetrics.totalInput > 0) return turnMetrics.hitRate;
		}

		// 直接复用已去重的 stepUsages 累加，保证头部缓存率、弹窗分步明细与「本轮累计」口径完全一致
		let totalInput = 0;
		let totalCacheRead = 0;
		let totalCacheWrite = 0;
		for (const st of stepUsages) {
			totalInput += st.input;
			totalCacheRead += st.cacheRead;
			totalCacheWrite += st.cacheWrite;
		}
		const summedMetrics = cacheMetrics({
			input: totalInput,
			cacheRead: totalCacheRead,
			cacheWrite: totalCacheWrite,
		});
		if (summedMetrics.totalInput > 0) return summedMetrics.hitRate;

		// 兜底：部分引擎在流式首步尚未写入 turnUsage / 消息 usage 时回退至最近一次请求用量
		const liveUsage = validTurnTiming?.lastRequestUsage;
		if (liveUsage) {
			const liveMetrics = cacheMetrics({
				input: liveUsage.inputTokens ?? 0,
				cacheRead: liveUsage.cacheReadTokens ?? 0,
				cacheWrite: liveUsage.cacheWriteTokens ?? 0,
			});
			if (liveMetrics.totalInput > 0) return liveMetrics.hitRate;
		}
		return null;
	}, [validTurnTiming?.lastRequestUsage, validTurnTiming?.turnUsage, stepUsages]);

	// 头部右侧指标：OTPS (tok/s)、首字延迟 (TTFT) 与可点击的缓存率
	const speedMeta = useMemo(() => {
		const useLiveTiming = validTurnTiming;
		const tpsRaw =
			useLiveTiming && typeof validTurnTiming.tokensPerSec === "number" && validTurnTiming.tokensPerSec > 0
				? validTurnTiming.tokensPerSec
				: !isWorking && typeof metricMsg?.tokensPerSec === "number" && metricMsg.tokensPerSec > 0
					? metricMsg.tokensPerSec
					: null;
		const ttftRaw =
			useLiveTiming && typeof validTurnTiming.ttftMs === "number"
				? validTurnTiming.ttftMs
				: typeof metricMsg?.ttftMs === "number"
					? metricMsg.ttftMs
					: null;

		const parts: string[] = [];
		if (tpsRaw !== null) parts.push(`${tpsRaw} t/s`);
		if (ttftRaw !== null) parts.push(`TTFT ${(ttftRaw / 1000).toFixed(1)}s`);
		const cacheText = cacheHitRate !== null ? `c${(cacheHitRate * 100).toFixed(1)}%` : null;
		const waiting =
			!parts.length && !cacheText && isWorking && useLiveTiming && typeof validTurnTiming.firstTokenAt !== "number";
		return {
			prefix: parts.join(" · "),
			cacheText,
			waiting,
		};
	}, [validTurnTiming, metricMsg, cacheHitRate, isWorking]);

	const liveLastMetrics = useMemo(() => {
		const u = validTurnTiming?.lastRequestUsage;
		if (!u) return null;
		const m = cacheMetrics({
			input: u.inputTokens ?? 0,
			cacheRead: u.cacheReadTokens ?? 0,
			cacheWrite: u.cacheWriteTokens ?? 0,
		});
		return m.totalInput > 0 ? { ...m, output: u.outputTokens ?? 0 } : null;
	}, [validTurnTiming?.lastRequestUsage]);
	const liveTurnMetrics = useMemo(() => {
		const u = validTurnTiming?.turnUsage;
		if (!u) return null;
		const m = cacheMetrics({
			input: u.inputTokens ?? 0,
			cacheRead: u.cacheReadTokens ?? 0,
			cacheWrite: u.cacheWriteTokens ?? 0,
		});
		return m.totalInput > 0 ? { ...m, output: u.outputTokens ?? 0 } : null;
	}, [validTurnTiming?.turnUsage]);
	const summedTurnMetrics = useMemo(() => {
		if (liveTurnMetrics) return liveTurnMetrics;
		if (stepUsages.length <= 1) return null;
		let input = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let output = 0;
		for (const st of stepUsages) {
			input += st.input;
			cacheRead += st.cacheRead;
			cacheWrite += st.cacheWrite;
			output += st.output;
		}
		const m = cacheMetrics({ input, cacheRead, cacheWrite });
		return m.totalInput > 0 ? { ...m, output } : null;
	}, [liveTurnMetrics, stepUsages]);

	return { validTurnTiming, durLabel, stepUsages, cacheHitRate, speedMeta, liveLastMetrics, summedTurnMetrics };
}
