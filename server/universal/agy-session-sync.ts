import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { normalizePathKey } from "../client-state.js";
import { createLogger } from "../logger.js";
import { getAgyCliDataDirs, resolveAgyTranscriptPath } from "../domains/agy-magpie-route.js";
import type { UiContentBlock, UiMessage, UiThinkingBlock } from "../protocol.js";
import { buildHookUiMessages, extractHookSystemMessage } from "../domains/hook-observer.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { cleanAgyToolOutput } from "./drivers/agy.js";

import {
	formatStepToolLabel,
	getBiliAdminBaseUrl,
	getCachedBiliSamples,
	hasCachedBiliSamples,
	mergeBiliInternalSteps,
	prefetchBiliCacheSamples,
	type BiliCacheSample,
	type BiliSampleProbe,
	type BiliSampleProbeStep,
} from "../domains/bili-samples.js";
export {
	getBiliAdminBaseUrl,
	getCachedBiliSamples,
	mergeBiliInternalSteps,
	prefetchBiliCacheSamples,
	type BiliCacheSample,
};

const SYNC_TTL_MS = 5000;

const agySyncLog = createLogger("agy-session-sync");
const SYNC_SCHEMA_VERSION = 12;
const lastSyncAt = new Map<string, number>();

export interface AgyMessageUsage {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	costUSD?: number;
}

export interface AgyUiMessage extends UiMessage {
	usage?: AgyMessageUsage;
	summary?: string;
	firstTokenAt?: number;
	ttftMs?: number;
	genDurationMs?: number;
	tokensPerSec?: number;
}

export interface AgyConversationStats {
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage: {
		tokens: number | null;
		contextWindow: number | null;
		percent: number | null;
	};
}

export interface AgySyncedConversation extends Omit<UniversalConversation, "messages" | "stats"> {
	messages: AgyUiMessage[];
	syncVersion?: number;
	lastModel?: string;
	stats?: UniversalConversationStats | AgyConversationStats;
}

export interface AgySessionSyncStore {
	getDeletedAgyIds?: (cwd: string) => Set<string>;
	/** 返回全局所有工作区下非 agy-*（如 uconv-*）会话已绑定的 driverSessionId，防止跨工作区重复生成 agy-* 镜像 */
	getGlobalDriverSessionIds?: () => Set<string>;
	loadConversation(cwd: string, convId: string): AgySyncedConversation | null;
	/** 可选异步版会话读取：存在时在 scheduleAgyBiliEnrich 中优先使用，缺失时降级回同步方法兼容旧 mock */
	loadConversationAsync?: (cwd: string, convId: string) => Promise<AgySyncedConversation | null>;
	saveConversation(cwd: string, conv: UniversalConversation): void;
}

interface AgyTranscriptToolCall {
	name?: unknown;
	args?: unknown;
}

interface AgyTranscriptStep {
	step_index?: number;
	type?: string;
	status?: string;
	content?: unknown;
	thinking?: unknown;
	model?: unknown;
	created_at?: string;
	tool_calls?: AgyTranscriptToolCall[];
	truncated_fields?: unknown[];
	input_tokens?: number;
	output_tokens?: number;
	cache_read_tokens?: number;
	cache_write_tokens?: number;
}

/**
 * 从 agy transcript 的 PLANNER_RESPONSE step.status 推导 stopReason：
 * - agy 在流式输出中途被重启或取消打断时，会把半截输出落盘为 status="CANCELED"；
 * - 显式映射为 stopReason，避免重启续跑检查将其误判为已正常完成的最终回复。
 */
function extractAgyStepStopReason(step: Pick<AgyTranscriptStep, "status">): string | undefined {
	const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
	if (status === "CANCELED" || status === "CANCELLED" || status === "ABORTED") return "cancelled";
	if (status === "ERROR" || status === "FAILED") return "error";
	return undefined;
}

interface ConversationSummaryRow {
	conversation_id?: string;
	title?: string;
	preview?: string;
	last_modified_time?: string;
	workspace_uris?: string;
	parent_conversation_id?: string | null;
	nesting_depth?: number | null;
	agent_name?: string | null;
}

/** hook 注入提取已下沉到共享域（`server/domains/hook-observer.ts`），此处保留 re-export 供既有调用方继续使用 */
export { extractHookSystemMessage };

/**
 * 从子代理首条 SYSTEM_MESSAGE 中提取下发给子代理的任务提示词
 */
function extractSystemPrompt(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const contentMatch = trimmed.match(/\[Message\][^\n]*?\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/);
	if (contentMatch && contentMatch[1]) {
		return contentMatch[1].trim();
	}
	return trimmed
		.replace(/^[\s\S]*?<SYSTEM_MESSAGE>\s*/i, "")
		.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "")
		.trim();
}

/**
 * 从 agy transcript 的 PLANNER_RESPONSE step 提取 token 用量
 */
function extractAgyStepUsage(step: AgyTranscriptStep | null | undefined): AgyMessageUsage | null {
	if (!step || typeof step !== "object") return null;
	const hasAny =
		typeof step.input_tokens === "number" ||
		typeof step.output_tokens === "number" ||
		typeof step.cache_read_tokens === "number" ||
		typeof step.cache_write_tokens === "number";
	if (!hasAny) return null;
	return {
		inputTokens: typeof step.input_tokens === "number" ? step.input_tokens : 0,
		outputTokens: typeof step.output_tokens === "number" ? step.output_tokens : 0,
		cacheReadTokens: typeof step.cache_read_tokens === "number" ? step.cache_read_tokens : 0,
		cacheWriteTokens: typeof step.cache_write_tokens === "number" ? step.cache_write_tokens : 0,
	};
}

/**
 * 从解析后的消息列表汇总会话 stats（tokens / lastModel / contextUsage）
 */
export function buildAgyStatsFromMessages(
	messages: AgyUiMessage[],
	existingStats?: UniversalConversationStats | AgyConversationStats,
): { lastModel: string | undefined; stats: AgyConversationStats } {
	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let lastModel: string | undefined;
	let lastCtxTokens: number | null = null;
	// 记录同一用户轮次内已由前序流式消息 stepUsages（原生步）展开的 token 四元组计数，
	// 避免历史重复落盘的 agy-wakeup-a-* 消息在全量重算 stats.tokens 时被重复累加。
	const expandedNativeStepCounts = new Map<string, number>();
	const makeTokSig = (inp: number, cr: number, cw: number, out: number) => `${inp}|${cr}|${cw}|${out}`;
	for (const msg of messages) {
		if (!msg) continue;
		if (msg.role === "user") {
			expandedNativeStepCounts.clear();
			continue;
		}
		if (msg.role !== "assistant") continue;
		if (typeof msg.model === "string" && msg.model.trim()) {
			lastModel = msg.model.trim();
		}
		// 存在 stepUsages 时（含空响应重试步或 bili 内部子步），直接按分步明细汇总，避免重复计数或漏计前置/内部调用
		if (Array.isArray(msg.stepUsages) && msg.stepUsages.length > 0) {
			for (const s of msg.stepUsages) {
				if (!s) continue;
				const inp = s.inputTokens ?? 0;
				const out = s.outputTokens ?? 0;
				const cr = s.cacheReadTokens ?? 0;
				const cw = s.cacheWriteTokens ?? 0;
				if (s.source !== "bili") {
					const sig = makeTokSig(inp, cr, cw, out);
					expandedNativeStepCounts.set(sig, (expandedNativeStepCounts.get(sig) ?? 0) + 1);
				}
				tokens.input += inp;
				tokens.output += out;
				tokens.cacheRead += cr;
				tokens.cacheWrite += cw;
				const stepCtx = inp + cr + cw + out;
				if (stepCtx > 0) lastCtxTokens = stepCtx;
			}
		} else if (msg.usage) {
			const inp = msg.usage.inputTokens ?? 0;
			const out = msg.usage.outputTokens ?? 0;
			const cr = msg.usage.cacheReadTokens ?? 0;
			const cw = msg.usage.cacheWriteTokens ?? 0;
			if (msg.id.startsWith("agy-wakeup-a-") && expandedNativeStepCounts.size > 0) {
				const sig = makeTokSig(inp, cr, cw, out);
				const remain = expandedNativeStepCounts.get(sig) ?? 0;
				if (remain > 0) {
					expandedNativeStepCounts.set(sig, remain - 1);
					continue;
				}
			}
			tokens.input += inp;
			tokens.output += out;
			tokens.cacheRead += cr;
			tokens.cacheWrite += cw;
			const turnCtx = inp + cr + cw + out;
			if (turnCtx > 0) lastCtxTokens = turnCtx;
		}
	}
	tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
	const prevWin = existingStats?.contextUsage?.contextWindow ?? null;
	const prevPct =
		lastCtxTokens !== null && prevWin && prevWin > 0
			? Math.min(100, Math.round((lastCtxTokens / prevWin) * 100))
			: (existingStats?.contextUsage?.percent ?? null);
	return {
		lastModel,
		stats: {
			tokens,
			cost: typeof existingStats?.cost === "number" ? existingStats.cost : 0,
			contextUsage: {
				tokens: lastCtxTokens ?? existingStats?.contextUsage?.tokens ?? null,
				contextWindow: prevWin,
				percent: prevPct,
			},
		},
	};
}

export function isQuickAskWorkspace(workspace: string): boolean {
	return /(?:^|[\\/])pi-quick-ask(?:[\\/]|$)/i.test(workspace);
}

