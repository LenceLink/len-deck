import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "../../logger.js";
import { getAgyCliDataDirs, resolveAgyTranscriptPath } from "../../domains/agy-magpie-route.js";
import { parseCliPromptAttachments } from "../../domains/attachments.js";
import type { PromptAttachment, UiContentBlock, UiMessage } from "../../protocol.js";
import type { UniversalConversation, UniversalConversationStats } from "../universal-types.js";
const agySyncLog = createLogger("agy-session-sync");
export const MAX_BG_TOOL_OUTPUT_CHARS = 16000;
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
	/* 返回全局所有工作区下非 agy-*（如 uconv-*）会话已绑定的 driverSessionId，防止跨工作区重复生成 agy-* 镜像 */
	getGlobalDriverSessionIds?: () => Set<string>;
	loadConversation(cwd: string, convId: string, opts?: { allowSiblingEngines?: boolean }): AgySyncedConversation | null;
	/* 可选异步版会话读取：存在时在 scheduleAgyBiliEnrich 中优先使用，缺失时降级回同步方法兼容旧 mock */
	loadConversationAsync?: (cwd: string, convId: string) => Promise<AgySyncedConversation | null>;
	saveConversation(cwd: string, conv: UniversalConversation): void;
}
export interface AgyTranscriptToolCall {
	name?: unknown;
	args?: unknown;
}
export interface AgyTranscriptStep {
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
/* 从 agy transcript 的 PLANNER_RESPONSE step.status 推导 stopReason： - agy 在流式输出中途被重启或取消打断时，会把半截输出落盘为 status="CANCELED"； - 显式映射为 stopReason，避免重启续跑检查将其误判为已正常完成的最终回复。 */
export function extractAgyStepStopReason(step: Pick<AgyTranscriptStep, "status">): string | undefined {
	const status = typeof step.status === "string" ? step.status.trim().toUpperCase() : "";
	if (status === "CANCELED" || status === "CANCELLED" || status === "ABORTED") return "cancelled";
	if (status === "ERROR" || status === "FAILED") return "error";
	return undefined;
}
export function extractSystemPrompt(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const contentMatch = trimmed.match(/\[Message\][^\n]*?\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/);
	if (contentMatch && contentMatch[1]) return contentMatch[1].trim();
	return trimmed
		.replace(/^[\s\S]*?<SYSTEM_MESSAGE>\s*/i, "")
		.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "")
		.trim();
}
/* 从 agy transcript 的 PLANNER_RESPONSE step 提取 token 用量 */
export function extractAgyStepUsage(step: AgyTranscriptStep | null | undefined): AgyMessageUsage | null {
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
/* 从解析后的消息列表汇总会话 stats（tokens / lastModel / contextUsage） */
export function extractUserPromptParts(raw: unknown): { text: string; attachments: PromptAttachment[] } {
	if (typeof raw !== "string") return { text: "", attachments: [] };
	const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
	const body = (m ? m[1] : raw).trim();
	return parseCliPromptAttachments(body);
}
export function extractUserPrompt(raw: unknown): string {
	return extractUserPromptParts(raw).text;
}
export function normalizeToolArgs(rawArgs: unknown): Record<string, unknown> {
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
/* 根据 transcript.jsonl 的步骤尾部与未闭环工具调用，判断外部原生 agy 会话当前是否仍在执行中。 带时间新鲜度护栏，防止外部进程异常退出后永久停留在“工作中”。 */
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
	if (pendingToolCallCount > 0) return ageMs <= AGY_WORKING_ACTIVE_WINDOW_MS;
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
		if (typeof lastStep.content === "string" && lastStep.content.trim().length > 0) return false;
		if (rawStatus === "DONE") return false;
		return true;
	}
	return false;
}
/* 统计 transcript 中尚未闭环的工具调用数（与 parseTranscriptWithWatermark 的 pendingToolCallIds 规则一致）。 */
export function countPendingAgyToolCalls(steps: ReadonlyArray<AgyTranscriptStep>): number {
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
/* 轻量判定指定原生 agy 会话当前是否仍在工作中：复用 transcript 步骤缓存，不重建消息列表。 供会话打开/轮询在文件指纹未变时仍能刷新 externalWorking 展示态。 */
export function isAgyConversationWorking(convId: string, nowMs = Date.now()): boolean {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return false;
	return isAgyTranscriptWorking(steps, countPendingAgyToolCalls(steps), nowMs);
}
export function getAgyTranscriptPath(convId: string, preferredCliDataDir?: string): string {
	return resolveAgyTranscriptPath(convId, "transcript.jsonl", undefined, preferredCliDataDir);
}
export interface AgyTranscriptFingerprintInfo {
	fingerprint: string;
	logPath: string;
	mtimeMs: number;
	size: number;
}
/* 计算 agy 会话 transcript.jsonl 与 transcript_full.jsonl 的联合文件指纹（mtimeMs + size）。 任一文件有字节改动或增删时指纹即变化，用于切会话与轮询时快速跳过无变化的全量重解析。 */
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
/* 增量读取 JSONL 文件新增字节（E-05）： - 若文件发生轮转（ino 变化）、截断（size < prevOffset）、等长改写（size === prevOffset 且 mtimeMs 变化） 或原地覆写中间内容（头/旧尾签名不匹配），自动回退从偏移 0 全量重读； - 未以换行符结束的尾部半行仅在无法 JSON.parse 时暂存 carry，待下次追加拼回，避免半行丢步骤。 */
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
			if (curHead !== prevMeta.headSig || curTail !== prevMeta.tailSig) reset = true;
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
export function applyTranscriptLines(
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
/* 读取并按 step_index 去重排序的 transcript 步骤列表；若存在被截断字段则按需从 transcript_full.jsonl 补全。 按 logPath 维护字节偏移增量缓存（E-05），追加行只读增量部分；文件轮转/截断时自动回退全量重读。 */
export function readAgyTranscriptSteps(convId: string): AgyTranscriptStep[] {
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
