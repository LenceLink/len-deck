/**
 * Pi 事件流式热路径与工具执行接收器（Layer 2）。
 *
 * 承载 `tool_execution_start` / `tool_execution_end` / `tool_execution_update` /
 * `message_update` / `message_end` 及回合结束后 `schedulePiBiliCacheRefresh`，
 * 全部以具名函数直连调用，避免热路径额外间接分发开销。
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	RUN_ARGS_CAP,
	extractAssistantTextFromContent,
	extractPartialText,
	previewToolResult,
	truncRun,
} from "../agent-formatters.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { ConversationViewerHub } from "../conversation-viewer-hub.js";
import { getCachedBiliSamples, mergeBiliInternalSteps, prefetchBiliCacheSamples } from "../domains/bili-samples.js";
import {
	isPotentialFileMutatingTool,
	recordToolPreEdit,
	scheduleLiveTurnDiff,
	type TurnDiffCaptureState,
} from "../domains/turn-diff.js";
import { upsertTurnDiff } from "../domains/turn-diff-store.js";
import type { MarkerService } from "../marker-service.js";
import { piTurnGenState } from "../pi-bili-runtime.js";
import { hasPiTurnOutput, recordPiTurnMetrics } from "../pi-turn-metrics.js";
import type { PluginRunEvent } from "../plugins.js";
import type { ServerMessage, UiState, UiTurnDiff } from "../protocol.js";
import { serializeMessage } from "../serialize.js";

/** 单轮文件变更捕获条目 */
export interface TurnDiffCaptureEntry {
	capture: TurnDiffCaptureState;
	userMessageId?: string;
	userPreview?: string;
}

/** 工具执行阶段通知（供插件与外部指标监听） */
export interface PiToolEventPayload {
	phase: "start" | "end";
	toolName: string;
	conversationId: string;
	toolCallId: string;
	durationMs?: number;
	isError?: boolean;
}

/** Pi 事件流式热路径依赖接口 */
export interface PiEventSinkDeps {
	bg: { snapshotBefore(): void; trackAfterBash(): Promise<unknown> };
	markerSvc: MarkerService;
	turnDiffCaptures: Map<string, TurnDiffCaptureEntry>;
	isDisposed: () => boolean;
	getConversationViewers: () => ConversationViewerHub<Conversation, UiState> | undefined;
	peekActive: () => Conversation | undefined;
	emit: (msg: ServerMessage) => void;
	emitRun: (conv: Conversation, ev: Omit<PluginRunEvent, "conversationId" | "at">) => void;
	emitConversations: () => void;
	flushSnapshot: (forceFull?: boolean) => void;
	refreshTranscriptSig: (conv: Conversation) => void;
	autoActivateToolIfLoadable: (session: AgentSession, conv: Conversation, toolName: string) => void;
	armToolWatchdog: (conv: Conversation, toolCallId: string, toolName?: string, args?: unknown) => void;
	clearToolWatchdog: (conv: Conversation, toolCallId: string) => void;
	syncSolUpdatePlan: (conv: Conversation, args: unknown) => void;
	resolveLatestUserMessageMeta: (conv: Conversation) => { userMessageId?: string; userPreview?: string };
	getTurnDiffs: (conv: Conversation) => UiTurnDiff[];
	setTurnDiffs: (conv: Conversation, list: UiTurnDiff[], persist: boolean) => void;
	bindOrStartWorkspaceSnapshotForUserMessage: (conv: Conversation) => void;
	sessionStats: (session: AgentSession) => ReturnType<AgentSession["getSessionStats"]>;
	setLastDeltaAt: (at: number) => void;
	onToolEvent?: (ev: PiToolEventPayload) => void;
}