function parseWorkspacePath(workspaceUrisRaw: string | undefined): string[] {
	try {
		const arr: unknown = JSON.parse(workspaceUrisRaw || "[]");
		if (!Array.isArray(arr)) return [];
		return arr
			.filter((u): u is string => typeof u === "string")
			.map((u) => {
				if (u.startsWith("file://")) {
					try {
						return fileURLToPath(u);
					} catch (error) {
						agySyncLog.debug("agy_sync.workspace_uri_decode_fallback", {
							uri: u.slice(0, 200),
							error: error instanceof Error ? error.message : String(error),
						});
						return decodeURIComponent(u.slice("file://".length));
					}
				}
				return u;
			});
	} catch (error) {
		agySyncLog.debug("agy_sync.workspace_uri_parse_failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

function extractUserPrompt(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
	return (m ? m[1] : raw).trim();
}

function normalizeToolArgs(rawArgs: unknown): Record<string, unknown> {
	if (!rawArgs || typeof rawArgs !== "object") return {};
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
		if (typeof v === "string") {
			try {
				out[k] = JSON.parse(v);
				continue;
			} catch {}
		}
		out[k] = v;
	}
	return out;
}

const AGY_WORKING_IDLE_WINDOW_MS = 5 * 60 * 1000;
const AGY_WORKING_ACTIVE_WINDOW_MS = 10 * 60 * 1000;

/**
 * 根据 transcript.jsonl 的步骤尾部与未闭环工具调用，判断外部原生 agy 会话当前是否仍在执行中。
 * 带时间新鲜度护栏，防止外部进程异常退出后永久停留在“工作中”。
 */
export function isAgyTranscriptWorking(
	steps: ReadonlyArray<AgyTranscriptStep>,
	pendingToolCallCount: number,
	nowMs = Date.now(),
): boolean {
	if (!Array.isArray(steps) || steps.length === 0) return false;
	const lastStep = steps[steps.length - 1];
	const lastTs = lastStep?.created_at ? Date.parse(lastStep.created_at) : NaN;
	if (!Number.isFinite(lastTs)) return false;
	const ageMs = Math.max(0, nowMs - lastTs);

	const rawStatus = typeof lastStep.status === "string" ? lastStep.status.trim().toUpperCase() : "";
	if (
		rawStatus === "CANCELED" ||
		rawStatus === "CANCELLED" ||
		rawStatus === "ABORTED" ||
		rawStatus === "ERROR" ||
		rawStatus === "FAILED"
	) {
		return false;
	}
	if (rawStatus === "RUNNING" || rawStatus === "PENDING" || rawStatus === "IN_PROGRESS") {
		return ageMs <= AGY_WORKING_ACTIVE_WINDOW_MS;
	}
	if (pendingToolCallCount > 0) {
		return ageMs <= AGY_WORKING_ACTIVE_WINDOW_MS;
	}
	if (ageMs > AGY_WORKING_IDLE_WINDOW_MS) return false;

	// SYSTEM_MESSAGE（如 PreInvocation hook）与 CHECKPOINT（压缩检查点）都是回合中间步骤：
	// 原生 agy 在 hook 注入后到模型响应落盘前，最后一步往往正是 SYSTEM_MESSAGE，仍应视为工作中。
	if (
		lastStep.type === "USER_INPUT" ||
		lastStep.type === "GENERIC" ||
		lastStep.type === "SYSTEM_MESSAGE" ||
		lastStep.type === "CHECKPOINT"
	) {
		return true;
	}
	if (lastStep.type === "PLANNER_RESPONSE") {
		if (typeof lastStep.content === "string" && lastStep.content.trim().length > 0) {
			return false;
		}
		if (rawStatus === "DONE") return false;
		return true;
	}
	return false;
}

/**
 * 统计 transcript 中尚未闭环的工具调用数（与 parseTranscriptWithWatermark 的 pendingToolCallIds 规则一致）。
 */
function countPendingAgyToolCalls(steps: ReadonlyArray<AgyTranscriptStep>): number {
	let pending = 0;
	for (const step of steps) {
		if (step.type === "USER_INPUT") {
			pending = 0;
		} else if (step.type === "CHECKPOINT" && typeof step.content === "string" && step.content.trim()) {
			pending = 0;
		} else if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
			for (const tc of step.tool_calls) {
				if (tc && tc.name) pending += 1;
			}
		} else if (step.type === "GENERIC" && pending > 0) {
			pending -= 1;
		}
	}
	return pending;
}

/**
 * 轻量判定指定原生 agy 会话当前是否仍在工作中：复用 transcript 步骤缓存，不重建消息列表。
 * 供会话打开/轮询在文件指纹未变时仍能刷新 externalWorking 展示态。
 */
export function isAgyConversationWorking(convId: string, nowMs = Date.now()): boolean {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return false;
	return isAgyTranscriptWorking(steps, countPendingAgyToolCalls(steps), nowMs);
}

function parseTranscriptWithWatermark(convId: string): {
	messages: AgyUiMessage[];
	maxStepIndex: number;
	isWorking: boolean;
} {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return { messages: [], maxStepIndex: -1, isWorking: false };
	const messages: AgyUiMessage[] = [];
	const pendingToolCallIds: string[] = [];
	// 暂存本轮内空输出报错但已产生 token 消耗的 PLANNER_RESPONSE，挂载到后续助手消息的 stepUsages 中避免用量蒸发
	const pendingEmptyUsageSteps: AgyTurnStepUsage[] = [];
	let maxStepIndex = -1;
	for (const step of steps) {
		const ts = step.created_at ? Date.parse(step.created_at) || Date.now() : Date.now();
		const stepIdx = step.step_index ?? messages.length;
		if (typeof step.step_index === "number" && step.step_index > maxStepIndex) {
			maxStepIndex = step.step_index;
		}
		if (step.type === "USER_INPUT") {
			pendingToolCallIds.length = 0;
			pendingEmptyUsageSteps.length = 0;
			const text = extractUserPrompt(step.content);
			if (!text) continue;
			messages.push({
				id: `agy-u-${stepIdx}`,
				role: "user",
				content: [{ type: "text", text }],
				timestamp: ts,
			});
		} else if (step.type === "SYSTEM_MESSAGE" && messages.length === 0) {
			// 子代理会话通常以 SYSTEM_MESSAGE 接收父会话下发的任务，提取首条作为用户提示词便于只读回看
			const text = extractSystemPrompt(step.content);
			if (!text) continue;
			messages.push({
				id: `agy-sys-${stepIdx}`,
				role: "user",
				content: [{ type: "text", text }],
				timestamp: ts,
			});
		} else if (step.type === "SYSTEM_MESSAGE") {
			const hook = extractHookSystemMessage(step.content);
			if (hook) {
				messages.push(...buildHookUiMessages("agy", stepIdx, hook, ts));
			}
		} else if (step.type === "PLANNER_RESPONSE") {
			const blocks: UiContentBlock[] = [];
			if (typeof step.thinking === "string" && step.thinking.trim()) {
				blocks.push({ type: "thinking", thinking: step.thinking.trim(), timestamp: ts });
			}
			if (typeof step.content === "string" && step.content.trim()) {
				blocks.push({ type: "text", text: step.content });
			}
			if (Array.isArray(step.tool_calls)) {
				for (let i = 0; i < step.tool_calls.length; i++) {
					const tc = step.tool_calls[i];
					if (tc && tc.name) {
						const callId = `agy-tc-${stepIdx}-${i}`;
						const normalizedArgs = normalizeToolArgs(tc.args);
						pendingToolCallIds.push(callId);
						blocks.push({
							type: "toolCall",
							id: callId,
							name: String(tc.name),
							arguments: normalizedArgs,
							argumentsText: JSON.stringify(normalizedArgs, null, 2),
						});
					}
				}
			}
			const stepUsage = extractAgyStepUsage(step);
			if (blocks.length > 0) {
				const stepModel = typeof step.model === "string" && step.model.trim() ? step.model.trim() : undefined;
				const stepStopReason = extractAgyStepStopReason(step);
				let stepUsages: AgyTurnStepUsage[] | undefined;
				if (pendingEmptyUsageSteps.length > 0) {
					const toolNames = Array.isArray(step.tool_calls)
						? step.tool_calls.map((tc) => (tc?.name ? String(tc.name) : "")).filter(Boolean)
						: [];
					const currentLabel = formatStepToolLabel(toolNames, "回复");
					const currentStep: AgyTurnStepUsage | null = stepUsage
						? {
								label: currentLabel,
								inputTokens: stepUsage.inputTokens ?? 0,
								outputTokens: stepUsage.outputTokens ?? 0,
								cacheReadTokens: stepUsage.cacheReadTokens ?? 0,
								cacheWriteTokens: stepUsage.cacheWriteTokens ?? 0,
							}
						: null;
					stepUsages = currentStep ? [...pendingEmptyUsageSteps, currentStep] : [...pendingEmptyUsageSteps];
					pendingEmptyUsageSteps.length = 0;
				}
				messages.push({
					id: `agy-a-${stepIdx}`,
					role: "assistant",
					content: blocks,
					timestamp: ts,
					...(stepModel ? { model: stepModel } : {}),
					...(stepStopReason ? { stopReason: stepStopReason } : {}),
					...(stepUsage ? { usage: stepUsage } : {}),
					...(stepUsages && stepUsages.length > 0 ? { stepUsages } : {}),
				});
			} else if (stepUsage) {
				const totalTok =
					(stepUsage.inputTokens ?? 0) +
					(stepUsage.cacheReadTokens ?? 0) +
					(stepUsage.cacheWriteTokens ?? 0) +
					(stepUsage.outputTokens ?? 0);
				if (totalTok > 0) {
					pendingEmptyUsageSteps.push({
						label: "空响应/重试",
						inputTokens: stepUsage.inputTokens ?? 0,
						outputTokens: stepUsage.outputTokens ?? 0,
						cacheReadTokens: stepUsage.cacheReadTokens ?? 0,
						cacheWriteTokens: stepUsage.cacheWriteTokens ?? 0,
					});
				}
			}
		} else if (step.type === "GENERIC" && pendingToolCallIds.length > 0) {
			const callId = pendingToolCallIds.shift();
			const rawText = typeof step.content === "string" ? step.content : JSON.stringify(step.content ?? "");
			const text = cleanAgyToolOutput(rawText);
			messages.push({
				id: `agy-tr-${stepIdx}`,
				role: "toolResult",
				toolCallId: callId,
				content: [{ type: "text", text }],
				isError: false,
				timestamp: ts,
			});
		} else if (step.type === "CHECKPOINT" && typeof step.content === "string" && step.content.trim()) {
			pendingToolCallIds.length = 0;
			const text = step.content.trim();
			messages.push({
				id: `agy-cmp-${stepIdx}`,
				role: "compactionSummary",
				content: [{ type: "text", text }],
				summary: text,
				timestamp: ts,
			});
		}
	}
	const bgResults = collectBackgroundResultsFromSteps(steps);
	if (bgResults.size > 0) {
		applyAgyBackgroundTaskResults(messages, bgResults);
	}
	const isWorking = isAgyTranscriptWorking(steps, pendingToolCallIds.length);
	return { messages, maxStepIndex, isWorking };
}

/**
 * 为历史合并消息中缺失时间的思考块，按 transcript.jsonl 的 PLANNER_RESPONSE 步骤 created_at 精确回填开始时间。
 * 仅在文本精确匹配（或 trim 后匹配）时回填，不伪造结束时间与耗时。
 */
export function backfillAgyThinkingTimestamps(messages: UiMessage[] | undefined, convId: string | undefined): boolean {
	if (!Array.isArray(messages) || messages.length === 0 || !convId) return false;
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return false;
	// 同一文本可能在多步重复出现，按出现顺序排队消费时间戳
	const tsQueues = new Map<string, number[]>();
	const pushTs = (key: string, ts: number) => {
		if (!key) return;
		const list = tsQueues.get(key);
		if (list) list.push(ts);
		else tsQueues.set(key, [ts]);
	};
	for (const step of steps) {
		if (step.type !== "PLANNER_RESPONSE" || typeof step.thinking !== "string") continue;
		const raw = step.thinking;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const ts = step.created_at ? Date.parse(step.created_at) : NaN;
		if (!Number.isFinite(ts) || ts <= 0) continue;
		pushTs(raw, ts);
		if (trimmed !== raw) pushTs(trimmed, ts);
	}
	if (tsQueues.size === 0) return false;
	const cursors = new Map<string, number>();
	const takeTs = (text: string): number | undefined => {
		const list = tsQueues.get(text);
		if (!list) return undefined;
		const idx = cursors.get(text) ?? 0;
		if (idx >= list.length) return undefined;
		cursors.set(text, idx + 1);
		return list[idx];
	};
	let changed = false;
	for (const msg of messages) {
		if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (!block || block.type !== "thinking") continue;
			const tb = block as UiThinkingBlock;
			if (typeof tb.thinking !== "string") continue;
			// 已有时间的块也消费对应队列位置，保证同文本重复出现时后续块仍按顺序对齐
			const matched = takeTs(tb.thinking) ?? takeTs(tb.thinking.trim());
			if (typeof matched === "number" && typeof tb.timestamp !== "number") {
				tb.timestamp = matched;
				changed = true;
			}
		}
	}
	return changed;
}

