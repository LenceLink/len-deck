import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";

import type { UiMessage, UiState } from "../types";
import { cacheMetrics } from "../cache-stats";
import { isExportableMessage, setExportMessageCatalog, useExportImage } from "../export-image-state";
import { en, interpolate, isZhLocale, zh } from "../i18n";
import { getElementVisualRect } from "../components/scroll-viewport-controller";

/**
 * 纯函数（不拿 hook）里的文案走本模块 `tr`：按 `document.documentElement.lang`（i18n 自己写的那个）
 * 选字典，node 环境下回退中文 —— 与 browser-tab-reference.ts 同一约定。
 */
function tr(key: keyof typeof zh, vars?: Record<string, string | number>): string {
	const lang = typeof document !== "undefined" ? document.documentElement.lang : "zh";
	return interpolate((isZhLocale(lang) ? zh : en)[key] ?? zh[key], vars);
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
			} else {
				ms = wallMs ?? metricMs;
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

// ───────────────────────── MessageList 外围副作用 ─────────────────────────

/**
 * 窄屏视口判定：与服务端 MOBILE_VIEWPORT_MAX_WIDTH = 768 对齐，
 * 手机端首屏 80 条配 100 阈值，桌面端首屏 100 条配 120 阈值。
 */
export function useIsMobileViewport(): boolean {
	const [isMobileViewport, setIsMobileViewport] = useState(() =>
		typeof window !== "undefined" && typeof window.matchMedia === "function"
			? window.matchMedia("(max-width: 768px)").matches
			: false,
	);
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia("(max-width: 768px)");
		const sync = () => setIsMobileViewport(mq.matches);
		sync();
		mq.addEventListener("change", sync);
		return () => mq.removeEventListener("change", sync);
	}, []);
	return isMobileViewport;
}

export interface QuestionNavItem {
	id: string;
	text: string;
}

interface QuestionNavActiveInput {
	questions: readonly QuestionNavItem[];
	scrollRef: RefObject<HTMLDivElement | null>;
	elsRef: RefObject<Map<string, HTMLDivElement>>;
	stickRef: RefObject<boolean>;
	escapedRef: RefObject<boolean>;
}

/**
 * 问题导航高亮同步：按滚动位置计算当前问题索引，吸底时直接高亮最后一条。
 * 返回的 scheduleActiveFromScroll 由滚动主路径在 onScroll 中调用（保持原调用点不变）。
 */
export function useQuestionNavActive({ questions, scrollRef, elsRef, stickRef, escapedRef }: QuestionNavActiveInput) {
	const [activeIdx, setActiveIdx] = useState(-1);
	const activeIdxRef = useRef(-1);
	const activeRafRef = useRef(0);
	const questionsRef = useRef(questions);
	useEffect(() => {
		questionsRef.current = questions;
	}, [questions]);

	const updateActiveFromScroll = useCallback(() => {
		const el = scrollRef.current;
		const qs = questionsRef.current;
		if (!el || qs.length === 0) return;
		if (stickRef.current && !escapedRef.current) {
			const lastIdx = qs.length - 1;
			if (lastIdx !== activeIdxRef.current) {
				activeIdxRef.current = lastIdx;
				setActiveIdx(lastIdx);
			}
			return;
		}
		const containerTop = el.getBoundingClientRect().top;
		const margin = 140;
		let best = -1;
		for (let i = 0; i < qs.length; i++) {
			const node = elsRef.current.get(qs[i].id) ?? el.querySelector<HTMLElement>(`[data-msg-id="${qs[i].id}"]`);
			if (!node) continue;
			if (getElementVisualRect(node).top <= containerTop + margin) best = i;
			else break;
		}
		if (best !== activeIdxRef.current) {
			activeIdxRef.current = best;
			setActiveIdx(best);
		}
	}, []);

	const scheduleActiveFromScroll = useCallback(() => {
		if (activeRafRef.current) return;
		activeRafRef.current = requestAnimationFrame(() => {
			activeRafRef.current = 0;
			updateActiveFromScroll();
		});
	}, [updateActiveFromScroll]);

	useEffect(() => () => cancelAnimationFrame(activeRafRef.current), []);

	useEffect(() => {
		updateActiveFromScroll();
	}, [questions, updateActiveFromScroll]);

	return { activeIdx, setActiveIdx, activeIdxRef, questionsRef, scheduleActiveFromScroll };
}

