import { formatStepToolLabel, getCachedBiliSamples } from "../../domains/bili-samples.js";
import { buildAttachmentUiMessagesWithIds } from "../../domains/attachments.js";
import { buildHookUiMessages, extractHookSystemMessage } from "../../domains/hook-observer.js";
import type { UiContentBlock, UiMessage, UiThinkingBlock } from "../../protocol.js";
import { cleanAgyToolOutput } from "../drivers/agy.js";
import {
	type AgyConversationStats,
	type AgyMessageUsage,
	type AgySyncedConversation,
	type AgyTranscriptStep,
	type AgyUiMessage,
	MAX_BG_TOOL_OUTPUT_CHARS,
	extractAgyStepStopReason,
	extractAgyStepUsage,
	extractSystemPrompt,
	extractUserPromptParts,
	isAgyTranscriptWorking,
	normalizeToolArgs,
	readAgyTranscriptSteps,
} from "./agy-transcript-reader.js";
import {
	type AgyTurnStepUsage,
	applyBiliSamplesToAgyMessages,
	buildAgyStatsFromMessages,
	preserveAgyAttachmentCards,
	preserveAgyMessageMetrics,
} from "./agy-transcript-metrics.js";
export function parseTranscriptWithWatermark(convId: string): {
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
		if (typeof step.step_index === "number" && step.step_index > maxStepIndex) maxStepIndex = step.step_index;
		if (step.type === "USER_INPUT") {
			pendingToolCallIds.length = 0;
			pendingEmptyUsageSteps.length = 0;
			const { text, attachments } = extractUserPromptParts(step.content);
			if (!text && attachments.length === 0) continue;
			messages.push({ id: `agy-u-${stepIdx}`, role: "user", content: [{ type: "text", text }], timestamp: ts });
			if (attachments.length > 0) {
				messages.push(
					...buildAttachmentUiMessagesWithIds(attachments, { timestamp: ts, idPrefix: `agy-u-${stepIdx}-att` }),
				);
			}
		} else if (step.type === "SYSTEM_MESSAGE" && messages.length === 0) {
			// 子代理会话通常以 SYSTEM_MESSAGE 接收父会话下发的任务，提取首条作为用户提示词便于只读回看
			const text = extractSystemPrompt(step.content);
			if (!text) continue;
			messages.push({ id: `agy-sys-${stepIdx}`, role: "user", content: [{ type: "text", text }], timestamp: ts });
		} else if (step.type === "SYSTEM_MESSAGE") {
			const hook = extractHookSystemMessage(step.content);
			if (hook) messages.push(...buildHookUiMessages("agy", stepIdx, hook, ts));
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
						const argumentsText = JSON.stringify(normalizedArgs, null, 2);
						blocks.push({
							type: "toolCall",
							id: callId,
							name: String(tc.name),
							arguments: normalizedArgs,
							argumentsText,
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
	if (bgResults.size > 0) applyAgyBackgroundTaskResults(messages, bgResults);
	const isWorking = isAgyTranscriptWorking(steps, pendingToolCallIds.length);
	return { messages, maxStepIndex, isWorking };
}
/* 为历史合并消息中缺失时间的思考块，按 transcript.jsonl 的 PLANNER_RESPONSE 步骤 created_at 精确回填开始时间。 仅在文本精确匹配（或 trim 后匹配）时回填，不伪造结束时间与耗时。 */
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
/* 基于 transcript.jsonl 权威全量重建单个原生 agy 会话的消息与统计，保留已有计时指标与 bili 样本融合结果 */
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
	if (cachedBiliSamples && cachedBiliSamples.length > 0) applyBiliSamplesToAgyMessages(messages, cachedBiliSamples);
	const { lastModel, stats } = buildAgyStatsFromMessages(messages, existing?.stats);
	return { messages, maxStepIndex, lastModel, stats, isWorking };
}
/* 返回指定 Antigravity 会话对应的 transcript.jsonl 文件路径 */
export interface FindAgyTurnWatermarkOptions {
	minStepIndex?: number;
	lastAssistantText?: string;
	existingMessageIds?: string[];
	/* 本轮助手消息已落盘的最后一步原生 token 用量签名（用于末尾文本被截断、纯工具调用或流式中断时精确对齐 step_index） */
	lastStepUsage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
	/* 本地会话最后一条 user 消息之后尚无已落盘助手/工具输出（如首轮中断后重启恢复），水位线应停在最后一条 USER_INPUT 以便补回当轮工作记录 */
	unansweredLastUser?: boolean;
}
/* 判断 SYSTEM_MESSAGE 是否属于后台任务/子代理的异步唤醒通知（排除重启 Notice、效率提醒等非唤醒提示） */
function isAgyWakeupSystemMessage(step: { content?: unknown } | undefined): boolean {
	const content = typeof step?.content === "string" ? step.content : "";
	if (!content.includes("[Message]")) return false;
	if (content.includes("sender=system") && content.includes("[Notice]")) return false;
	return true;
}
/* 在正常对话轮次结束时，计算 transcript 中属于本轮（而非后续后台唤醒）的最大 step_index 水位线 */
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
			if (usageMatchIdx < 0 && startPos > 0) usageMatchIdx = scanUsageRange(startPos - 1, 0);
		}
	}
	// 若已有来自 agy 同步的消息 ID，提取最大步号并与文本/用量候选取 max，避免早退漏掉更晚的已同步步骤
	let existingMatchIdx = -1;
	if (Array.isArray(opts.existingMessageIds) && opts.existingMessageIds.length > 0) {
		for (const id of opts.existingMessageIds) {
			const m = /^agy-(?:wakeup-)?(?:u|a|tr|cmp|sys)-(\d+)$/.exec(id || "");
			if (!m) continue;
			const num = Number(m[1]);
			if (Number.isFinite(num) && num <= transcriptMaxStep && num > existingMatchIdx) existingMatchIdx = num;
		}
		if (existingMatchIdx < minStep) existingMatchIdx = -1;
	}
	const bestMatched = Math.max(textMatchIdx, usageMatchIdx, existingMatchIdx);
	if (bestMatched >= 0 && bestMatched >= minStep) return bestMatched;
	// 未匹配到文本时，截至本轮出现 PLANNER_RESPONSE 之后的第一条异步唤醒 SYSTEM_MESSAGE 之前（跳过前置重启 Notice 与效率提醒）
	let watermark = minStep;
	let seenPlannerResponse = false;
	for (let i = startPos; i < steps.length; i++) {
		const st = steps[i];
		if (st?.type === "PLANNER_RESPONSE") seenPlannerResponse = true;
		else if (i > startPos && seenPlannerResponse && st?.type === "SYSTEM_MESSAGE" && isAgyWakeupSystemMessage(st)) {
			break;
		}
		if (typeof st?.step_index === "number" && st.step_index > watermark) watermark = st.step_index;
	}
	return watermark;
}
export interface CollectAgyWakeupMessagesResult {
	maxStepIndex: number;
	transcriptMaxStep: number;
	messages: AgyUiMessage[];
}
/* 增量提取指定 step_index 之后的新增消息（含外部 agy 端新发的 USER_INPUT 及后台唤醒响应，跳过内部 SYSTEM_MESSAGE） */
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
			const { text, attachments } = extractUserPromptParts(step.content);
			if (text || attachments.length > 0) {
				messages.push({
					id: `agy-wakeup-u-${stepIdx}`,
					role: "user",
					content: [{ type: "text", text }],
					timestamp: ts,
				});
				if (attachments.length > 0) {
					messages.push(
						...buildAttachmentUiMessagesWithIds(attachments, {
							timestamp: ts,
							idPrefix: `agy-wakeup-u-${stepIdx}-att`,
						}),
					);
				}
			}
			continue;
		}
		if (step.type === "SYSTEM_MESSAGE") {
			pendingToolCallIds.length = 0;
			const hook = extractHookSystemMessage(step.content);
			if (hook) messages.push(...buildHookUiMessages("agy-wakeup", stepIdx, hook, ts));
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
						const argumentsText = JSON.stringify(normalizedArgs, null, 2);
						blocks.push({
							type: "toolCall",
							id: callId,
							name: String(tc.name),
							arguments: normalizedArgs,
							argumentsText,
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
/* 根据 Antigravity conversation_id 从只读 SQLite 索引反查关联的工作区目录列表 */
/* 从工具输出文本中提取后台任务 ID（如 task-757） */
function extractBgTaskId(text: string): string {
	if (typeof text !== "string" || !text) return "";
	const m = text.match(/(?:task id:\s*|Task id\s+")(?:[^\s"/]+\/)?(task-[^\s"\n]+)"?/i);
	return m ? m[1] : "";
}
/* 判断 agy 后台任务起始输出/JSONL 行是否属于一次性定时器（`Task Description: Timer:`）。 周期性 Cron 任务不带 `Timer:` 前缀，以此避免 Cron 每次唤醒时被误判为已结束。 */
export function isAgyOneShotTimerText(text: string): boolean {
	if (typeof text !== "string" || !text) return false;
	return /(?:^|\\n|\r?\n)Task Description:\s*Timer:/i.test(text);
}
/* 从 agy `SYSTEM_MESSAGE`（或对应 JSONL 行）中提取 `sender=<sid>/task-xxx` 列表。 仅对已确认为一次性定时器的任务生效。 */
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
/* 从已加载的 transcript 步骤中提取所有已完成的后台任务输出映射 */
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
			if (taskId && body) map.set(taskId, body);
		}
	}
	return map;
}
/* 读取指定 Antigravity 会话 transcript 中已完成的后台任务结果 */
export function collectAgyBackgroundTaskResults(convId: string): Map<string, string> {
	return collectBackgroundResultsFromSteps(readAgyTranscriptSteps(convId));
}
/* 将已完成的后台任务结果回填到对应 toolResult 消息中，返回是否有消息被更新 */
export function applyAgyBackgroundTaskResults(messages: UiMessage[], taskResults: Map<string, string>): boolean {
	if (!Array.isArray(messages) || !(taskResults instanceof Map) || taskResults.size === 0) return false;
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
/* 从当前回合的 transcript 中查找最近一条正在后台运行的 GENERIC 工具输出 */
export function findLatestUnclosedGenericOutput(convId: string): string {
	const steps = readAgyTranscriptSteps(convId);
	for (let i = steps.length - 1; i >= 0; i--) {
		const st = steps[i];
		if (st?.type === "USER_INPUT") break;
		const body = st?.type === "GENERIC" && typeof st.content === "string" ? st.content : "";
		if (body.includes("Tool is running as a background task")) return cleanAgyToolOutput(body);
	}
	return "";
}