/**
 * 基于 transcript.jsonl 权威全量重建单个原生 agy 会话的消息与统计，保留已有计时指标与 bili 样本融合结果
 */
export function rebuildAgyConversationFromTranscript(
	convId: string,
	existing?: AgySyncedConversation | null,
): {
	messages: AgyUiMessage[];
	maxStepIndex: number;
	lastModel?: string;
	stats: AgyConversationStats;
	isWorking: boolean;
} | null {
	if (!convId) return null;
	const { messages, maxStepIndex, isWorking } = parseTranscriptWithWatermark(convId);
	if (messages.length === 0 && maxStepIndex < 0) return null;
	if (existing?.messages?.length) {
		preserveAgyMessageMetrics(messages, existing.messages);
		preserveAgyAttachmentCards(messages, existing.messages);
	}
	const cachedBiliSamples = getCachedBiliSamples(convId);
	if (cachedBiliSamples && cachedBiliSamples.length > 0) {
		applyBiliSamplesToAgyMessages(messages, cachedBiliSamples);
	}
	const { lastModel, stats } = buildAgyStatsFromMessages(messages, existing?.stats);
	return { messages, maxStepIndex, lastModel, stats, isWorking };
}

/**
 * 返回指定 Antigravity 会话对应的 transcript.jsonl 文件路径
 */
export function getAgyTranscriptPath(convId: string): string {
	return resolveAgyTranscriptPath(convId, "transcript.jsonl");
}

export interface AgyTranscriptFingerprintInfo {
	fingerprint: string;
	logPath: string;
	mtimeMs: number;
	size: number;
}

/**
 * 计算 agy 会话 transcript.jsonl 与 transcript_full.jsonl 的联合文件指纹（mtimeMs + size）。
 * 任一文件有字节改动或增删时指纹即变化，用于切会话与轮询时快速跳过无变化的全量重解析。
 */
export function getAgyTranscriptFingerprint(convId: string): AgyTranscriptFingerprintInfo | null {
	const logPath = getAgyTranscriptPath(convId);
	if (!logPath || !existsSync(logPath)) return null;
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(logPath);
	} catch {
		return null;
	}
	let fullMtimeMs = 0;
	let fullSize = 0;
	const fullPath = join(dirname(logPath), "transcript_full.jsonl");
	try {
		if (existsSync(fullPath)) {
			const fullSt = statSync(fullPath);
			fullMtimeMs = fullSt.mtimeMs;
			fullSize = fullSt.size;
		}
	} catch (error) {
		agySyncLog.debug("agy_sync.transcript_full_stat_failed", {
			file: fullPath,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return {
		fingerprint: `${st.mtimeMs}:${st.size}|${fullMtimeMs}:${fullSize}`,
		logPath,
		mtimeMs: Math.max(st.mtimeMs, fullMtimeMs),
		size: st.size + fullSize,
	};
}

const TRANSCRIPT_STEPS_CACHE_MAX = 12;

interface TranscriptStepsCacheEntry {
	fingerprint: string;
	logOffset: number;
	logIno: number;
	logMtimeMs: number;
	logHeadSig: string;
	logTailSig: string;
	logCarry: string;
	logCarryBuf: Buffer;
	fullOffset: number;
	fullIno: number;
	fullMtimeMs: number;
	fullHeadSig: string;
	fullTailSig: string;
	fullCarry: string;
	fullCarryBuf: Buffer;
	lastNumericStep: number;
	pendingTruncated: Set<number>;
	seenStepMap: Map<number | string, AgyTranscriptStep>;
	steps: AgyTranscriptStep[];
}

const transcriptStepsCache = new Map<string, TranscriptStepsCacheEntry>();

const INCREMENTAL_SIG_BYTES = 128;

function readSliceHex(fd: number, offset: number, length: number): string {
	if (length <= 0) return "";
	const buf = Buffer.allocUnsafe(length);
	const n = readSync(fd, buf, 0, length, offset);
	return n > 0 ? buf.subarray(0, n).toString("hex") : "";
}

/**
 * 增量读取 JSONL 文件新增字节（E-05）：
 * - 若文件发生轮转（ino 变化）、截断（size < prevOffset）、等长改写（size === prevOffset 且 mtimeMs 变化）
 *   或原地覆写中间内容（头/旧尾签名不匹配），自动回退从偏移 0 全量重读；
 * - 未以换行符结束的尾部半行仅在无法 JSON.parse 时暂存 carry，待下次追加拼回，避免半行丢步骤。
 */
export function readJsonlIncremental(
	filePath: string,
	prevOffset: number,
	prevIno: number,
	prevCarry: string,
	prevMeta?: { mtimeMs?: number; headSig?: string; tailSig?: string; carryBuf?: Buffer },
): {
	reset: boolean;
	offset: number;
	ino: number;
	mtimeMs: number;
	headSig: string;
	tailSig: string;
	carry: string;
	carryBuf: Buffer;
	lines: string[];
} | null {
	let fd: number | null = null;
	try {
		fd = openSync(filePath, "r");
		const st = fstatSync(fd);
		const ino = Number(st.ino ?? 0);
		const size = st.size;
		const mtimeMs = st.mtimeMs;
		let reset =
			prevOffset < 0 ||
			size < prevOffset ||
			(prevIno > 0 && ino > 0 && ino !== prevIno) ||
			(size === prevOffset && prevMeta?.mtimeMs !== undefined && mtimeMs !== prevMeta.mtimeMs);
		if (!reset && prevOffset > 0 && prevMeta?.headSig && prevMeta?.tailSig) {
			const headLen = Math.min(INCREMENTAL_SIG_BYTES, prevOffset);
			const curHead = readSliceHex(fd, 0, headLen);
			const tailLen = Math.min(INCREMENTAL_SIG_BYTES, prevOffset);
			const curTail = readSliceHex(fd, prevOffset - tailLen, tailLen);
			if (curHead !== prevMeta.headSig || curTail !== prevMeta.tailSig) {
				reset = true;
			}
		}
		const startOffset = reset ? 0 : prevOffset;
		const baseCarryBuf = reset
			? Buffer.alloc(0)
			: prevMeta?.carryBuf && prevMeta.carryBuf.length > 0
				? prevMeta.carryBuf
				: prevCarry
					? Buffer.from(prevCarry, "utf-8")
					: Buffer.alloc(0);
		const deltaLen = size - startOffset;
		if (deltaLen <= 0) {
			const headLen = Math.min(INCREMENTAL_SIG_BYTES, size);
			const headSig = readSliceHex(fd, 0, headLen);
			const tailSig = readSliceHex(fd, Math.max(0, size - headLen), headLen);
			return {
				reset,
				offset: size,
				ino,
				mtimeMs,
				headSig,
				tailSig,
				carry: baseCarryBuf.length > 0 ? baseCarryBuf.toString("utf-8") : "",
				carryBuf: baseCarryBuf,
				lines: [],
			};
		}
		const buf = Buffer.allocUnsafe(deltaLen);
		let totalRead = 0;
		while (totalRead < deltaLen) {
			const n = readSync(fd, buf, totalRead, deltaLen - totalRead, startOffset + totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		const finalOffset = startOffset + totalRead;
		const sigLen = Math.min(INCREMENTAL_SIG_BYTES, finalOffset);
		const headSig = readSliceHex(fd, 0, sigLen);
		const tailSig = readSliceHex(fd, Math.max(0, finalOffset - sigLen), sigLen);

		// 按原始字节切分换行后再解码 UTF-8，避免多字节字符跨块切分时被破坏为 U+FFFD
		const combined =
			baseCarryBuf.length > 0 ? Buffer.concat([baseCarryBuf, buf.subarray(0, totalRead)]) : buf.subarray(0, totalRead);
		const parts: string[] = [];
		let lineStart = 0;
		for (let i = 0; i < combined.length; i++) {
			if (combined[i] === 0x0a) {
				const lineEnd = i > lineStart && combined[i - 1] === 0x0d ? i - 1 : i;
				parts.push(combined.subarray(lineStart, lineEnd).toString("utf-8"));
				lineStart = i + 1;
			}
		}
		let nextCarryBuf: Buffer = Buffer.alloc(0);
		if (lineStart < combined.length) {
			const tailBuf = Buffer.from(combined.subarray(lineStart));
			const tailText = tailBuf.toString("utf-8");
			const trimmedTail = tailText.trim();
			if (trimmedTail.startsWith("{") && !trimmedTail.includes("\uFFFD")) {
				try {
					JSON.parse(trimmedTail);
					// 尾部虽无尾随换行但已是完整 JSON 行，直接消费
					parts.push(trimmedTail);
				} catch {
					// 半行尚未写完，保留原始字节到下次增量拼接
					nextCarryBuf = tailBuf;
				}
			} else if (trimmedTail.length > 0) {
				nextCarryBuf = tailBuf;
			}
		}
		return {
			reset,
			offset: finalOffset,
			ino,
			mtimeMs,
			headSig,
			tailSig,
			carry: nextCarryBuf.length > 0 ? nextCarryBuf.toString("utf-8") : "",
			carryBuf: nextCarryBuf,
			lines: parts,
		};
	} catch (error) {
		agySyncLog.warn("agy_sync.jsonl.read_failed", {
			file: filePath,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch (closeErr) {
				agySyncLog.debug("agy_sync.jsonl.close_failed", {
					file: filePath,
					error: closeErr instanceof Error ? closeErr.message : String(closeErr),
				});
			}
		}
	}
}

function applyTranscriptLines(
	lines: string[],
	seenStepMap: Map<number | string, AgyTranscriptStep>,
	pendingTruncated: Set<number>,
	lastNumericStep: number,
): number {
	let lastStep = lastNumericStep;
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || !trimmed.startsWith("{")) continue;
		let step: AgyTranscriptStep;
		try {
			step = JSON.parse(trimmed) as AgyTranscriptStep;
		} catch {
			agySyncLog.debug("agy_sync.transcript.line_parse_skipped", { length: trimmed.length });
			continue;
		}
		const truncated = Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0;
		if (typeof step.step_index === "number") {
			if (step.step_index <= lastStep) {
				// 发生回滚或分支重写（step_index 回退）时，清除旧分支中 >= 当前步号的残留步骤，防止幽灵步骤混入新轮次
				for (const k of [...seenStepMap.keys()]) {
					if (typeof k === "number" && k >= step.step_index) {
						seenStepMap.delete(k);
						pendingTruncated.delete(k);
					}
				}
			}
			lastStep = step.step_index;
			seenStepMap.set(step.step_index, step);
			if (truncated) pendingTruncated.add(step.step_index);
			else pendingTruncated.delete(step.step_index);
		} else {
			seenStepMap.set(`_anon_${seenStepMap.size}`, step);
		}
	}
	return lastStep;
}

/**
 * 读取并按 step_index 去重排序的 transcript 步骤列表；若存在被截断字段则按需从 transcript_full.jsonl 补全。
 * 按 logPath 维护字节偏移增量缓存（E-05），追加行只读增量部分；文件轮转/截断时自动回退全量重读。
 */
function readAgyTranscriptSteps(convId: string): AgyTranscriptStep[] {
	const fp = getAgyTranscriptFingerprint(convId);
	if (!fp) return [];
	const logPath = fp.logPath;
	const cached = transcriptStepsCache.get(logPath);
	if (cached && cached.fingerprint === fp.fingerprint) {
		// 命中时刷新 LRU 顺序，并返回浅拷贝数组防止调用方原地修改污染缓存
		transcriptStepsCache.delete(logPath);
		transcriptStepsCache.set(logPath, cached);
		return cached.steps.slice();
	}
	const delta = readJsonlIncremental(
		logPath,
		cached ? cached.logOffset : -1,
		cached ? cached.logIno : 0,
		cached ? cached.logCarry : "",
		cached
			? {
					mtimeMs: cached.logMtimeMs,
					headSig: cached.logHeadSig,
					tailSig: cached.logTailSig,
					carryBuf: cached.logCarryBuf,
				}
			: undefined,
	);
	if (!delta) {
		transcriptStepsCache.delete(logPath);
		return [];
	}
	const seenStepMap = !delta.reset && cached ? cached.seenStepMap : new Map<number | string, AgyTranscriptStep>();
	const pendingTruncated = !delta.reset && cached ? cached.pendingTruncated : new Set<number>();
	let lastNumericStep = !delta.reset && cached ? cached.lastNumericStep : -1;
	let fullOffset = !delta.reset && cached ? cached.fullOffset : -1;
	let fullIno = !delta.reset && cached ? cached.fullIno : 0;
	let fullMtimeMs = !delta.reset && cached ? cached.fullMtimeMs : 0;
	let fullHeadSig = !delta.reset && cached ? cached.fullHeadSig : "";
	let fullTailSig = !delta.reset && cached ? cached.fullTailSig : "";
	let fullCarry = !delta.reset && cached ? cached.fullCarry : "";
	let fullCarryBuf: Buffer = !delta.reset && cached ? cached.fullCarryBuf : Buffer.alloc(0);

	if (delta.lines.length > 0) {
		lastNumericStep = applyTranscriptLines(delta.lines, seenStepMap, pendingTruncated, lastNumericStep);
	}

	const applyFullLines = (lines: string[]): void => {
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed || !trimmed.startsWith("{")) continue;
			let fullStep: AgyTranscriptStep;
			try {
				fullStep = JSON.parse(trimmed) as AgyTranscriptStep;
			} catch {
				agySyncLog.debug("agy_sync.transcript_full.line_parse_skipped", { length: trimmed.length });
				continue;
			}
			if (typeof fullStep.step_index === "number" && pendingTruncated.has(fullStep.step_index)) {
				const existing = seenStepMap.get(fullStep.step_index);
				if (existing && (!existing.created_at || !fullStep.created_at || existing.created_at === fullStep.created_at)) {
					seenStepMap.set(fullStep.step_index, fullStep);
					pendingTruncated.delete(fullStep.step_index);
				}
			}
		}
	};

	// 仅在存在尚未补全的 truncated_fields 步骤时才增量读取 transcript_full.jsonl
	if (pendingTruncated.size > 0) {
		const fullPath = resolveAgyTranscriptPath(convId, "transcript_full.jsonl");
		if (fullPath && existsSync(fullPath)) {
			const prevFullOffset = fullOffset;
			const fullDelta = readJsonlIncremental(fullPath, fullOffset, fullIno, fullCarry, {
				mtimeMs: fullMtimeMs,
				headSig: fullHeadSig,
				tailSig: fullTailSig,
				carryBuf: fullCarryBuf,
			});
			if (fullDelta) {
				fullOffset = fullDelta.offset;
				fullIno = fullDelta.ino;
				fullMtimeMs = fullDelta.mtimeMs;
				fullHeadSig = fullDelta.headSig;
				fullTailSig = fullDelta.tailSig;
				fullCarry = fullDelta.carry;
				fullCarryBuf = fullDelta.carryBuf;
				applyFullLines(fullDelta.lines);
				// 若 transcript_full.jsonl 先于 transcript.jsonl 落盘导致上次偏移已越过目标步骤，
				// 回卷全量补扫一次，防止该步骤永久保持截断态
				if (pendingTruncated.size > 0 && prevFullOffset > 0 && !fullDelta.reset) {
					const rewind = readJsonlIncremental(fullPath, -1, 0, "");
					if (rewind) {
						fullOffset = rewind.offset;
						fullIno = rewind.ino;
						fullMtimeMs = rewind.mtimeMs;
						fullHeadSig = rewind.headSig;
						fullTailSig = rewind.tailSig;
						fullCarry = rewind.carry;
						fullCarryBuf = rewind.carryBuf;
						applyFullLines(rewind.lines);
					}
				}
			}
		}
	}

	const steps = [...seenStepMap.values()].sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));
	const nextEntry: TranscriptStepsCacheEntry = {
		fingerprint: fp.fingerprint,
		logOffset: delta.offset,
		logIno: delta.ino,
		logMtimeMs: delta.mtimeMs,
		logHeadSig: delta.headSig,
		logTailSig: delta.tailSig,
		logCarry: delta.carry,
		logCarryBuf: delta.carryBuf,
		fullOffset,
		fullIno,
		fullMtimeMs,
		fullHeadSig,
		fullTailSig,
		fullCarry,
		fullCarryBuf,
		lastNumericStep,
		pendingTruncated,
		seenStepMap,
		steps,
	};
	transcriptStepsCache.delete(logPath);
	transcriptStepsCache.set(logPath, nextEntry);
	if (transcriptStepsCache.size > TRANSCRIPT_STEPS_CACHE_MAX) {
		const oldestKey = transcriptStepsCache.keys().next().value;
		if (oldestKey !== undefined) transcriptStepsCache.delete(oldestKey);
	}
	return steps.slice();
}

