import {
	formatStepToolLabel,
	getCachedBiliSamples,
	mergeBiliInternalSteps,
	prefetchBiliCacheSamples,
	type BiliCacheSample,
	type BiliSampleProbe,
	type BiliSampleProbeStep,
} from "../domains/bili-samples.js";
import { createLogger } from "../logger.js";
import { parseCliPromptAttachments } from "../domains/attachments.js";
import type { UiMessage } from "../protocol.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { cleanAgyToolOutput } from "./drivers/agy.js";
import {
	type AgyConversationStats,
	type AgyMessageUsage,
	type AgySessionSyncStore,
	type AgyTranscriptStep,
	type AgyUiMessage,
	MAX_BG_TOOL_OUTPUT_CHARS,
	extractAgyStepUsage,
	normalizeToolArgs,
	readAgyTranscriptSteps,
} from "./agy-transcript-reader.js";
const agySyncLog = createLogger("agy-session-sync");
/** 从消息列表汇总累计 token/费用/上下文占用（按 stepUsages 去重展开，保留既有窗口与费用） */
export function buildAgyStatsFromMessages(
	messages: AgyUiMessage[],
	existingStats?: UniversalConversationStats | AgyConversationStats,
): { lastModel: string | undefined; stats: AgyConversationStats } {
	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let lastModel: string | undefined;
	let lastCtxTokens: number | null = null;
	const expanded = new Map<string, number>();
	const sigOf = (i: number, cr: number, cw: number, o: number) => `${i}|${cr}|${cw}|${o}`;
	const add = (inp: number, out: number, cr: number, cw: number) => {
		tokens.input += inp;
		tokens.output += out;
		tokens.cacheRead += cr;
		tokens.cacheWrite += cw;
		const ctx = inp + cr + cw + out;
		if (ctx > 0) lastCtxTokens = ctx;
	};
	for (const msg of messages) {
		if (!msg) continue;
		if (msg.role === "user") {
			expanded.clear();
			continue;
		}
		if (msg.role !== "assistant") continue;
		if (typeof msg.model === "string" && msg.model.trim()) lastModel = msg.model.trim();
		if (Array.isArray(msg.stepUsages) && msg.stepUsages.length > 0) {
			for (const s of msg.stepUsages) {
				if (!s) continue;
				const inp = s.inputTokens ?? 0,
					out = s.outputTokens ?? 0,
					cr = s.cacheReadTokens ?? 0,
					cw = s.cacheWriteTokens ?? 0;
				if (s.source !== "bili") {
					const sig = sigOf(inp, cr, cw, out);
					expanded.set(sig, (expanded.get(sig) ?? 0) + 1);
				}
				add(inp, out, cr, cw);
			}
		} else if (msg.usage) {
			const inp = msg.usage.inputTokens ?? 0,
				out = msg.usage.outputTokens ?? 0;
			const cr = msg.usage.cacheReadTokens ?? 0,
				cw = msg.usage.cacheWriteTokens ?? 0;
			if (msg.id.startsWith("agy-wakeup-a-") && expanded.size > 0) {
				const sig = sigOf(inp, cr, cw, out);
				const remain = expanded.get(sig) ?? 0;
				if (remain > 0) {
					expanded.set(sig, remain - 1);
					continue;
				}
			}
			add(inp, out, cr, cw);
		}
	}
	tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
	const prevWin = existingStats?.contextUsage?.contextWindow ?? null;
	const prevPct =
		lastCtxTokens !== null && prevWin && prevWin > 0
			? Math.min(100, Math.round((lastCtxTokens / prevWin) * 100))
			: (existingStats?.contextUsage?.percent ?? null);
	const contextUsage = {
		tokens: lastCtxTokens ?? existingStats?.contextUsage?.tokens ?? null,
		contextWindow: prevWin,
		percent: prevPct,
	};
	return {
		lastModel,
		stats: { tokens, cost: typeof existingStats?.cost === "number" ? existingStats.cost : 0, contextUsage },
	};
}
function extractMsgTextSignature(msg: AgyUiMessage | null | undefined): string {
	if (!msg || !Array.isArray(msg.content)) return "";
	return msg.content
		.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
		.join("\n")
		.trim()
		.slice(0, 160);
}
const METRIC_KEYS = ["durationMs", "firstTokenAt", "ttftMs", "genDurationMs", "tokensPerSec"] as const;
function isUsageMatch(a: AgyMessageUsage | undefined, b: AgyMessageUsage | undefined): boolean {
	if (!a || !b) return false;
	return (
		(a.inputTokens ?? 0) === (b.inputTokens ?? 0) &&
		(a.cacheReadTokens ?? 0) === (b.cacheReadTokens ?? 0) &&
		(a.outputTokens ?? 0) === (b.outputTokens ?? 0)
	);
}
function isStepUsagesCompatibleWithTarget(
	stepUsages: AgyTurnStepUsage[],
	targetUsage: AgyMessageUsage | undefined,
): boolean {
	if (!targetUsage) return true;
	const last = stepUsages[stepUsages.length - 1];
	if (!last) return false;
	return (
		(last.inputTokens ?? 0) === (targetUsage.inputTokens ?? 0) &&
		(last.cacheReadTokens ?? 0) === (targetUsage.cacheReadTokens ?? 0) &&
		(last.outputTokens ?? 0) === (targetUsage.outputTokens ?? 0)
	);
}
/** 将已保存消息的计时/首字/速率/模型元数据回填到重新解析的消息（按 ID 优先、受回合边界约束回退） */
export function preserveAgyMessageMetrics(messages: AgyUiMessage[], existingMessages: AgyUiMessage[]): void {
	if (!Array.isArray(messages) || !Array.isArray(existingMessages) || existingMessages.length === 0) return;
	const byId = new Map<string, AgyUiMessage>();
	const existingAssistants: AgyUiMessage[] = [];
	for (const m of existingMessages) {
		if (!m) continue;
		if (m.id) byId.set(m.id, m);
		if (
			m.role === "assistant" &&
			(typeof m.durationMs === "number" ||
				typeof m.ttftMs === "number" ||
				typeof m.tokensPerSec === "number" ||
				typeof m.firstTokenAt === "number")
		) {
			existingAssistants.push(m);
		}
	}
	const copyMetricFields = (target: AgyUiMessage, src: AgyUiMessage) => {
		if (!target || !src) return;
		for (const k of METRIC_KEYS) {
			if (typeof src[k] === "number" && typeof target[k] !== "number") target[k] = src[k];
		}
		if (
			typeof target.timestamp === "number" &&
			target.timestamp % 1000 === 0 &&
			typeof src.timestamp === "number" &&
			src.timestamp % 1000 !== 0 &&
			src.timestamp >= target.timestamp &&
			src.timestamp < target.timestamp + 1000
		) {
			target.timestamp = src.timestamp;
		}
		if (src.model && !target.model) target.model = src.model;
		if (src.usage && !target.usage) target.usage = src.usage;
		if (
			Array.isArray(src.stepUsages) &&
			src.stepUsages.length > 0 &&
			!target.stepUsages &&
			isStepUsagesCompatibleWithTarget(src.stepUsages, target.usage)
		) {
			target.stepUsages = src.stepUsages;
		}
	};
	const usedAssistants = new Set<AgyUiMessage>();
	const exactMatched = new Set<AgyUiMessage>();
	for (const msg of messages) {
		if (!msg) continue;
		const exact = msg.id ? byId.get(msg.id) : null;
		if (exact) {
			copyMetricFields(msg, exact);
			exactMatched.add(msg);
			if (exact.role === "assistant") usedAssistants.add(exact);
		}
	}
	const turnStartByIdx: Array<number | undefined> = new Array(messages.length);
	const nextTurnStartByIdx: Array<number | undefined> = new Array(messages.length);
	let curTurnStart: number | undefined;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (m?.role === "user" && typeof m.timestamp === "number") curTurnStart = m.timestamp;
		turnStartByIdx[i] = curTurnStart;
	}
	let nextTurnStart: number | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		nextTurnStartByIdx[i] = nextTurnStart;
		const m = messages[i];
		if (m?.role === "user" && typeof m.timestamp === "number") nextTurnStart = m.timestamp;
	}
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg || exactMatched.has(msg) || msg.role !== "assistant") continue;
		const sig = extractMsgTextSignature(msg);
		const turnStart = turnStartByIdx[i];
		const nextTurn = nextTurnStartByIdx[i];
		const matched = existingAssistants.find((cand) => {
			if (usedAssistants.has(cand)) return false;
			const candSig = extractMsgTextSignature(cand);
			if (sig && candSig) return sig === candSig;
			if (typeof msg.timestamp !== "number" || typeof cand.timestamp !== "number") return false;
			if (Math.abs(msg.timestamp - cand.timestamp) > 120_000) return false;
			if (typeof nextTurn === "number" && cand.timestamp >= nextTurn) return false;
			if (typeof turnStart === "number" && cand.timestamp < turnStart - 2000) return false;
			if (msg.usage) {
				const stepOk =
					Array.isArray(cand.stepUsages) &&
					cand.stepUsages.length > 0 &&
					isStepUsagesCompatibleWithTarget(cand.stepUsages, msg.usage);
				if (!stepOk && !isUsageMatch(msg.usage, cand.usage)) return false;
			}
			return true;
		});
		if (matched) {
			usedAssistants.add(matched);
			copyMetricFields(msg, matched);
		}
	}
}
/** 从既有消息提取 customType=file 附件卡片并按 user 文本与出现次序回填到新消息列表 */
export function preserveAgyAttachmentCards(messages: AgyUiMessage[], existingMessages: AgyUiMessage[]): void {
	if (!existingMessages.length || !messages.length) return;
	const existingIds = new Set(messages.map((m) => m.id));
	const userText = (m: AgyUiMessage): string => {
		const b = Array.isArray(m.content) ? m.content.find((x) => (x as { type?: string }).type === "text") : undefined;
		const raw = typeof (b as { text?: unknown } | undefined)?.text === "string" ? (b as { text: string }).text : "";
		// 旧版同步正文可能带 [Attachments] 区块，归一后再与新版纯正文比对，避免历史卡片对不上位
		return parseCliPromptAttachments(raw).text.trim();
	};
	const isFileCard = (m: AgyUiMessage) => m.role === "custom" && (m as { customType?: string }).customType === "file";
	// 卡片语义指纹：transcript 重建出的卡片与既有 live 卡片按 mode/path/正文去重，避免相邻重复
	const cardKey = (m: AgyUiMessage): string => {
		const details = (m as { details?: Record<string, unknown> }).details ?? {};
		const mode = typeof details.mode === "string" ? details.mode : "";
		const path = typeof details.path === "string" ? details.path : "";
		const text = Array.isArray(m.content)
			? m.content
					.filter(
						(b): b is { type: "text"; text: string } =>
							(b as { type?: string })?.type === "text" && typeof (b as { text?: unknown }).text === "string",
					)
					.map((b) => b.text)
					.join("\n")
			: "";
		return `${mode}|${path}|${text}`;
	};
	type CardGroup = { userTextKey: string; occIndex: number; cards: AgyUiMessage[]; position: "before" | "after" };
	const groups: CardGroup[] = [];
	const seenUserCounts = new Map<string, number>();
	for (let i = 0; i < existingMessages.length; i++) {
		const m = existingMessages[i];
		if (m.role !== "user") continue;
		const key = userText(m);
		const occ = seenUserCounts.get(key) ?? 0;
		seenUserCounts.set(key, occ + 1);
		const beforeCards: AgyUiMessage[] = [];
		for (let j = i - 1; j >= 0; j--) {
			const prev = existingMessages[j];
			if (!isFileCard(prev)) break;
			if (!existingIds.has(prev.id)) beforeCards.unshift(prev);
		}
		if (beforeCards.length > 0) {
			groups.push({ userTextKey: key, occIndex: occ, cards: beforeCards, position: "before" });
		}
		const afterCards: AgyUiMessage[] = [];
		for (let j = i + 1; j < existingMessages.length; j++) {
			const next = existingMessages[j];
			if (!isFileCard(next)) break;
			if (!existingIds.has(next.id)) afterCards.push(next);
		}
		if (afterCards.length > 0) {
			groups.push({ userTextKey: key, occIndex: occ, cards: afterCards, position: "after" });
		}
	}
	if (groups.length === 0) return;
	const targetCounts = new Map<string, number>();
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (m.role !== "user") continue;
		const key = userText(m);
		const occ = targetCounts.get(key) ?? 0;
		targetCounts.set(key, occ + 1);
		const matched = groups.filter((g) => g.userTextKey === key && g.occIndex === occ);
		for (const g of matched) {
			// 先收集目标 user 消息相邻的已有卡片（transcript 重建产物），同语义键直接替换为既有卡片保留更完整元数据
			const adjacentKeys = new Map<string, number>();
			if (g.position === "before") {
				for (let j = i - 1; j >= 0 && isFileCard(messages[j]!); j--) {
					adjacentKeys.set(cardKey(messages[j]!), j);
				}
			} else {
				for (let j = i + 1; j < messages.length && isFileCard(messages[j]!); j++) {
					adjacentKeys.set(cardKey(messages[j]!), j);
				}
			}
			const toInsert: AgyUiMessage[] = [];
			for (const c of g.cards) {
				const dupIdx = adjacentKeys.get(cardKey(c));
				if (dupIdx !== undefined) {
					messages[dupIdx] = c;
				} else if (g.position === "before") {
					toInsert.unshift(c);
				} else {
					toInsert.push(c);
				}
			}
			if (toInsert.length > 0) {
				messages.splice(g.position === "before" ? i : i + 1, 0, ...toInsert);
				i += toInsert.length;
			}
			for (const c of g.cards) existingIds.add(c.id);
		}
	}
}
/** 单步 token 用量与展示标签（source=bili 表示 bili 内部子请求） */
export interface AgyTurnStepUsage {
	label: string;
	source?: "bili";
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}
const biliEnrichInFlight = new Set<string>();
/* 将 bili 缓存样本按单步用量与时间窗融合到外部 agy 会话 assistant 消息中（多轮代理循环/并发工具标签） */
export function applyBiliSamplesToAgyMessages(messages: AgyUiMessage[], samples: BiliCacheSample[]): boolean {
	if (!Array.isArray(messages) || messages.length === 0 || !Array.isArray(samples) || samples.length === 0)
		return false;
	const usedGroups = new Set<string>();
	let changed = false;
	for (const msg of messages) {
		if (!msg || msg.role !== "assistant" || !msg.usage) continue;
		const existingSteps = Array.isArray(msg.stepUsages) ? msg.stepUsages : [];
		// 已包含 bili 子步则跳过；仅包含前置空响应步时保留前置步并继续匹配尾步的 bili 多轮循环
		if (existingSteps.some((s) => s?.source === "bili")) continue;
		const prefixSteps = existingSteps.length > 1 ? existingSteps.slice(0, -1) : [];
		const inputTokens = msg.usage.inputTokens ?? 0;
		const outputTokens = msg.usage.outputTokens ?? 0;
		const cacheReadTokens = msg.usage.cacheReadTokens ?? 0;
		const cacheWriteTokens = msg.usage.cacheWriteTokens ?? 0;
		const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;
		if (totalInput <= 0) continue;
		const toolNames: string[] = [];
		if (Array.isArray(msg.content)) {
			for (const b of msg.content) {
				if (b && typeof b === "object" && b.type === "toolCall" && typeof b.name === "string") toolNames.push(b.name);
			}
		}
		const baseLabel = formatStepToolLabel(toolNames, "回复");
		const baseStep: AgyTurnStepUsage = {
			label: baseLabel,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
		};
		const tsMs = typeof msg.timestamp === "number" ? msg.timestamp : null;
		const res = mergeBiliInternalSteps([{ step: baseStep, totalInput, tsMs }], samples, null, usedGroups);
		if (res.stepUsages.length > 1 || (res.stepUsages.length === 1 && res.stepUsages[0].label !== baseLabel)) {
			msg.stepUsages = prefixSteps.length > 0 ? [...prefixSteps, ...res.stepUsages] : res.stepUsages;
			changed = true;
		}
	}
	return changed;
}
/* 从 agy 消息列表提取最近若干条带用量的 assistant 消息，作为 bili 会话反查探针 */
function buildAgyBiliProbeFromMessages(messages: AgyUiMessage[] | undefined): BiliSampleProbe | undefined {
	if (!Array.isArray(messages)) return undefined;
	const steps: BiliSampleProbeStep[] = [];
	let latestTs: number | null = null;
	for (let i = messages.length - 1; i >= 0 && steps.length < 8; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "assistant" || !msg.usage) continue;
		const inputTokens = msg.usage.inputTokens ?? 0;
		const cacheReadTokens = msg.usage.cacheReadTokens ?? 0;
		const cacheWriteTokens = msg.usage.cacheWriteTokens ?? 0;
		const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens;
		if (totalInput <= 0) continue;
		const tsMs = typeof msg.timestamp === "number" ? msg.timestamp : null;
		if (latestTs === null && tsMs !== null) latestTs = tsMs;
		steps.push({ totalInput, cacheReadTokens, tsMs });
	}
	if (steps.length === 0) return undefined;
	return { steps, sinceMs: latestTs };
}
/* 后台异步拉取外部 agy 会话的 bili 缓存样本并在有新增融合结果时回写会话与累计统计（失败静默降级） */
export function scheduleAgyBiliEnrich(cwd: string, targetId: string, convId: string, store: AgySessionSyncStore): void {
	const key = `${cwd}:${targetId}`;
	if (biliEnrichInFlight.has(key)) return;
	biliEnrichInFlight.add(key);
	void (async () => {
		const load = () =>
			typeof store.loadConversationAsync === "function"
				? store.loadConversationAsync(cwd, targetId)
				: Promise.resolve(store.loadConversation(cwd, targetId));
		const current = await load();
		await prefetchBiliCacheSamples(convId, false, buildAgyBiliProbeFromMessages(current?.messages));
		const samples = getCachedBiliSamples(convId);
		if (!samples || samples.length === 0) return;
		const latest = await load();
		// 若文件已不存在（例如 enrich 等待期间被用户删除），不再回退 current 写回，防止已删会话复活
		if (!latest || !Array.isArray(latest.messages) || latest.messages.length === 0) return;
		if (!applyBiliSamplesToAgyMessages(latest.messages, samples)) return;
		const { lastModel, stats } = buildAgyStatsFromMessages(latest.messages, latest.stats);
		store.saveConversation(cwd, {
			...latest,
			...(lastModel ? { lastModel } : {}),
			stats,
		} as unknown as UniversalConversation);
	})()
		.catch((error) => {
			console.error("[universal] agy bili 样本补全失败：", cwd, targetId, error);
			agySyncLog.warn("agy_sync.bili_enrich.failed", {
				cwd,
				convId: targetId,
				error: error instanceof Error ? error.message : String(error),
			});
		})
		.finally(() => biliEnrichInFlight.delete(key));
}
interface AgyTurnLiveCollected {
	latest: AgyMessageUsage;
	turnOutputTokens: number;
	turnUsage: AgyMessageUsage;
	stepItems: Array<{ step: AgyTurnStepUsage; totalInput: number; tsMs: number | null }>;
	turnStartMs: number | null;
	lastStepIndex: number;
}
/* 扫描 transcript 提取本轮最新用量、累计用量、逐 step 明细与本轮起始时间 */
function collectAgyTurnLiveUsage(
	convId: string,
	opts?: { preSteer?: boolean; maxStepIndex?: number },
): AgyTurnLiveCollected | null {
	const steps = readAgyTranscriptSteps(convId);
	let latest: AgyMessageUsage | null = null;
	let turnOutputTokens = 0;
	const turnUsage: AgyMessageUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
	const stepItemsRev: Array<{ step: AgyTurnStepUsage; totalInput: number; tsMs: number | null }> = [];
	let skippedTrailingSteerInput = false;
	let turnStartMs: number | null = null;
	let lastStepIndex = -1;
	const hasMaxStepBound = typeof opts?.maxStepIndex === "number" && opts.maxStepIndex >= 0;
	for (let i = steps.length - 1; i >= 0; i--) {
		const st = steps[i];
		const stepIdx = typeof st?.step_index === "number" ? st.step_index : i;
		if (hasMaxStepBound && stepIdx > opts!.maxStepIndex!) continue;
		if (st?.type === "USER_INPUT") {
			if (opts?.preSteer && !skippedTrailingSteerInput && stepItemsRev.length === 0) {
				skippedTrailingSteerInput = true;
				continue;
			}
			const parsed = typeof st.created_at === "string" ? Date.parse(st.created_at) : NaN;
			if (Number.isFinite(parsed)) turnStartMs = parsed;
			break;
		}
		if (st?.type !== "PLANNER_RESPONSE") continue;
		const usage = extractAgyStepUsage(st);
		if (!usage) continue;
		turnOutputTokens += usage.outputTokens ?? 0;
		turnUsage.inputTokens = (turnUsage.inputTokens ?? 0) + (usage.inputTokens ?? 0);
		turnUsage.outputTokens = (turnUsage.outputTokens ?? 0) + (usage.outputTokens ?? 0);
		turnUsage.cacheReadTokens = (turnUsage.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0);
		turnUsage.cacheWriteTokens = (turnUsage.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
		const toolNames = Array.isArray(st.tool_calls)
			? st.tool_calls.map((tc) => (tc?.name ? String(tc.name) : "")).filter(Boolean)
			: [];
		const hasVisibleContent =
			toolNames.length > 0 ||
			(typeof st.content === "string" && st.content.trim().length > 0) ||
			(typeof st.thinking === "string" && st.thinking.trim().length > 0);
		const label = hasVisibleContent ? formatStepToolLabel(toolNames, "回复") : "空响应/重试";
		const totalIn = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
		if (totalIn > 0) {
			const parsedTs = typeof st.created_at === "string" ? Date.parse(st.created_at) : NaN;
			stepItemsRev.push({
				step: {
					label,
					inputTokens: usage.inputTokens ?? 0,
					outputTokens: usage.outputTokens ?? 0,
					cacheReadTokens: usage.cacheReadTokens ?? 0,
					cacheWriteTokens: usage.cacheWriteTokens ?? 0,
				},
				totalInput: totalIn,
				tsMs: Number.isFinite(parsedTs) ? parsedTs : null,
			});
			if (!latest) {
				latest = usage;
				lastStepIndex = stepIdx;
			}
		}
	}
	if (!latest) return null;
	return { latest, turnOutputTokens, turnUsage, stepItems: stepItemsRev.reverse(), turnStartMs, lastStepIndex };
}
/* 用本轮 transcript 的 token 签名构造 bili 会话反查探针 */
function buildAgyProbe(collected: AgyTurnLiveCollected): BiliSampleProbe {
	const steps = collected.stepItems.map((x) => ({
		totalInput: x.totalInput,
		cacheReadTokens: x.step.cacheReadTokens,
		tsMs: x.tsMs,
	}));
	return { steps, sinceMs: collected.turnStartMs };
}
/* 基于本轮 transcript 构造反查探针并预取 bili 样本（供收尾补刷 await 后再读缓存融合） */
export async function prefetchAgyBiliSamples(
	convId: string,
	force = false,
	opts?: { preSteer?: boolean; maxStepIndex?: number },
): Promise<void> {
	const collected = collectAgyTurnLiveUsage(convId, opts);
	if (!collected) return;
	await prefetchBiliCacheSamples(convId, force, buildAgyProbe(collected));
}
/* 从当前回合 transcript 提取最近一次带 token 用量的 PLANNER_RESPONSE 与本轮累计用量及逐 step 明细 */
export function findAgyTurnLiveUsage(
	convId: string,
	opts?: { preSteer?: boolean; maxStepIndex?: number },
): {
	latest: AgyMessageUsage;
	turnOutputTokens: number;
	turnUsage: AgyMessageUsage;
	stepUsages: AgyTurnStepUsage[];
	lastStepIndex: number;
} | null {
	const collected = collectAgyTurnLiveUsage(convId, opts);
	if (!collected) return null;
	const { latest, turnOutputTokens, turnUsage, stepItems, turnStartMs, lastStepIndex } = collected;
	// 异步触发 bili 样本缓存刷新，并用当前缓存同步融合代理内部被折叠的子请求
	void prefetchBiliCacheSamples(convId, false, buildAgyProbe(collected));
	const merged = mergeBiliInternalSteps(stepItems, getCachedBiliSamples(convId), turnStartMs);
	if (merged.extraInput > 0 || merged.extraCacheRead > 0 || merged.extraOutput > 0) {
		turnUsage.inputTokens = (turnUsage.inputTokens ?? 0) + merged.extraInput;
		turnUsage.cacheReadTokens = (turnUsage.cacheReadTokens ?? 0) + merged.extraCacheRead;
		turnUsage.outputTokens = (turnUsage.outputTokens ?? 0) + merged.extraOutput;
	}
	return { latest, turnOutputTokens, turnUsage, stepUsages: merged.stepUsages, lastStepIndex };
}
/* 从 bili cache-samples 重建 codebuddy-acp 本轮的逐步用量（按 captureId 分组，tail 归属本轮） */
export function findCodebuddyTurnUsage(
	convId: string,
	turnStartMs: number,
	endMs?: number,
): {
	latest: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
	turnOutputTokens: number;
	turnUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
	stepUsages: AgyTurnStepUsage[];
} | null {
	const samples = getCachedBiliSamples(convId);
	const TURN_START_TOLERANCE_MS = 2_000;
	const byCapture = new Map<string, BiliCacheSample[]>();
	const rawGroups: BiliCacheSample[][] = [];
	for (const s of samples) {
		if (!s.captureId) {
			rawGroups.push([s]);
			continue;
		}
		let list = byCapture.get(s.captureId);
		if (!list) {
			list = [];
			byCapture.set(s.captureId, list);
		}
		list.push(s);
	}
	for (const list of byCapture.values()) {
		list.sort((a, b) => (a.captureRound ?? 0) - (b.captureRound ?? 0) || a.seq - b.seq);
		rawGroups.push(list);
	}
	// 只保留 tail 落在本轮的组；endMs 存在时用于裁剪后续轮次（历史轮回写场景）
	const groups = rawGroups.filter((g) => {
		const tailAt = g[g.length - 1].at;
		return tailAt >= turnStartMs - TURN_START_TOLERANCE_MS && (endMs === undefined || tailAt < endMs);
	});
	groups.sort((a, b) => a[a.length - 1].at - b[b.length - 1].at);
	const stepUsages: AgyTurnStepUsage[] = [];
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let latest = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
	let mainIdx = 0;
	for (const group of groups) {
		mainIdx += 1;
		for (let i = 0; i < group.length; i++) {
			const s = group[i];
			const isTail = i === group.length - 1;
			// prompt_tokens 已含 cached_tokens，扣减后为未缓存输入（与 cb 驱动口径一致）
			const input = Math.max(0, s.input - s.cached);
			const fallbackLabel = isTail ? `请求 #${mainIdx}` : `bili 内部 #${s.captureRound ?? i + 1}`;
			const acpTools = Array.isArray(s.acpTools) ? s.acpTools.filter(Boolean) : [];
			const realTools = Array.isArray(s.realTools) ? s.realTools.filter(Boolean) : [];
			const label = formatStepToolLabel([...acpTools, ...realTools], fallbackLabel);
			const step: AgyTurnStepUsage = {
				label,
				inputTokens: input,
				outputTokens: s.output,
				cacheReadTokens: s.cached,
				cacheWriteTokens: 0,
			};
			if (!isTail) step.source = "bili";
			stepUsages.push(step);
			inputTokens += input;
			outputTokens += s.output;
			cacheReadTokens += s.cached;
			if (isTail) {
				latest = { inputTokens: input, outputTokens: s.output, cacheReadTokens: s.cached, cacheWriteTokens: 0 };
			}
		}
	}
	if (stepUsages.length === 0) return null;
	return {
		latest,
		turnOutputTokens: outputTokens,
		turnUsage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 },
		stepUsages,
	};
}