/** 处理 `tool_execution_start` 事件 */
export function handlePiToolExecutionStart(
	deps: PiEventSinkDeps,
	conv: Conversation,
	event: Extract<AgentSessionEvent, { type: "tool_execution_start" }>,
): void {
	conv.wakeTurnHadAction = true;
	if (conv.session && event.toolName) {
		deps.autoActivateToolIfLoadable(conv.session, conv, event.toolName);
	}
	conv.toolStartTimes.set(event.toolCallId, Date.now());
	conv.activeToolCalls.set(event.toolCallId, event.toolName);
	// 立即通知前端进入 running 态：已开始的工具不能继续显示为「—（排队）」
	deps.emit({
		type: "tool_status",
		conversationId: conv.id,
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		isError: false,
		running: true,
	});
	if (event.toolName === "bash") {
		deps.bg.snapshotBefore();
	}
	const piTurnDiff = deps.turnDiffCaptures.get(conv.id);
	if (piTurnDiff && event.toolName) {
		recordToolPreEdit(
			piTurnDiff.capture,
			event.toolName,
			event.args && typeof event.args === "object" ? (event.args as Record<string, unknown>) : {},
		);
	}
	if (event.toolName === "update_plan") {
		conv.toolPendingArgs.set(event.toolCallId, event.args);
	}
	// codebuddy-acp 等引擎上报驼峰 AskUserQuestion，与 ask_user_question 同为等待用户回答的工具，
	// 归一化后一并豁免 watchdog，避免用户在选项弹出前思考时被超时中断
	const normalizedEventTool = (event.toolName ?? "").toLowerCase().replace(/[_-]/g, "");
	if (normalizedEventTool !== "askuserquestion" && normalizedEventTool !== "askquestion") {
		deps.armToolWatchdog(conv, event.toolCallId, event.toolName, event.args);
	}
	deps.onToolEvent?.({
		phase: "start",
		toolName: event.toolName,
		conversationId: conv.id,
		toolCallId: event.toolCallId,
	});
	let argsText = "null";
	try {
		argsText = truncRun(JSON.stringify(event.args ?? null), RUN_ARGS_CAP);
	} catch {
		argsText = "[unserializable args]";
	}
	deps.emitRun(conv, {
		type: "tool_start",
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		argsText,
	});
}

/** 处理 `tool_execution_end` 事件 */
export function handlePiToolExecutionEnd(
	deps: PiEventSinkDeps,
	conv: Conversation,
	event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
): void {
	const startedAt = conv.toolStartTimes.get(event.toolCallId);
	conv.toolStartTimes.delete(event.toolCallId);
	conv.activeToolCalls.delete(event.toolCallId);
	deps.clearToolWatchdog(conv, event.toolCallId);
	const pendingArgs = conv.toolPendingArgs.get(event.toolCallId);
	conv.toolPendingArgs.delete(event.toolCallId);
	if (!event.isError && event.toolName === "update_plan" && pendingArgs) {
		deps.syncSolUpdatePlan(conv, pendingArgs);
	}
	if (event.toolName === "bash") void deps.bg.trackAfterBash();
	if (isPotentialFileMutatingTool(event.toolName)) {
		const liveEntry = deps.turnDiffCaptures.get(conv.id);
		if (liveEntry) {
			scheduleLiveTurnDiff(
				liveEntry.capture,
				() => {
					const latestMeta = deps.resolveLatestUserMessageMeta(conv);
					if (!liveEntry.userMessageId) {
						Object.assign(liveEntry, latestMeta);
					}
					return {
						userMessageId: liveEntry.userMessageId,
						anchorUserMessageId: latestMeta.userMessageId ?? liveEntry.userMessageId,
						userPreview: liveEntry.userPreview,
					};
				},
				(liveDiff, liveTurnId) => {
					if (deps.isDisposed()) return;
					const prev = deps.getTurnDiffs(conv);
					const next = upsertTurnDiff(prev, liveDiff, liveTurnId);
					if (next === prev) return;
					deps.setTurnDiffs(conv, next, false);
					if (conv === deps.peekActive()) deps.flushSnapshot();
				},
			);
		}
	}
	const durationMs = startedAt !== undefined ? Date.now() - startedAt : undefined;
	deps.onToolEvent?.({
		phase: "end",
		toolName: event.toolName,
		conversationId: conv.id,
		toolCallId: event.toolCallId,
		...(durationMs !== undefined ? { durationMs } : {}),
		isError: event.isError,
	});
	deps.emitRun(conv, {
		type: "tool_end",
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		resultText: previewToolResult(event.result),
		...(durationMs !== undefined ? { durationMs } : {}),
		isError: event.isError,
	});
	const details = (event.result as { details?: unknown })?.details;
	let exitCode: number | undefined;
	if (
		typeof details === "object" &&
		details !== null &&
		typeof (details as { exitCode?: unknown }).exitCode === "number"
	) {
		exitCode = (details as { exitCode: number }).exitCode;
	} else if (event.isError) {
		const content = (event.result as { content?: unknown })?.content;
		const text = Array.isArray(content)
			? content
					.map((c) =>
						typeof c === "object" && c !== null && (c as { type?: unknown }).type === "text"
							? ((c as { text?: unknown }).text ?? "")
							: "",
					)
					.join("\n")
			: "";
		const m = text.match(/exited with code (\d+)/);
		if (m) exitCode = Number(m[1]);
	}
	deps.emit({
		type: "tool_status",
		conversationId: conv.id,
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		isError: event.isError,
		running: false,
		exitCode,
		durationMs,
	});
}