export interface FindAgyTurnWatermarkOptions {
	minStepIndex?: number;
	lastAssistantText?: string;
	existingMessageIds?: string[];
	/** 本轮助手消息已落盘的最后一步原生 token 用量签名（用于末尾文本被截断、纯工具调用或流式中断时精确对齐 step_index） */
	lastStepUsage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
	/** 本地会话最后一条 user 消息之后尚无已落盘助手/工具输出（如首轮中断后重启恢复），水位线应停在最后一条 USER_INPUT 以便补回当轮工作记录 */
	unansweredLastUser?: boolean;
}

/**
 * 判断 SYSTEM_MESSAGE 是否属于后台任务/子代理的异步唤醒通知（排除重启 Notice、效率提醒等非唤醒提示）
 */
function isAgyWakeupSystemMessage(step: { content?: unknown } | undefined): boolean {
	const content = typeof step?.content === "string" ? step.content : "";
	if (!content.includes("[Message]")) return false;
	if (content.includes("sender=system") && content.includes("[Notice]")) return false;
	return true;
}

/**
 * 在正常对话轮次结束时，计算 transcript 中属于本轮（而非后续后台唤醒）的最大 step_index 水位线
 */
export function findAgyTurnWatermark(convId: string, opts: FindAgyTurnWatermarkOptions = {}): number {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return opts.minStepIndex ?? -1;
	let transcriptMaxStep = -1;
	for (let i = 0; i < steps.length; i++) {
		const sIdx = typeof steps[i]?.step_index === "number" ? steps[i].step_index! : i;
		if (sIdx > transcriptMaxStep) transcriptMaxStep = sIdx;
	}
	const rawMinStep = typeof opts.minStepIndex === "number" ? opts.minStepIndex : -1;
	// 若传入的水位线超出当前 transcript 最大步数，说明底层 driverSessionId 已重建或重置，忽略失效水位线
	const minStep = rawMinStep > transcriptMaxStep ? -1 : rawMinStep;
	const targetText = typeof opts.lastAssistantText === "string" ? opts.lastAssistantText.trim() : "";
	// 找到最后一个用户主动输入的起点
	let lastUserPos = -1;
	for (let i = steps.length - 1; i >= 0; i--) {
		if (steps[i]?.type === "USER_INPUT") {
			lastUserPos = i;
			break;
		}
	}
	// 若本地会话最后一条 user 之后尚无任何已落盘的助手/工具输出，水位线只推进到该 USER_INPUT，避免快进吞掉当轮 transcript 中的工作记录
	if (opts.unansweredLastUser) {
		if (lastUserPos < 0) return minStep;
		const userStepIdx =
			typeof steps[lastUserPos]?.step_index === "number" ? steps[lastUserPos]!.step_index! : lastUserPos;
		return Math.max(minStep, userStepIdx);
	}
	const startPos = Math.max(0, lastUserPos);
	let textMatchIdx = -1;
	// 若给出了本轮最终文本，优先在最后一轮内匹配，未命中则向前全局倒序搜索，防止外部已追加多轮时跳过中间对话
	if (targetText) {
		for (let i = startPos; i < steps.length; i++) {
			const st = steps[i];
			if (st?.type === "PLANNER_RESPONSE" && typeof st.content === "string" && st.content.trim() === targetText) {
				const idx = st.step_index ?? i;
				if (idx >= minStep) {
					textMatchIdx = idx;
					break;
				}
			}
		}
		// 流式单轮内若拼接了多段回复（如后台任务续跑前的进度提示 + 最终结论），按末尾段落后缀倒序匹配最终 PLANNER_RESPONSE
		if (textMatchIdx < 0) {
			for (let i = steps.length - 1; i >= startPos; i--) {
				const st = steps[i];
				if (st?.type !== "PLANNER_RESPONSE" || typeof st.content !== "string") continue;
				const seg = st.content.trim();
				if (seg && targetText.length > seg.length && targetText.endsWith(seg)) {
					const idx = st.step_index ?? i;
					if (idx >= minStep) {
						textMatchIdx = idx;
						break;
					}
				}
			}
		}
		// 跨多轮场景：向前全局倒序匹配，确保不会跳过外部端新增的中间轮次
		if (textMatchIdx < 0) {
			for (let i = startPos - 1; i >= 0; i--) {
				const st = steps[i];
				if (st?.type !== "PLANNER_RESPONSE" || typeof st.content !== "string") continue;
				const seg = st.content.trim();
				if (seg && (seg === targetText || (targetText.length > seg.length && targetText.endsWith(seg)))) {
					const idx = st.step_index ?? i;
					if (idx >= minStep) {
						textMatchIdx = idx;
						break;
					}
				}
			}
		}
		// 容错：transcript.jsonl 对超长 content 截断或流式被中断时，若足够长的片段被包含在 targetText 内，取最大命中步号
		if (textMatchIdx < 0) {
			for (let i = steps.length - 1; i >= startPos; i--) {
				const st = steps[i];
				if (st?.type !== "PLANNER_RESPONSE" || typeof st.content !== "string") continue;
				const seg = st.content.trim();
				if (seg.length >= 40 && targetText.includes(seg)) {
					const idx = st.step_index ?? i;
					if (idx >= minStep) {
						textMatchIdx = idx;
						break;
					}
				}
			}
		}
	}
	// 按本轮已落盘的最后一步原生 token 签名倒序精确对齐 step_index：
	// 不因 textMatchIdx 命中前文而早退（例如末尾是纯工具调用步、无新文本时，必须仍能通过 lastStepUsage 推进到尾步）；
	// 若当前轮未命中（外部已追加新 USER_INPUT），允许向 startPos 之前倒序查找但仍受 minStep 约束。
	let usageMatchIdx = -1;
	if (opts.lastStepUsage) {
		const uIn = opts.lastStepUsage.inputTokens ?? 0;
		const uOut = opts.lastStepUsage.outputTokens ?? 0;
		const uCache = opts.lastStepUsage.cacheReadTokens ?? 0;
		const uCacheWrite = opts.lastStepUsage.cacheWriteTokens ?? 0;
		if (uIn > 0 || uOut > 0 || uCache > 0 || uCacheWrite > 0) {
			const scanUsageRange = (from: number, to: number): number => {
				for (let i = from; i >= to; i--) {
					const st = steps[i];
					if (st?.type !== "PLANNER_RESPONSE") continue;
					const idx = st.step_index ?? i;
					if (idx < minStep) break;
					const su = extractAgyStepUsage(st);
					if (!su) continue;
					if (
						(su.inputTokens ?? 0) === uIn &&
						(su.outputTokens ?? 0) === uOut &&
						(su.cacheReadTokens ?? 0) === uCache &&
						(su.cacheWriteTokens ?? 0) === uCacheWrite
					) {
						return idx;
					}
				}
				return -1;
			};
			usageMatchIdx = scanUsageRange(steps.length - 1, startPos);
			if (usageMatchIdx < 0 && startPos > 0) {
				usageMatchIdx = scanUsageRange(startPos - 1, 0);
			}
		}
	}
	// 若已有来自 agy 同步的消息 ID，提取最大步号并与文本/用量候选取 max，避免早退漏掉更晚的已同步步骤
	let existingMatchIdx = -1;
	if (Array.isArray(opts.existingMessageIds) && opts.existingMessageIds.length > 0) {
		for (const id of opts.existingMessageIds) {
			const m = /^agy-(?:wakeup-)?(?:u|a|tr|cmp|sys)-(\d+)$/.exec(id || "");
			if (!m) continue;
			const num = Number(m[1]);
			if (Number.isFinite(num) && num <= transcriptMaxStep && num > existingMatchIdx) {
				existingMatchIdx = num;
			}
		}
		if (existingMatchIdx < minStep) existingMatchIdx = -1;
	}
	const bestMatched = Math.max(textMatchIdx, usageMatchIdx, existingMatchIdx);
	if (bestMatched >= 0 && bestMatched >= minStep) {
		return bestMatched;
	}
	// 未匹配到文本时，截至本轮出现 PLANNER_RESPONSE 之后的第一条异步唤醒 SYSTEM_MESSAGE 之前（跳过前置重启 Notice 与效率提醒）
	let watermark = minStep;
	let seenPlannerResponse = false;
	for (let i = startPos; i < steps.length; i++) {
		const st = steps[i];
		if (st?.type === "PLANNER_RESPONSE") {
			seenPlannerResponse = true;
		} else if (i > startPos && seenPlannerResponse && st?.type === "SYSTEM_MESSAGE" && isAgyWakeupSystemMessage(st)) {
			break;
		}
		if (typeof st?.step_index === "number" && st.step_index > watermark) {
			watermark = st.step_index;
		}
	}
	return watermark;
}

