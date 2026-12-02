import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { normalizePathKey } from "../client-state.js";
import type { UiContentBlock, UiMessage } from "../protocol.js";
import type { UniversalConversation, UniversalConversationStats } from "./universal-types.js";
import { cleanAgyToolOutput } from "./drivers/agy.js";
import { getBillionContextProxyState } from "./billion-context-proxy.js";

const SYNC_TTL_MS = 5000;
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
	saveConversation(cwd: string, conv: UniversalConversation): void;
}

interface AgyTranscriptToolCall {
	name?: unknown;
	args?: unknown;
}

interface AgyTranscriptStep {
	step_index?: number;
	type?: string;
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

/**
 * 提取由 Hook（如 PreInvocation / PostInvocation / PreToolUse 等）注入的 SYSTEM_MESSAGE
 */
export function extractHookSystemMessage(content: unknown): { hookEvent: string; message: string } | null {
	if (typeof content !== "string" || !content.trim()) return null;
	const match = content.match(
		/The following system message was injected by a ([A-Za-z0-9_.-]+) hook:\s*([\s\S]*?)(?:\s*<\/SYSTEM_MESSAGE>|$)/i,
	);
	if (!match) return null;
	const hookEvent = match[1].trim();
	const message = match[2].trim();
	if (!hookEvent || !message) return null;
	return { hookEvent, message };
}

/**
 * 构造 Hook 注入事件的工具调用 + 工具结果消息对，使其自然嵌入当前轮次的工作流时间线中并支持折叠查看
 */
function buildHookUiMessages(
	idPrefix: string,
	stepIdx: number,
	hook: { hookEvent: string; message: string },
	ts: number,
): AgyUiMessage[] {
	const callId = `${idPrefix}-hook-tc-${stepIdx}`;
	const args = { hook: hook.hookEvent };
	return [
		{
			id: `${idPrefix}-hook-a-${stepIdx}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "hook",
					arguments: args,
					argumentsText: JSON.stringify(args, null, 2),
				},
			],
			timestamp: ts,
		},
		{
			id: `${idPrefix}-hook-tr-${stepIdx}`,
			role: "toolResult",
			toolCallId: callId,
			content: [{ type: "text", text: hook.message }],
			isError: false,
			timestamp: ts,
		},
	];
}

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
	for (const msg of messages) {
		if (!msg || msg.role !== "assistant") continue;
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

function agyHomeDir(): string {
	return join(homedir(), ".gemini", "antigravity-cli");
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
					} catch {
						return decodeURIComponent(u.slice("file://".length));
					}
				}
				return u;
			});
	} catch {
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

function parseTranscriptWithWatermark(convId: string): { messages: AgyUiMessage[]; maxStepIndex: number } {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return { messages: [], maxStepIndex: -1 };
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
				blocks.push({ type: "thinking", thinking: step.thinking.trim() });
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
	return { messages, maxStepIndex };
}

/**
 * 基于 transcript.jsonl 权威全量重建单个原生 agy 会话的消息与统计，保留已有计时指标与 bili 样本融合结果
 */
export function rebuildAgyConversationFromTranscript(
	convId: string,
	existing?: AgySyncedConversation | null,
): { messages: AgyUiMessage[]; maxStepIndex: number; lastModel?: string; stats: AgyConversationStats } | null {
	if (!convId) return null;
	const { messages, maxStepIndex } = parseTranscriptWithWatermark(convId);
	if (messages.length === 0 && maxStepIndex < 0) return null;
	if (existing?.messages?.length) {
		preserveAgyMessageMetrics(messages, existing.messages);
		preserveAgyAttachmentCards(messages, existing.messages);
	}
	const cachedBiliSamples = biliSamplesCache.get(convId)?.samples;
	if (cachedBiliSamples && cachedBiliSamples.length > 0) {
		applyBiliSamplesToAgyMessages(messages, cachedBiliSamples);
	}
	const { lastModel, stats } = buildAgyStatsFromMessages(messages, existing?.stats);
	return { messages, maxStepIndex, lastModel, stats };
}

/**
 * 返回指定 Antigravity 会话对应的 transcript.jsonl 文件路径
 */
export function getAgyTranscriptPath(convId: string): string {
	if (typeof convId !== "string" || !convId) return "";
	return join(agyHomeDir(), "brain", convId, ".system_generated", "logs", "transcript.jsonl");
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
	} catch {}
	return {
		fingerprint: `${st.mtimeMs}:${st.size}|${fullMtimeMs}:${fullSize}`,
		logPath,
		mtimeMs: Math.max(st.mtimeMs, fullMtimeMs),
		size: st.size + fullSize,
	};
}

/**
 * 读取并按 step_index 去重排序的 transcript 步骤列表；若存在被截断字段则按需从 transcript_full.jsonl 补全
 */
function readAgyTranscriptSteps(convId: string): AgyTranscriptStep[] {
	const logPath = getAgyTranscriptPath(convId);
	if (!logPath || !existsSync(logPath)) return [];
	let raw = "";
	try {
		raw = readFileSync(logPath, "utf-8");
	} catch {
		return [];
	}
	const seenStepMap = new Map<number | string, AgyTranscriptStep>();
	let hasTruncated = false;
	let lastNumericStep = -1;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || !trimmed.startsWith("{")) continue;
		let step: AgyTranscriptStep;
		try {
			step = JSON.parse(trimmed) as AgyTranscriptStep;
		} catch {
			continue;
		}
		if (Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0) {
			hasTruncated = true;
		}
		if (typeof step.step_index === "number") {
			if (step.step_index <= lastNumericStep) {
				// 发生回滚或分支重写（step_index 回退）时，清除旧分支中 >= 当前步号的残留步骤，防止幽灵步骤混入新轮次
				for (const k of [...seenStepMap.keys()]) {
					if (typeof k === "number" && k >= step.step_index) {
						seenStepMap.delete(k);
					}
				}
			}
			lastNumericStep = step.step_index;
			seenStepMap.set(step.step_index, step);
		} else {
			seenStepMap.set(`_anon_${seenStepMap.size}`, step);
		}
	}
	// 仅在 compact transcript 出现 truncated_fields 时才读取完整日志按 step_index 补全
	if (hasTruncated) {
		const fullPath = join(agyHomeDir(), "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");
		if (existsSync(fullPath)) {
			try {
				const fullRaw = readFileSync(fullPath, "utf-8");
				for (const line of fullRaw.split(/\r?\n/)) {
					const trimmed = line.trim();
					if (!trimmed || !trimmed.startsWith("{")) continue;
					let fullStep: AgyTranscriptStep;
					try {
						fullStep = JSON.parse(trimmed) as AgyTranscriptStep;
					} catch {
						continue;
					}
					if (typeof fullStep.step_index === "number") {
						const existing = seenStepMap.get(fullStep.step_index);
						if (
							existing &&
							Array.isArray(existing.truncated_fields) &&
							existing.truncated_fields.length > 0 &&
							(!existing.created_at || !fullStep.created_at || existing.created_at === fullStep.created_at)
						) {
							seenStepMap.set(fullStep.step_index, fullStep);
						}
					}
				}
			} catch {}
		}
	}
	return [...seenStepMap.values()].sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));
}

export interface FindAgyTurnWatermarkOptions {
	minStepIndex?: number;
	lastAssistantText?: string;
	existingMessageIds?: string[];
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
	const startPos = Math.max(0, lastUserPos);
	// 若给出了本轮最终文本，优先在最后一轮内匹配，未命中则向前全局倒序搜索，防止外部已追加多轮时跳过中间对话
	if (targetText) {
		for (let i = startPos; i < steps.length; i++) {
			const st = steps[i];
			if (st?.type === "PLANNER_RESPONSE" && typeof st.content === "string" && st.content.trim() === targetText) {
				const idx = st.step_index ?? i;
				if (idx >= minStep) return idx;
			}
		}
		// 流式单轮内若拼接了多段回复（如后台任务续跑前的进度提示 + 最终结论），按末尾段落后缀倒序匹配最终 PLANNER_RESPONSE
		for (let i = steps.length - 1; i >= startPos; i--) {
			const st = steps[i];
			if (st?.type !== "PLANNER_RESPONSE" || typeof st.content !== "string") continue;
			const seg = st.content.trim();
			if (seg && targetText.length > seg.length && targetText.endsWith(seg)) {
				const idx = st.step_index ?? i;
				if (idx >= minStep) return idx;
			}
		}
		// 跨多轮场景：向前全局倒序匹配，确保不会跳过外部端新增的中间轮次
		for (let i = startPos - 1; i >= 0; i--) {
			const st = steps[i];
			if (st?.type !== "PLANNER_RESPONSE" || typeof st.content !== "string") continue;
			const seg = st.content.trim();
			if (seg && (seg === targetText || (targetText.length > seg.length && targetText.endsWith(seg)))) {
				const idx = st.step_index ?? i;
				if (idx >= minStep) return idx;
			}
		}
	}
	// 若已有来自 agy 同步的消息 ID，直接取最大步号作为精确水位线，避免兜底落到最新一轮吞掉中间对话
	if (Array.isArray(opts.existingMessageIds) && opts.existingMessageIds.length > 0) {
		let maxExistingStep = -1;
		for (const id of opts.existingMessageIds) {
			const m = /^agy-(?:wakeup-)?(?:u|a|tr|cmp|sys)-(\d+)$/.exec(id || "");
			if (!m) continue;
			const num = Number(m[1]);
			if (Number.isFinite(num) && num <= transcriptMaxStep && num > maxExistingStep) {
				maxExistingStep = num;
			}
		}
		if (maxExistingStep >= minStep && maxExistingStep >= 0) {
			return maxExistingStep;
		}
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
				blocks.push({ type: "thinking", thinking: step.thinking.trim() });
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
				messages.push({
					id: `agy-wakeup-a-${stepIdx}`,
					role: "assistant",
					content: blocks,
					timestamp: ts,
					...(stepModel ? { model: stepModel } : {}),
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
	const dbPath = join(agyHomeDir(), "conversation_summaries.db");
	if (!existsSync(dbPath)) return [];
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		const row = db
			.prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
			.get(convId) as { workspace_uris?: string } | undefined;
		const workspaces = row ? parseWorkspacePath(row.workspace_uris) : [];
		// 仅当主工作区（首项）为 pi-quick-ask 时判定为随手问；预挂载场景下主会话的附加工作区需过滤掉
		if (workspaces.length > 0 && isQuickAskWorkspace(workspaces[0])) return [];
		return workspaces.filter((ws) => !isQuickAskWorkspace(ws));
	} catch {
		return [];
	} finally {
		try {
			db?.close();
		} catch {}
	}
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
	existingConvs: ReadonlyArray<{ id: string; driverSessionId?: string }> = [],
	engine = "agy",
): boolean {
	const normCwd = normalizePathKey(cwd);
	const cacheKey = `${engine}:${normCwd}`;
	const now = Date.now();
	const prev = lastSyncAt.get(cacheKey) ?? 0;
	if (now - prev < SYNC_TTL_MS) return false;
	lastSyncAt.set(cacheKey, now);

	const dbPath = join(agyHomeDir(), "conversation_summaries.db");
	if (!existsSync(dbPath)) return false;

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

	let rows: ConversationSummaryRow[] = [];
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
		rows = [...rootRows, ...subRows];
	} catch {
		return false;
	} finally {
		try {
			db?.close();
		} catch {}
	}

	const deletedIds = typeof store?.getDeletedAgyIds === "function" ? store.getDeletedAgyIds(cwd) : new Set<string>();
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

		const logPath = join(agyHomeDir(), "brain", convId, ".system_generated", "logs", "transcript.jsonl");
		let logMtime = 0;
		try {
			if (existsSync(logPath)) logMtime = Math.floor(statSync(logPath).mtimeMs);
		} catch {}
		const updatedAt = Math.max(row.last_modified_time ? Date.parse(row.last_modified_time) || 0 : 0, logMtime) || now;
		const existing = store.loadConversation(cwd, targetId);
		if (existing && existing.syncVersion === SYNC_SCHEMA_VERSION && existing.updatedAt >= updatedAt) {
			// 对近 24 小时内活跃但尚未拉过 bili 样本的外部会话，在后台补一次样本融合（不阻塞同步）
			if (now - updatedAt < 24 * 3600_000 && !biliSamplesCache.has(convId)) {
				scheduleAgyBiliEnrich(cwd, targetId, convId, store);
			}
			continue;
		}

		const { messages, maxStepIndex } = parseTranscriptWithWatermark(convId);
		if (existing) {
			preserveAgyMessageMetrics(messages, existing.messages);
			preserveAgyAttachmentCards(messages, existing.messages);
		}
		const cachedBiliSamples = biliSamplesCache.get(convId)?.samples;
		if (cachedBiliSamples && cachedBiliSamples.length > 0) {
			applyBiliSamplesToAgyMessages(messages, cachedBiliSamples);
		}
		const createdAt = messages.length > 0 ? (messages[0].timestamp ?? updatedAt) : updatedAt;
		const { lastModel, stats } = buildAgyStatsFromMessages(messages, existing?.stats);
		const firstPromptText = (() => {
			const firstUser = messages.find((m) => m.role === "user");
			const blk = firstUser?.content?.find((b) => b.type === "text") as { text?: string } | undefined;
			const firstLine = (blk?.text ?? "").split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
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
		if (st?.type === "GENERIC" && typeof st.content === "string" && st.content.includes("Tool is running as a background task")) {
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

interface BiliCacheSample {
	seq: number;
	at: number;
	input: number;
	cached: number;
	output: number;
	unk?: boolean;
	captureId?: string;
	captureRound?: number;
	acpTools?: string[];
	realTools?: string[];
}

interface BiliSamplesCacheEntry {
	samples: BiliCacheSample[];
	fetchedAt: number;
	cooldownUntil: number;
	inFlight?: Promise<void>;
}

const BILI_SAMPLES_TTL_MS = 800;
const BILI_SAMPLES_ERR_COOLDOWN_MS = 5000;
const BILI_UNREACHABLE_COOLDOWN_MS = 60_000;
const biliSamplesCache = new Map<string, BiliSamplesCacheEntry>();
const biliEnrichInFlight = new Set<string>();
let biliUnreachableUntil = 0;

/** 解析本机 bili 管理接口基址：优先显式 PI_BILI_URL，其次复用当前活跃 bili 代理端口，最后兜底 18788 */
export function getBiliAdminBaseUrl(): string {
	const envUrl = process.env.PI_BILI_URL?.trim();
	if (envUrl) return envUrl.replace(/\/+$/, "");
	const activePort = getBillionContextProxyState().port;
	if (activePort > 0) return `http://127.0.0.1:${activePort}`;
	return "http://127.0.0.1:18788";
}

/**
 * 读取本地内存缓存中的 bili 样本列表（未命中返回空数组）
 */
export function getCachedBiliSamples(convId: string): BiliCacheSample[] {
	return biliSamplesCache.get(convId)?.samples ?? [];
}

/**
 * 异步预取指定会话在 bili 中的全量上游缓存样本（短超时、失败静默降级，不阻塞主流程）
 */
export function prefetchBiliCacheSamples(convId: string, force = false): Promise<void> {
	if (!convId) return Promise.resolve();
	const now = Date.now();
	if (!force && now < biliUnreachableUntil) return Promise.resolve();
	let entry = biliSamplesCache.get(convId);
	if (!entry) {
		entry = { samples: [], fetchedAt: 0, cooldownUntil: 0 };
		biliSamplesCache.set(convId, entry);
	}
	if (entry.inFlight) return entry.inFlight;
	if (!force && now < entry.cooldownUntil) return Promise.resolve();
	if (!force && now - entry.fetchedAt < BILI_SAMPLES_TTL_MS) return Promise.resolve();
	const url = `${getBiliAdminBaseUrl()}/__bili/cache-samples?session=${encodeURIComponent(convId)}`;
	// 大会话收尾阶段主线程可能短暂同步阻塞，超时放宽到 3000ms 避免误杀本机回环请求
	const task = fetch(url, { signal: AbortSignal.timeout(3000) })
		.then(async (resp) => {
			biliUnreachableUntil = 0;
			if (!resp.ok) {
				entry.cooldownUntil = Date.now() + BILI_SAMPLES_ERR_COOLDOWN_MS;
				return;
			}
			const data = (await resp.json()) as { samples?: unknown };
			if (Array.isArray(data?.samples)) {
				entry.samples = data.samples.filter(
					(s): s is BiliCacheSample =>
						Boolean(s && typeof s === "object" && typeof (s as BiliCacheSample).input === "number"),
				);
			}
			entry.fetchedAt = Date.now();
			entry.cooldownUntil = 0;
		})
		.catch(() => {
			const failedAt = Date.now();
			entry.cooldownUntil = failedAt + BILI_SAMPLES_ERR_COOLDOWN_MS;
			biliUnreachableUntil = failedAt + BILI_UNREACHABLE_COOLDOWN_MS;
		})
		.finally(() => {
			if (entry.inFlight === task) entry.inFlight = undefined;
		});
	entry.inFlight = task;
	return task;
}

/** 将单次模型请求并发调用的工具名完整拼接为缓存步骤标签 */
function formatStepToolLabel(toolNames: string[], fallback = "回复"): string {
	const names = toolNames.filter(Boolean);
	return names.length > 0 ? names.join(" + ") : fallback;
}

/** 按时间与精确 token 签名，将 bili 代理内部多轮循环中被 agy 覆盖的子请求补回本轮 stepUsages */
export function mergeBiliInternalSteps(
	agySteps: Array<{ step: AgyTurnStepUsage; totalInput: number; tsMs: number | null }>,
	samples: BiliCacheSample[],
	turnStartMs: number | null,
	usedGroups: Set<string> = new Set<string>(),
): { stepUsages: AgyTurnStepUsage[]; extraInput: number; extraCacheRead: number; extraOutput: number } {
	if (agySteps.length === 0 || samples.length === 0) {
		return {
			stepUsages: agySteps.map((x) => x.step),
			extraInput: 0,
			extraCacheRead: 0,
			extraOutput: 0,
		};
	}
	// 仅保留发生过代理内部循环的多轮 captureId 组（轮数 >= 2）
	const byCapture = new Map<string, BiliCacheSample[]>();
	for (const s of samples) {
		if (!s.captureId) continue;
		let list = byCapture.get(s.captureId);
		if (!list) {
			list = [];
			byCapture.set(s.captureId, list);
		}
		list.push(s);
	}
	const multiGroups: Array<{ id: string; rounds: BiliCacheSample[]; tail: BiliCacheSample }> = [];
	const singleAcpGroups: Array<{ id: string; tail: BiliCacheSample }> = [];
	for (const [id, list] of byCapture) {
		list.sort((a, b) => (a.captureRound ?? 0) - (b.captureRound ?? 0) || a.seq - b.seq);
		const tail = list[list.length - 1];
		if (turnStartMs !== null && tail.at < turnStartMs - 15_000) continue;
		if (list.length >= 2) {
			multiGroups.push({ id, rounds: list, tail });
		} else if (Array.isArray(tail.acpTools) && tail.acpTools.some(Boolean)) {
			// 单轮并发调用 bili 内部工具（如 compress + run_command）时，保留用于给对应步骤补全标签
			singleAcpGroups.push({ id, tail });
		}
	}
	multiGroups.sort((a, b) => a.tail.at - b.tail.at);
	singleAcpGroups.sort((a, b) => a.tail.at - b.tail.at);

	const appendAcpToolsLabel = (step: AgyTurnStepUsage, acpTools?: string[]): AgyTurnStepUsage => {
		const tools = Array.isArray(acpTools) ? Array.from(new Set(acpTools.filter(Boolean))) : [];
		if (tools.length === 0) return step;
		const existing = new Set(step.label.split(" + "));
		const extra = tools.filter((t) => !existing.has(t));
		if (extra.length === 0) return step;
		return { ...step, label: `${step.label} + ${extra.join(" + ")}` };
	};

	const merged: AgyTurnStepUsage[] = [];
	let extraInput = 0;
	let extraCacheRead = 0;
	let extraOutput = 0;

	for (const item of agySteps) {
		const matched = multiGroups.find((g) => {
			if (usedGroups.has(g.id)) return false;
			if (g.tail.input !== item.totalInput || g.tail.cached !== item.step.cacheReadTokens) return false;
			if (item.tsMs !== null && Math.abs(g.tail.at - item.tsMs) > 120_000) return false;
			return true;
		});
		if (matched) {
			usedGroups.add(matched.id);
			for (let i = 0; i < matched.rounds.length - 1; i++) {
				const r = matched.rounds[i];
				if (r.input <= 0) continue;
				const cached = Math.max(0, Math.min(r.cached, r.input));
				const nonCachedIn = Math.max(0, r.input - cached);
				const outTok = Math.max(0, r.output || 0);
				const tools = Array.isArray(r.acpTools) ? r.acpTools.filter(Boolean) : [];
				const label = formatStepToolLabel(tools, "内部循环");
				merged.push({
					label,
					source: "bili",
					inputTokens: nonCachedIn,
					outputTokens: outTok,
					cacheReadTokens: cached,
					cacheWriteTokens: 0,
				});
				extraInput += nonCachedIn;
				extraCacheRead += cached;
				extraOutput += outTok;
			}
			merged.push(appendAcpToolsLabel(item.step, matched.tail.acpTools));
			continue;
		}
		const singleMatched = singleAcpGroups.find((g) => {
			if (usedGroups.has(g.id)) return false;
			if (g.tail.input !== item.totalInput || g.tail.cached !== item.step.cacheReadTokens) return false;
			if (item.tsMs !== null && Math.abs(g.tail.at - item.tsMs) > 120_000) return false;
			return true;
		});
		if (singleMatched) {
			usedGroups.add(singleMatched.id);
			merged.push(appendAcpToolsLabel(item.step, singleMatched.tail.acpTools));
		} else {
			merged.push(item.step);
		}
	}
	return { stepUsages: merged, extraInput, extraCacheRead, extraOutput };
}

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
 * 后台异步拉取外部 agy 会话的 bili 缓存样本并在有新增融合结果时回写会话与累计统计（失败静默降级）
 */
function scheduleAgyBiliEnrich(cwd: string, targetId: string, convId: string, store: AgySessionSyncStore): void {
	const key = `${cwd}:${targetId}`;
	if (biliEnrichInFlight.has(key)) return;
	biliEnrichInFlight.add(key);
	void prefetchBiliCacheSamples(convId)
		.then(() => {
			const samples = biliSamplesCache.get(convId)?.samples;
			if (!samples || samples.length === 0) return;
			const current = store.loadConversation(cwd, targetId);
			if (!current || !Array.isArray(current.messages) || current.messages.length === 0) return;
			const changed = applyBiliSamplesToAgyMessages(current.messages, samples);
			if (!changed) return;
			const { lastModel, stats } = buildAgyStatsFromMessages(current.messages, current.stats);
			store.saveConversation(cwd, {
				...current,
				...(lastModel ? { lastModel } : {}),
				stats,
			} as unknown as UniversalConversation);
		})
		.catch(() => {})
		.finally(() => {
			biliEnrichInFlight.delete(key);
		});
}

/**
 * 从当前回合的 transcript 中提取最近一次带 token 用量的 PLANNER_RESPONSE 与本轮已落盘累计用量及逐 step 明细
 * 当 opts.preSteer 为 true 时，若尾部最新一条 USER_INPUT 尚无任何 PLANNER_RESPONSE（刚写入插队消息），
 * 则跳过该尾部 USER_INPUT，提取插队前那一段的完整用量与分步明细。
 */
export function findAgyTurnLiveUsage(
	convId: string,
	opts?: { preSteer?: boolean },
): { latest: AgyMessageUsage; turnOutputTokens: number; turnUsage: AgyMessageUsage; stepUsages: AgyTurnStepUsage[] } | null {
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
	for (let i = steps.length - 1; i >= 0; i--) {
		const st = steps[i];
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
			if (!latest) latest = usage;
		}
	}
	if (!latest) return null;
	// 异步触发 bili 样本缓存刷新，并用当前缓存同步融合代理内部被折叠的子请求
	void prefetchBiliCacheSamples(convId);
	const biliSamples = biliSamplesCache.get(convId)?.samples ?? [];
	const merged = mergeBiliInternalSteps(stepItemsRev.reverse(), biliSamples, turnStartMs);
	if (merged.extraInput > 0 || merged.extraCacheRead > 0 || merged.extraOutput > 0) {
		turnUsage.inputTokens = (turnUsage.inputTokens ?? 0) + merged.extraInput;
		turnUsage.cacheReadTokens = (turnUsage.cacheReadTokens ?? 0) + merged.extraCacheRead;
		turnUsage.outputTokens = (turnUsage.outputTokens ?? 0) + merged.extraOutput;
	}
	return { latest, turnOutputTokens, turnUsage, stepUsages: merged.stepUsages };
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
	const samples = biliSamplesCache.get(convId)?.samples ?? [];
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

/**
 * 从当前回合的 transcript 中查找最近一条匹配的 read_file 工具输出（用于补全 ACP 未下发内容的 read_file 结果）
 */
export function findLatestReadFileOutput(convId: string, args: Record<string, unknown> = {}): string {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return "";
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
	const targetPath = normPath(args?.Path ?? args?.path);
	const targetStart = normNum(args?.StartLine ?? args?.startLine);
	const targetEnd = normNum(args?.EndLine ?? args?.endLine);
	const pendingCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
	let matchedOutput = "";
	for (let i = turnStart; i < steps.length; i++) {
		const st = steps[i];
		if (st?.type === "PLANNER_RESPONSE" && Array.isArray(st.tool_calls)) {
			for (const tc of st.tool_calls) {
				if (tc && tc.name) {
					const tcArgs = tc.args && typeof tc.args === "object" ? (tc.args as Record<string, unknown>) : {};
					pendingCalls.push({ name: String(tc.name), args: tcArgs });
				}
			}
		} else if (st?.type === "GENERIC" && pendingCalls.length > 0) {
			const paired = pendingCalls.shift();
			if (paired?.name !== "read_file" || typeof st.content !== "string") continue;
			const tcPath = normPath(paired.args?.Path ?? paired.args?.path);
			if (targetPath && tcPath && tcPath !== targetPath) continue;
			const tcStart = normNum(paired.args?.StartLine ?? paired.args?.startLine);
			const tcEnd = normNum(paired.args?.EndLine ?? paired.args?.endLine);
			if (targetStart !== null && tcStart !== null && tcStart !== targetStart) continue;
			if (targetEnd !== null && tcEnd !== null && tcEnd !== targetEnd) continue;
			const cleaned = cleanAgyToolOutput(st.content);
			if (cleaned) {
				matchedOutput =
					cleaned.length > MAX_BG_TOOL_OUTPUT_CHARS
						? `${cleaned.slice(0, MAX_BG_TOOL_OUTPUT_CHARS)}\n\n[内容过长，已截断]`
						: cleaned;
			}
		}
	}
	return matchedOutput;
}
