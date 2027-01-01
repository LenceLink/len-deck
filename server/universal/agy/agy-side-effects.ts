/**
 * Antigravity (agy) 状态流统一副作用分发器（单源）：
 * - 统一消费 `AgyCascadeProjection.applyEnvelope()` 产出的 `deltas` 与帧内 `waitingSteps`；
 * - 将 `background_tasks`、`update_steps`（PlanBoard）、状态提示、审批/提问弹窗与多端消框
 *   收拢到唯一实现，供 `AgyNativeDriver`（主动流 + 单流外部旁观/后台唤醒）与 `agy-live-bridge` 共同复用；
 * - 消息正文的写入策略（主动流逐字流式、`agy-*` 全量对齐、`uconv-*` 增量追加）仍由各自调用方负责，互不耦合。
 */
import type { UiQuestion } from "../../protocol.js";
import type { AgyStateUpdateEnvelope } from "./agy-connect-client.js";
import {
	type AgyPendingInteractionMeta,
	classifyAgyWaitingStep,
	collectAgyWaitingCandidates,
	extractAgyWaitingApproval,
	extractAgyWaitingQuestions,
	readAgyRecord,
	resolveAgyWaitingStepKey,
} from "./agy-interaction.js";
import type { AgyBackgroundTaskItem, AgyCascadeProjection, AgyProjectionDelta } from "./agy-state-mapper.js";

/** 原生子代理派发完成（invoke_subagent tool_end）后提取到的元数据 */
export interface AgySubagentSpawnInfo {
	conversationId: string;
	toolCallId?: string;
	toolName: string;
	role?: string;
	typeName?: string;
	prompt?: string;
	logAbsoluteUri?: string;
}

/** 暂存的 invoke_subagent 启动参数（跨帧关联 tool_start 与 tool_end） */
export interface AgyPendingSubagentArgs {
	role?: string;
	typeName?: string;
	prompt?: string;
}

/** 副作用分发目标（由主动流 sink 或外部旁观宿主按需提供回调） */
export interface AgySideEffectTarget {
	/** 后台任务快照更新（backgroundTasksUpdate） */
	onBackgroundTasks?: (tasks: AgyBackgroundTaskItem[]) => void;
	/** 任务计划板更新（update_steps 工具调用） */
	onPlanSteps?: (rawSteps: unknown) => void;
	/** 轻量轮次状态提示（自动压缩 / 子代理运行数） */
	onTurnStatus?: (level: "info" | "warning", text: string) => void;
	/** 原生子代理异步派发完成并取得 conversationId */
	onSubagentSpawned?: (info: AgySubagentSpawnInfo) => void;
	/**
	 * 派发工具审批弹窗。
	 * 返回 true 表示目标端已受理并展示弹窗，此时才写入 pendingInteractions；返回 false/undefined 时不登记防泄露。
	 */
	onApprovalRequest?: (
		requestId: string,
		toolName: string,
		params: Record<string, unknown>,
		meta: AgyPendingInteractionMeta,
	) => boolean;
	/**
	 * 派发交互提问弹窗。
	 * 返回 true 表示目标端已受理并展示弹窗，此时才写入 pendingInteractions；返回 false/undefined 时不登记防泄露。
	 */
	onQuestionRequest?: (requestId: string, questions: UiQuestion[], meta: AgyPendingInteractionMeta) => boolean;
	/** 待交互步骤已在原生终端侧处理或消失时同步消框 */
	onInteractionResolved?: (requestId: string, kind: "approval" | "question", meta: AgyPendingInteractionMeta) => void;
}

/** 单个会话的待交互去重与挂起表状态 */
export interface AgyWaitingDispatchState {
	waitingKeys: Set<string>;
	pendingInteractions: Map<string, AgyPendingInteractionMeta>;
	nextRequestId: (kind: "approval" | "question") => string;
	turnSeq?: number;
	/** 可选：跨帧暂存 invoke_subagent 的 tool_start 参数（键为 toolCallId） */
	pendingSubagentArgs?: Map<string, AgyPendingSubagentArgs>;
}

/** 判断工具名是否属于 agy 原生子代理派发工具（兼容 invoke_subagent / invokeSubagent） */
export function isAgyInvokeSubagentTool(toolName: string): boolean {
	const normalized = (toolName || "").replace(/_/g, "").toLowerCase();
	return normalized === "invokesubagent";
}

