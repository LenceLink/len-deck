import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { createLogger } from "../../logger.js";
import { extractHookSystemMessage } from "../../domains/hook-observer.js";
import { inferHookPhase } from "../hook-stream-anchor.js";
import {
	findLatestToolOutput,
	findLatestUnclosedGenericOutput,
	getAgyTranscriptPath,
} from "../agy/agy-session-sync.js";
import { extractAgyToolOutput, type AgySessionUpdate, type AgyTurnState } from "./agy-acp-protocol.js";

const agyAcpLog = createLogger("driver-agy-acp");

const MAX_HOOK_TAIL_READ_BYTES = 256 * 1024;
/** 落盘滞后时的阶梯异步补扫间隔（毫秒），不阻塞流式吐字。 */
const HOOK_BACKFILL_DELAYS_MS = [150, 450, 1200] as const;

export { extractAgyToolOutput };

/** 清理 Hook 补扫定时器。 */
export function clearAgyHookRetryTimers(turn: { hookRetryTimers?: Set<ReturnType<typeof setTimeout>> }): void {
	if (!turn.hookRetryTimers || turn.hookRetryTimers.size === 0) return;
	for (const timer of turn.hookRetryTimers) {
		clearTimeout(timer);
	}
	turn.hookRetryTimers.clear();
}

/**
 * 流式期间对账未收到 ACP 结束事件的工具调用：仅在 transcript.jsonl 文件增长且已落盘对应完成记录时补发 onToolEnd。
 */
export function reconcilePendingAgyTools(turn: AgyTurnState): void {
	if (!turn.sink || !turn.sessionId || !turn.transcriptPath || turn.aborted || turn.completed) return;
	const pendingIds: string[] = [];
	for (const callId of turn.seenToolStarts) {
		if (!turn.seenToolEnds.has(callId)) pendingIds.push(callId);
	}
	if (pendingIds.length === 0) return;

	let size = 0;
	try {
		size = statSync(turn.transcriptPath).size;
	} catch {
		return;
	}
	if (size === turn.lastToolReconcileSize) return;
	turn.lastToolReconcileSize = size;

	for (const callId of pendingIds) {
		const meta = turn.toolCallMeta?.get(callId);
		if (!meta?.name) continue;
		const res = findLatestToolOutput(turn.sessionId, meta.name, meta.args, { requireAllSettled: true });
		if (!res.found) continue;
		turn.seenToolEnds.add(callId);
		turn.sink.onToolEnd(callId, { output: res.output || turn.pendingToolOutputs.get(callId) || "" });
	}
}

/**
 * 调度短周期阶梯异步补扫，捕获在 ACP 首帧之后才刷入 transcript.jsonl 的 Hook（如 PreInvocation）。
 */
export function scheduleAgyHookBackfill(turn: AgyTurnState): void {
	if (!turn.transcriptPath || turn.aborted || turn.completed) return;
	clearAgyHookRetryTimers(turn);
	const timers = (turn.hookRetryTimers ??= new Set<ReturnType<typeof setTimeout>>());
	for (const delayMs of HOOK_BACKFILL_DELAYS_MS) {
		const timer = setTimeout(() => {
			timers.delete(timer);
			if (turn.aborted || turn.completed || !turn.sink) return;
			turn.pendingHookCheck = true;
			const emitted = flushPendingAgyHookEvents(turn);
			if (emitted > 0) {
				clearAgyHookRetryTimers(turn);
			}
		}, delayMs);
		timer.unref?.();
		timers.add(timer);
	}
}

/**
 * 增量读取 transcript.jsonl 新增的完整行，将 agy Hook（如 PreInvocation）透传为标准工具流事件。
 */