export interface CollectAgyWakeupMessagesResult {
	maxStepIndex: number;
	transcriptMaxStep: number;
	messages: AgyUiMessage[];
}

/**
 * 增量提取指定 step_index 之后的新增消息（含外部 agy 端新发的 USER_INPUT 及后台唤醒响应，跳过内部 SYSTEM_MESSAGE）
 */
export function collectAgyWakeupMessages(
	convId: string,
	afterStepIndex: number,
	model?: string,
): CollectAgyWakeupMessagesResult {
	const steps = readAgyTranscriptSteps(convId);
	const messages: AgyUiMessage[] = [];
	const pendingToolCallIds: string[] = [];
	let transcriptMaxStep = -1;
	let maxStepIndex = typeof afterStepIndex === "number" ? afterStepIndex : -1;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		const stepIdx = typeof step.step_index === "number" ? step.step_index : i;
		if (stepIdx > transcriptMaxStep) transcriptMaxStep = stepIdx;
		if (stepIdx <= afterStepIndex) {
			// 跨增量轮询时保留尚未收到 GENERIC 结果的 toolCallId 队列，避免后续工具输出被丢弃
			if (step.type === "USER_INPUT" || step.type === "SYSTEM_MESSAGE" || step.type === "CHECKPOINT") {
				pendingToolCallIds.length = 0;
			} else if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
				for (let j = 0; j < step.tool_calls.length; j++) {
					const tc = step.tool_calls[j];
					if (tc && tc.name) {
						pendingToolCallIds.push(`agy-wakeup-tc-${stepIdx}-${j}`);
					}
				}
			} else if (step.type === "GENERIC" && pendingToolCallIds.length > 0) {
				pendingToolCallIds.shift();
			}
			continue;
		}
		if (stepIdx > maxStepIndex) maxStepIndex = stepIdx;
		const ts = step.created_at ? Date.parse(step.created_at) || Date.now() : Date.now();
		if (step.type === "USER_INPUT") {
			pendingToolCallIds.length = 0;
			const text = extractUserPrompt(step.content);
			if (text) {
				messages.push({
					id: `agy-wakeup-u-${stepIdx}`,
					role: "user",
					content: [{ type: "text", text }],
					timestamp: ts,
				});
			}
			continue;
		}
		if (step.type === "SYSTEM_MESSAGE") {
			pendingToolCallIds.length = 0;
			const hook = extractHookSystemMessage(step.content);
			if (hook) {
				messages.push(...buildHookUiMessages("agy-wakeup", stepIdx, hook, ts));
			}
			continue;
		}
		if (step.type === "PLANNER_RESPONSE") {
			const blocks: UiContentBlock[] = [];
			if (typeof step.thinking === "string" && step.thinking.trim()) {
				blocks.push({ type: "thinking", thinking: step.thinking.trim(), timestamp: ts });
			}
			if (typeof step.content === "string" && step.content.trim()) {
				blocks.push({ type: "text", text: step.content });
			}
			if (Array.isArray(step.tool_calls)) {
				for (let j = 0; j < step.tool_calls.length; j++) {
					const tc = step.tool_calls[j];
					if (tc && tc.name) {
						const callId = `agy-wakeup-tc-${stepIdx}-${j}`;
						const normalizedArgs = normalizeToolArgs(tc.args);
						pendingToolCallIds.push(callId);
						blocks.push({
							type: "toolCall",
							id: callId,
							name: String(tc.name),
							arguments: normalizedArgs,
							argumentsText: JSON.stringify(normalizedArgs, null, 2),
						});
					}
				}
			}
			if (blocks.length > 0) {
				const stepUsage = extractAgyStepUsage(step);
				const stepModel = typeof step.model === "string" && step.model.trim() ? step.model.trim() : model;
				const stepStopReason = extractAgyStepStopReason(step);
				messages.push({
					id: `agy-wakeup-a-${stepIdx}`,
					role: "assistant",
					content: blocks,
					timestamp: ts,
					...(stepModel ? { model: stepModel } : {}),
					...(stepStopReason ? { stopReason: stepStopReason } : {}),
					...(stepUsage ? { usage: stepUsage } : {}),
				});
			}
		} else if (step.type === "GENERIC" && pendingToolCallIds.length > 0) {
			const callId = pendingToolCallIds.shift();
			const rawText = typeof step.content === "string" ? step.content : JSON.stringify(step.content ?? "");
			const text = cleanAgyToolOutput(rawText);
			messages.push({
				id: `agy-wakeup-tr-${stepIdx}`,
				role: "toolResult",
				toolCallId: callId,
				content: [{ type: "text", text }],
				isError: false,
				timestamp: ts,
			});
		} else if (step.type === "CHECKPOINT" && typeof step.content === "string" && step.content.trim()) {
			pendingToolCallIds.length = 0;
			const text = step.content.trim();
			messages.push({
				id: `agy-wakeup-cmp-${stepIdx}`,
				role: "compactionSummary",
				content: [{ type: "text", text }],
				summary: text,
				timestamp: ts,
			});
		}
	}
	return { maxStepIndex, transcriptMaxStep, messages };
}

/**
 * 根据 Antigravity conversation_id 从只读 SQLite 索引反查关联的工作区目录列表
 */