/** 处理 `tool_execution_update` 事件 */
export function handlePiToolExecutionUpdate(
	deps: PiEventSinkDeps,
	conv: Conversation,
	event: Extract<AgentSessionEvent, { type: "tool_execution_update" }>,
): void {
	const text = extractPartialText(event.partialResult);
	if (text) {
		const safeText = text.length > 64 * 1024 ? text.slice(text.length - 64 * 1024) : text;
		deps.emit({
			type: "tool_delta",
			conversationId: conv.id,
			seq: ++conv.deltaSeq,
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			delta: safeText,
			mode: "replace",
		});
	}
}

/** 处理 `message_end` 事件（含 TTFT 锁定、steer 分段指标封口与每步 usage 汇总） */
export function handlePiMessageEnd(
	deps: PiEventSinkDeps,
	conv: Conversation,
	event: Extract<AgentSessionEvent, { type: "message_end" }>,
): void {
	deps.refreshTranscriptSig(conv);
	try {
		const ui = serializeMessage(event.message as AgentMessage, 0);
		if (ui) deps.emitRun(conv, { type: "message", message: ui });
	} catch {}
	const mm = event.message as {
		role?: string;
		timestamp?: number;
		stopReason?: unknown;
		content?: unknown;
		usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
	};
	if (mm?.role === "assistant" && typeof mm.timestamp === "number" && Number.isFinite(mm.timestamp)) {
		conv.lastAssistantMessageTs = mm.timestamp;
	}
	if (!conv.turnFirstTokenSeen && mm?.role === "assistant") {
		conv.turnFirstTokenSeen = true;
		const now = Date.now();
		const durationMs = conv.turnStartAt ? Math.max(1, now - conv.turnStartAt) : undefined;
		if (conv.turnTiming && conv.turnTiming.firstTokenAt === undefined) {
			conv.turnTiming = {
				...conv.turnTiming,
				firstTokenAt: now,
				ttftMs: Math.max(1, now - conv.turnTiming.startedAt),
			};
			// 首次锁定 TTFT 时立即推一次状态快照，前端无需等到本步结束即可实时显示 TTFT
			if (conv.id === deps.peekActive()?.id || deps.getConversationViewers()?.has(conv)) {
				deps.flushSnapshot();
			}
		}
		deps.emitRun(conv, {
			type: "turn_first_token",
			...(durationMs !== undefined ? { durationMs } : {}),
		});
	}
	if (mm?.role === "user") {
		deps.bindOrStartWorkspaceSnapshotForUserMessage(conv);
		// 运行中插队/跟进的用户消息会把工作聚类切成新的一段：先把上一段 TTFT/OTPS 封口到其最后一条
		// assistant 消息，再从本条消息重新计时，保证每个工作聚类都有独立指标（与 agy-acp 的 steer 处理一致）。
		const userIndex = (conv.turnUserMessageCount ?? 0) + 1;
		conv.turnUserMessageCount = userIndex;
		if (userIndex > 1) {
			if (hasPiTurnOutput(conv.turnTiming)) {
				recordPiTurnMetrics(conv.session.sessionManager, conv.turnTiming, undefined, conv.lastAssistantMessageTs);
			}
			conv.turnTiming = { startedAt: conv.turnStartAt ?? Date.now(), inToolWait: false };
			piTurnGenState.set(conv, { turnGenAccumMs: 0 });
			conv.turnFirstTokenSeen = false;
		}
		return;
	}
	if (mm?.role !== "assistant") return;
	if (mm.stopReason !== "error") conv.retryState = null;
	if (conv.turnTiming) {
		const now = Date.now();
		const genState = piTurnGenState.get(conv) ?? { turnGenAccumMs: 0 };
		const stepStart = genState.stepGenStartAt ?? conv.turnStartAt ?? conv.turnTiming.startedAt;
		const stepGenMs = Math.max(1, now - stepStart);
		genState.stepGenStartAt = undefined;
		genState.turnGenAccumMs += stepGenMs;
		piTurnGenState.set(conv, genState);

		const inTok = Number(mm.usage?.input ?? 0);
		const outTok = Number(mm.usage?.output ?? 0);
		const cacheReadTok = Number(mm.usage?.cacheRead ?? 0);
		const cacheWriteTok = Number(mm.usage?.cacheWrite ?? 0);
		const prevTurn = conv.turnTiming.turnUsage;
		const nextOutputTokens = (conv.turnTiming.outputTokens ?? 0) + outTok;
		const activeGenMs = genState.turnGenAccumMs;
		const tokensPerSec =
			activeGenMs > 0 && nextOutputTokens > 0
				? Math.round((nextOutputTokens / (activeGenMs / 1000)) * 10) / 10
				: conv.turnTiming.tokensPerSec;
		const toolNames: string[] = [];
		let hasToolCall = false;
		if (Array.isArray(mm.content)) {
			for (const b of mm.content) {
				if (b && typeof b === "object" && (b as { type?: string }).type === "toolCall") {
					hasToolCall = true;
					const name = (b as { name?: unknown }).name;
					if (typeof name === "string" && name) toolNames.push(name);
				}
			}
		}
		const stepLabel = toolNames.length > 0 ? toolNames.join(" + ") : "回复";
		const hasAnyToken = inTok + outTok + cacheReadTok + cacheWriteTok > 0;
		const nextSteps = hasAnyToken
			? [
					...(conv.turnTiming.stepUsages ?? []),
					{
						label: stepLabel,
						inputTokens: inTok,
						outputTokens: outTok,
						cacheReadTokens: cacheReadTok,
						cacheWriteTokens: cacheWriteTok,
					},
				]
			: conv.turnTiming.stepUsages;
		conv.turnTiming = {
			...conv.turnTiming,
			activeGenMs,
			genDurationMs: activeGenMs,
			outputTokens: nextOutputTokens,
			...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
			inToolWait: hasToolCall,
			...(hasAnyToken
				? {
						lastRequestUsage: {
							inputTokens: inTok,
							outputTokens: outTok,
							cacheReadTokens: cacheReadTok,
							cacheWriteTokens: cacheWriteTok,
						},
						turnUsage: {
							inputTokens: (prevTurn?.inputTokens ?? 0) + inTok,
							outputTokens: (prevTurn?.outputTokens ?? 0) + outTok,
							cacheReadTokens: (prevTurn?.cacheReadTokens ?? 0) + cacheReadTok,
							cacheWriteTokens: (prevTurn?.cacheWriteTokens ?? 0) + cacheWriteTok,
						},
						...(nextSteps ? { stepUsages: nextSteps } : {}),
					}
				: {}),
		};
	}
	const text = extractAssistantTextFromContent(mm.content);
	if (text && text.includes("[[")) void deps.markerSvc.handleAssistantText(conv.id, text);
}