function readNonEmptyString(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
	if (!obj) return undefined;
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/** 提取 invoke_subagent 的 tool_start 参数元数据（兼容大小写字段名） */
export function extractPendingSubagentArgs(args: Record<string, unknown> | undefined): AgyPendingSubagentArgs | null {
	if (!args) return null;
	const role = readNonEmptyString(args, ["Role", "role"]);
	const typeName = readNonEmptyString(args, ["TypeName", "typeName", "type_name", "agentName", "agent_name"]);
	const prompt = readNonEmptyString(args, ["Prompt", "prompt"]);
	if (!role && !typeName && !prompt) return null;
	return {
		...(role ? { role } : {}),
		...(typeName ? { typeName } : {}),
		...(prompt ? { prompt } : {}),
	};
}

/** 从 invoke_subagent 的 tool_end 结果文本中提取子代理 conversationId 与可选元数据 */
export function extractAgySubagentSpawnInfo(
	toolName: string,
	resultText: string,
	pendingArgs?: AgyPendingSubagentArgs,
	toolCallId?: string,
): AgySubagentSpawnInfo | null {
	if (!isAgyInvokeSubagentTool(toolName)) return null;
	const raw = (resultText || "").trim();
	if (!raw) return null;
	let conversationId: string | undefined;
	let logAbsoluteUri: string | undefined;
	const jsonStart = raw.indexOf("{");
	const jsonEnd = raw.lastIndexOf("}");
	if (jsonStart >= 0 && jsonEnd > jsonStart) {
		try {
			const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
			conversationId = readNonEmptyString(parsed, ["conversationId", "conversation_id"]);
			logAbsoluteUri = readNonEmptyString(parsed, ["logAbsoluteUri", "log_absolute_uri"]);
		} catch {
			// 结果文本中夹杂非 JSON 花括号时退回字段正则提取
		}
	}
	if (!conversationId) {
		const match = raw.match(/"conversation(?:Id|_id)"\s*:\s*"([^"\s]{8,})"/);
		if (match?.[1]) conversationId = match[1].trim();
	}
	if (!conversationId) return null;
	return {
		conversationId,
		toolName,
		...(toolCallId ? { toolCallId } : {}),
		...(pendingArgs?.role ? { role: pendingArgs.role } : {}),
		...(pendingArgs?.typeName ? { typeName: pendingArgs.typeName } : {}),
		...(pendingArgs?.prompt ? { prompt: pendingArgs.prompt } : {}),
		...(logAbsoluteUri ? { logAbsoluteUri } : {}),
	};
}

/** 副作用分发抑制选项（例如首帧基线快进抑制历史 PlanBoard，或主动流跳过重复 PlanBoard） */
export interface AgySideEffectDispatchOptions {
	suppressPlanSteps?: boolean;
	suppressWaitingSteps?: boolean;
	suppressTurnStatus?: boolean;
}

/**
 * 统一分发单帧状态流中的全部非消息副作用：
 * 1. `background_tasks` → `target.onBackgroundTasks`
 * 2. `update_steps`（合并同帧最后一次） → `target.onPlanSteps`
 * 3. `compaction` / `subtrajectory_status` → `target.onTurnStatus`
 * 4. `waitingSteps`（新增弹窗 + 消失自动消框） → `target.onApprovalRequest` / `onQuestionRequest` / `onInteractionResolved`
 */