export function findAgyConversationWorkspaces(convId: string): string[] {
	if (typeof convId !== "string" || !convId) return [];
	for (const cliDir of getAgyCliDataDirs()) {
		const dbPath = join(cliDir, "conversation_summaries.db");
		if (!existsSync(dbPath)) continue;
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(dbPath, { readOnly: true });
			const row = db
				.prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
				.get(convId) as { workspace_uris?: string } | undefined;
			if (!row) continue;
			const workspaces = parseWorkspacePath(row.workspace_uris);
			// 仅当主工作区（首项）为 pi-quick-ask 时判定为随手问；预挂载场景下主会话的附加工作区需过滤掉
			if (workspaces.length > 0 && isQuickAskWorkspace(workspaces[0])) return [];
			return workspaces.filter((ws) => !isQuickAskWorkspace(ws));
		} catch (error) {
			// 单个索引库不可读时继续尝试其余目录
			agySyncLog.warn("agy_sync.workspace_lookup.db_failed", {
				dbPath,
				convId,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			try {
				db?.close();
			} catch (closeErr) {
				agySyncLog.debug("agy_sync.db.close_failed", {
					dbPath,
					error: closeErr instanceof Error ? closeErr.message : String(closeErr),
				});
			}
		}
	}
	return [];
}

/**
 * 提取消息的文本特征，用于在 agy-* 重建时跨 ID 匹配保留精确计时与统计指标
 */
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

/**
 * 校验待保留的 stepUsages 是否与目标单步消息的 usage 兼容（最后一步用量应与当前 PLANNER_RESPONSE 一致），
 * 防止跨回合模糊匹配或外部客户端回滚把其他步骤的 stepUsages 错贴到当前消息上。
 */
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

/**
 * 将已保存消息中的毫秒级计时、首字、速率与模型元数据合并回重新解析的 agy-* 消息列表，避免同步覆写导致丢失
 */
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
			if (typeof src[k] === "number" && typeof target[k] !== "number") {
				target[k] = src[k];
			}
		}
		// transcript.jsonl 时间戳仅精确到秒；若既有消息同秒内带有毫秒精度，保留原毫秒时间戳避免墙钟相减退化为 0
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
	// 第一遍：先完成所有按 ID 精确匹配的回填，避免模糊匹配抢占后续消息的候选对象
	for (const msg of messages) {
		if (!msg) continue;
		const exact = msg.id ? byId.get(msg.id) : null;
		if (exact) {
			copyMetricFields(msg, exact);
			exactMatched.add(msg);
			if (exact.role === "assistant") usedAssistants.add(exact);
		}
	}
	// 计算每条消息所属用户回合的时间边界，阻止时间窗模糊匹配跨越 user 消息边界串台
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
	// 第二遍：仅对未精确匹配的 assistant 消息做受约束的回退匹配
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg || exactMatched.has(msg) || msg.role !== "assistant") continue;
		const sig = extractMsgTextSignature(msg);
		const turnStart = turnStartByIdx[i];
		const nextTurn = nextTurnStartByIdx[i];
		const matched = existingAssistants.find((cand) => {
			if (usedAssistants.has(cand)) return false;
			const candSig = extractMsgTextSignature(cand);
			// 两侧均有非空文本时，必须文本特征一致，禁止落回纯时间窗误匹配
			if (sig && candSig) return sig === candSig;
			if (typeof msg.timestamp !== "number" || typeof cand.timestamp !== "number") return false;
			if (Math.abs(msg.timestamp - cand.timestamp) > 120_000) return false;
			if (typeof nextTurn === "number" && cand.timestamp >= nextTurn) return false;
			if (typeof turnStart === "number" && cand.timestamp < turnStart - 2000) return false;
			// 至少一侧无文本时（如纯工具调用步），若目标已有 usage，必须与候选的 usage 或 stepUsages 尾步一致
			if (msg.usage) {
				const stepOk =
					Array.isArray(cand.stepUsages) &&
					cand.stepUsages.length > 0 &&
					isStepUsagesCompatibleWithTarget(cand.stepUsages, msg.usage);
				const usageOk = isUsageMatch(msg.usage, cand.usage);
				if (!stepOk && !usageOk) return false;
			}
			return true;
		});
		if (matched) {
			usedAssistants.add(matched);
			copyMetricFields(msg, matched);
		}
	}
}

/**
 * 从已有的本地消息列表中提取 customType === "file" 的附件卡片，
 * 按其所属 user 消息的文本和出现次序回填到重新同步后的消息列表对应位置，
 * 避免切换会话同步上游 transcript 时把用户附带的图片/文件卡片覆盖丢失。
 */
export function preserveAgyAttachmentCards(messages: AgyUiMessage[], existingMessages: AgyUiMessage[]): void {
	if (!existingMessages.length || !messages.length) return;
	const existingIds = new Set(messages.map((m) => m.id));
	const userText = (m: AgyUiMessage): string => {
		const b = Array.isArray(m.content) ? m.content.find((x) => (x as { type?: string }).type === "text") : undefined;
		return typeof (b as { text?: unknown } | undefined)?.text === "string" ? (b as { text: string }).text.trim() : "";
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
			if (prev.role === "custom" && (prev as { customType?: string }).customType === "file") {
				if (!existingIds.has(prev.id)) beforeCards.unshift(prev);
			} else break;
		}
		if (beforeCards.length > 0) {
			groups.push({ userTextKey: key, occIndex: occ, cards: beforeCards, position: "before" });
		}

		const afterCards: AgyUiMessage[] = [];
		for (let j = i + 1; j < existingMessages.length; j++) {
			const next = existingMessages[j];
			if (next.role === "custom" && (next as { customType?: string }).customType === "file") {
				if (!existingIds.has(next.id)) afterCards.push(next);
			} else break;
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
		if (matched.length === 0) continue;
		for (const g of matched) {
			if (g.position === "before") {
				messages.splice(i, 0, ...g.cards);
				i += g.cards.length;
			} else {
				messages.splice(i + 1, 0, ...g.cards);
				i += g.cards.length;
			}
			for (const c of g.cards) existingIds.add(c.id);
		}
	}
}