/** 处理 `message_update` 流式分片事件 */
export function handlePiMessageUpdate(
	deps: PiEventSinkDeps,
	conv: Conversation,
	event: Extract<AgentSessionEvent, { type: "message_update" }>,
): void {
	const now = Date.now();
	const genState = piTurnGenState.get(conv) ?? { turnGenAccumMs: 0 };
	if (genState.stepGenStartAt === undefined) {
		genState.stepGenStartAt = now;
		piTurnGenState.set(conv, genState);
	}
	if (!conv.turnFirstTokenSeen) {
		conv.turnFirstTokenSeen = true;
		const durationMs = conv.turnStartAt ? Math.max(1, now - conv.turnStartAt) : undefined;
		if (conv.turnTiming && conv.turnTiming.firstTokenAt === undefined) {
			conv.turnTiming = {
				...conv.turnTiming,
				firstTokenAt: now,
				ttftMs: Math.max(1, now - conv.turnTiming.startedAt),
				inToolWait: false,
			};
			// 首次锁定 TTFT 时立即推一次状态快照，前端无需等到本步结束即可实时显示 TTFT
			if (conv.id === deps.peekActive()?.id || deps.getConversationViewers()?.has(conv)) {
				deps.flushSnapshot();
			}
		}
		deps.emitRun(conv, {
			type: "turn_first_token",
			...(durationMs !== undefined ? { durationMs } : {}),
		});
	}
	if (conv.id !== deps.peekActive()?.id && !deps.getConversationViewers()?.has(conv)) return;
	const ame = event.assistantMessageEvent;
	const m = event.message as { timestamp?: number };
	deps.setLastDeltaAt(Date.now());
	deps.emit({
		type: "message_delta",
		conversationId: conv.id,
		seq: ++conv.deltaSeq,
		messageId: `stream-${m?.timestamp ?? 0}`,
		usage: (() => {
			try {
				const t = deps.sessionStats(conv.session).tokens;
				return t ? { input: t.input, output: t.output, total: t.total } : null;
			} catch {
				return null;
			}
		})(),
		assistantMessageEvent: {
			type: ame.type,
			contentIndex: "contentIndex" in ame ? ame.contentIndex : undefined,
			delta: "delta" in ame ? ame.delta : undefined,
		},
	});
}