/** 问题导航 rail 高度测量（ResizeObserver），供 questionNavLayout 计算间距。 */
export function useQuestionRailHeight(railRef: RefObject<HTMLDivElement | null>, hasQuestions: boolean): number {
	const [railH, setRailH] = useState(0);
	useLayoutEffect(() => {
		const rail = railRef.current;
		if (!rail) return;
		const update = () => setRailH(rail.clientHeight);
		update();
		const observer = new ResizeObserver(update);
		observer.observe(rail);
		return () => observer.disconnect();
	}, [hasQuestions, railRef]);
	return railH;
}

interface ExportImageSyncInput {
	liveMessages: readonly UiMessage[];
	exportImage: ReturnType<typeof useExportImage>;
	expand: (id: string) => void;
	setPinned: Dispatch<SetStateAction<Set<string>>>;
}

/** 导出图片：目录同步到可导出消息集合，并把选中项自动展开/钉住。 */
export function useExportImageCatalogSync({
	liveMessages,
	exportImage,
	expand,
	setPinned,
}: ExportImageSyncInput): void {
	useLayoutEffect(() => {
		setExportMessageCatalog(
			liveMessages.filter(isExportableMessage).map((m) => ({ id: m.id, role: m.role, content: m.content })),
		);
	}, [liveMessages]);

	useEffect(() => {
		if (!exportImage.open) return;
		for (const id of exportImage.selectedIds) expand(id);
		setPinned((prev) => {
			let changed = false;
			const next = new Set(prev);
			for (const id of exportImage.selectedIds) {
				if (!next.has(id)) {
					next.add(id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [exportImage.open, exportImage.selectedIds, expand]);
}

/** Ctrl/Cmd+F 打开消息内搜索（输入框/可编辑区域内不拦截）。 */
export function useSearchShortcut(setSearchOpen: (open: boolean) => void): void {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			e.preventDefault();
			setSearchOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
}

/** 为 compactionSummary 生成不依赖服务端递增序号（seq）的稳定去重键，避免 edit_message 重排 ID 后误判为新压缩卡。 */
export function compactionStableKey(m: UiMessage): string {
	const text = m.content
		.map((b) => (b && typeof b === "object" && "text" in b && typeof b.text === "string" ? b.text : ""))
		.join("\n")
		.slice(0, 120);
	const tokens = "tokensBefore" in m && typeof m.tokensBefore === "number" ? m.tokensBefore : "";
	if (m.timestamp !== undefined || text || tokens !== "") {
		return `${m.timestamp ?? ""}:${tokens}:${text}`;
	}
	return m.id;
}

/**
 * 新压缩卡首次出现检测：返回本会话内新出现的 compactionSummary 消息 id，
 * 供调用方在统一的跳转 effect 中首次自动跳转。
 * 仅在刚经历压缩（isCompacting）或压缩卡位于列表末尾时触发，避免历史重排/翻页露出旧压缩卡时误跳转。
 */
export function useFreshCompactionId({
	liveMessages,
	conversationId,
	isCompacting = false,
}: {
	liveMessages: readonly UiMessage[];
	conversationId: UiState["conversationId"];
	isCompacting?: boolean;
}): { freshCompactionId: string | null; jumpedCompactionRef: RefObject<string | null> } {
	const [freshCompactionId, setFreshCompactionId] = useState<string | null>(null);
	const compactionSeenRef = useRef<{ convId: UiState["conversationId"]; keys: Set<string> } | null>(null);
	const sawCompactingRef = useRef(false);
	const jumpedCompactionRef = useRef<string | null>(null);
	useEffect(() => {
		const cur = compactionSeenRef.current;
		if (!cur || cur.convId !== conversationId) {
			compactionSeenRef.current = {
				convId: conversationId,
				keys: new Set(liveMessages.filter((m) => m.role === "compactionSummary").map(compactionStableKey)),
			};
			sawCompactingRef.current = isCompacting;
			jumpedCompactionRef.current = null;
			setFreshCompactionId(null);
			return;
		}
		if (isCompacting) sawCompactingRef.current = true;
		for (let i = 0; i < liveMessages.length; i++) {
			const m = liveMessages[i];
			if (m.role !== "compactionSummary") continue;
			const key = compactionStableKey(m);
			if (cur.keys.has(key)) continue;
			cur.keys.add(key);
			const isTail = !liveMessages.slice(i + 1).some((later) => later.role !== "compactionSummary");
			if (sawCompactingRef.current || isTail) {
				sawCompactingRef.current = false;
				setFreshCompactionId(m.id);
				break;
			}
		}
	}, [liveMessages, conversationId, isCompacting]);
	return { freshCompactionId, jumpedCompactionRef };
}