export function syncAgyCliSessions(
	cwd: string,
	store: AgySessionSyncStore,
	existingConvs: ReadonlyArray<{
		id: string;
		driverSessionId?: string;
		isSubagent?: boolean;
		subagentParentId?: string;
	}> = [],
	engine = "agy",
): boolean {
	const normCwd = normalizePathKey(cwd);
	const cacheKey = `${engine}:${normCwd}`;
	const now = Date.now();
	const prev = lastSyncAt.get(cacheKey) ?? 0;
	if (now - prev < SYNC_TTL_MS) return false;
	lastSyncAt.set(cacheKey, now);

	const dbPaths = getAgyCliDataDirs()
		.map((dir) => join(dir, "conversation_summaries.db"))
		.filter((p) => existsSync(p));
	if (dbPaths.length === 0) return false;

	const driverToConvId = new Map<string, string>();
	for (const c of existingConvs) {
		if (c.driverSessionId) driverToConvId.set(c.driverSessionId, c.id);
	}
	const existingDriverIds = new Set(
		existingConvs
			.filter((c) => !String(c.id).startsWith("agy-"))
			.map((c) => c.driverSessionId)
			.filter((id): id is string => typeof id === "string" && id.length > 0),
	);
	if (typeof store?.getGlobalDriverSessionIds === "function") {
		for (const id of store.getGlobalDriverSessionIds()) {
			if (id) existingDriverIds.add(id);
		}
	}

	const deletedIds = typeof store?.getDeletedAgyIds === "function" ? store.getDeletedAgyIds(cwd) : new Set<string>();

	const rows: ConversationSummaryRow[] = [];
	const seenConvIds = new Set<string>();
	const appendRows = (incoming: ConversationSummaryRow[]) => {
		for (const r of incoming) {
			if (!r.conversation_id || seenConvIds.has(r.conversation_id)) continue;
			rows.push(r);
			seenConvIds.add(r.conversation_id);
		}
	};
	for (const dbPath of dbPaths) {
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(dbPath, { readOnly: true });
			const rootRows = db
				.prepare(
					"SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE nesting_depth = 0 ORDER BY last_modified_time DESC LIMIT 100",
				)
				.all() as ConversationSummaryRow[];
			const subRows = db
				.prepare(
					"SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE nesting_depth > 0 ORDER BY last_modified_time DESC LIMIT 150",
				)
				.all() as ConversationSummaryRow[];
			appendRows([...rootRows, ...subRows]);

			// 上面两条 SQL 都按时间做全库截断，老会话的父行很可能被 LIMIT 挤出结果集，
			// 导致子代理挂不回父行（左栏无折叠箭头）。这里定向补齐：收集已知子代理指向的父 id，
			// 剔除已同步/已删除的，再按主键批量回查，只补真正缺失的那几条。
			const missingParentIds = new Set<string>();
			const collectParentId = (raw: unknown) => {
				const id = typeof raw === "string" ? raw.trim().replace(/^agy-/, "") : "";
				if (!id || existingDriverIds.has(id) || deletedIds.has(`agy-${id}`)) return;
				missingParentIds.add(id);
			};
			for (const c of existingConvs) {
				if (c.isSubagent) collectParentId(c.subagentParentId);
			}
			for (const row of rows) {
				if (Number(row.nesting_depth ?? 0) > 0) collectParentId(row.parent_conversation_id);
			}
			if (missingParentIds.size > 0) {
				const parentIds = [...missingParentIds];
				const placeholders = parentIds.map(() => "?").join(",");
				const parentRows = db
					.prepare(
						`SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
					)
					.all(...parentIds) as ConversationSummaryRow[];
				appendRows(parentRows);
			}
		} catch (error) {
			// 单个索引库不可读时跳过，避免阻塞另一目录同步
			agySyncLog.warn("agy_sync.db_query_failed", {
				dbPath,
				cwd,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			try {
				db?.close();
			} catch (closeErr) {
				agySyncLog.debug("agy_sync.db.close_failed", {
					dbPath,
					error: closeErr instanceof Error ? closeErr.message : String(closeErr),
				});
			}
		}
	}
	if (rows.length === 0) return false;

	let changed = false;

	for (const row of rows) {
		const convId = row.conversation_id;
		if (!convId || existingDriverIds.has(convId)) continue;
		const targetId = `agy-${convId}`;
		if (deletedIds.has(targetId)) continue;
		const workspaces = parseWorkspacePath(row.workspace_uris);
		// 仅当主工作区（首项）为 pi-quick-ask 时判定为随手问并跳过；预挂载后普通会话会将其作为附加工作区
		if (workspaces.length > 0 && isQuickAskWorkspace(workspaces[0])) continue;
		if (typeof row.preview === "string" && row.preview.startsWith("[System Instructions]\n你是准确的技术翻译器")) {
			continue;
		}
		// 仅匹配过滤 pi-quick-ask 后的主工作区（首项），避免附加工作区或父目录在另一目录重复同步出 agy-* 镜像
		const primaryWs = workspaces.find((ws) => !isQuickAskWorkspace(ws));
		const matched = !!primaryWs && normalizePathKey(primaryWs) === normCwd;
		if (!matched) continue;

		const isSubagent = Number(row.nesting_depth ?? 0) > 0;
		const rawParentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
		const mappedParentId = rawParentId ? (driverToConvId.get(rawParentId) ?? `agy-${rawParentId}`) : "";
		const agentName = typeof row.agent_name === "string" ? row.agent_name.trim() : "";

		const logPath = getAgyTranscriptPath(convId);
		let logMtime = 0;
		try {
			if (existsSync(logPath)) logMtime = Math.floor(statSync(logPath).mtimeMs);
		} catch (error) {
			agySyncLog.debug("agy_sync.transcript.stat_failed", {
				convId,
				file: logPath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const updatedAt = Math.max(row.last_modified_time ? Date.parse(row.last_modified_time) || 0 : 0, logMtime) || now;
		const existing = store.loadConversation(cwd, targetId);
		if (existing && existing.syncVersion === SYNC_SCHEMA_VERSION && existing.updatedAt >= updatedAt) {
			// 对近 24 小时内活跃但尚未拉过 bili 样本的外部会话，在后台补一次样本融合（不阻塞同步）
			if (now - updatedAt < 24 * 3600_000 && !hasCachedBiliSamples(convId)) {
				scheduleAgyBiliEnrich(cwd, targetId, convId, store);
			}
			continue;
		}

		const { messages, maxStepIndex } = parseTranscriptWithWatermark(convId);
		if (existing) {
			preserveAgyMessageMetrics(messages, existing.messages);
			preserveAgyAttachmentCards(messages, existing.messages);
		}
		const cachedBiliSamples = getCachedBiliSamples(convId);
		if (cachedBiliSamples && cachedBiliSamples.length > 0) {
			applyBiliSamplesToAgyMessages(messages, cachedBiliSamples);
		}
		const createdAt = messages.length > 0 ? (messages[0].timestamp ?? updatedAt) : updatedAt;
		const { lastModel, stats } = buildAgyStatsFromMessages(messages, existing?.stats);
		const firstPromptText = (() => {
			const firstUser = messages.find((m) => m.role === "user");
			const blk = firstUser?.content?.find((b) => b.type === "text") as { text?: string } | undefined;
			const firstLine =
				(blk?.text ?? "")
					.split(/\r?\n/)
					.find((l) => l.trim())
					?.trim() ?? "";
			return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
		})();
		const title =
			(typeof row.title === "string" && row.title.trim()) ||
			(typeof row.preview === "string" && row.preview.trim()) ||
			(isSubagent ? firstPromptText || (agentName ? `subagent (${agentName})` : "") : "") ||
			convId.slice(0, 8);

		// 若同步出了比 existing.turnTiming 更晚的用户消息，说明旧 turnTiming 属于重启前的上一轮，不再保留以免错挂
		const latestUserMsg = [...messages].reverse().find((m) => m.role === "user");
		const keepTurnTiming =
			existing?.turnTiming &&
			!(
				typeof latestUserMsg?.timestamp === "number" &&
				typeof existing.turnTiming.startedAt === "number" &&
				existing.turnTiming.startedAt + 2000 < latestUserMsg.timestamp
			)
				? existing.turnTiming
				: undefined;

		const transcriptFp = getAgyTranscriptFingerprint(convId)?.fingerprint;
		const syncedConv: AgySyncedConversation = {
			id: targetId,
			title,
			createdAt,
			updatedAt,
			messages,
			isEphemeral: false,
			driverSessionId: convId,
			syncVersion: SYNC_SCHEMA_VERSION,
			...(maxStepIndex >= 0 ? { agySyncedStep: maxStepIndex } : {}),
			...(transcriptFp ? { agyTranscriptFingerprint: transcriptFp } : {}),
			engine,
			...(isSubagent
				? {
						isSubagent: true,
						...(mappedParentId ? { subagentParentId: mappedParentId } : {}),
						...(agentName ? { subagentType: agentName } : {}),
					}
				: {}),
			...(lastModel ? { lastModel } : existing?.lastModel ? { lastModel: existing.lastModel } : {}),
			...(existing?.lastPermissionMode ? { lastPermissionMode: existing.lastPermissionMode } : {}),
			...(keepTurnTiming ? { turnTiming: keepTurnTiming } : {}),
			...(existing?.turnDiffs?.length ? { turnDiffs: existing.turnDiffs } : {}),
			stats,
		};
		store.saveConversation(cwd, syncedConv as unknown as UniversalConversation);
		changed = true;
		scheduleAgyBiliEnrich(cwd, targetId, convId, store);
	}
	return changed;
}

const MAX_BG_TOOL_OUTPUT_CHARS = 16000;

/**
 * 从工具输出文本中提取后台任务 ID（如 task-757）
 */
function extractBgTaskId(text: string): string {
	if (typeof text !== "string" || !text) return "";
	const m = text.match(/(?:task id:\s*|Task id\s+")(?:[^\s"/]+\/)?(task-[^\s"\n]+)"?/i);
	return m ? m[1] : "";
}

/**
 * 判断 agy 后台任务起始输出/JSONL 行是否属于一次性定时器（`Task Description: Timer:`）。
 * 周期性 Cron 任务不带 `Timer:` 前缀，以此避免 Cron 每次唤醒时被误判为已结束。
 */
export function isAgyOneShotTimerText(text: string): boolean {
	if (typeof text !== "string" || !text) return false;
	return /(?:^|\\n|\r?\n)Task Description:\s*Timer:/i.test(text);
}

/**
 * 从 agy `SYSTEM_MESSAGE`（或对应 JSONL 行）中提取 `sender=<sid>/task-xxx` 列表。
 * 仅对已确认为一次性定时器的任务生效。
 */
export function extractAgyWakeupSenderIds(lineOrText: string): string[] {
	if (typeof lineOrText !== "string" || !lineOrText.includes("sender=")) return [];
	const ids: string[] = [];
	const re = /sender=([^\s"\\]+\/task-[^\s"\\]+)\s+priority=/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(lineOrText)) !== null) {
		if (m[1]) ids.push(m[1]);
	}
	return ids;
}

/**
 * 从已加载的 transcript 步骤中提取所有已完成的后台任务输出映射
 */
function collectBackgroundResultsFromSteps(steps: AgyTranscriptStep[]): Map<string, string> {
	const map = new Map<string, string>();
	if (!Array.isArray(steps)) return map;
	for (const step of steps) {
		if (step?.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string") continue;
		const re =
			/Task id "(?:[^"/\s]+\/)?(task-[^"\s]+)" finished with result:\s*([\s\S]*?)(?:\nLog: file:\/\/\/|\n<\/SYSTEM_MESSAGE>|$)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(step.content)) !== null) {
			const taskId = m[1];
			let body = cleanAgyToolOutput(m[2].trim());
			if (body.length > MAX_BG_TOOL_OUTPUT_CHARS) {
				body = `${body.slice(0, MAX_BG_TOOL_OUTPUT_CHARS)}\n...[output truncated]`;
			}
			if (taskId && body) {
				map.set(taskId, body);
			}
		}
	}
	return map;
}

/**
 * 读取指定 Antigravity 会话 transcript 中已完成的后台任务结果
 */
export function collectAgyBackgroundTaskResults(convId: string): Map<string, string> {
	return collectBackgroundResultsFromSteps(readAgyTranscriptSteps(convId));
}

/**
 * 将已完成的后台任务结果回填到对应 toolResult 消息中，返回是否有消息被更新
 */
export function applyAgyBackgroundTaskResults(messages: UiMessage[], taskResults: Map<string, string>): boolean {
	if (!Array.isArray(messages) || !(taskResults instanceof Map) || taskResults.size === 0) {
		return false;
	}
	let changed = false;
	for (const msg of messages) {
		if (msg?.role !== "toolResult" || !Array.isArray(msg.content) || msg.content.length === 0) continue;
		const first = msg.content[0] as { text?: unknown } | undefined;
		const curText = String(first?.text ?? "");
		if (!curText || curText.includes("[后台任务已完成:")) continue;
		const taskId = extractBgTaskId(curText);
		if (!taskId || !taskResults.has(taskId)) continue;
		const finalBody = taskResults.get(taskId);
		msg.content = [{ type: "text", text: `[后台任务已完成: ${taskId}]\n${finalBody}` }];
		changed = true;
	}
	return changed;
}

/**
 * 从当前回合的 transcript 中查找最近一条正在后台运行的 GENERIC 工具输出
 */
export function findLatestUnclosedGenericOutput(convId: string): string {
	const steps = readAgyTranscriptSteps(convId);
	for (let i = steps.length - 1; i >= 0; i--) {
		const st = steps[i];
		if (st?.type === "USER_INPUT") break;
		if (
			st?.type === "GENERIC" &&
			typeof st.content === "string" &&
			st.content.includes("Tool is running as a background task")
		) {
			return cleanAgyToolOutput(st.content);
		}
	}
	return "";
}

export interface AgyTurnStepUsage {
	label: string;
	source?: "bili";
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

const biliEnrichInFlight = new Set<string>();

/**
 * 将 bili 缓存样本按单步用量与时间窗融合到外部 agy 会话的 assistant 消息中：
 * - 多轮代理循环：回填 bili 内部子请求（source: "bili"）及尾步标签；
 * - 单轮并发调用 bili 工具（如 compress）：给该步补全 "+ compress" 等标签；
 * - 普通步骤不写入 stepUsages，避免冗余膨胀。
 */
export function applyBiliSamplesToAgyMessages(messages: AgyUiMessage[], samples: BiliCacheSample[]): boolean {
	if (!Array.isArray(messages) || messages.length === 0 || !Array.isArray(samples) || samples.length === 0) {
		return false;
	}
	const usedGroups = new Set<string>();
	let changed = false;
	for (const msg of messages) {
		if (!msg || msg.role !== "assistant" || !msg.usage) continue;
		const existingSteps = Array.isArray(msg.stepUsages) ? msg.stepUsages : [];
		// 已包含 bili 子步则跳过；仅包含前置空响应步时保留前置步并继续尝试匹配尾步的 bili 多轮循环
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
				if (b && typeof b === "object" && b.type === "toolCall" && typeof b.name === "string") {
					toolNames.push(b.name);
				}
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

/**
 * 从 agy 消息列表提取最近若干条带用量的 assistant 消息，作为 bili 会话反查探针
 */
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

/**
 * 后台异步拉取外部 agy 会话的 bili 缓存样本并在有新增融合结果时回写会话与累计统计（失败静默降级）
 */
function scheduleAgyBiliEnrich(cwd: string, targetId: string, convId: string, store: AgySessionSyncStore): void {
	const key = `${cwd}:${targetId}`;
	if (biliEnrichInFlight.has(key)) return;
	biliEnrichInFlight.add(key);
	void (async () => {
		const current =
			typeof store.loadConversationAsync === "function"
				? await store.loadConversationAsync(cwd, targetId)
				: store.loadConversation(cwd, targetId);
		const probe = buildAgyBiliProbeFromMessages(current?.messages);
		await prefetchBiliCacheSamples(convId, false, probe);
		const samples = getCachedBiliSamples(convId);
		if (!samples || samples.length === 0) return;
		const latest =
			typeof store.loadConversationAsync === "function"
				? await store.loadConversationAsync(cwd, targetId)
				: store.loadConversation(cwd, targetId);
		// 若文件已不存在（例如 enrich 等待期间被用户删除），不再回退 current 写回，防止已删会话复活
		if (!latest || !Array.isArray(latest.messages) || latest.messages.length === 0) return;
		const changed = applyBiliSamplesToAgyMessages(latest.messages, samples);
		if (!changed) return;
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
		.finally(() => {
			biliEnrichInFlight.delete(key);
		});
}

/**
 * 从当前回合的 transcript 中提取最近一次带 token 用量的 PLANNER_RESPONSE 与本轮已落盘累计用量及逐 step 明细
 * 当 opts.preSteer 为 true 时，若尾部最新一条 USER_INPUT 尚无任何 PLANNER_RESPONSE（刚写入插队消息），
 * 则跳过该尾部 USER_INPUT，提取插队前那一段的完整用量与分步明细。
 */
interface AgyTurnLiveCollected {
	latest: AgyMessageUsage;
	turnOutputTokens: number;
	turnUsage: AgyMessageUsage;
	stepItems: Array<{ step: AgyTurnStepUsage; totalInput: number; tsMs: number | null }>;
	turnStartMs: number | null;
	lastStepIndex: number;
}

/** 扫描 transcript 提取本轮最新用量、累计用量、逐 step 明细与本轮起始时间 */
function collectAgyTurnLiveUsage(
	convId: string,
	opts?: { preSteer?: boolean; maxStepIndex?: number },
): AgyTurnLiveCollected | null {
	const steps = readAgyTranscriptSteps(convId);
	let latest: AgyMessageUsage | null = null;
	let turnOutputTokens = 0;
	const turnUsage: AgyMessageUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	const stepItemsRev: Array<{ step: AgyTurnStepUsage; totalInput: number; tsMs: number | null }> = [];
	let skippedTrailingSteerInput = false;
	let turnStartMs: number | null = null;
	let lastStepIndex = -1;
	const hasMaxStepBound = typeof opts?.maxStepIndex === "number" && opts.maxStepIndex >= 0;
	for (let i = steps.length - 1; i >= 0; i--) {
		const st = steps[i];
		const stepIdx = typeof st?.step_index === "number" ? st.step_index : i;
		if (hasMaxStepBound && stepIdx > opts!.maxStepIndex!) {
			continue;
		}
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

/** 用本轮 transcript 的 token 签名构造 bili 会话反查探针 */
function buildAgyProbe(collected: AgyTurnLiveCollected): BiliSampleProbe {
	return {
		steps: collected.stepItems.map((x) => ({
			totalInput: x.totalInput,
			cacheReadTokens: x.step.cacheReadTokens,
			tsMs: x.tsMs,
		})),
		sinceMs: collected.turnStartMs,
	};
}

/** 基于本轮 transcript 构造反查探针并预取 bili 样本（供收尾补刷 await 后再读缓存融合） */
export async function prefetchAgyBiliSamples(
	convId: string,
	force = false,
	opts?: { preSteer?: boolean; maxStepIndex?: number },
): Promise<void> {
	const collected = collectAgyTurnLiveUsage(convId, opts);
	if (!collected) return;
	await prefetchBiliCacheSamples(convId, force, buildAgyProbe(collected));
}

/**
 * 从当前回合的 transcript 中提取最近一次带 token 用量的 PLANNER_RESPONSE 与本轮已落盘累计用量及逐 step 明细
 * 当 opts.preSteer 为 true 时，若尾部最新一条 USER_INPUT 尚无任何 PLANNER_RESPONSE（刚写入插队消息），
 * 则跳过该尾部 USER_INPUT，提取插队前那一段的完整用量与分步明细。
 */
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
	// 异步触发 bili 样本缓存刷新（带 token 签名探针以支持反查真实 bili 会话），并用当前缓存同步融合代理内部被折叠的子请求
	void prefetchBiliCacheSamples(convId, false, buildAgyProbe(collected));
	const biliSamples = getCachedBiliSamples(convId);
	const merged = mergeBiliInternalSteps(stepItems, biliSamples, turnStartMs);
	if (merged.extraInput > 0 || merged.extraCacheRead > 0 || merged.extraOutput > 0) {
		turnUsage.inputTokens = (turnUsage.inputTokens ?? 0) + merged.extraInput;
		turnUsage.cacheReadTokens = (turnUsage.cacheReadTokens ?? 0) + merged.extraCacheRead;
		turnUsage.outputTokens = (turnUsage.outputTokens ?? 0) + merged.extraOutput;
	}
	return { latest, turnOutputTokens, turnUsage, stepUsages: merged.stepUsages, lastStepIndex };
}

/**
 * 从 bili cache-samples 重建 codebuddy-acp 本轮的逐步用量。
 *
 * cb 的 ACP 只在回合结束发一条聚合 usage_update，无法区分每次调用；
 * bili samples 每条请求一条（含 captureId/captureRound），可还原逐次调用与被折叠的内部重发。
 * 同一 captureId 的最后一个 round 为最终返回（tail），其余 round 是被覆盖的中间轮次，标记 source="bili"。
 */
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
	// 按 captureId 分组，组内按 round 排序；每组最后一个 round 是最终返回（tail）。
	// 以 tail.at 判断本轮归属：请求样本必然晚于 user 消息，仅放宽 2s 容错时钟偏差；
	// 不能按单条样本过滤——上一轮中间轮次也早于本轮 user 消息，但整组 tail 属于上一轮。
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
	const groups = rawGroups.filter(
		(g) =>
			g[g.length - 1].at >= turnStartMs - TURN_START_TOLERANCE_MS &&
			(endMs === undefined || g[g.length - 1].at < endMs),
	);
	// 按各组 tail 时间排序，保持调用时间顺序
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
			// bili samples 的 acpTools 记录内部拦截工具，realTools 记录透传给宿主的工具；
			// 有则合并显示真实工具名，否则退回序号标签，与 agy 侧 formatStepToolLabel 口径一致。
			const fallbackLabel = isTail ? `请求 #${mainIdx}` : `bili 内部 #${s.captureRound ?? i + 1}`;
			const acpTools = Array.isArray(s.acpTools) ? s.acpTools.filter(Boolean) : [];
			const realTools = Array.isArray(s.realTools) ? s.realTools.filter(Boolean) : [];
			const tools = [...acpTools, ...realTools];
			stepUsages.push({
				label: formatStepToolLabel(tools, fallbackLabel),
				...(isTail ? {} : { source: "bili" as const }),
				inputTokens: input,
				outputTokens: s.output,
				cacheReadTokens: s.cached,
				cacheWriteTokens: 0,
			});
			inputTokens += input;
			outputTokens += s.output;
			cacheReadTokens += s.cached;
			// latest 取最后一个 tail（最近一次最终返回），用于实时展示单次调用缓存率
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

/**
 * 从当前回合的 transcript 中提取最近一条带 token 用量的 PLANNER_RESPONSE（用于实时展示单次请求缓存率）
 */
export function findLatestAgyStepUsage(convId: string): AgyMessageUsage | null {
	return findAgyTurnLiveUsage(convId)?.latest ?? null;
}

export interface AgyToolBackfillResult {
	/** 是否在当前回合 transcript 中匹配到了对应的 GENERIC 输出步骤 */
	found: boolean;
	/** 清洗并截断后的工具输出文本 */
	output: string;
}

/**
 * 从当前回合的 transcript 中查找最近一条匹配指定工具名与参数的输出（用于补全 ACP 未下发内容的工具结果）
 */
export function findLatestToolOutput(
	convId: string,
	toolName: string,
	args: Record<string, unknown> = {},
	options?: { requireAllSettled?: boolean },
): AgyToolBackfillResult {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return { found: false, output: "" };
	let turnStart = 0;
	for (let i = steps.length - 1; i >= 0; i--) {
		if (steps[i]?.type === "USER_INPUT") {
			turnStart = i + 1;
			break;
		}
	}
	const normPath = (v: unknown): string =>
		typeof v === "string" ? v.replace(/^"(.*)"$/, "$1").replace(/[\\/]+/g, "/") : "";
	const normNum = (v: unknown): number | null => {
		if (typeof v === "number" && Number.isFinite(v)) return v;
		if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
		return null;
	};
	const targetName = toolName.trim();
	const isReadTool = targetName === "read_file";
	const targetPath = normPath(args?.Path ?? args?.path);
	const targetStart = normNum(args?.StartLine ?? args?.startLine);
	const targetEnd = normNum(args?.EndLine ?? args?.endLine);

	// 非 read_file 工具提取可精确比对的标量入参（如 query / CommandLine / TaskId 等），区分同回合并发调用
	const scalarEntries = !isReadTool
		? Object.entries(args ?? {}).filter(
				([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
			)
		: [];

	const matchesTargetCall = (call: { name: string; args: Record<string, unknown> }): boolean => {
		if (targetName && targetName !== "tool" && call.name !== targetName) return false;
		if (isReadTool) {
			const tcPath = normPath(call.args?.Path ?? call.args?.path);
			if (targetPath && tcPath && tcPath !== targetPath) return false;
			const tcStart = normNum(call.args?.StartLine ?? call.args?.startLine);
			const tcEnd = normNum(call.args?.EndLine ?? call.args?.endLine);
			if (targetStart !== null && tcStart !== null && tcStart !== targetStart) return false;
			if (targetEnd !== null && tcEnd !== null && tcEnd !== targetEnd) return false;
		} else if (scalarEntries.length > 0) {
			const mismatch = scalarEntries.some(([k, v]) => call.args[k] !== undefined && call.args[k] !== v);
			if (mismatch) return false;
		}
		return true;
	};

	const pendingCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
	let matchedFound = false;
	let matchedOutput = "";
	for (let i = turnStart; i < steps.length; i++) {
		const st = steps[i];
		if (st?.type === "PLANNER_RESPONSE" && Array.isArray(st.tool_calls)) {
			for (const tc of st.tool_calls) {
				if (tc && tc.name) {
					// transcript.jsonl 中标量入参常带一层 JSON 字符串引号（如 "\"query\""），需与解析路径保持一致先做归一化
					const tcArgs = normalizeToolArgs(tc.args);
					pendingCalls.push({ name: String(tc.name), args: tcArgs });
				}
			}
		} else if (st?.type === "GENERIC" && pendingCalls.length > 0) {
			const paired = pendingCalls.shift();
			if (!paired || typeof st.content !== "string") continue;
			if (!matchesTargetCall(paired)) continue;
			matchedFound = true;
			const cleaned = cleanAgyToolOutput(st.content);
			if (cleaned) {
				matchedOutput =
					cleaned.length > MAX_BG_TOOL_OUTPUT_CHARS
						? `${cleaned.slice(0, MAX_BG_TOOL_OUTPUT_CHARS)}\n\n[内容过长，已截断]`
						: cleaned;
			} else {
				matchedOutput = "";
			}
		}
	}
	// 流式对账模式下，若同回合仍有同名同参调用尚未收到 GENERIC 结果，避免误用前一次完成结果提前关闭
	if (options?.requireAllSettled && pendingCalls.some((call) => matchesTargetCall(call))) {
		return { found: false, output: "" };
	}
	return { found: matchedFound, output: matchedOutput };
}

/**
 * 从当前回合的 transcript 中查找最近一条匹配的 read_file 工具输出（用于补全 ACP 未下发内容的 read_file 结果）
 */
export function findLatestReadFileOutput(convId: string, args: Record<string, unknown> = {}): string {
	return findLatestToolOutput(convId, "read_file", args).output;
}
