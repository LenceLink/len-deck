/**
 * Antigravity (agy) 原生内核驱动（ConnectRPC）：
 * - 复用本机共享 `agy server`（跨目录单实例），不再为每个 cwd 拉起短命 CLI 子进程；
 * - 通过 `StreamAgentStateUpdates` 实时消费状态流，经 `AgyCascadeProjection` 转成 `AgentEventSink` 事件；
 * - 支持原生插队（steer）、中断（abort）、步级回滚（revertToTurn）与审批/提问交互应答；
 * - 预留 `agentPath` / `customAgentSpec`，供后续 `agy-quick` 复用同一驱动；
 * - `dispose()` 仅释放本驱动持有的流订阅与本地缓存，绝不关闭或杀掉共享 `agy server`。
 */
import { pathToFileURL } from "node:url";
import type { PromptAttachment, QuestionAnswer, UiQuestion, UiQuestionOption } from "../../protocol.js";
import { describeCliAttachment } from "../../domains/attachments.js";
import {
	type AgyConnectClient,
	type AgyModelConfigData,
	type AgyModelOrAlias,
	type AgyStateUpdateEnvelope,
	dotSlugifyAgyModelLabel,
	getSharedAgyConnectClient,
	isAgyModelEnumId,
	slugifyAgyModelLabel,
} from "../agy-connect-client.js";
import { claimAgyDriverStream, releaseAgyDriverStream } from "../agy-live-bridge.js";
import { rebuildAgyConversationFromTranscript } from "../agy-session-sync.js";
import { AgyCascadeProjection, type AgyProjectionDelta } from "../agy-state-mapper.js";
import { type AgentCapabilities, type AgentEventSink, BaseAgentDriver, type DriverModelInfo } from "../driver-base.js";
import { AGY_DEFAULT_MODELS, mergeAgyModels, namespacedAgyModelId, stripAgyEnginePrefix } from "./agy.js";

export interface AgyNativeDriverOptions {
	/** 预留给后续 agy-quick 接入的自定义 agent.md 路径 */
	agentPath?: string;
	/** 预留给后续 agy-quick 接入的结构化 customAgentSpec */
	customAgentSpec?: Record<string, unknown>;
	/** 路由键（默认 "official"，预留给 Magpie 双路） */
	routeKey?: string;
	/** 测试注入自定义 AgyConnectClient */
	client?: AgyConnectClient;
	/** 可选驱动接管回调（用于通知 live-bridge 暂停外部旁观写入） */
	onDriverOwnershipChange?: (sessionId: string, owned: boolean) => void;
}

/** 挂起中的原生交互（审批 / 提问）登记项 */
interface PendingAgyInteraction {
	cascadeId: string;
	stepKey: string;
	kind: "approval" | "question";
	turnSeq?: number;
}

const AGY_NATIVE_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_MODEL_ID = "default";
const DEFAULT_MODEL_LABEL = AGY_DEFAULT_MODELS[0]?.name ?? "Default (Antigravity CLI config)";

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** 从 `AgyModelOrAlias` 中解析可用于展示/路由的原始模型标识 */
function resolveModelOrAliasId(modelOrAlias: AgyModelOrAlias | undefined): string {
	if (!modelOrAlias) return "";
	if (typeof modelOrAlias.model === "string" && modelOrAlias.model.trim()) return modelOrAlias.model.trim();
	if (typeof modelOrAlias.alias === "string" && modelOrAlias.alias.trim()) return modelOrAlias.alias.trim();
	return "";
}

/** 为 waitingStep 计算稳定去重键（优先工具调用 id，其次元数据标识，最后退回类型+下标） */
function resolveWaitingStepKey(step: Record<string, unknown>, index: number): string {
	const meta = readRecord(step.metadata);
	const toolCall = readRecord(meta?.toolCall);
	const candidates: unknown[] = [
		toolCall?.id,
		meta?.toolCallId,
		step.id,
		step.stepId,
		meta?.createdAt,
		meta?.timestamp,
	];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
		if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
	}
	const type = typeof step.type === "string" && step.type ? step.type : "step";
	return `${type}#${index}`;
}

/** 判定 waitingStep 属于交互式提问还是工具审批 */
function classifyWaitingStep(step: Record<string, unknown>): "question" | "approval" {
	const type = typeof step.type === "string" ? step.type.toUpperCase() : "";
	if (/QUESTION|ASK_USER|ELICIT/.test(type)) return "question";
	if (/APPROVAL|PERMISSION|CONFIRM/.test(type)) return "approval";
	if (
		readRecord(step.userQuestion) ||
		readRecord(step.askUser) ||
		readRecord(step.question) ||
		Array.isArray(step.questions)
	) {
		return "question";
	}
	return "approval";
}

/** 从 waitingStep 中尽力还原审批所需的工具名与参数 */
function extractWaitingApproval(step: Record<string, unknown>): {
	toolName: string;
	params: Record<string, unknown>;
} {
	const meta = readRecord(step.metadata);
	const toolCall = readRecord(meta?.toolCall);
	const toolName =
		(typeof toolCall?.name === "string" && toolCall.name.trim()) ||
		(typeof meta?.toolName === "string" && meta.toolName.trim()) ||
		(typeof step.toolName === "string" && step.toolName.trim()) ||
		(typeof step.type === "string" && step.type.trim()) ||
		"tool";
	const rawArgs = toolCall?.arguments ?? toolCall?.argumentsJson ?? meta?.arguments ?? step.arguments ?? step.params;
	const direct = readRecord(rawArgs);
	if (direct) return { toolName, params: direct };
	if (typeof rawArgs === "string" && rawArgs.trim()) {
		try {
			const parsed = JSON.parse(rawArgs) as unknown;
			const parsedRecord = readRecord(parsed);
			if (parsedRecord) return { toolName, params: parsedRecord };
		} catch {
			return { toolName, params: { raw: rawArgs } };
		}
	}
	return { toolName, params: {} };
}