export function dispatchAgySideEffects(params: {
	cascadeId: string;
	update: AgyStateUpdateEnvelope["update"];
	projection: AgyCascadeProjection;
	deltas: readonly AgyProjectionDelta[];
	target: AgySideEffectTarget;
	waitingState: AgyWaitingDispatchState;
	options?: AgySideEffectDispatchOptions;
}): void {
	const { cascadeId, update, projection, deltas, target, waitingState, options } = params;

	let latestPlanSteps: unknown = null;
	for (const delta of deltas) {
		if (delta.type === "background_tasks") {
			target.onBackgroundTasks?.(delta.tasks);
			continue;
		}
		if (delta.type === "tool_start" && delta.toolName === "update_steps" && Array.isArray(delta.args?.steps)) {
			latestPlanSteps = delta.args.steps;
			continue;
		}
		if (delta.type === "tool_start" && isAgyInvokeSubagentTool(delta.toolName)) {
			const meta = extractPendingSubagentArgs(delta.args);
			if (meta && delta.toolCallId && waitingState.pendingSubagentArgs) {
				waitingState.pendingSubagentArgs.set(delta.toolCallId, meta);
			}
			continue;
		}
		if (delta.type === "tool_end" && isAgyInvokeSubagentTool(delta.toolName)) {
			const pendingArgs = delta.toolCallId ? waitingState.pendingSubagentArgs?.get(delta.toolCallId) : undefined;
			if (delta.toolCallId) waitingState.pendingSubagentArgs?.delete(delta.toolCallId);
			if (!delta.isError) {
				const spawnInfo = extractAgySubagentSpawnInfo(delta.toolName, delta.resultText, pendingArgs, delta.toolCallId);
				if (spawnInfo) {
					target.onSubagentSpawned?.(spawnInfo);
				}
			}
			continue;
		}
		if (options?.suppressTurnStatus) continue;
		if (delta.type === "compaction") {
			target.onTurnStatus?.("info", "上下文已由 Antigravity 自动压缩");
		} else if (delta.type === "subtrajectory_status" && delta.activeCount > 0) {
			const desc = delta.summary ? `（${delta.summary}）` : "";
			target.onTurnStatus?.("info", `正在运行 ${delta.activeCount} 个子代理任务${desc}`);
		}
	}

	if (latestPlanSteps && !options?.suppressPlanSteps) {
		target.onPlanSteps?.(latestPlanSteps);
	}

	if (options?.suppressWaitingSteps) return;

	const candidates = collectAgyWaitingCandidates(update?.mainTrajectoryUpdate?.waitingSteps, projection);
	const prevKeys = waitingState.waitingKeys;
	const seenThisFrame = new Set<string>();
	const nextKeys = new Set<string>();

	try {
		candidates.forEach(({ step, stepIndex: rawIndex }, idx) => {
			const stepKey = resolveAgyWaitingStepKey(step, rawIndex ?? idx);
			if (seenThisFrame.has(stepKey)) return;
			seenThisFrame.add(stepKey);
			if (prevKeys.has(stepKey)) {
				nextKeys.add(stepKey);
				return;
			}

			const metaRec = readAgyRecord(step.metadata);
			const tc = readAgyRecord(metaRec?.toolCall);
			const tcId =
				typeof tc?.id === "string" ? tc.id : typeof metaRec?.toolCallId === "string" ? metaRec.toolCallId : "";
			const resolvedStepIndex = (tcId ? projection.findStepIndexByToolCallId(tcId) : undefined) ?? rawIndex;
			const kind = classifyAgyWaitingStep(step);
			const requestId = waitingState.nextRequestId(kind);

			if (kind === "question") {
				if (!target.onQuestionRequest) return;
				const extracted = extractAgyWaitingQuestions(step);
				const pendingMeta: AgyPendingInteractionMeta = {
					cascadeId,
					trajectoryId: projection.trajectoryId,
					stepIndex: resolvedStepIndex,
					stepKey,
					kind,
					interactionType: extracted.interactionType,
					questionIds: extracted.questionIds,
					questionOptionIds: extracted.questionOptionIds,
					...(waitingState.turnSeq !== undefined ? { turnSeq: waitingState.turnSeq } : {}),
				};
				waitingState.pendingInteractions.set(requestId, pendingMeta);
				let accepted = false;
				try {
					accepted = target.onQuestionRequest(requestId, extracted.questions, pendingMeta) === true;
				} finally {
					if (!accepted) {
						waitingState.pendingInteractions.delete(requestId);
					}
				}
				if (accepted) {
					nextKeys.add(stepKey);
				}
				return;
			}

			if (!target.onApprovalRequest) return;
			const approval = extractAgyWaitingApproval(step);
			const pendingMeta: AgyPendingInteractionMeta = {
				cascadeId,
				trajectoryId: projection.trajectoryId,
				stepIndex: resolvedStepIndex,
				stepKey,
				kind,
				interactionType: approval.interactionType,
				proposedCommandLine: approval.proposedCommandLine,
				absolutePathUri: approval.absolutePathUri,
				...(approval.requestPayload ? { interactionPayload: approval.requestPayload } : {}),
				...(waitingState.turnSeq !== undefined ? { turnSeq: waitingState.turnSeq } : {}),
			};
			waitingState.pendingInteractions.set(requestId, pendingMeta);
			let accepted = false;
			try {
				accepted = target.onApprovalRequest(requestId, approval.toolName, approval.params, pendingMeta) === true;
			} finally {
				if (!accepted) {
					waitingState.pendingInteractions.delete(requestId);
				}
			}
			if (accepted) {
				nextKeys.add(stepKey);
			}
		});
	} finally {
		for (const oldKey of prevKeys) {
			if (nextKeys.has(oldKey)) continue;
			for (const [reqId, meta] of [...waitingState.pendingInteractions.entries()]) {
				if (meta.cascadeId === cascadeId && meta.stepKey === oldKey) {
					waitingState.pendingInteractions.delete(reqId);
					target.onInteractionResolved?.(reqId, meta.kind, meta);
				}
			}
		}

		prevKeys.clear();
		for (const key of nextKeys) {
			prevKeys.add(key);
		}
	}
}
