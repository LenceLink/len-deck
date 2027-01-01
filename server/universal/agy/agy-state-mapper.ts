/**
 * Antigravity (agy) ConnectRPC 状态流纯函数映射器：
 * - 维护稀疏索引 CortexStep 投影（stepsUpdate.indices[] + steps[] 全量覆写）；
 * - 支持两种消费形态：
 *   1. 差分事件发射（供 AgyNativeDriver 实时喂给 AgentEventSink）；
 *   2. 完整 UiMessage[] + 状态投影构建（供 agy-live-bridge 实时同步外部原生对话）；
 * - 思考块严格从 step.metadata 真实时间与 plannerResponse.thinkingDuration 提取 timestamp/durationMs，缺失留空不伪造；
 * - 对未知 step 类型与残缺字段全面防御，绝不因私有协议版本演进抛出未捕获异常。
 */
import type { UiContentBlock, UiMessage, UiThinkingBlock, UiToolCallBlock } from "../../protocol.js";
import { buildAttachmentUiMessagesWithIds, parseCliPromptAttachments } from "../../domains/attachments.js";
import { buildHookUiMessages, extractHookSystemMessage } from "../../domains/hook-observer.js";
import { formatStepToolLabel } from "../../domains/bili-samples.js";
import { createLogger } from "../../logger.js";
import { classifyModelError, modelErrorReport } from "../../model-error.js";
import { cleanAgyToolOutput } from "../drivers/agy.js";
import type { AgyStateUpdateEnvelope } from "./agy-connect-client.js";

const mapperLog = createLogger("agy-state-mapper");

/** 单步或单轮 token 用量（由流式 generatorMetadatasUpdate / 步骤 metadata 解析） */
export interface AgyTokenUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

/** 本轮实时逐 step 用量汇总（供驱动 onContextUsageUpdate 使用） */
export interface AgyTurnLiveUsage {
	latest: AgyTokenUsage;
	turnUsage: AgyTokenUsage;
	stepUsages: Array<AgyTokenUsage & { label: string }>;
}

/** 解析后的会话费用摘要（来自 AgentStateUpdate.costSummary） */
export interface AgyCostSummary {
	totalCostUsd?: number;
	turnCosts: Array<{
		key: string;
		turnCostUsd?: number;
		subagentCostUsd?: number;
	}>;
}

/** 通用 CortexStep 宽松类型 */
export type AgyRawStep = Record<string, unknown>;

/** Antigravity 原生后台任务条目（由 backgroundTasksUpdate 投影生成） */
export interface AgyBackgroundTaskItem {
	taskId: string;
	name: string;
	command?: string;
	logPath?: string;
	since?: number;
	isDaemon?: boolean;
}

/** 差分输出事件（用于驱动 AgentEventSink 与统一副作用分发器） */
export type AgyProjectionDelta =
	| { type: "thinking_delta"; stepIndex: number; delta: string; timestamp?: number; durationMs?: number }
	| { type: "text_delta"; stepIndex: number; delta: string }
	| { type: "tool_start"; stepIndex: number; toolCallId: string; toolName: string; args: Record<string, unknown> }
	| { type: "tool_end"; stepIndex: number; toolCallId: string; toolName: string; resultText: string; isError: boolean }
	| { type: "external_user_message"; stepIndex: number; clientMessageId?: string; text: string; timestamp?: number }
	| { type: "local_steer_ack"; stepIndex: number; clientMessageId?: string; text: string; timestamp?: number }
	| { type: "hook_event"; stepIndex: number; event: string; message: string; isError?: boolean }
	| { type: "background_tasks"; tasks: AgyBackgroundTaskItem[] }
	| { type: "compaction"; compactedAtStepIndices: number[] }
	| { type: "subtrajectory_status"; activeCount: number; summary?: string }
	| { type: "error"; stepIndex: number; message: string }
	| { type: "status"; status: string; isRunning: boolean; fullyIdle: boolean };

/** 完整投影快照（供外部实时旁观桥接渲染） */
export interface AgyProjectedSnapshot {
	conversationId: string;
	status: string;
	isWorking: boolean;
	fullyIdle: boolean;
	/** 是否已覆盖完整基线（含 step 0 或会话尚无步骤），供外部旁观决定是否可安全推进全局水位 */
	hasCompleteBaseline?: boolean;
	maxStepIndex: number;
	messages: UiMessage[];
	lastModel?: string;
	contextUsage?: {
		tokens: number | null;
		contextWindow: number | null;
		percent: number | null;
	};
}

/** 解析 ISO 时间戳或 protobuf Timestamp 为毫秒时间戳；无效返回 undefined（严禁伪造当前时间） */
export function parseAgyTimestampMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
		return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
	}
	if (typeof raw === "string" && raw.trim()) {
		const ms = Date.parse(raw);
		return Number.isFinite(ms) ? ms : undefined;
	}
	if (raw && typeof raw === "object") {
		const obj = raw as { seconds?: unknown; nanos?: unknown };
		const sec = Number(obj.seconds);
		if (Number.isFinite(sec) && sec > 0) {
			const nanos = Number(obj.nanos);
			return Math.floor(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
		}
	}
	return undefined;
}

/** 解析 protobuf Duration（如 "1.234s" 或 { seconds, nanos }）为毫秒数；无效返回 undefined */
export function parseAgyDurationMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
		return Math.round(raw);
	}
	if (typeof raw === "string") {
		const m = /^(\d+(?:\.\d+)?)s$/i.exec(raw.trim());
		if (m) return Math.round(Number(m[1]) * 1000);
	}
	if (raw && typeof raw === "object") {
		const obj = raw as { seconds?: unknown; nanos?: unknown };
		const sec = Number(obj.seconds ?? 0);
		const nanos = Number(obj.nanos ?? 0);
		if (Number.isFinite(sec) && Number.isFinite(nanos) && (sec > 0 || nanos > 0)) {
			return Math.round(sec * 1000 + nanos / 1e6);
		}
	}
	return undefined;
}

/** 判断 Cascade 运行状态是否处于活跃运行中 */
export function isAgyStatusRunning(status: string | undefined): boolean {
	if (!status) return false;
	const upper = status.toUpperCase();
	return (
		upper === "CASCADE_RUN_STATUS_RUNNING" || upper === "CASCADE_RUN_STATUS_WAITING_FOR_USER" || upper === "RUNNING"
	);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

function parseTokenCount(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
	if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number.parseInt(raw.trim(), 10);
	return undefined;
}

/** 解析 modelUsage / generatorMetadata.chatModel.usage 为统一 token 用量；缺失返回 undefined */
function parseTokenUsage(raw: unknown): AgyTokenUsage | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const inputTokens = parseTokenCount(rec.inputTokens ?? rec.input_tokens);
	const outputTokens = parseTokenCount(rec.outputTokens ?? rec.responseOutputTokens ?? rec.output_tokens);
	const cacheReadTokens = parseTokenCount(rec.cacheReadTokens ?? rec.cache_read_tokens);
	const cacheWriteTokens = parseTokenCount(rec.cacheCreationTokens ?? rec.cacheWriteTokens ?? rec.cache_write_tokens);
	if (
		inputTokens === undefined &&
		outputTokens === undefined &&
		cacheReadTokens === undefined &&
		cacheWriteTokens === undefined
	) {
		return undefined;
	}
	return {
		inputTokens: inputTokens ?? 0,
		outputTokens: outputTokens ?? 0,
		cacheReadTokens: cacheReadTokens ?? 0,
		cacheWriteTokens: cacheWriteTokens ?? 0,
	};
}