/** 从 waitingStep 中尽力还原交互式提问的 UiQuestion[] */
function extractWaitingQuestions(step: Record<string, unknown>): UiQuestion[] {
	const container = readRecord(step.userQuestion) ?? readRecord(step.askUser) ?? readRecord(step.question);
	const rawList: unknown[] = Array.isArray(step.questions)
		? step.questions
		: Array.isArray(container?.questions)
			? (container?.questions as unknown[])
			: container
				? [container]
				: [];
	const questions: UiQuestion[] = [];
	rawList.forEach((raw, index) => {
		const item = readRecord(raw);
		if (!item) return;
		const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${index + 1}`;
		const question =
			(typeof item.question === "string" && item.question.trim()) ||
			(typeof item.prompt === "string" && item.prompt.trim()) ||
			(typeof item.title === "string" && item.title.trim()) ||
			id;
		const rawOptions = Array.isArray(item.options) ? item.options : Array.isArray(item.choices) ? item.choices : [];
		const options: UiQuestionOption[] = [];
		for (const rawOption of rawOptions) {
			const option = readRecord(rawOption);
			if (!option) continue;
			const label =
				(typeof option.label === "string" && option.label.trim()) ||
				(typeof option.title === "string" && option.title.trim()) ||
				(typeof option.id === "string" && option.id.trim()) ||
				"";
			if (!label) continue;
			options.push({
				label,
				...(typeof option.description === "string" && option.description.trim()
					? { description: option.description.trim() }
					: {}),
				...(option.recommended === true ? { recommended: true } : {}),
			});
		}
		const detail =
			(typeof item.detail === "string" && item.detail.trim()) ||
			(typeof item.description === "string" && item.description.trim()) ||
			"";
		questions.push({
			id,
			question,
			...(detail ? { detail } : {}),
			...(options.length > 0 ? { options } : {}),
			...(item.multiSelect === true || item.multi_select === true ? { multiSelect: true } : {}),
		});
	});
	return questions;
}

export class AgyNativeDriver extends BaseAgentDriver {
	readonly id = "agy";
	readonly name = "Antigravity";
	/** 强制 materializeUploads 将图片附件落盘为 uploadPath，避免原生文本接口静默丢弃内联图片 */
	readonly maxInlineImageBytes = 0;
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: true,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		// 当前 ConnectRPC SendUserCascadeMessage 尚未携带 thinkingLevel 覆盖字段，先如实声明 false
		supportsThinkingLevels: false,
		supportsAskUser: true,
		supportsSubagents: true,
		steerAsQueue: false,
	};

	private readonly options: AgyNativeDriverOptions;
	private readonly client: AgyConnectClient;

	private activeSessionId: string | null = null;
	/** 每个 cascadeId 对应的状态流投影器（跨回合复用，保证增量游标连续） */
	private readonly projections = new Map<string, AgyCascadeProjection>();
	/** 已有旧会话续聊 / 回滚后需要首帧快进游标的会话集合（避免重放旧步骤） */
	private readonly sessionsNeedingFastForward = new Set<string>();
	/** 每个会话最近一次 waitingSteps 的去重键集合（用于审批/提问增量派发与消框） */
	private readonly waitingKeysBySession = new Map<string, Set<string>>();
	/** 每个会话最近一次上报的上下文用量键（去重后转发 onContextUsageUpdate） */
	private readonly lastContextUsageBySession = new Map<string, string>();
	/** 挂起中的原生交互（requestId → 登记项） */
	private readonly pendingInteractions = new Map<string, PendingAgyInteraction>();

	private activeTurn: {
		seq: number;
		cascadeId: string;
		abortController: AbortController;
		sink: AgentEventSink;
	} | null = null;
	private turnSeq = 0;
	private aborted = false;
	private disposed = false;
	/** 最近一次连接是否健康（同步供 hasLiveProcess() 读取，不做任何阻塞 I/O） */
	private connected = false;
	private interactionSeq = 0;

	private currentModelId = DEFAULT_MODEL_ID;
	private selectedModelOrAlias: AgyModelOrAlias | null = null;
	private defaultModelOrAlias: AgyModelOrAlias | null = null;
	/** label / slug / 原始 id / 命名空间 id → ModelOrAlias 的解析表（由 listModels 填充） */
	private readonly modelAliasMap = new Map<string, AgyModelOrAlias>();
	/** 内部枚举 id（如 MODEL_PLACEHOLDER_M403）→ 对外可读展示 id（如 claude-sonnet-5-5-low）的反查表 */
	private readonly modelDisplayIdMap = new Map<string, string>();
	private thinkingLevel = "off";

	private sessionTitleListener: ((sessionId: string, title: string) => void) | null = null;
	private readonly lastTitleBySession = new Map<string, string>();

	constructor(cwd: string, options: AgyNativeDriverOptions = {}) {
		super(cwd);
		this.options = options;
		this.client = options.client ?? getSharedAgyConnectClient(options.routeKey ?? "official");
	}

	// ───────────────────────────── 会话生命周期 ─────────────────────────────

	async createSession(): Promise<string> {
		const workspaceUri = pathToFileURL(this.cwd).href;
		const cascadeId = await this.client.startCascade([workspaceUri], {
			agentPath: this.options.agentPath,
			customAgentSpec: this.options.customAgentSpec,
		});
		this.activeSessionId = cascadeId;
		this.projections.set(cascadeId, new AgyCascadeProjection(cascadeId));
		this.sessionsNeedingFastForward.delete(cascadeId);
		this.waitingKeysBySession.delete(cascadeId);
		this.connected = true;
		return cascadeId;
	}

	async resumeSession(sessionId: string): Promise<void> {
		if (!sessionId) {
			this.activeSessionId = null;
			return;
		}
		this.activeSessionId = sessionId;
		let projection = this.projections.get(sessionId);
		if (!projection) {
			projection = new AgyCascadeProjection(sessionId);
			this.projections.set(sessionId, projection);
		}
		// 仅在投影为空（冷恢复/回滚/失效后）才需要首帧整帧快进，连续聊天已有水位线无需阻塞等待 1.5s
		if (projection.getMaxStepIndex() < 0) {
			this.sessionsNeedingFastForward.add(sessionId);
		}
	}

	invalidateSession(sessionId: string): void {
		if (!sessionId) return;
		this.projections.delete(sessionId);
		// 投影被清空后标记需首帧快进，防止绕过 resumeSession 直接发消息时重放历史
		this.sessionsNeedingFastForward.add(sessionId);
		this.waitingKeysBySession.delete(sessionId);
		this.lastContextUsageBySession.delete(sessionId);
		this.lastTitleBySession.delete(sessionId);
		for (const [requestId, entry] of this.pendingInteractions) {
			if (entry.cascadeId === sessionId) this.pendingInteractions.delete(requestId);
		}
	}

	getSessionId(): string | null {
		return this.activeSessionId;
	}

	getActiveSessionId(): string | null {
		return this.activeSessionId;
	}

	/** 同步返回最近一次连接状态（绝不调用同步子进程或阻塞 I/O） */
	hasLiveProcess(): boolean {
		return this.connected;
	}

	override setThinkingLevel(level: string): void {
		this.thinkingLevel = level || "off";
	}

	getThinkingLevel(): string {
		return this.thinkingLevel;
	}

	override getSupportedThinkingLevels(_modelId?: string): string[] {
		return [...AGY_NATIVE_THINKING_LEVELS];
	}

	// ───────────────────────────── 回合执行 ─────────────────────────────

	async sendPrompt(prompt: string, attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		if (this.disposed) return;
		this.aborted = false;
		const effectiveText = this.buildPromptText(prompt, attachments);

		let cascadeId = this.activeSessionId;
		if (!cascadeId) {
			try {
				cascadeId = await this.createSession();
			} catch (err) {
				this.connected = false;
				if (!this.aborted && !this.disposed) {
					sink.onError(`创建 Antigravity 会话失败: ${messageOf(err)}`);
				}
				return;
			}
			// createSession 期间被用户 abort 或 dispose：不再继续发射事件或发消息
			if (this.aborted || this.disposed) return;
			sink.onSessionStarted?.(cascadeId);
		}

		const projection = this.ensureProjection(cascadeId);
		const abortController = new AbortController();
		const turnSeq = ++this.turnSeq;
		this.activeTurn = { seq: turnSeq, cascadeId, abortController, sink };
		this.connected = true;
		claimAgyDriverStream(cascadeId);
		this.options.onDriverOwnershipChange?.(cascadeId, true);

		// 登记本端 clientMessageId，过滤 USER_INPUT 回推防重复插入用户气泡
		const clientMessageId = `lendeck-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		projection.registerLocalClientMessageId(clientMessageId);

		// 若本会话需要首帧快进历史游标，等待首个含 stepsUpdate 的基线帧到达后再发新消息；
		// 若 1500ms 超时未收到基线帧，仅解除发送阻塞、保留快进保护，避免迟到基线帧重放旧历史。
		const needsFastForward = this.sessionsNeedingFastForward.has(cascadeId);
		const baselineStepWaterline = projection.getMaxStepIndex();
		let fastForwardTimedOut = false;
		let resolveFirstFrame!: () => void;
		const firstFramePromise = needsFastForward
			? new Promise<void>((resolve) => {
					resolveFirstFrame = resolve;
				})
			: Promise.resolve();
		let firstFrameSettled = !needsFastForward;
		const markFirstFrameReady = (): void => {
			if (firstFrameSettled) return;
			firstFrameSettled = true;
			resolveFirstFrame();
		};
		const firstFrameTimer = needsFastForward
			? setTimeout(() => {
					fastForwardTimedOut = true;
					markFirstFrameReady();
				}, 1500)
			: null;

		let sawRunning = false;
		let sawActivity = false;
		let sawOutputDelta = false;
		let reachedTerminal = false;
		let stepError: string | null = null;
		let finished = false;
		let streamError: string | null = null;
		let resolveDone!: () => void;
		const donePromise = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const finish = (): void => {
			markFirstFrameReady();
			if (finished) return;
			finished = true;
			resolveDone();
		};

		// 先建立订阅再发消息，避免漏掉最早的 RUNNING 帧（autoStart: true 保障续聊时共享 server 可自动拉起）
		const streamPromise = this.client
			.streamAgentState(
				cascadeId,
				(envelope) => {
					if (abortController.signal.aborted || this.disposed) return;
					this.connected = true;
					const { deltas, baselineConsumed, errorMessage } = this.handleEnvelope(
						cascadeId,
						envelope,
						projection,
						sink,
						baselineStepWaterline,
						fastForwardTimedOut ? clientMessageId : undefined,
					);
					if (baselineConsumed) markFirstFrameReady();
					if (errorMessage) stepError = errorMessage;
					if (deltas.some((delta) => delta.type !== "status")) sawActivity = true;
					if (
						deltas.some(
							(delta) =>
								delta.type === "text_delta" ||
								delta.type === "thinking_delta" ||
								delta.type === "tool_start" ||
								delta.type === "tool_end",
						)
					) {
						sawOutputDelta = true;
					}
					const status = projection.status.toUpperCase();
					if (projection.isRunning()) sawRunning = true;
					const isTerminalStatus =
						status === "CASCADE_RUN_STATUS_IDLE" ||
						status === "IDLE" ||
						status === "CASCADE_RUN_STATUS_DONE" ||
						status === "DONE" ||
						status === "CASCADE_RUN_STATUS_COMPLETED" ||
						status === "COMPLETED" ||
						status === "CASCADE_RUN_STATUS_CANCELLED" ||
						status === "CANCELLED" ||
						status === "CASCADE_RUN_STATUS_FAILED" ||
						status === "FAILED" ||
						status === "CASCADE_RUN_STATUS_ERROR" ||
						status === "ERROR";
					if (
						(sawRunning || sawActivity || Boolean(stepError)) &&
						!projection.isRunning() &&
						(isTerminalStatus || projection.fullyIdle === true)
					) {
						reachedTerminal = true;
						finish();
					}
				},
				{ signal: abortController.signal, autoStart: true },
			)
			.then(
				() => {
					// 流在未观察到终态时意外闭合，不得静默当作本轮正常完成
					if (!reachedTerminal && !abortController.signal.aborted && !this.disposed && !this.aborted) {
						streamError = streamError ?? "Antigravity 状态流意外中断";
					}
					finish();
				},
				(err) => {
					streamError = messageOf(err);
					if (!abortController.signal.aborted) this.connected = false;
					finish();
				},
			);

		let turnRequestedModel: AgyModelOrAlias | null = null;
		try {
			if (needsFastForward) {
				await firstFramePromise;
			}
			if (!finished && !this.aborted && !this.disposed && !abortController.signal.aborted) {
				try {
					const requestedModel = await this.resolveRequestedModelForTurn();
					turnRequestedModel = requestedModel;
					await this.client.sendCascadeUserMessage({
						cascadeId,
						clientMessageId,
						items: [{ text: effectiveText }],
						...(requestedModel ? { cascadeConfig: { plannerConfig: { requestedModel } } } : {}),
					});
				} catch (err) {
					if (!this.aborted && !this.disposed && !abortController.signal.aborted) {
						this.connected = false;
						streamError = `发送消息失败: ${messageOf(err)}`;
					}
					finish();
				}
			}

			await donePromise;

			// 先固化用户中断标记：下方关闭长驻订阅会自行 abort，不能再用 signal.aborted 判定用户中断
			const userAborted = this.aborted || this.disposed || abortController.signal.aborted;
			// 回合已结束：中止长驻订阅并等待其收尾（streamAgentState 对 abort 做静默返回）
			abortController.abort();
			await streamPromise.catch(() => {});

			if (userAborted) {
				// 用户主动中断：与旧驱动保持一致，不再补发 onTurnComplete / onError
				return;
			}
			// 遵守 sink 终态互斥契约：streamError 或「仅报错无有效输出」走 onError，否则走 onTurnComplete
			const finalError = streamError ?? (!sawOutputDelta && stepError ? stepError : null);
			if (finalError) {
				sink.onError(finalError);
				return;
			}
			// 有部分输出后再出现步骤错误时，不静默吞掉错误，透出状态提示并标记 stopReason=error
			if (stepError) {
				sink.onTurnStatus?.("warning", stepError);
			}
			sink.onTurnComplete({
				model: this.resolveDisplayModelId(turnRequestedModel),
				sessionId: cascadeId,
				...(stepError ? { stopReason: "error" } : {}),
			});
		} finally {
			if (firstFrameTimer) clearTimeout(firstFrameTimer);
			const isCurrentTurn = this.activeTurn?.seq === turnSeq;
			const isReplacedByNewerTurn = this.activeTurn !== null && !isCurrentTurn;
			if (isCurrentTurn) {
				this.activeTurn = null;
				this.waitingKeysBySession.delete(cascadeId);
			}
			for (const [reqId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === cascadeId && (entry.turnSeq === turnSeq || entry.turnSeq === undefined)) {
					this.pendingInteractions.delete(reqId);
				}
			}
			releaseAgyDriverStream(cascadeId);
			if (!isReplacedByNewerTurn) {
				this.options.onDriverOwnershipChange?.(cascadeId, false);
			}
		}
	}

	/** 处理单帧状态更新：标题、基线快进、交互、投影差分与上下文用量 */
	private handleEnvelope(
		cascadeId: string,
		envelope: AgyStateUpdateEnvelope,
		projection: AgyCascadeProjection,
		sink: AgentEventSink,
		baselineStepWaterline: number,
		timedOutClientMessageId?: string,
	): { deltas: AgyProjectionDelta[]; baselineConsumed: boolean; errorMessage: string | null } {
		this.handleEnvelopeTitle(cascadeId, envelope);

		const stepsUpdate = envelope.update?.mainTrajectoryUpdate?.stepsUpdate;
		const hasBaselineSteps = Boolean(
			stepsUpdate &&
			((Array.isArray(stepsUpdate.indices) && stepsUpdate.indices.length > 0) || stepsUpdate.totalLength === 0),
		);

		// 仅在收到含 stepsUpdate 的真实基线帧时消耗快进标记；纯状态/心跳首帧不提前清标记
		let suppressInitialDeltas = false;
		let suppressUpToStepIndex = baselineStepWaterline >= 0 ? baselineStepWaterline : undefined;
		let baselineConsumed = false;
		if (this.sessionsNeedingFastForward.has(cascadeId)) {
			if (hasBaselineSteps) {
				baselineConsumed = true;
				this.sessionsNeedingFastForward.delete(cascadeId);
				if (timedOutClientMessageId && Array.isArray(stepsUpdate?.indices) && Array.isArray(stepsUpdate?.steps)) {
					// 超时后迟到的基线帧可能同时包含旧历史与本轮新回复：定位本轮 USER_INPUT 步，仅抑制其之前的旧步骤
					let localUserStep = -1;
					const count = Math.min(stepsUpdate.indices.length, stepsUpdate.steps.length);
					for (let i = 0; i < count; i++) {
						const st = stepsUpdate.steps[i] as Record<string, unknown> | undefined;
						const ui = st?.userInput as Record<string, unknown> | undefined;
						if (ui?.clientMessageId === timedOutClientMessageId) {
							const idx = Number(stepsUpdate.indices[i]);
							if (Number.isInteger(idx) && idx >= 0) localUserStep = idx;
						}
					}
					if (localUserStep >= 0) {
						suppressUpToStepIndex = localUserStep;
					} else {
						suppressInitialDeltas = true;
					}
				} else {
					suppressInitialDeltas = true;
				}
			}
		}

		// 基线快进帧仅同步 waitingKeys 不重弹旧审批/提问框
		this.handleWaitingSteps(cascadeId, envelope.update, sink, suppressInitialDeltas);

		const deltas = projection.applyEnvelope(envelope, {
			suppressInitialDeltas,
			...(!suppressInitialDeltas && suppressUpToStepIndex !== undefined ? { suppressUpToStepIndex } : {}),
		});
		let errorMessage: string | null = null;
		for (const delta of deltas) {
			if (delta.type === "error") {
				errorMessage = delta.message;
				continue;
			}
			this.dispatchDelta(cascadeId, delta, sink);
		}

		// 上下文窗口用量（如帧内携带 contextWindowUsage）
		const usage = projection.contextUsage;
		if (usage && typeof usage.tokens === "number") {
			const prevUsage = this.lastContextUsageBySession.get(cascadeId);
			const nextKey = `${usage.tokens}|${usage.contextWindow ?? ""}`;
			if (prevUsage !== nextKey) {
				this.lastContextUsageBySession.set(cascadeId, nextKey);
				sink.onContextUsageUpdate?.({
					contextTokens: usage.tokens,
					...(typeof usage.contextWindow === "number" ? { contextWindow: usage.contextWindow } : {}),
				});
			}
		}
		return { deltas, baselineConsumed, errorMessage };
	}

	/** 从原始帧中提取会话标题（协议若推送新标题字段则回调已注册监听器） */
	private handleEnvelopeTitle(cascadeId: string, envelope: AgyStateUpdateEnvelope): void {
		const update = readRecord(envelope?.update);
		if (!update) return;
		const mainUpdate = readRecord(update.mainTrajectoryUpdate);
		const candidates: unknown[] = [
			update.trajectoryTitle,
			update.conversationTitle,
			update.cascadeTitle,
			update.title,
			mainUpdate?.title,
		];
		for (const candidate of candidates) {
			if (typeof candidate !== "string") continue;
			const title = candidate.trim();
			if (!title) continue;
			if (this.lastTitleBySession.get(cascadeId) === title) return;
			this.lastTitleBySession.set(cascadeId, title);
			this.sessionTitleListener?.(cascadeId, title);
			return;
		}
	}

	/** 处理 `mainTrajectoryUpdate.waitingSteps`：按 Proxy 安全标记派发审批 / 提问请求 */
	private handleWaitingSteps(
		cascadeId: string,
		update: AgyStateUpdateEnvelope["update"],
		sink: AgentEventSink,
		suppressDispatch = false,
	): void {
		const rawWaiting = update?.mainTrajectoryUpdate?.waitingSteps;
		const waiting = Array.isArray(rawWaiting) ? rawWaiting : [];
		const prevKeys = this.waitingKeysBySession.get(cascadeId) ?? new Set<string>();
		const nextKeys = new Set<string>();

		waiting.forEach((rawStep, index) => {
			const step = readRecord(rawStep);
			if (!step) return;
			const stepKey = resolveWaitingStepKey(step, index);
			nextKeys.add(stepKey);
			if (suppressDispatch || prevKeys.has(stepKey)) return;

			const kind = classifyWaitingStep(step);
			const requestId = `agy-native-${kind}-${++this.interactionSeq}`;
			if (kind === "question") {
				// Proxy 安全判定：只认显式 supportsQuestion === true，严禁用 typeof 判断
				if (sink.supportsQuestion !== true || typeof sink.onQuestionRequest !== "function") return;
				const questions = extractWaitingQuestions(step);
				this.pendingInteractions.set(requestId, { cascadeId, stepKey, kind, turnSeq: this.activeTurn?.seq });
				sink.onQuestionRequest(requestId, questions);
				return;
			}
			if (sink.supportsApproval !== true || typeof sink.onApprovalRequest !== "function") return;
			const { toolName, params } = extractWaitingApproval(step);
			this.pendingInteractions.set(requestId, { cascadeId, stepKey, kind, turnSeq: this.activeTurn?.seq });
			sink.onApprovalRequest(requestId, toolName, params);
		});

		// 已消失的 waitingStep：同步清理挂起登记（实现多端审批消框）
		for (const oldKey of prevKeys) {
			if (nextKeys.has(oldKey)) continue;
			for (const [requestId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === cascadeId && entry.stepKey === oldKey) {
					this.pendingInteractions.delete(requestId);
				}
			}
		}
		this.waitingKeysBySession.set(cascadeId, nextKeys);
	}

	/** 将投影差分事件转发到 AgentEventSink */
	private dispatchDelta(_cascadeId: string, delta: AgyProjectionDelta, sink: AgentEventSink): void {
		switch (delta.type) {
			case "thinking_delta":
				sink.onThinkingDelta(delta.delta);
				return;
			case "text_delta":
				sink.onTextDelta(delta.delta);
				return;
			case "tool_start":
				sink.onToolStart(delta.toolCallId, delta.toolName, delta.args);
				return;
			case "tool_end":
				if (delta.isError) {
					sink.onToolEnd(delta.toolCallId, { error: delta.resultText || "工具执行失败" });
				} else {
					sink.onToolEnd(delta.toolCallId, { output: delta.resultText });
				}
				return;
			case "error":
				sink.onError(delta.message);
				return;
			case "hook_event":
				sink.onHookEvent?.({
					callId: `agy-hook-${delta.stepIndex}`,
					hookEvent: delta.event,
					message: delta.message,
					phase: delta.event.startsWith("Post") ? "after" : "before",
				});
				return;
			case "external_user_message":
			case "status":
				// 外部消息由 live-bridge 负责渲染；状态事件不直接映射到本轮 sink
				return;
			default:
				return;
		}
	}

	/** 拼接附件说明文本（复用 domains/attachments 的 describeCliAttachment） */
	private buildPromptText(prompt: string, attachments?: PromptAttachment[]): string {
		if (!Array.isArray(attachments) || attachments.length === 0) return prompt;
		const notes = attachments
			.map((att) => {
				const described = describeCliAttachment(att);
				if (described) return described;
				// 兜底：若绕过 materializeUploads 传入未落盘的内联图片，仍保留可读提示避免静默丢弃
				if (att.imageData) {
					return `Attached image: ${JSON.stringify(att.name || "image")}.`;
				}
				return null;
			})
			.filter((line): line is string => typeof line === "string" && line.length > 0);
		if (notes.length === 0) return prompt;
		return `${prompt}\n\n[Attachments]\n${notes.join("\n")}`;
	}

	private ensureProjection(cascadeId: string): AgyCascadeProjection {
		let projection = this.projections.get(cascadeId);
		if (!projection) {
			projection = new AgyCascadeProjection(cascadeId);
			this.projections.set(cascadeId, projection);
		}
		return projection;
	}

	// ───────────────────────────── 控制面 ─────────────────────────────

	async steerTurn(
		sessionId: string,
		text: string,
		attachments?: PromptAttachment[],
	): Promise<{ ok: boolean; reason?: string }> {
		const target = sessionId || this.activeSessionId || "";
		if (!target) return { ok: false, reason: "缺少 sessionId，无法插队发送" };
		const turn = this.activeTurn;
		if (!turn || turn.cascadeId !== target || turn.abortController.signal.aborted) {
			return { ok: false, reason: "当前会话没有运行中的轮次" };
		}
		const effectiveText = this.buildPromptText(text, attachments);
		const clientMessageId = `lendeck-steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		try {
			this.ensureProjection(target).registerLocalClientMessageId(clientMessageId);
			const requestedModel = await this.resolveRequestedModelForTurn();
			if (this.activeTurn?.seq !== turn.seq || turn.abortController.signal.aborted) {
				return { ok: false, reason: "当前会话轮次已结束" };
			}
			await this.client.sendCascadeUserMessage({
				cascadeId: target,
				clientMessageId,
				items: [{ text: effectiveText }],
				...(requestedModel ? { cascadeConfig: { plannerConfig: { requestedModel } } } : {}),
			});
			this.connected = true;
			// 主动合成 onUserMessageChunk，确保前端立即将插队消息落为正式用户气泡并切分助手输出段（与 agy-acp 对齐）
			const hasAttachments = (attachments?.length ?? 0) > 0;
			const hasImage = Boolean(
				attachments?.some((att) => Boolean(att.imageData || att.mimeType?.startsWith("image/"))),
			);
			const syntheticText = text.trim() ? text : hasImage ? "[图片]" : hasAttachments ? "[附件]" : effectiveText;
			if (syntheticText && this.activeTurn?.seq === turn.seq && !turn.abortController.signal.aborted) {
				turn.sink.onUserMessageChunk?.(syntheticText);
			}
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: messageOf(err) };
		}
	}

	async abort(): Promise<void> {
		this.aborted = true;
		const turn = this.activeTurn;
		const cascadeId = turn?.cascadeId ?? this.activeSessionId;
		try {
			turn?.abortController.abort();
		} catch {
			// AbortController 重复中止无副作用，忽略即可
		}
		if (!cascadeId) return;
		try {
			await this.client.cancelInvocation(cascadeId);
		} catch (err) {
			// 取消失败不应阻断中断链路，记录后可追
			console.warn(`[agy-native] cancelInvocation 失败（cascadeId=${cascadeId}）：${messageOf(err)}`);
		}
	}

	/**
	 * 原生回滚到指定用户轮次对应的步骤（原地截断，不产生新 cascadeId）。
	 * 严格遵循 driver-base.ts 三态契约：成功 `{ ok: true }`；未改动底层失败 `{ ok: false, reason }`。
	 */
	override async revertToTurn(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): Promise<{ ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string }> {
		if (!sessionId) return { ok: false, reason: "缺少 sessionId" };
		const resolved = this.resolveRevertStepIndex(sessionId, options);
		if (resolved === null) {
			return {
				ok: false,
				reason: `无法定位可回滚步骤（messageId=${options.messageId}, userTurnIndex=${options.userTurnIndex}）`,
			};
		}
		const resetLocalState = (): void => {
			// 底层已原地截断：无论本地是否已有投影，均重置并标记快进，避免冷恢复后重放旧步骤或残留旧交互
			const projection = this.projections.get(sessionId);
			if (projection) {
				projection.reset();
			}
			this.sessionsNeedingFastForward.add(sessionId);
			this.waitingKeysBySession.delete(sessionId);
			this.lastContextUsageBySession.delete(sessionId);
			for (const [reqId, entry] of this.pendingInteractions) {
				if (entry.cascadeId === sessionId) this.pendingInteractions.delete(reqId);
			}
		};
		try {
			await this.client.revertToStep(sessionId, resolved);
			this.connected = true;
			resetLocalState();
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: messageOf(err) };
		}
	}

	/**
	 * 通过本地 projection（或冷恢复时回退 transcript.jsonl）的用户消息快照解析目标 stepIndex。
	 * 无法定位时返回 `null`（严格 fail-closed，遵守三态契约）。
	 */
	private resolveRevertStepIndex(
		sessionId: string,
		options: {
			messageId: string;
			userTurnIndex: number;
			messageTimestamp?: number;
			messageText?: string;
			inclusive?: boolean;
		},
	): number | null {
		const projection = this.projections.get(sessionId);
		const userSteps: Array<{ stepIndex: number; text: string; timestamp?: number }> = [];
		const collectUserSteps = (
			messages: ReadonlyArray<{ id?: string; role?: string; content?: unknown; timestamp?: number }>,
		) => {
			for (const message of messages) {
				if (message.role !== "user") continue;
				const match = /^(?:agy-live-u|agy-u)-(\d+)$/.exec(message.id || "");
				if (!match) continue;
				const stepIndex = Number.parseInt(match[1], 10);
				if (!Number.isInteger(stepIndex) || stepIndex < 0) continue;
				const text = Array.isArray(message.content)
					? message.content
							.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
							.map((b) => b.text)
							.join("\n")
							.trim()
					: "";
				userSteps.push({
					stepIndex,
					text,
					timestamp: typeof message.timestamp === "number" && message.timestamp > 0 ? message.timestamp : undefined,
				});
			}
			userSteps.sort((a, b) => a.stepIndex - b.stepIndex);
		};
		if (projection) {
			collectUserSteps(projection.buildSnapshot().messages);
		}
		// 冷恢复/服务重启后内存投影为空时，回退读取 transcript.jsonl 定位原生 stepIndex
		if (userSteps.length === 0) {
			try {
				const rebuilt = rebuildAgyConversationFromTranscript(sessionId);
				if (rebuilt?.messages?.length) {
					collectUserSteps(rebuilt.messages);
				}
			} catch {
				// 读盘失败时保持 fail-closed
			}
		}

		let target: { stepIndex: number; text: string; timestamp?: number } | undefined;

		// 1. 优先匹配历史同步下来的 agy-u-<step_index> / agy-live-u-<step_index> ID
		const idMatch = /^(?:agy-u|agy-live-u)-(\d+)$/.exec(options.messageId || "");
		if (idMatch) {
			const targetStep = Number.parseInt(idMatch[1], 10);
			target = userSteps.find((entry) => entry.stepIndex === targetStep);
			if (!target && userSteps.length === 0) {
				// 本地无投影快照时仍允许直接按 ID 指定的步骤回滚
				return this.applyInclusiveStepOffset(targetStep, options.inclusive);
			}
		}

		if (userSteps.length === 0) return null;

		let targetTs =
			typeof options.messageTimestamp === "number" && Number.isFinite(options.messageTimestamp)
				? options.messageTimestamp
				: Number.NaN;
		if (!Number.isFinite(targetTs)) {
			const tsMatch = /^u-(\d{10,15})-/.exec(options.messageId || "");
			if (tsMatch) targetTs = Number.parseInt(tsMatch[1], 10);
		}

		// 2. 按文本精确匹配；多条同文时按时间戳最近者消歧
		const normText = options.messageText?.trim();
		if (!target && normText) {
			const textMatches = userSteps.filter((entry) => entry.text === normText);
			if (textMatches.length === 1) {
				target = textMatches[0];
			} else if (textMatches.length > 1) {
				if (Number.isFinite(targetTs)) {
					target = textMatches.reduce((best, cur) => {
						const bestDiff = best.timestamp !== undefined ? Math.abs(best.timestamp - targetTs) : Infinity;
						const curDiff = cur.timestamp !== undefined ? Math.abs(cur.timestamp - targetTs) : Infinity;
						return curDiff < bestDiff ? cur : best;
					});
				} else {
					target = textMatches[textMatches.length - 1];
				}
			}
		}

		// 3. 纯附件等无文本消息：按时间戳近邻匹配（30 秒容差）
		if (!target && Number.isFinite(targetTs)) {
			let bestEntry: (typeof userSteps)[number] | undefined;
			let bestDiff = 30_000;
			for (const entry of userSteps) {
				if (entry.timestamp === undefined) continue;
				const diff = Math.abs(entry.timestamp - targetTs);
				if (diff <= bestDiff) {
					bestDiff = diff;
					bestEntry = entry;
				}
			}
			target = bestEntry;
		}

		// 4. 最后回退按 userTurnIndex 索引匹配；超出范围或无法定位一律 fail-closed 返回 null
		if (!target && options.userTurnIndex >= 0 && options.userTurnIndex < userSteps.length) {
			target = userSteps[options.userTurnIndex];
		}
		if (!target) return null;
		return this.applyInclusiveStepOffset(target.stepIndex, options.inclusive);
	}

	/** inclusive=true 保留目标用户轮次（截到该步）；否则回滚到该轮之前（stepIndex - 1） */
	private applyInclusiveStepOffset(stepIndex: number, inclusive?: boolean): number | null {
		if (inclusive) return stepIndex;
		if (stepIndex <= 0) return null;
		return stepIndex - 1;
	}

	override async respondApproval(
		requestId: string,
		decision: "approve" | "edit" | "deny",
		editedParams?: Record<string, unknown>,
		reason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "approval") return false;
		try {
			await this.client.handleUserInteraction(entry.cascadeId, {
				type: "approval",
				requestId,
				toolCallId: entry.stepKey,
				decision,
				...(editedParams ? { editedParams } : {}),
				...(reason ? { reason } : {}),
			});
			this.pendingInteractions.delete(requestId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] respondApproval 失败（requestId=${requestId}）：${messageOf(err)}`);
			return false;
		}
	}

	override async respondQuestion(
		requestId: string,
		answers: QuestionAnswer[],
		cancelled?: boolean,
		cancelReason?: string,
	): Promise<boolean> {
		const entry = this.pendingInteractions.get(requestId);
		if (!entry || entry.kind !== "question") return false;
		try {
			await this.client.handleUserInteraction(entry.cascadeId, {
				type: "question",
				requestId,
				toolCallId: entry.stepKey,
				...(cancelled ? { cancelled: true, ...(cancelReason ? { cancelReason } : {}) } : { answers: answers ?? [] }),
			});
			this.pendingInteractions.delete(requestId);
			return true;
		} catch (err) {
			console.warn(`[agy-native] respondQuestion 失败（requestId=${requestId}）：${messageOf(err)}`);
			return false;
		}
	}

	// ───────────────────────────── 模型与标题 ─────────────────────────────

	override async listModels(forceRefresh?: boolean): Promise<DriverModelInfo[]> {
		try {
			const data = await this.client.getModelConfigData({ forceRefresh, autoStart: false });
			const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
			if (configs.length > 0) {
				this.connected = true;
				this.cacheModelConfigs(data, configs);
				const models: DriverModelInfo[] = [
					{ id: DEFAULT_MODEL_ID, name: DEFAULT_MODEL_LABEL, discoverySource: "discovered" },
				];
				const seen = new Set<string>([DEFAULT_MODEL_ID]);
				for (const cfg of configs) {
					const rawId = resolveModelOrAliasId(cfg?.modelOrAlias);
					if (!rawId) continue;
					const label = typeof cfg.label === "string" && cfg.label.trim() ? cfg.label.trim() : rawId;
					const slug = isAgyModelEnumId(rawId) ? slugifyAgyModelLabel(label) : "";
					const preferredRawId = slug && !seen.has(namespacedAgyModelId(this.id, slug)) ? slug : rawId;
					const id = namespacedAgyModelId(this.id, preferredRawId);
					if (seen.has(id)) continue;
					seen.add(id);
					models.push({
						id,
						name: label,
						...(typeof cfg.supportsImages === "boolean" ? { vision: cfg.supportsImages } : {}),
						discoverySource: "discovered",
					});
				}
				return models;
			}
		} catch {
			// 共享 agy server 未运行或网络失败：静默回退内置模型列表
			this.connected = false;
		}
		return this.buildFallbackModels();
	}

	/** 缓存模型配置到解析表：label / 动态 slug / 原始 id / 命名空间 id 都能回查到 ModelOrAlias */
	private cacheModelConfigs(
		data: AgyModelConfigData,
		configs: NonNullable<AgyModelConfigData["clientModelConfigs"]>,
	): void {
		this.modelAliasMap.clear();
		this.modelDisplayIdMap.clear();
		this.defaultModelOrAlias = data.defaultOverrideModelConfig?.modelOrAlias
			? { ...data.defaultOverrideModelConfig.modelOrAlias }
			: null;
		if (this.defaultModelOrAlias) {
			this.modelAliasMap.set(DEFAULT_MODEL_ID, { ...this.defaultModelOrAlias });
		}
		const usedDisplaySlugs = new Set<string>();
		for (const cfg of configs) {
			const modelOrAlias = cfg?.modelOrAlias;
			const rawId = resolveModelOrAliasId(modelOrAlias);
			if (!modelOrAlias || !rawId) continue;
			const entry: AgyModelOrAlias = { ...modelOrAlias };
			const label = typeof cfg.label === "string" ? cfg.label.trim() : "";
			const slug = label ? slugifyAgyModelLabel(label) : "";
			const dotSlug = label ? dotSlugifyAgyModelLabel(label) : "";

			if (isAgyModelEnumId(rawId) && slug && !usedDisplaySlugs.has(slug)) {
				usedDisplaySlugs.add(slug);
				this.modelDisplayIdMap.set(rawId, slug);
			} else {
				this.modelDisplayIdMap.set(rawId, rawId);
			}

			const keys = [
				rawId,
				namespacedAgyModelId(this.id, rawId),
				stripAgyEnginePrefix(rawId),
				label,
				slug,
				slug ? namespacedAgyModelId(this.id, slug) : "",
				slug ? `${this.id}/${slug}` : "",
				dotSlug,
				dotSlug ? namespacedAgyModelId(this.id, dotSlug) : "",
				dotSlug ? `${this.id}/${dotSlug}` : "",
			];
			for (const key of keys) {
				if (key && !this.modelAliasMap.has(key)) {
					this.modelAliasMap.set(key, entry);
				}
			}
		}
	}

	/** 将回合实际使用的模型转为前端气泡可读展示 ID（含 `/` 的网关模型自动补引擎命名空间，避免模型执行偏移） */
	private resolveDisplayModelId(usedModel: AgyModelOrAlias | null): string {
		const format = (id: string): string => {
			if (!id) return DEFAULT_MODEL_ID;
			return namespacedAgyModelId(this.id, id);
		};
		const usedRawId = resolveModelOrAliasId(usedModel ?? undefined);
		if (usedRawId) {
			const mapped = this.modelDisplayIdMap.get(usedRawId);
			if (mapped) return format(mapped);
			const fromClient = this.client.resolveModelDisplayId?.(usedRawId);
			if (fromClient && fromClient !== usedRawId) return format(fromClient);
		}
		const cur = (this.currentModelId ?? "").trim();
		const bare = stripAgyEnginePrefix(cur);
		if (bare && bare !== DEFAULT_MODEL_ID && !isAgyModelEnumId(bare)) {
			return format(bare);
		}
		return format(usedRawId || bare || DEFAULT_MODEL_ID);
	}

	private buildFallbackModels(): DriverModelInfo[] {
		return mergeAgyModels([], []).map((model) => ({
			id: namespacedAgyModelId(this.id, model.id),
			name: model.name,
			discoverySource: "builtin" as const,
		}));
	}

	override async setModel(modelId: string): Promise<void> {
		const raw = (modelId ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		this.currentModelId = raw || DEFAULT_MODEL_ID;

		if (!bare || bare === DEFAULT_MODEL_ID) {
			this.selectedModelOrAlias = this.defaultModelOrAlias ? { ...this.defaultModelOrAlias } : null;
			return;
		}

		let mapped = this.modelAliasMap.get(bare) ?? this.modelAliasMap.get(raw);
		if (!mapped && this.modelAliasMap.size === 0) {
			// 解析表尚未预热：尝试拉取一次在线模型配置再回查
			await this.listModels(false).catch(() => {});
			mapped = this.modelAliasMap.get(bare) ?? this.modelAliasMap.get(raw);
		}
		if (mapped) {
			this.selectedModelOrAlias = { ...mapped };
			return;
		}
		// 仅当符合 ConnectRPC Model 枚举格式（MODEL_*）时才允许直接透传；
		// 旧版 CLI 别名（如 claude-sonnet-5-5-low）不透传，留到发消息前刷新在线配置或安全回退默认模型。
		if (isAgyModelEnumId(bare)) {
			this.selectedModelOrAlias = { model: bare };
			return;
		}
		this.selectedModelOrAlias = this.defaultModelOrAlias ? { ...this.defaultModelOrAlias } : null;
	}

	/**
	 * 发消息前解析本次请求应携带的 `plannerConfig.requestedModel`：
	 * - 已有合法映射直接返回；
	 * - 若解析表尚未预热（如发消息前共享 server 才刚启动），用 `autoStart: true` 拉取在线配置再按 `currentModelId` 匹配；
	 * - 仍未命中旧别名时安全回退服务端默认模型（或首个有效模型），杜绝发送非法枚举名。
	 */
	private async resolveRequestedModelForTurn(): Promise<AgyModelOrAlias | null> {
		if (this.selectedModelOrAlias) {
			return { ...this.selectedModelOrAlias };
		}
		if (this.modelAliasMap.size === 0) {
			try {
				const data = await this.client.getModelConfigData({ autoStart: true });
				const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
				if (configs.length > 0 || data?.defaultOverrideModelConfig?.modelOrAlias) {
					this.cacheModelConfigs(data, configs);
				}
			} catch {
				// 交由下方 sendCascadeUserMessage 统一走默认兜底与错误处理
			}
		}
		const raw = (this.currentModelId ?? "").trim();
		const bare = stripAgyEnginePrefix(raw);
		if (bare && bare !== DEFAULT_MODEL_ID) {
			const mapped = this.modelAliasMap.get(bare) ?? this.modelAliasMap.get(raw);
			if (mapped) {
				this.selectedModelOrAlias = { ...mapped };
				return { ...mapped };
			}
		}
		if (this.defaultModelOrAlias) {
			return { ...this.defaultModelOrAlias };
		}
		for (const entry of this.modelAliasMap.values()) {
			return { ...entry };
		}
		return null;
	}

	/** 当前生效的模型标识（供发送消息时构造 plannerConfig.requestedModel） */
	getSelectedModelOrAlias(): AgyModelOrAlias | null {
		return this.selectedModelOrAlias ? { ...this.selectedModelOrAlias } : null;
	}

	onSessionTitleUpdate(listener: (sessionId: string, title: string) => void): void {
		this.sessionTitleListener = listener;
	}

	// ───────────────────────────── 释放 ─────────────────────────────

	/**
	 * 仅释放本 driver 持有的流订阅与本地缓存。
	 * 严禁调用 `deleteTrajectory`，也绝不关闭或杀掉全局共享的 `agy server`。
	 */
	dispose(): void {
		this.disposed = true;
		this.aborted = true;
		try {
			this.activeTurn?.abortController.abort();
		} catch {
			// 已中止时重复 abort 无副作用
		}
		this.activeTurn = null;
		this.projections.clear();
		this.sessionsNeedingFastForward.clear();
		this.waitingKeysBySession.clear();
		this.pendingInteractions.clear();
		this.lastTitleBySession.clear();
		this.lastContextUsageBySession.clear();
		this.modelAliasMap.clear();
		this.modelDisplayIdMap.clear();
		this.sessionTitleListener = null;
		this.connected = false;
	}
}
