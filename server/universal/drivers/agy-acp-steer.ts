import type { PromptAttachment } from "../../protocol.js";
import type { AcpConnection, AcpPromptResult } from "../acp/index.js";
import type { AcpTurnRuntime } from "../acp/acp-session-slot.js";
import {
	buildAgyPromptBlocks,
	extractAgyToolOutput,
	type AgySessionUpdate,
	type AgyTurnState,
} from "./agy-acp-protocol.js";
import {
	clearAgyHookRetryTimers,
	dispatchAgyToolUpdate,
	flushPendingAgyHookEvents,
	reconcilePendingAgyTools,
	scheduleAgyHookBackfill,
} from "./agy-acp-hooks.js";

/** 旧正文块在旧 RPC 返回后若超过该静默期无新文本到达，判定尾帧已结束并立即排空延后的插话气泡。 */
export const STEER_TAIL_SETTLE_MS = 400;

export function clearSteerTailTimer(turn: AgyTurnState): void {
	if (turn.steerTailTimer) {
		clearTimeout(turn.steerTailTimer);
		turn.steerTailTimer = null;
	}
}

export function flushDeferredSteers(turn: AgyTurnState): void {
	clearSteerTailTimer(turn);
	if (turn.aborted || turn.completed || !turn.deferredSteers || turn.deferredSteers.length === 0) return;
	const pending = turn.deferredSteers.splice(0);
	for (const fn of pending) fn();
}

export function armSteerTailTimer(turn: AgyTurnState): void {
	clearSteerTailTimer(turn);
	if (turn.aborted || turn.completed || !turn.deferredSteers || turn.deferredSteers.length === 0) return;
	if (!turn.segmentHasOutput || !turn.inTextBlock) return;
	const timer = setTimeout(() => {
		turn.steerTailTimer = null;
		flushDeferredSteers(turn);
	}, STEER_TAIL_SETTLE_MS);
	timer.unref?.();
	turn.steerTailTimer = timer;
}

/** 回合收尾前排空未触发的 steer 交棒回调与延后插话气泡，避免遗漏用户气泡。 */
export function drainAgySteerState(turn: AgyTurnState): void {
	if (turn.steerAcceptCallbacks && turn.steerAcceptCallbacks.size > 0) {
		const pendingCbs = [...turn.steerAcceptCallbacks.values()];
		turn.steerAcceptCallbacks.clear();
		for (const cb of pendingCbs) cb();
	}
	if (turn.deferredSteers && turn.deferredSteers.length > 0) {
		flushDeferredSteers(turn);
	} else {
		clearSteerTailTimer(turn);
	}
}

export interface AgyUpdateDeps {
	completedElicitationOutputs: Map<string, { output: string; isError: boolean }>;
	onUsageUpdate?: (used: number | undefined, size: number | undefined) => void;
}