function parseUsd(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
	if (typeof raw === "string" && raw.trim()) {
		const num = Number(raw.trim());
		if (Number.isFinite(num) && num >= 0) return num;
	}
	return undefined;
}

function parseCostDisplaySection(raw: unknown): number | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	return parseUsd(rec.estimatedCostUsd ?? rec.estimated_cost_usd);
}

function parseCostSummary(raw: unknown): AgyCostSummary | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const totalCostUsd = parseCostDisplaySection(rec.total);
	const turnCosts: AgyCostSummary["turnCosts"] = [];
	const turnMap = asRecord(rec.turnCosts ?? rec.turn_costs);
	if (turnMap) {
		for (const [key, val] of Object.entries(turnMap)) {
			const entry = asRecord(val);
			if (!entry) continue;
			const turnCostUsd = parseCostDisplaySection(entry.turn);
			const subagentCostUsd = parseCostDisplaySection(entry.subagent);
			if (turnCostUsd === undefined && subagentCostUsd === undefined) continue;
			turnCosts.push({
				key,
				...(turnCostUsd !== undefined ? { turnCostUsd } : {}),
				...(subagentCostUsd !== undefined ? { subagentCostUsd } : {}),
			});
		}
	}
	if (totalCostUsd === undefined && turnCosts.length === 0) return undefined;
	return {
		...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
		turnCosts,
	};
}

/** 从 userInput step 提取纯文本 */
function extractUserInputText(step: AgyRawStep): { text: string; clientMessageId?: string } {
	const ui = step.userInput as Record<string, unknown> | undefined;
	if (!ui || typeof ui !== "object") return { text: "" };
	const clientMessageId = typeof ui.clientMessageId === "string" && ui.clientMessageId ? ui.clientMessageId : undefined;
	if (typeof ui.userResponse === "string" && ui.userResponse.trim()) {
		return { text: ui.userResponse, clientMessageId };
	}
	const items = Array.isArray(ui.items) ? ui.items : [];
	const parts: string[] = [];
	for (const item of items) {
		if (item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string") {
			parts.push(String((item as Record<string, unknown>).text));
		}
	}
	return { text: parts.join("\n").trim(), clientMessageId };
}

/** 从 step.metadata 提取创建时间毫秒值 */
function extractStepTimestampMs(step: AgyRawStep): number | undefined {
	const meta = step.metadata as Record<string, unknown> | undefined;
	if (!meta || typeof meta !== "object") return undefined;
	return parseAgyTimestampMs(meta.createdAt ?? meta.completedAt ?? meta.timestamp);
}