export function flushPendingAgyHookEvents(turn: {
	sessionId?: string;
	transcriptPath?: string;
	transcriptOffset?: number;
	lastToolReconcileSize?: number;
	pendingHookCheck?: boolean;
	seenHookSteps?: Set<number>;
	sink: AgyTurnState["sink"];
}): number {
	if (!turn.pendingHookCheck || !turn.transcriptPath || !turn.sink) return 0;
	turn.pendingHookCheck = false;
	let size = 0;
	try {
		size = statSync(turn.transcriptPath).size;
	} catch {
		// 首轮文件落盘前可能因路由或目录切换锁定到旧候选路径，失败时按当前会话 ID 重解析一次
		const refreshedPath = turn.sessionId ? getAgyTranscriptPath(turn.sessionId) : "";
		if (!refreshedPath || refreshedPath === turn.transcriptPath) return 0;
		try {
			size = statSync(refreshedPath).size;
			turn.transcriptPath = refreshedPath;
		} catch {
			return 0;
		}
	}
	let offset = typeof turn.transcriptOffset === "number" && turn.transcriptOffset >= 0 ? turn.transcriptOffset : 0;
	if (size < offset) offset = 0;
	if (size <= offset) return 0;

	const readStart = size - offset > MAX_HOOK_TAIL_READ_BYTES ? size - MAX_HOOK_TAIL_READ_BYTES : offset;
	const readLen = size - readStart;
	const buf = Buffer.allocUnsafe(readLen);
	let bytesRead = 0;
	let fd: number | null = null;
	try {
		fd = openSync(turn.transcriptPath, "r");
		bytesRead = readSync(fd, buf, 0, readLen, readStart);
	} catch (error) {
		agyAcpLog.debug("agy_acp.hook.read_failed", {
			file: turn.transcriptPath,
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
	if (bytesRead <= 0) return 0;
	const slice = buf.subarray(0, bytesRead);
	const lastNewline = slice.lastIndexOf(0x0a);
	if (lastNewline < 0) return 0;

	// 仅推进到最后一个换行符之后，避免吞掉尚未写完的半行 JSON
	turn.transcriptOffset = readStart + lastNewline + 1;
	const chunk = slice.subarray(0, lastNewline).toString("utf-8");
	if (!chunk.includes("injected by a ")) return 0;

	const seen = (turn.seenHookSteps ??= new Set<number>());
	let emitted = 0;
	for (const line of chunk.split("\n")) {
		if (!line || !line.includes("injected by a ")) continue;
		let step: { step_index?: number; type?: string; content?: unknown; created_at?: unknown };
		try {
			step = JSON.parse(line);
		} catch {
			agyAcpLog.debug("agy_acp.hook.line_parse_skipped", { file: turn.transcriptPath });
			continue;
		}
		if (step.type !== "SYSTEM_MESSAGE") continue;
		const hook = extractHookSystemMessage(step.content);
		if (!hook) continue;
		const stepIdx = typeof step.step_index === "number" ? step.step_index : -1;
		if (stepIdx >= 0 && seen.has(stepIdx)) continue;
		if (stepIdx >= 0) seen.add(stepIdx);
		const callId = stepIdx >= 0 ? `agy-hook-tc-${stepIdx}` : `agy-hook-tc-${Date.now()}-${emitted}`;
		const parsedTs = typeof step.created_at === "string" ? Date.parse(step.created_at) : Number.NaN;
		const timestamp = Number.isFinite(parsedTs) ? parsedTs : undefined;
		if (typeof turn.sink.onHookEvent === "function") {
			turn.sink.onHookEvent({
				callId,
				hookEvent: hook.hookEvent,
				message: hook.message,
				timestamp,
				phase: inferHookPhase(hook.hookEvent),
			});
		} else {
			turn.sink.onToolStart(callId, "hook", { hook: hook.hookEvent });
			turn.sink.onToolEnd(callId, { output: hook.message });
		}
		emitted++;
	}
	return emitted;
}

/** 工具输出为空时的阶梯异步补扫（150ms → 400ms → 1000ms）。 */
export function scheduleAgyToolOutputBackfill(
	turn: AgyTurnState,
	callId: string,
	toolName: string,
	toolArgs: Record<string, unknown>,
	sink: NonNullable<AgyTurnState["sink"]>,
): void {
	const scheduleBackfill = (delayMs: number, attempt: number) => {
		const timer = setTimeout(() => {
			if (turn.aborted) return;
			const res = findLatestToolOutput(turn.sessionId, toolName, toolArgs, { requireAllSettled: true });
			if (res.output) {
				sink.onToolEnd(callId, { output: res.output });
			} else if (!res.found && attempt < 3) {
				scheduleBackfill(attempt === 1 ? 400 : 1000, attempt + 1);
			}
		}, delayMs);
		timer.unref?.();
	};
	scheduleBackfill(150, 1);
}

/** 从本地 transcript.jsonl 末尾读取最新一条 CHECKPOINT 记录。 */
export function readLatestAgyCheckpoint(sessionId: string): { stepIndex: number; content: string } {
	const transcriptPath = getAgyTranscriptPath(sessionId);
	if (!transcriptPath || !existsSync(transcriptPath)) {
		return { stepIndex: -1, content: "" };
	}
	try {
		const lines = readFileSync(transcriptPath, "utf8").split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line.startsWith("{")) continue;
			try {
				const obj = JSON.parse(line) as { type?: string; step_index?: number; content?: string };
				if (obj.type === "CHECKPOINT" && typeof obj.content === "string" && obj.content.trim()) {
					return {
						stepIndex: typeof obj.step_index === "number" ? obj.step_index : i,
						content: obj.content.trim(),
					};
				}
			} catch (error) {
				agyAcpLog.debug("agy_acp.checkpoint.line_parse_skipped", {
					sid: sessionId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	} catch (error) {
		agyAcpLog.warn("agy_acp.checkpoint.read_failed", {
			sid: sessionId,
			file: transcriptPath,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return { stepIndex: -1, content: "" };
}

/** 回合正常收尾前补发未结束工具并做 Hook 尾扫（PostInvocation / Stop）。 */
export function finalizeAgyTurn(turn: AgyTurnState): void {
	const sid = turn.sessionId;
	const sink = turn.sink;
	if (sink) {
		for (const callId of turn.seenToolStarts) {
			if (!turn.seenToolEnds.has(callId)) {
				turn.seenToolEnds.add(callId);
				let fallbackOut = turn.pendingToolOutputs.get(callId) || "";
				if (!fallbackOut && sid) {
					const meta = turn.toolCallMeta?.get(callId);
					if (meta?.name) {
						fallbackOut = findLatestToolOutput(sid, meta.name, meta.args, { requireAllSettled: true }).output;
					}
					if (!fallbackOut) {
						fallbackOut = findLatestUnclosedGenericOutput(sid);
					}
				}
				sink.onToolEnd(callId, { output: fallbackOut });
			}
		}
	}
	if (turn.transcriptPath) {
		turn.pendingHookCheck = true;
		flushPendingAgyHookEvents(turn);
	}
	clearAgyHookRetryTimers(turn);
}

/** 处理单条 ACP tool_call / tool_call_update 更新（含中间输出、elicitation 缓存回填与空输出补扫）。 */
export function dispatchAgyToolUpdate(
	driver: {
		completedElicitationOutputs: Map<string, { output: string; isError: boolean }>;
	},
	turn: AgyTurnState,
	update: AgySessionUpdate,
	sink: NonNullable<AgyTurnState["sink"]>,
): void {
	const kind = String(update.sessionUpdate ?? "");
	const flushDeferredSteersAfterText = () => {
		if (turn.inTextBlock && turn.deferredSteers && turn.deferredSteers.length > 0) {
			// 由 steer 模块注册的延迟落位队列在正文块结束时统一排空
			const pending = turn.deferredSteers.splice(0);
			if (turn.steerTailTimer) {
				clearTimeout(turn.steerTailTimer);
				turn.steerTailTimer = null;
			}
			for (const fn of pending) fn();
		}
	};
	if (kind === "tool_call") {
		flushDeferredSteersAfterText();
		turn.inTextBlock = false;
		turn.segmentHasOutput = true;
		turn.lastEmittedSteerPendingOutput = false;
		turn.currentTextBuf = "";
		turn.steerReplayBase = "";
		turn.steerReplayCursor = 0;
		const callId = String(update.toolCallId ?? `acp_call_${Date.now()}`);
		const toolName = String(update.name ?? update.title ?? "tool");
		const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
		if (!turn.toolCallMeta) turn.toolCallMeta = new Map();
		turn.toolCallMeta.set(callId, { name: toolName, args });
		if (!turn.seenToolStarts.has(callId)) {
			flushDeferredSteersAfterText();
			turn.inTextBlock = false;
			turn.seenToolStarts.add(callId);
			sink.onToolStart(callId, toolName, args);
		}
		return;
	}
	const callId = String(update.toolCallId ?? "");
	if (!callId) return;
	const status = String(update.status ?? "");
	if (status !== "completed" && status !== "failed") {
		if (!turn.seenToolStarts.has(callId)) {
			flushDeferredSteersAfterText();
			turn.inTextBlock = false;
			turn.seenToolStarts.add(callId);
			const toolName = String(update.name ?? update.title ?? "tool");
			const args = update.args ?? update.rawInput ?? {};
			sink.onToolStart(callId, toolName, args);
		}
		const partial = extractAgyToolOutput(update);
		if (partial) {
			const prevPartial = turn.pendingToolOutputs.get(callId) ?? "";
			if (partial !== prevPartial) {
				turn.pendingToolOutputs.set(callId, partial);
				const delta = prevPartial && partial.startsWith(prevPartial) ? partial.slice(prevPartial.length) : partial;
				if (delta) {
					sink.onToolUpdate?.(callId, delta);
					clearAgyHookRetryTimers(turn);
					turn.pendingHookCheck = true;
				}
			}
		}
		return;
	}
	if (!turn.seenToolStarts.has(callId)) {
		flushDeferredSteersAfterText();
		turn.inTextBlock = false;
		turn.seenToolStarts.add(callId);
		const toolName = String(update.name ?? update.title ?? "tool");
		const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
		if (!turn.toolCallMeta) turn.toolCallMeta = new Map();
		turn.toolCallMeta.set(callId, { name: toolName, args });
		sink.onToolStart(callId, toolName, args);
	}
	if (!turn.seenToolEnds.has(callId)) {
		turn.seenToolEnds.add(callId);
		let content = extractAgyToolOutput(update) || turn.pendingToolOutputs.get(callId) || "";
		let elicitError = false;
		const cachedElicit = driver.completedElicitationOutputs.get(callId);
		if (cachedElicit) {
			driver.completedElicitationOutputs.delete(callId);
			if (!content) {
				content = cachedElicit.output;
				elicitError = cachedElicit.isError;
			}
		}
		const cachedMeta = turn.toolCallMeta?.get(callId);
		const toolName = String(
			update.name ?? cachedMeta?.name ?? update.title ?? (update.kind === "read" ? "read_file" : ""),
		);
		const rawUpdateArgs =
			(update.args ?? update.rawInput) && typeof (update.args ?? update.rawInput) === "object"
				? ((update.args ?? update.rawInput) as Record<string, unknown>)
				: {};
		const toolArgs = Object.keys(rawUpdateArgs).length > 0 ? rawUpdateArgs : (cachedMeta?.args ?? {});
		if (!content && status === "completed" && turn.sessionId) {
			const backfill = findLatestToolOutput(turn.sessionId, toolName, toolArgs, { requireAllSettled: true });
			content = backfill.output;
			if (!backfill.found) {
				scheduleAgyToolOutputBackfill(turn, callId, toolName, toolArgs, sink);
			}
		}
		const rawObj =
			update.rawOutput && typeof update.rawOutput === "object"
				? (update.rawOutput as { exit_code?: number })
				: undefined;
		const isError =
			elicitError || status === "failed" || (typeof rawObj?.exit_code === "number" && rawObj.exit_code !== 0);
		sink.onToolEnd(callId, isError ? { error: content } : { output: content });
		clearAgyHookRetryTimers(turn);
		turn.pendingHookCheck = true;
	}
}