/** 将 ACP session/update 事件映射为 AGY 方言流式/工具/Hook 状态更新。 */
export function dispatchAgySessionUpdate(deps: AgyUpdateDeps, update: AgySessionUpdate, turn: AgyTurnState): void {
	const sink = turn.sink;
	if (!sink) return;
	const kind = String(update.sessionUpdate ?? "");
	const isBoundaryEvent =
		kind === "agent_thought_chunk" || kind === "tool_call" || (kind === "agent_message_chunk" && !turn.inTextBlock);

	if (isBoundaryEvent) {
		reconcilePendingAgyTools(turn);
	}
	if (turn.pendingHookCheck && isBoundaryEvent) {
		const emitted = flushPendingAgyHookEvents(turn);
		if (emitted === 0 && turn.transcriptPath) {
			scheduleAgyHookBackfill(turn);
		}
	}

	const flushDeferredSteersAfterText = () => {
		if (turn.inTextBlock && turn.deferredSteers && turn.deferredSteers.length > 0) {
			flushDeferredSteers(turn);
		}
	};

	if (kind === "agent_thought_chunk") {
		flushDeferredSteersAfterText();
		turn.inTextBlock = false;
		const text = !Array.isArray(update.content) ? update.content?.text : undefined;
		if (typeof text === "string" && text.length > 0) {
			turn.segmentHasOutput = true;
			turn.lastEmittedSteerPendingOutput = false;
			sink.onThinkingDelta(text);
		}
		return;
	}

	if (kind === "agent_message_chunk") {
		const text = !Array.isArray(update.content) ? update.content?.text : undefined;
		if (typeof text === "string" && text.length > 0) {
			if (turn.steerReplayBase) {
				const cursor = turn.steerReplayCursor ?? 0;
				if (turn.steerReplayBase.startsWith(text, cursor)) {
					turn.steerReplayCursor = cursor + text.length;
					if (turn.steerReplayCursor >= turn.steerReplayBase.length) {
						turn.steerReplayBase = "";
						turn.steerReplayCursor = 0;
					}
					return;
				}
				turn.steerReplayBase = "";
				turn.steerReplayCursor = 0;
			}
			turn.currentTextBuf = (turn.currentTextBuf ?? "") + text;
			turn.hadText = true;
			turn.inTextBlock = true;
			turn.segmentHasOutput = true;
			turn.lastEmittedSteerPendingOutput = false;
			turn.lastTextChunkAt = Date.now();
			if (turn.deferredSteers && turn.deferredSteers.length > 0) {
				armSteerTailTimer(turn);
			}
			sink.onTextDelta(text);
		}
		return;
	}

	if (kind === "user_message_chunk") {
		const text = Array.isArray(update.content)
			? update.content.map((item) => item?.text ?? item?.content?.text ?? "").join("")
			: update.content?.text;
		if (typeof text === "string" && text.length > 0) {
			const trimmed = text.trim();
			const pending = turn.pendingSynthesizedSteers;
			if (pending && pending.length > 0) {
				const dupIdx = pending.indexOf(trimmed);
				if (dupIdx >= 0) {
					pending.splice(dupIdx, 1);
					return;
				}
			}
			turn.currentTextBuf = "";
			turn.steerReplayBase = "";
			turn.steerReplayCursor = 0;
			turn.segmentHasOutput = false;
			turn.inTextBlock = false;
			turn.lastEmittedSteerPendingOutput = true;
			clearSteerTailTimer(turn);
			sink.onUserMessageChunk?.(text);
		}
		return;
	}

	if (kind === "tool_call") {
		flushDeferredSteersAfterText();
		dispatchAgyToolUpdate(deps, turn, update, sink);
		return;
	}

	if (kind === "tool_call_update") {
		dispatchAgyToolUpdate(deps, turn, update, sink);
		return;
	}

	if (kind === "usage_update") {
		let updated = false;
		if (typeof update.used === "number" && update.used > 0) {
			turn.contextTokens = update.used;
			deps.onUsageUpdate?.(update.used, undefined);
			updated = true;
		}
		if (typeof update.size === "number" && update.size > 0) {
			turn.contextWindow = update.size;
			deps.onUsageUpdate?.(undefined, update.size);
			updated = true;
		}
		if (updated) {
			sink.onContextUsageUpdate?.({
				contextTokens: (turn.contextTokens ?? 0) > 0 ? turn.contextTokens : undefined,
				contextWindow: (turn.contextWindow ?? 0) > 0 ? turn.contextWindow : undefined,
			});
		}
	}
}

export interface AgySteerOptions {
	connection: AcpConnection;
	runtime: AcpTurnRuntime;
	turn: AgyTurnState;
	sessionId: string;
	text: string;
	attachments?: PromptAttachment[];
	nextPromptId?: () => number;
}

/**
 * 不中断当前生成，通过官方 ACP 并发 session/prompt 注入插队消息。
 * 借助基类 runtime.replaceActivePrompt 接管活跃等待链：旧 RPC 返回时累加用量并触发气泡落位，新 RPC 结束时统一收尾。
 */