/** 从原生 cli-server step.metadata 提取真实时间戳与耗时指标（缺失字段保持 undefined，严禁伪造） */
export function extractAgyStepTiming(step: AgyRawStep): {
	timestamp?: number;
	durationMs?: number;
	ttftMs?: number;
	genDurationMs?: number;
} {
	const meta = step.metadata as Record<string, unknown> | undefined;
	if (!meta || typeof meta !== "object") return {};
	const createdMs = parseAgyTimestampMs(meta.createdAt);
	const viewableMs = parseAgyTimestampMs(meta.viewableAt);
	const completedMs = parseAgyTimestampMs(meta.completedAt ?? meta.finishedGeneratingAt);
	const timestamp = createdMs ?? completedMs ?? parseAgyTimestampMs(meta.timestamp);
	const durationMs =
		createdMs !== undefined && completedMs !== undefined && completedMs >= createdMs
			? completedMs - createdMs
			: undefined;
	const ttftMs =
		createdMs !== undefined && viewableMs !== undefined && viewableMs >= createdMs ? viewableMs - createdMs : undefined;
	const genDurationMs =
		viewableMs !== undefined && completedMs !== undefined && completedMs >= viewableMs
			? completedMs - viewableMs
			: undefined;
	return {
		...(timestamp !== undefined ? { timestamp } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(ttftMs !== undefined ? { ttftMs } : {}),
		...(genDurationMs !== undefined ? { genDurationMs } : {}),
	};
}

/** 从 step.metadata 提取工具调用 ID 与工具名 */
function extractStepToolCallRef(step: AgyRawStep): { toolCallId?: string; toolName?: string } {
	const meta = step.metadata as Record<string, unknown> | undefined;
	const tc = meta?.toolCall as Record<string, unknown> | undefined;
	const toolCallId =
		(typeof tc?.id === "string" && tc.id) || (typeof meta?.toolCallId === "string" && meta.toolCallId) || undefined;
	const toolName =
		(typeof tc?.name === "string" && tc.name) || (typeof meta?.toolName === "string" && meta.toolName) || undefined;
	return { toolCallId, toolName };
}

/** 判断 step 是否已到达终态 */
function isStepTerminal(step: AgyRawStep): boolean {
	const status = typeof step.status === "string" ? step.status.toUpperCase() : "";
	return (
		status.endsWith("_DONE") ||
		status.endsWith("_ERROR") ||
		status.endsWith("_FAILED") ||
		status.endsWith("_CANCELED") ||
		status.endsWith("_CANCELLED") ||
		status.endsWith("_SKIPPED")
	);
}

/** 判断 step 是否为错误/取消状态 */
function isStepError(step: AgyRawStep): boolean {
	const status = typeof step.status === "string" ? step.status.toUpperCase() : "";
	return (
		status.endsWith("_ERROR") ||
		status.endsWith("_FAILED") ||
		status.endsWith("_CANCELED") ||
		status.endsWith("_CANCELLED")
	);
}

/** 从工具结果 step 中提取可读文本输出 */
function extractToolResultText(step: AgyRawStep): string {
	// 优先读取常见工具负载字段，未命中时安全摘要序列化
	const candidates = [
		"runCommand",
		"shellExec",
		"commandStatus",
		"readTerminal",
		"viewFile",
		"writeToFile",
		"replaceFileContent",
		"fileChange",
		"codeAction",
		"codeSearch",
		"grepSearch",
		"findByName",
		"find",
		"findings",
		"listDir",
		"listDirectory",
		"searchWeb",
		"askQuestion",
		"taskBoundary",
		"notifyUser",
		"generateImage",
		"editNotebook",
		"readNotebook",
		"readResource",
		"listResources",
		"gitCommit",
		"compile",
		"lintDiff",
		"brainUpdate",
		"browserSubagent",
		"invokeSubagent",
		"browserInput",
		"browserScroll",
		"agencyToolCall",
		"mcpTool",
		"generic",
		"genericStep",
		"errorMessage",
		"error",
	];
	for (const key of candidates) {
		const payload = step[key];
		if (typeof payload === "string") {
			if (payload.trim()) return cleanAgyToolOutput(payload);
			continue;
		}
		if (!payload || typeof payload !== "object") continue;
		const obj = payload as Record<string, unknown>;
		// agy 原生 runCommand.combinedOutput 为 { full, truncated } 对象，优先解包文本避免回落为截断 JSON
		if (obj.combinedOutput && typeof obj.combinedOutput === "object" && !Array.isArray(obj.combinedOutput)) {
			const co = obj.combinedOutput as Record<string, unknown>;
			const text = (typeof co.full === "string" && co.full) || (typeof co.truncated === "string" && co.truncated) || "";
			if (text) return cleanAgyToolOutput(text);
		}
		for (const field of [
			"output",
			"combinedOutput",
			"terminalOutput",
			"content",
			"result",
			"response",
			"text",
			"answer",
			"stdout",
			"stderr",
			"diff",
			"message",
			"summary",
		]) {
			if (typeof obj[field] === "string" && obj[field]) {
				return cleanAgyToolOutput(obj[field] as string);
			}
		}
		try {
			const serialized = JSON.stringify(obj);
			if (serialized && serialized !== "{}") {
				return cleanAgyToolOutput(serialized.slice(0, 8000));
			}
		} catch (error) {
			mapperLog.debug("agy_mapper.tool_output.stringify_failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return "";
}

/** 解析 JSON 参数字符串或对象为 Record */
function parseToolArgs(raw: unknown): Record<string, unknown> {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		return raw as Record<string, unknown>;
	}
	if (typeof raw === "string" && raw.trim()) {
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch (error) {
			mapperLog.debug("agy_mapper.tool_args.parse_failed", {
				length: raw.length,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return { raw };
	}
	return {};
}

/**
 * 单个 Cascade 会话的状态流投影器。
 * 同一会话可反复调用 applyEnvelope() 更新稀疏 step，并产出精确差分事件或全量 UiMessage 快照。
 */
export class AgyCascadeProjection {
	conversationId: string;
	trajectoryId?: string;
	status = "CASCADE_RUN_STATUS_UNSPECIFIED";
	fullyIdle = false;
	lastModel?: string;
	contextUsage?: {
		tokens: number | null;
		contextWindow: number | null;
		percent: number | null;
	};
	costSummary?: AgyCostSummary;

	private readonly steps = new Map<number, AgyRawStep>();
	/** stepIndex -> 流式 generatorMetadatasUpdate 解析出的真实 token 用量 */
	private readonly generatorUsageByStep = new Map<number, AgyTokenUsage>();
	private readonly backgroundTaskEntries = new Map<number, Record<string, unknown>>();
	private readonly emittedThinkingText = new Map<number, string>();
	private readonly emittedResponseText = new Map<number, string>();
	/** toolCallId -> stepIndex，回滚裁剪 step 时同步清理已启动/已完成集合 */
	private readonly startedToolCallStep = new Map<string, number>();
	private readonly finishedToolCallStep = new Map<string, number>();
	private readonly seenUserStepIndices = new Set<number>();
	private readonly seenSystemStepIndices = new Set<number>();
	private readonly seenErrorStepIndices = new Set<number>();
	private readonly seenCompactedStepIndices = new Set<number>();
	private lastSubtrajectoryStatusKey = "";
	/** 本端发出的 clientMessageId 集合（限制上限防无限增长），用于过滤回推防重复 */
	private readonly localClientMessageIds = new Set<string>();
	/** 本端已登记但尚未收到 USER_INPUT 回执的插话映射：clientMessageId -> syntheticText */
	private readonly pendingLocalSteerIds = new Map<string, string>();
	/** 最近一次服务端宣告的 steps totalLength（用于判断基线完整性） */
	private lastTotalLength: number | null = null;

	constructor(conversationId: string) {
		this.conversationId = conversationId;
	}

	/** 登记本端发出的 clientMessageId，避免 USER_INPUT 回推时被当成外部消息重复插入 */
	registerLocalClientMessageId(clientMessageId: string): void {
		if (!clientMessageId) return;
		this.localClientMessageIds.add(clientMessageId);
		if (this.localClientMessageIds.size > 200) {
			const oldest = this.localClientMessageIds.values().next().value;
			if (oldest) this.localClientMessageIds.delete(oldest);
		}
	}

	/** 登记本端即将发出的插话，等待服务端 USER_INPUT step 按真实 stepIndex 回执后再落气泡 */
	registerPendingLocalSteer(clientMessageId: string, syntheticText: string): void {
		if (!clientMessageId) return;
		this.pendingLocalSteerIds.set(clientMessageId, syntheticText);
		if (this.pendingLocalSteerIds.size > 200) {
			const oldest = this.pendingLocalSteerIds.keys().next().value;
			if (oldest) this.pendingLocalSteerIds.delete(oldest);
		}
	}

	/** 判断指定插话是否仍在等待服务端 USER_INPUT 回执 */
	hasPendingLocalSteer(clientMessageId: string): boolean {
		return this.pendingLocalSteerIds.has(clientMessageId);
	}

	/** 取消待回执插话登记（如 RPC 发出前轮次已结束或发送失败） */
	unregisterPendingLocalSteer(clientMessageId: string): void {
		if (!clientMessageId) return;
		this.pendingLocalSteerIds.delete(clientMessageId);
	}

	/** 消费待回执插话并永久移入 localClientMessageIds，防重连/全量重放重复触发 */
	consumePendingLocalSteer(clientMessageId: string): string | undefined {
		const syntheticText = this.pendingLocalSteerIds.get(clientMessageId);
		if (syntheticText === undefined) return undefined;
		this.pendingLocalSteerIds.delete(clientMessageId);
		this.registerLocalClientMessageId(clientMessageId);
		return syntheticText;
	}

	/** 清空所有步骤投影（回滚或重连后重新全量对齐时调用） */
	reset(): void {
		this.steps.clear();
		this.generatorUsageByStep.clear();
		this.backgroundTaskEntries.clear();
		this.emittedThinkingText.clear();
		this.emittedResponseText.clear();
		this.startedToolCallStep.clear();
		this.finishedToolCallStep.clear();
		this.seenUserStepIndices.clear();
		this.seenSystemStepIndices.clear();
		this.seenErrorStepIndices.clear();
		this.seenCompactedStepIndices.clear();
		this.lastSubtrajectoryStatusKey = "";
		this.lastTotalLength = null;
		this.trajectoryId = undefined;
		this.status = "CASCADE_RUN_STATUS_UNSPECIFIED";
		this.fullyIdle = false;
		this.lastModel = undefined;
		this.contextUsage = undefined;
		this.costSummary = undefined;
	}

	/** 获取指定 stepIndex 的原始 step */
	getStep(stepIndex: number): AgyRawStep | undefined {
		return this.steps.get(stepIndex);
	}

	/** 按 toolCallId 反查最近匹配的 stepIndex；优先命中真正等待交互的步骤（而非 planner 发起调用的步骤） */
	findStepIndexByToolCallId(toolCallId: string): number | undefined {
		if (!toolCallId) return undefined;
		// agy 原生轨迹中，planner 步骤（含 toolCalls）与真正等待用户交互的步骤是两步且共享同一 toolCallId；
		// 交互应答必须回传等待步骤自身的 stepIndex，否则 HandleCascadeUserInteraction 会报 input not registered
		for (const [stepIndex, step] of this.steps.entries()) {
			const ref = extractStepToolCallRef(step);
			if (ref.toolCallId !== toolCallId) continue;
			const status = typeof step.status === "string" ? step.status.toUpperCase() : "";
			const hasInteraction = Boolean(step.requestedInteraction && typeof step.requestedInteraction === "object");
			if (hasInteraction || status.includes("WAITING")) return stepIndex;
		}
		const mapped = this.startedToolCallStep.get(toolCallId) ?? this.finishedToolCallStep.get(toolCallId);
		if (mapped !== undefined) return mapped;
		for (const [stepIndex, step] of this.steps.entries()) {
			const ref = extractStepToolCallRef(step);
			if (ref.toolCallId === toolCallId) return stepIndex;
		}
		return undefined;
	}

	/** 返回当前投影中处于非终态的原生后台任务快照 */
	getActiveBackgroundTasks(): AgyBackgroundTaskItem[] {
		const tasks: AgyBackgroundTaskItem[] = [];
		for (const [, entry] of [...this.backgroundTaskEntries.entries()].sort((a, b) => a[0] - b[0])) {
			const snap = (
				entry.taskSnapshot && typeof entry.taskSnapshot === "object" ? entry.taskSnapshot : entry
			) as Record<string, unknown>;
			const rawStep = (entry.step && typeof entry.step === "object" ? entry.step : undefined) as
				Record<string, unknown> | undefined;
			if (rawStep && isStepTerminal(rawStep)) continue;
			const taskId = typeof snap.taskId === "string" ? snap.taskId.trim() : "";
			if (!taskId) continue;
			const desc = typeof snap.description === "string" ? snap.description.trim() : "";
			const toolSummary = typeof snap.toolSummary === "string" ? snap.toolSummary.trim() : "";
			const toolName = typeof snap.toolName === "string" ? snap.toolName.trim() : "";
			const logUri = typeof snap.logUri === "string" ? snap.logUri.trim() : "";
			const logPath = logUri ? logUri.replace(/^file:\/\//i, "") : undefined;
			const since = parseAgyTimestampMs(snap.startTime);
			const stepRunCmd = rawStep?.runCommand as Record<string, unknown> | undefined;
			const rawStepCmd =
				typeof stepRunCmd?.commandLine === "string"
					? stepRunCmd.commandLine.trim()
					: typeof stepRunCmd?.proposedCommandLine === "string"
						? stepRunCmd.proposedCommandLine.trim()
						: "";
			// 原生 backgroundTasksUpdate 常只下发 taskSnapshot（toolSummary 为简短标题、description 为实际命令行），
			// 不一定携带 step.runCommand；排除 Timer/Cron 定时描述后回填 description 作为命令展示。
			const isTimerDesc = /^(?:Timer|Cron):/i.test(desc);
			const fallbackCmd =
				desc && !isTimerDesc && ((toolSummary && desc !== toolSummary) || toolName === "run_command") ? desc : "";
			const command = rawStepCmd || fallbackCmd || undefined;
			tasks.push({
				taskId,
				// 优先使用简短可读的 toolSummary，避免将整条超长 CommandLine（description）塞进任务条标题
				name: toolSummary || desc || toolName || taskId,
				...(command ? { command } : {}),
				...(logPath ? { logPath } : {}),
				...(since !== undefined ? { since } : {}),
				...(typeof snap.isDaemon === "boolean" ? { isDaemon: snap.isDaemon } : {}),
			});
		}
		return tasks;
	}

	/** 返回当前投影中处于 WAITING 或携带 requestedInteraction 的非终态步骤 */
	getWaitingSteps(): Array<{ stepIndex: number; step: AgyRawStep }> {
		const out: Array<{ stepIndex: number; step: AgyRawStep }> = [];
		for (const [stepIndex, step] of this.steps.entries()) {
			if (isStepTerminal(step)) continue;
			const status = typeof step.status === "string" ? step.status.toUpperCase() : "";
			const hasInteraction = Boolean(step.requestedInteraction && typeof step.requestedInteraction === "object");
			if (hasInteraction || status.includes("WAITING")) {
				out.push({ stepIndex, step });
			}
		}
		out.sort((a, b) => a.stepIndex - b.stepIndex);
		return out;
	}

	/**
	 * 判断当前投影是否拥有从 0 开始的完整基线（防外部实时流用稀疏局部帧直接覆写整段历史）。
	 */
	hasCompleteBaseline(): boolean {
		if (this.lastTotalLength === 0) return true;
		if (this.lastTotalLength !== null && this.lastTotalLength > 0) {
			return this.steps.size >= this.lastTotalLength && this.steps.has(0);
		}
		return this.steps.size > 0 && this.steps.has(0);
	}

	/** 获取当前最大 stepIndex（无步骤返回 -1） */
	getMaxStepIndex(): number {
		let max = -1;
		for (const idx of this.steps.keys()) {
			if (idx > max) max = idx;
		}
		return max;
	}

	/** 按 clientMessageId 查找对应 USER_INPUT 步骤索引（未找到返回 -1） */
	findUserStepIndexByClientMessageId(clientMessageId: string): number {
		if (!clientMessageId) return -1;
		for (const [stepIndex, step] of this.steps.entries()) {
			if (step.type !== "CORTEX_STEP_TYPE_USER_INPUT") continue;
			if (extractUserInputText(step).clientMessageId === clientMessageId) {
				return stepIndex;
			}
		}
		return -1;
	}

	/**
	 * 汇总指定水位之后（afterStepIndex 之后）本轮所有 PLANNER_RESPONSE 步骤的真实服务端耗时：
	 * - ttftMs：首个带有效 viewableAt 的规划步首字延迟
	 * - genDurationMs：各已完成规划步完整模型调用耗时（completedAt/finishedGeneratingAt - createdAt）累加值。
	 *   agy 的 output_tokens 包含隐藏思考 token，且工具调用步的 viewableAt 往往接近 completedAt；
	 *   若按 completedAt - viewableAt 计算，会把思考 token 除以几十毫秒导致 tok/s 虚高，故统一用完整调用跨度。
	 */
	getTurnStepTimingSummary(afterStepIndex: number): { genDurationMs?: number; ttftMs?: number } | null {
		const indices = [...this.steps.keys()].filter((idx) => idx > afterStepIndex).sort((a, b) => a - b);
		let totalGenMs = 0;
		let firstTtftMs: number | undefined;
		for (const idx of indices) {
			const step = this.steps.get(idx);
			if (!step || step.type !== "CORTEX_STEP_TYPE_PLANNER_RESPONSE") continue;
			const timing = extractAgyStepTiming(step);
			if (firstTtftMs === undefined && typeof timing.ttftMs === "number") {
				firstTtftMs = timing.ttftMs;
			}
			const stepSpanMs = timing.durationMs ?? timing.genDurationMs;
			if (typeof stepSpanMs === "number" && stepSpanMs > 0) {
				totalGenMs += stepSpanMs;
			}
		}
		if (totalGenMs <= 0 && firstTtftMs === undefined) return null;
		return {
			...(totalGenMs > 0 ? { genDurationMs: totalGenMs } : {}),
			...(firstTtftMs !== undefined ? { ttftMs: firstTtftMs } : {}),
		};
	}

	/** 是否处于运行中 */
	isRunning(): boolean {
		return isAgyStatusRunning(this.status);
	}

	/**
	 * 是否存在非 daemon 活跃后台任务且尚未进入终态（fullyIdle / 异常 / 取消）。
	 * 此时上游状态常回落到 IDLE 等待后台唤醒，主动流与外部旁观均须保持运行态。
	 */
	hasActiveForegroundBackgroundTasks(): boolean {
		if (/CANCEL|FAIL|ERROR/.test(this.status.toUpperCase())) return false;
		if (this.fullyIdle === true) return false;
		return this.getActiveBackgroundTasks().some((t) => t.isDaemon !== true);
	}

	/** 对外统一工作态：主循环运行中，或存在非 daemon 活跃后台任务等待唤醒 */
	isWorking(): boolean {
		return this.isRunning() || this.hasActiveForegroundBackgroundTasks();
	}

	/** 汇总指定水位之后本轮逐 step 真实 token 用量（供流式实时统计，替代回合后读 transcript 补刷） */
	getTurnLiveUsage(afterStepIndex: number): AgyTurnLiveUsage | null {
		const indexSet = new Set<number>();
		for (const idx of this.steps.keys()) indexSet.add(idx);
		for (const idx of this.generatorUsageByStep.keys()) indexSet.add(idx);
		const indices = [...indexSet].filter((idx) => idx > afterStepIndex).sort((a, b) => a - b);
		const turnUsage: AgyTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
		const stepUsages: Array<AgyTokenUsage & { label: string }> = [];
		let latest: AgyTokenUsage | undefined;
		for (const idx of indices) {
			const step = this.steps.get(idx);
			if (step && typeof step.type === "string" && step.type !== "CORTEX_STEP_TYPE_PLANNER_RESPONSE") continue;
			const meta = step ? asRecord(step.metadata) : undefined;
			const usage = this.generatorUsageByStep.get(idx) ?? parseTokenUsage(meta?.modelUsage);
			if (!usage) continue;
			turnUsage.inputTokens += usage.inputTokens;
			turnUsage.outputTokens += usage.outputTokens;
			turnUsage.cacheReadTokens += usage.cacheReadTokens;
			turnUsage.cacheWriteTokens += usage.cacheWriteTokens;
			const totalInput = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
			if (totalInput <= 0) continue;
			const pr = asRecord(step?.plannerResponse);
			const toolNames = Array.isArray(pr?.toolCalls)
				? pr.toolCalls
						.map((rawTc) => asRecord(rawTc)?.name)
						.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
				: [];
			const responseText =
				(typeof pr?.modifiedResponse === "string" && pr.modifiedResponse.trim()) ||
				(typeof pr?.response === "string" && pr.response.trim()) ||
				"";
			const thinking = typeof pr?.thinking === "string" ? pr.thinking.trim() : "";
			const hasVisibleContent = toolNames.length > 0 || Boolean(responseText) || Boolean(thinking);
			const label = hasVisibleContent ? formatStepToolLabel(toolNames, "回复") : "空响应/重试";
			stepUsages.push({ label, ...usage });
			latest = usage;
		}
		if (!latest) return null;
		return { latest, turnUsage, stepUsages };
	}

	/** 获取当前（最新）轮次的费用（来自流式 costSummary，缺失返回 undefined 不伪造） */
	getTurnCostUsd(): number | undefined {
		const list = this.costSummary?.turnCosts ?? [];
		if (list.length === 0) return undefined;
		const numeric = list.filter((entry) => /^\d+$/.test(entry.key));
		const entry =
			numeric.length > 0
				? numeric.reduce((best, cur) => (Number(cur.key) >= Number(best.key) ? cur : best))
				: list[list.length - 1];
		if (entry.turnCostUsd === undefined && entry.subagentCostUsd === undefined) return undefined;
		return (entry.turnCostUsd ?? 0) + (entry.subagentCostUsd ?? 0);
	}

	/** 获取会话累计费用（来自流式 costSummary.total，缺失返回 undefined） */
	getTotalCostUsd(): number | undefined {
		return this.costSummary?.totalCostUsd;
	}

	/**
	 * 应用一帧 StreamAgentStateUpdates，更新内部稀疏步骤表并返回本帧产生的差分事件列表。
	 * @param envelope ConnectRPC 帧载荷
	 * @param options.suppressInitialDeltas 为 true 时只更新内部游标不发射文本/工具差分（用于首次附着历史基线）
	 * @param options.suppressUpToStepIndex 若指定，则仅抑制 stepIndex <= 该水位的旧步骤（新步骤照常发射）
	 */
	applyEnvelope(
		envelope: AgyStateUpdateEnvelope,
		options?: { suppressInitialDeltas?: boolean; suppressUpToStepIndex?: number },
	): AgyProjectionDelta[] {
		const deltas: AgyProjectionDelta[] = [];
		const update = envelope?.update;
		if (!update || typeof update !== "object") return deltas;

		if (typeof update.conversationId === "string" && update.conversationId) {
			this.conversationId = update.conversationId;
		}
		const incomingTrajectoryId =
			(typeof update.trajectoryId === "string" && update.trajectoryId) ||
			(typeof update.mainTrajectoryUpdate?.trajectoryId === "string" && update.mainTrajectoryUpdate.trajectoryId) ||
			undefined;
		if (incomingTrajectoryId) {
			this.trajectoryId = incomingTrajectoryId;
		}

		// 更新上下文窗口用量（如有）
		const cw = update.contextWindowUsage as Record<string, unknown> | undefined;
		if (cw && typeof cw === "object") {
			const used = Number(cw.usedTokens ?? cw.totalTokens ?? cw.inputTokens);
			const limit = Number(cw.maxTokens ?? cw.contextWindow);
			if (Number.isFinite(used) && used >= 0) {
				const cwLimit = Number.isFinite(limit) && limit > 0 ? limit : null;
				const percent = cwLimit ? Math.round((used / cwLimit) * 1000) / 10 : null;
				this.contextUsage = { tokens: used, contextWindow: cwLimit, percent };
			}
		}

		// 消费流式费用摘要（costSummary），供实时展示与回合收尾直接使用
		const costSummary = parseCostSummary(update.costSummary);
		if (costSummary) {
			this.costSummary = costSummary;
		}

		// 消费流式 generatorMetadatasUpdate：把每步真实 token 用量写入 stepIndex 映射
		const gmUpdate = asRecord(update.mainTrajectoryUpdate?.generatorMetadatasUpdate);
		const gmList = Array.isArray(gmUpdate?.generatorMetadatas) ? gmUpdate.generatorMetadatas : [];
		for (const rawItem of gmList) {
			const item = asRecord(rawItem);
			if (!item) continue;
			const chatModel = asRecord(item.chatModel ?? item.chat_model);
			const model = typeof chatModel?.model === "string" ? chatModel.model.trim() : "";
			if (model) this.lastModel = model;
			const usage =
				parseTokenUsage(chatModel?.usage) ??
				parseTokenUsage(asRecord(item.metadata)?.usage) ??
				parseTokenUsage(item.usage);
			if (!usage) continue;
			const rawStepIndices = Array.isArray(item.stepIndices)
				? item.stepIndices
				: Array.isArray(item.step_indices)
					? item.step_indices
					: [];
			for (const rawStepIdx of rawStepIndices) {
				const stepIndex = Number(rawStepIdx);
				if (Number.isInteger(stepIndex) && stepIndex >= 0) {
					this.generatorUsageByStep.set(stepIndex, usage);
				}
			}
		}

		const stepsUpdate = update.mainTrajectoryUpdate?.stepsUpdate;
		const indices = Array.isArray(stepsUpdate?.indices) ? stepsUpdate.indices : [];
		const incomingSteps = Array.isArray(stepsUpdate?.steps) ? stepsUpdate.steps : [];
		const totalLength = typeof stepsUpdate?.totalLength === "number" ? stepsUpdate.totalLength : undefined;

		// 若服务端发生了原地回滚导致 totalLength 缩小，裁剪超出新长度的旧步骤与关联工具调用集合
		if (typeof totalLength === "number" && totalLength >= 0) {
			this.lastTotalLength = totalLength;
			for (const existingIdx of [...this.steps.keys()]) {
				if (existingIdx >= totalLength) {
					this.steps.delete(existingIdx);
					this.emittedThinkingText.delete(existingIdx);
					this.emittedResponseText.delete(existingIdx);
					this.seenUserStepIndices.delete(existingIdx);
					this.seenSystemStepIndices.delete(existingIdx);
					this.seenErrorStepIndices.delete(existingIdx);
				}
			}
			for (const [tcId, tcStep] of [...this.startedToolCallStep.entries()]) {
				if (tcStep >= totalLength) this.startedToolCallStep.delete(tcId);
			}
			for (const [tcId, tcStep] of [...this.finishedToolCallStep.entries()]) {
				if (tcStep >= totalLength) this.finishedToolCallStep.delete(tcId);
			}
		}

		const suppressAll = Boolean(options?.suppressInitialDeltas);
		const suppressUpTo = typeof options?.suppressUpToStepIndex === "number" ? options.suppressUpToStepIndex : undefined;
		const pairCount = Math.min(indices.length, incomingSteps.length);
		for (let i = 0; i < pairCount; i++) {
			const stepIndex = Number(indices[i]);
			const step = incomingSteps[i];
			if (!Number.isInteger(stepIndex) || stepIndex < 0 || !step || typeof step !== "object") continue;
			const suppress = suppressAll || (suppressUpTo !== undefined && stepIndex <= suppressUpTo);
			this.steps.set(stepIndex, step);

			// 提取模型名
			const meta = step.metadata as Record<string, unknown> | undefined;
			if (typeof meta?.generatorModel === "string" && meta.generatorModel) {
				this.lastModel = meta.generatorModel;
			}

			const stepType = typeof step.type === "string" ? step.type : "";
			if (stepType === "CORTEX_STEP_TYPE_USER_INPUT") {
				if (!this.seenUserStepIndices.has(stepIndex)) {
					const { text: rawText, clientMessageId } = extractUserInputText(step);
					// cli-server 回推的 userResponse 含引擎追加的 [Attachments] 段，展示时拆出纯正文
					const text = parseCliPromptAttachments(rawText).text;
					// 优先匹配本端待回执插话（支持纯附件/纯图片，不依赖 text 非空）
					if (clientMessageId && this.pendingLocalSteerIds.has(clientMessageId)) {
						const syntheticText = this.consumePendingLocalSteer(clientMessageId) ?? text;
						this.seenUserStepIndices.add(stepIndex);
						if (!suppress && syntheticText) {
							deltas.push({
								type: "local_steer_ack",
								stepIndex,
								clientMessageId,
								text: syntheticText,
								timestamp: extractStepTimestampMs(step),
							});
						}
						continue;
					}
					// 若服务端偶发未回传 clientMessageId，按归一化文本尝试兜底匹配待回执插话
					if (!clientMessageId && text && this.pendingLocalSteerIds.size > 0) {
						const normIncoming = text.trim();
						for (const [pendingId, pendingText] of this.pendingLocalSteerIds.entries()) {
							if (pendingText.trim() === normIncoming) {
								const syntheticText = this.consumePendingLocalSteer(pendingId) ?? text;
								this.seenUserStepIndices.add(stepIndex);
								if (!suppress && syntheticText) {
									deltas.push({
										type: "local_steer_ack",
										stepIndex,
										clientMessageId: pendingId,
										text: syntheticText,
										timestamp: extractStepTimestampMs(step),
									});
								}
								break;
							}
						}
						if (this.seenUserStepIndices.has(stepIndex)) continue;
					}
					if (text) {
						this.seenUserStepIndices.add(stepIndex);
						const isLocal = Boolean(clientMessageId && this.localClientMessageIds.has(clientMessageId));
						if (!suppress && !isLocal) {
							deltas.push({
								type: "external_user_message",
								stepIndex,
								clientMessageId,
								text,
								timestamp: extractStepTimestampMs(step),
							});
						}
					}
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
				const pr = step.plannerResponse as Record<string, unknown> | undefined;
				if (!pr || typeof pr !== "object") continue;

				const thinking = typeof pr.thinking === "string" ? pr.thinking : "";
				const prevThink = this.emittedThinkingText.get(stepIndex) ?? "";
				if (thinking.length > prevThink.length && thinking.startsWith(prevThink)) {
					const delta = thinking.slice(prevThink.length);
					this.emittedThinkingText.set(stepIndex, thinking);
					if (!suppress && delta) {
						deltas.push({
							type: "thinking_delta",
							stepIndex,
							delta,
							timestamp: extractStepTimestampMs(step),
							durationMs: parseAgyDurationMs(pr.thinkingDuration),
						});
					}
				} else if (thinking.length >= prevThink.length && thinking !== prevThink) {
					// 前缀被服务端修订且不缩短时更新游标，乱序短帧不回退游标，防重复切片发射
					this.emittedThinkingText.set(stepIndex, thinking);
				}

				const responseText =
					typeof pr.modifiedResponse === "string" && pr.modifiedResponse.length > 0
						? pr.modifiedResponse
						: typeof pr.response === "string"
							? pr.response
							: "";
				const prevText = this.emittedResponseText.get(stepIndex) ?? "";
				if (responseText.length > prevText.length && responseText.startsWith(prevText)) {
					const delta = responseText.slice(prevText.length);
					this.emittedResponseText.set(stepIndex, responseText);
					if (!suppress && delta) {
						deltas.push({ type: "text_delta", stepIndex, delta });
					}
				} else if (responseText.length >= prevText.length && responseText !== prevText) {
					// modifiedResponse 改写前缀且不缩短时同步游标，乱序短帧不回退游标
					this.emittedResponseText.set(stepIndex, responseText);
				}

				const toolCalls = Array.isArray(pr.toolCalls) ? pr.toolCalls : [];
				for (const rawTc of toolCalls) {
					if (!rawTc || typeof rawTc !== "object") continue;
					const tc = rawTc as Record<string, unknown>;
					const toolCallId = typeof tc.id === "string" ? tc.id : "";
					const toolName = typeof tc.name === "string" ? tc.name : "tool";
					if (!toolCallId || this.startedToolCallStep.has(toolCallId)) continue;
					this.startedToolCallStep.set(toolCallId, stepIndex);
					if (!suppress) {
						deltas.push({
							type: "tool_start",
							stepIndex,
							toolCallId,
							toolName,
							args: parseToolArgs(tc.argumentsJson ?? tc.arguments),
						});
					}
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE") {
				if (!this.seenSystemStepIndices.has(stepIndex)) {
					const sm = step.systemMessage as Record<string, unknown> | undefined;
					const rawMsg = typeof sm?.message === "string" ? sm.message : "";
					const hook = rawMsg ? extractHookSystemMessage(rawMsg) : null;
					if (hook) {
						this.seenSystemStepIndices.add(stepIndex);
						if (!suppress) {
							deltas.push({
								type: "hook_event",
								stepIndex,
								event: hook.hookEvent,
								message: hook.message,
								isError: false,
							});
						}
					}
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_ERROR_MESSAGE") {
				if (!this.seenErrorStepIndices.has(stepIndex)) {
					const em = step.errorMessage as Record<string, unknown> | undefined;
					const errObj = em?.error as Record<string, unknown> | undefined;
					const rawMsg =
						(typeof errObj?.userErrorMessage === "string" && errObj.userErrorMessage) ||
						(typeof errObj?.shortError === "string" && errObj.shortError) ||
						(typeof em?.message === "string" && em.message) ||
						"";
					// 仅在错误文案就绪或步骤已终态时标记已见，避免首帧空字段漏报
					if (rawMsg || isStepTerminal(step)) {
						this.seenErrorStepIndices.add(stepIndex);
						if (!suppress) {
							deltas.push({ type: "error", stepIndex, message: rawMsg || "Antigravity step error" });
						}
					}
				}
				continue;
			}

			// 其他工具结果类 step：若带 toolCallId 且到达终态，产出 tool_end
			const { toolCallId, toolName } = extractStepToolCallRef(step);
			if (toolCallId && isStepTerminal(step) && !this.finishedToolCallStep.has(toolCallId)) {
				this.finishedToolCallStep.set(toolCallId, stepIndex);
				if (!suppress) {
					deltas.push({
						type: "tool_end",
						stepIndex,
						toolCallId,
						toolName: toolName ?? stepType,
						resultText: extractToolResultText(step),
						isError: isStepError(step),
					});
				}
			}
		}

		// 更新状态并派发 status 变更
		const prevStatus = this.status;
		const prevFullyIdle = this.fullyIdle;
		if (typeof update.status === "string" && update.status) {
			this.status = update.status;
		}
		if (typeof update.fullyIdle === "boolean") {
			this.fullyIdle = update.fullyIdle;
		} else if (typeof update.status === "string" && update.status) {
			// proto3 JSON 序列化会省略 bool 默认值 false：凡携带 status 的状态帧未显式给出 fullyIdle:true，
			// 即代表当前并非 fullyIdle，避免上一轮遗留的 fullyIdle=true 永久残留导致后台任务期间提前结束回合。
			this.fullyIdle = false;
		}
		if (this.status !== prevStatus || this.fullyIdle !== prevFullyIdle) {
			deltas.push({
				type: "status",
				status: this.status,
				isRunning: this.isRunning(),
				fullyIdle: this.fullyIdle,
			});
		}

		// 解析原生后台任务增量更新（AgentStateUpdate.backgroundTasksUpdate）
		const bgUpdate = update.backgroundTasksUpdate;
		if (bgUpdate && typeof bgUpdate === "object") {
			const bgTasks = Array.isArray(bgUpdate.backgroundTasks) ? bgUpdate.backgroundTasks : [];
			const bgIndices = Array.isArray(bgUpdate.indices) ? bgUpdate.indices : [];
			const bgTotal = typeof bgUpdate.totalLength === "number" ? bgUpdate.totalLength : undefined;
			if (typeof bgTotal === "number" && bgTotal >= 0) {
				for (const idx of [...this.backgroundTaskEntries.keys()]) {
					if (idx >= bgTotal) this.backgroundTaskEntries.delete(idx);
				}
			}
			if (bgIndices.length > 0) {
				const count = Math.min(bgIndices.length, bgTasks.length);
				for (let i = 0; i < count; i++) {
					const idx = Number(bgIndices[i]);
					const entry = bgTasks[i];
					if (Number.isInteger(idx) && idx >= 0 && entry && typeof entry === "object") {
						this.backgroundTaskEntries.set(idx, entry);
					}
				}
			} else if (bgTasks.length > 0) {
				this.backgroundTaskEntries.clear();
				bgTasks.forEach((entry, idx) => {
					if (entry && typeof entry === "object") this.backgroundTaskEntries.set(idx, entry);
				});
			} else if (bgTotal === 0 || bgTotal === undefined) {
				// proto3 JSON 会省略 totalLength=0 / 空数组，收到 backgroundTasksUpdate: {} 即代表后台任务已全部清空
				this.backgroundTaskEntries.clear();
			}
			const activeBgTasks = this.getActiveBackgroundTasks();
			if (update.fullyIdle !== true && activeBgTasks.some((t) => t.isDaemon !== true)) {
				this.fullyIdle = false;
			}
			if (!suppressAll) {
				deltas.push({ type: "background_tasks", tasks: activeBgTasks });
			}
		}

		// 解析原生上下文压缩通知（AgentStateUpdate.compactionInfo）
		const rawCompacted = update.compactionInfo?.compactedAtStepIndices;
		if (Array.isArray(rawCompacted) && rawCompacted.length > 0) {
			const newlyCompacted: number[] = [];
			for (const rawIdx of rawCompacted) {
				const idx = Number(rawIdx);
				if (Number.isInteger(idx) && idx >= 0 && !this.seenCompactedStepIndices.has(idx)) {
					this.seenCompactedStepIndices.add(idx);
					newlyCompacted.push(idx);
				}
			}
			if (!suppressAll && newlyCompacted.length > 0) {
				deltas.push({ type: "compaction", compactedAtStepIndices: newlyCompacted });
			}
		}

		// 解析子轨迹状态更新（AgentStateUpdate.subtrajectoryUpdates）
		const subUpdates = update.subtrajectoryUpdates;
		if (subUpdates && typeof subUpdates === "object" && !Array.isArray(subUpdates)) {
			let activeCount = 0;
			const summaries: string[] = [];
			for (const [subId, rawSub] of Object.entries(subUpdates)) {
				if (!rawSub || typeof rawSub !== "object") continue;
				const sub = rawSub as Record<string, unknown>;
				const subStatus = typeof sub.status === "string" ? sub.status.toUpperCase() : "";
				if (subStatus.includes("RUNNING") || subStatus.includes("WAITING")) {
					activeCount += 1;
					const meta = sub.metadata as Record<string, unknown> | undefined;
					const label =
						(typeof meta?.title === "string" && meta.title.trim()) ||
						(typeof sub.lastStepType === "string" && sub.lastStepType.replace(/^CORTEX_STEP_TYPE_/, "")) ||
						subId.slice(0, 8);
					summaries.push(label);
				}
			}
			const nextKey = `${activeCount}|${summaries.join(",")}`;
			if (nextKey !== this.lastSubtrajectoryStatusKey) {
				this.lastSubtrajectoryStatusKey = nextKey;
				if (!suppressAll) {
					deltas.push({
						type: "subtrajectory_status",
						activeCount,
						...(summaries.length > 0 ? { summary: summaries.slice(0, 3).join(" / ") } : {}),
					});
				}
			}
		}

		return deltas;
	}

	/**
	 * 基于当前累积的有序 CortexStep 构造完整 UiMessage[] 快照（用于外部原生对话实时同步）。
	 */
	buildSnapshot(options?: { resolveModelId?: (rawModelId: string) => string }): AgyProjectedSnapshot {
		const sortedIndices = [...this.steps.keys()].sort((a, b) => a - b);
		const messages: UiMessage[] = [];
		const toolCallNameById = new Map<string, string>();
		let runningModel: string | undefined;

		for (const stepIndex of sortedIndices) {
			const step = this.steps.get(stepIndex);
			if (!step) continue;
			const stepType = typeof step.type === "string" ? step.type : "";
			const ts = extractStepTimestampMs(step);
			const stepMeta = step.metadata as Record<string, unknown> | undefined;
			if (typeof stepMeta?.generatorModel === "string" && stepMeta.generatorModel) {
				runningModel = stepMeta.generatorModel;
			}

			if (stepType === "CORTEX_STEP_TYPE_USER_INPUT") {
				const { text: rawText } = extractUserInputText(step);
				const { text, attachments } = parseCliPromptAttachments(rawText);
				if (!text && attachments.length === 0) continue;
				messages.push({
					id: `agy-live-u-${stepIndex}`,
					role: "user",
					content: [{ type: "text", text }],
					timestamp: ts ?? 0,
				});
				if (attachments.length > 0) {
					messages.push(
						...buildAttachmentUiMessagesWithIds(attachments, {
							timestamp: ts ?? 0,
							idPrefix: `agy-live-u-${stepIndex}-att`,
						}),
					);
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
				const pr = step.plannerResponse as Record<string, unknown> | undefined;
				if (!pr || typeof pr !== "object") continue;
				const content: UiContentBlock[] = [];

				const thinking = typeof pr.thinking === "string" ? pr.thinking.trim() : "";
				if (thinking) {
					const block: UiThinkingBlock = { type: "thinking", thinking };
					if (ts !== undefined) block.timestamp = ts;
					const dur = parseAgyDurationMs(pr.thinkingDuration);
					if (dur !== undefined) block.durationMs = dur;
					content.push(block);
				}

				const text =
					typeof pr.modifiedResponse === "string" && pr.modifiedResponse.length > 0
						? pr.modifiedResponse
						: typeof pr.response === "string"
							? pr.response
							: "";
				if (text) {
					content.push({ type: "text", text });
				}

				const toolCalls = Array.isArray(pr.toolCalls) ? pr.toolCalls : [];
				for (const rawTc of toolCalls) {
					if (!rawTc || typeof rawTc !== "object") continue;
					const tc = rawTc as Record<string, unknown>;
					const id = typeof tc.id === "string" ? tc.id : `tc-${stepIndex}`;
					const name = typeof tc.name === "string" ? tc.name : "tool";
					toolCallNameById.set(id, name);
					const rawArgs = tc.argumentsJson ?? tc.arguments;
					let argumentsText: string | undefined;
					if (typeof rawArgs === "string" && rawArgs.length > 0) {
						argumentsText = rawArgs;
					} else if (rawArgs !== undefined && rawArgs !== null) {
						try {
							argumentsText = JSON.stringify(rawArgs);
						} catch (error) {
							mapperLog.debug("agy_mapper.tool_args.stringify_failed", {
								error: error instanceof Error ? error.message : String(error),
							});
							argumentsText = String(rawArgs);
						}
					}
					const tcBlock: UiToolCallBlock = {
						type: "toolCall",
						id,
						name,
						...(argumentsText !== undefined ? { argumentsText } : {}),
					};
					content.push(tcBlock);
				}

				if (content.length > 0) {
					const rawModel =
						typeof stepMeta?.generatorModel === "string" && stepMeta.generatorModel
							? stepMeta.generatorModel
							: runningModel;
					const model = rawModel ? (options?.resolveModelId?.(rawModel) ?? rawModel) : undefined;
					// 从真实步骤时间戳推导耗时与 TTFT/生成耗时，严禁在缺失时伪造
					const { durationMs, ttftMs, genDurationMs } = extractAgyStepTiming(step);
					const usage =
						this.generatorUsageByStep.get(stepIndex) ??
						parseTokenUsage((stepMeta?.modelUsage as Record<string, unknown> | undefined) ?? undefined);
					messages.push({
						id: `agy-live-a-${stepIndex}`,
						role: "assistant",
						content,
						timestamp: ts ?? 0,
						...(model ? { model } : {}),
						...(durationMs !== undefined ? { durationMs } : {}),
						...(ttftMs !== undefined ? { ttftMs } : {}),
						...(genDurationMs !== undefined ? { genDurationMs } : {}),
						...(usage ? { usage } : {}),
					});
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE") {
				const sm = step.systemMessage as Record<string, unknown> | undefined;
				const rawMsg = typeof sm?.message === "string" ? sm.message : "";
				const hook = rawMsg ? extractHookSystemMessage(rawMsg) : null;
				if (hook) {
					// 与 agy-session-sync 及主动流统一复用 buildHookUiMessages，以折叠工具行展示而非外露 custom 气泡
					messages.push(...buildHookUiMessages("agy-live", stepIndex, hook, ts ?? 0));
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_CHECKPOINT") {
				const cp = step.checkpoint as Record<string, unknown> | undefined;
				const summary =
					(typeof cp?.summary === "string" && cp.summary.trim()) ||
					(typeof cp?.compactionSummary === "string" && cp.compactionSummary.trim()) ||
					"";
				if (summary) {
					messages.push({
						id: `agy-live-cp-${stepIndex}`,
						role: "compactionSummary",
						content: [{ type: "text", text: summary }],
						timestamp: ts ?? 0,
					});
				}
				continue;
			}

			if (stepType === "CORTEX_STEP_TYPE_ERROR_MESSAGE") {
				const em = step.errorMessage as Record<string, unknown> | undefined;
				const errObj = em?.error as Record<string, unknown> | undefined;
				const msg =
					(typeof errObj?.userErrorMessage === "string" && errObj.userErrorMessage) ||
					(typeof errObj?.shortError === "string" && errObj.shortError) ||
					(typeof em?.message === "string" && em.message) ||
					"Antigravity error";
				messages.push({
					id: `agy-live-err-${stepIndex}`,
					role: "assistant",
					content: [{ type: "text", text: `⚠️ ${msg}` }],
					timestamp: ts ?? 0,
					stopReason: "error",
					errorMessage: msg,
					errorInfo: modelErrorReport(classifyModelError(msg)),
				});
				continue;
			}

			// 工具结果 step → 生成 toolResult 消息
			const { toolCallId, toolName } = extractStepToolCallRef(step);
			if (toolCallId && isStepTerminal(step)) {
				const resultText = extractToolResultText(step);
				messages.push({
					id: `agy-live-tr-${stepIndex}`,
					role: "toolResult",
					toolCallId,
					toolName: toolName ?? toolCallNameById.get(toolCallId) ?? stepType,
					content: [{ type: "text", text: resultText }],
					isError: isStepError(step),
					timestamp: ts ?? 0,
				});
			}
		}

		const resolvedLastModel = this.lastModel
			? (options?.resolveModelId?.(this.lastModel) ?? this.lastModel)
			: undefined;
		return {
			conversationId: this.conversationId,
			status: this.status,
			isWorking: this.isWorking(),
			fullyIdle: this.fullyIdle,
			hasCompleteBaseline: this.steps.size === 0 || this.steps.has(0),
			maxStepIndex: this.getMaxStepIndex(),
			messages,
			lastModel: resolvedLastModel,
			contextUsage: this.contextUsage,
		};
	}
}