/**
 * 回合结束后异步拉取 bili 缓存样本，将代理内部触发的折叠子步（source="bili"）补回 pi 的 turnTiming.stepUsages
 */
export function schedulePiBiliCacheRefresh(deps: PiEventSinkDeps, conv: Conversation): void {
	const sessionId = conv.session?.sessionId?.trim();
	const turnTiming = conv.turnTiming;
	const baseSteps = turnTiming?.stepUsages;
	if (!sessionId || !turnTiming || !Array.isArray(baseSteps) || baseSteps.length === 0) return;

	const turnStartedAt = turnTiming.startedAt;
	const snapshotSteps = baseSteps.map((s) => ({ ...s }));
	const baseTurnUsage = turnTiming.turnUsage ? { ...turnTiming.turnUsage } : undefined;
	const retryDelays = [350, 1000, 2500];

	const runAttempt = (attempt: number) => {
		setTimeout(() => {
			void (async () => {
				if (deps.isDisposed() || conv.session?.isStreaming || conv.turnTiming?.startedAt !== turnStartedAt) return;
				await prefetchBiliCacheSamples(sessionId, true);
				if (deps.isDisposed() || conv.session?.isStreaming || conv.turnTiming?.startedAt !== turnStartedAt) return;
				const samples = getCachedBiliSamples(sessionId);
				if (samples.length === 0) {
					if (attempt + 1 < retryDelays.length) runAttempt(attempt + 1);
					return;
				}
				const stepItems = snapshotSteps.map((s) => ({
					step: {
						label: s.label,
						inputTokens: s.inputTokens,
						outputTokens: s.outputTokens,
						cacheReadTokens: s.cacheReadTokens ?? 0,
						cacheWriteTokens: s.cacheWriteTokens ?? 0,
					},
					totalInput: s.inputTokens + (s.cacheReadTokens ?? 0) + (s.cacheWriteTokens ?? 0),
					tsMs: null,
				}));
				const merged = mergeBiliInternalSteps(stepItems, samples, turnStartedAt);
				const changed =
					merged.stepUsages.length > snapshotSteps.length ||
					merged.stepUsages.some((s, i) => s.label !== snapshotSteps[i]?.label);
				if (!changed) {
					if (attempt + 1 < retryDelays.length) runAttempt(attempt + 1);
					return;
				}
				if (conv.turnTiming && conv.turnTiming.startedAt === turnStartedAt) {
					conv.turnTiming = {
						...conv.turnTiming,
						stepUsages: merged.stepUsages,
						...(baseTurnUsage && (merged.extraInput > 0 || merged.extraCacheRead > 0 || merged.extraOutput > 0)
							? {
									turnUsage: {
										inputTokens: baseTurnUsage.inputTokens + merged.extraInput,
										outputTokens: baseTurnUsage.outputTokens + merged.extraOutput,
										cacheReadTokens: (baseTurnUsage.cacheReadTokens ?? 0) + merged.extraCacheRead,
										cacheWriteTokens: baseTurnUsage.cacheWriteTokens ?? 0,
									},
								}
							: {}),
					};
					deps.emitConversations();
				}
			})().catch(() => {});
		}, retryDelays[attempt]);
	};
	runAttempt(0);
}