export async function steerAgyTurn(options: AgySteerOptions): Promise<{ ok: boolean; reason?: string }> {
	const { connection, runtime, turn, sessionId, text, attachments } = options;
	if (!turn || turn.aborted || turn.completed) {
		return { ok: false, reason: "当前会话没有运行中的轮次" };
	}
	const promptBlocks = buildAgyPromptBlocks(text, attachments);
	const effectiveText = promptBlocks[0]?.type === "text" ? (promptBlocks[0].text ?? "") : "";
	const hasImage = promptBlocks.some((b) => b.type === "image");
	if (!effectiveText.trim() && !hasImage) {
		return { ok: false, reason: "插队消息不能为空" };
	}

	const prevPromptRpcId = turn.promptRpcId;
	const nextPromptRpcId = options.nextPromptId ? options.nextPromptId() : (prevPromptRpcId ?? 0) + 1;
	turn.promptRpcId = nextPromptRpcId;
	if (turn.currentTextBuf) {
		turn.steerReplayBase = turn.currentTextBuf;
		turn.steerReplayCursor = 0;
	}

	let settled = false;
	let syntheticEmitted = false;
	let prevRpcResolved = prevPromptRpcId === undefined;
	let settleTimer: ReturnType<typeof setTimeout> | null = null;
	let resolveAck!: (result: { ok: boolean; reason?: string }) => void;
	const ackPromise = new Promise<{ ok: boolean; reason?: string }>((resolve) => {
		resolveAck = resolve;
	});

	const emitSyntheticSteer = () => {
		if (syntheticEmitted || turn.aborted || turn.completed) return;
		syntheticEmitted = true;
		clearSteerTailTimer(turn);
		if (prevPromptRpcId !== undefined) {
			turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
		}
		turn.steerReplayBase = "";
		turn.steerReplayCursor = 0;
		turn.currentTextBuf = "";
		turn.segmentHasOutput = false;
		turn.inTextBlock = false;
		turn.lastEmittedSteerPendingOutput = true;
		const hasAttachments = (attachments?.length ?? 0) > 0;
		const syntheticText = text.trim() ? text : hasImage ? "[图片]" : hasAttachments ? "[附件]" : effectiveText;
		if (syntheticText && turn.sink?.onUserMessageChunk) {
			turn.pendingSynthesizedSteers ??= [];
			turn.pendingSynthesizedSteers.push(syntheticText.trim());
			turn.sink.onUserMessageChunk(syntheticText);
		}
	};

	const finishAck = (result: { ok: boolean; reason?: string }) => {
		if (settled) return;
		settled = true;
		if (settleTimer) {
			clearTimeout(settleTimer);
			settleTimer = null;
		}
		if (!result.ok) {
			if (prevPromptRpcId !== undefined) {
				turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
			}
			turn.steerReplayBase = "";
			turn.steerReplayCursor = 0;
		} else if (prevPromptRpcId === undefined) {
			emitSyntheticSteer();
		}
		resolveAck(result);
	};

	let acceptCallbackActive = prevPromptRpcId !== undefined;
	const runAcceptCallback = () => {
		if (!acceptCallbackActive) return;
		acceptCallbackActive = false;
		if (prevPromptRpcId !== undefined) {
			turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
		}
		prevRpcResolved = true;
		finishAck({ ok: true });
		const textTailIdle =
			Boolean(turn.segmentHasOutput && turn.inTextBlock) &&
			Date.now() - (turn.lastTextChunkAt ?? 0) >= STEER_TAIL_SETTLE_MS;
		if (
			(turn.segmentHasOutput && !turn.inTextBlock) ||
			(!turn.segmentHasOutput && turn.lastEmittedSteerPendingOutput) ||
			textTailIdle
		) {
			emitSyntheticSteer();
		} else {
			turn.deferredSteers ??= [];
			turn.deferredSteers.push(emitSyntheticSteer);
			if (turn.segmentHasOutput && turn.inTextBlock) {
				armSteerTailTimer(turn);
			}
		}
	};

	if (prevPromptRpcId !== undefined) {
		turn.steerAcceptCallbacks ??= new Map();
		turn.steerAcceptCallbacks.set(prevPromptRpcId, runAcceptCallback);
	}

	settleTimer = setTimeout(() => finishAck({ ok: true }), 150);
	settleTimer.unref?.();

	const rawPromise = connection.request<AcpPromptResult>("session/prompt", { sessionId, prompt: promptBlocks }, 0);
	let restoreHandle: { restore: () => void } | undefined;
	const handledPromise = rawPromise.then(
		(res) => {
			finishAck({ ok: true });
			emitSyntheticSteer();
			return res;
		},
		(err) => {
			const msg = err instanceof Error ? err.message : String(err);
			const noNewSegmentOutput = !syntheticEmitted || !turn.segmentHasOutput;
			if (!settled || !prevRpcResolved || (prevRpcResolved && noNewSegmentOutput)) {
				acceptCallbackActive = false;
				if (prevRpcResolved && !syntheticEmitted && turn.deferredSteers?.length) {
					const idx = turn.deferredSteers.indexOf(emitSyntheticSteer);
					if (idx >= 0) turn.deferredSteers.splice(idx, 1);
					if (turn.deferredSteers.length === 0) clearSteerTailTimer(turn);
				}
				if (!prevRpcResolved && turn.promptRpcId === nextPromptRpcId) {
					turn.promptRpcId = prevPromptRpcId;
				}
				if (prevPromptRpcId !== undefined) {
					turn.steerAcceptCallbacks?.delete(prevPromptRpcId);
				}
				turn.steerReplayBase = "";
				turn.steerReplayCursor = 0;
				console.warn("[agy-acp] steerTurn session/prompt rejected:", msg);
				if (!settled) {
					finishAck({ ok: false, reason: msg });
					if (!prevRpcResolved) restoreHandle?.restore();
					// 不再抛错，由 restoreHandle 恢复原活跃 prompt，避免快速连续双 steer 覆盖产生 unhandledRejection
					return {} satisfies AcpPromptResult;
				}
				turn.sink?.onSteerRejected?.(text, msg);
				if (!prevRpcResolved) {
					restoreHandle?.restore();
					return {} satisfies AcpPromptResult;
				}
				if (prevRpcResolved && turn.promptRpcId === nextPromptRpcId && !turn.aborted && !turn.completed) {
					return { stopReason: "end_turn" } satisfies AcpPromptResult;
				}
				return {} satisfies AcpPromptResult;
			}
			throw err;
		},
	);

	restoreHandle = runtime.replaceActivePrompt(handledPromise, () => runAcceptCallback());
	return ackPromise;
}
