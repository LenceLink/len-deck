/**
 * 外部原生 Antigravity 对话的 ConnectRPC 实时流桥接器（agy-live-bridge）。
 *
 * 职责：
 * 1. 当用户在 LenDeck 打开外部原生会话（如终端 `agy --server` 正在跑的对话）时，
 *    优先尝试订阅 `StreamAgentStateUpdates` 获取逐帧实时流式输出，避免只能等 step 落盘；
 * 2. 全部状态刷新严格通过 `host.flushSnapshot()`（经 `UniversalRoomHub.decorateRoomFrame`），
 *    绝不旁路直发 WS 帧；
 * 3. 与 `AgyNativeDriver` 共享 `driverStreamOwners` 互斥表：当本端驱动正在主动执行 `sendPrompt()`
 *    时自动让出消费权，防止双源重复写入 `conv.messages`；
 * 4. 当共享 `agy server` 未运行、会话不属于当前 server（如 `agy --no-server`）或重连超限时，
 *    自动触发 `onFallback()` 回调无缝降级回现有 `transcript.jsonl` 监听。
 */

import type { UniversalConversation } from "./universal-types.js";
import { type AgyConnectClient, type AgyStateUpdateEnvelope, getSharedAgyConnectClient } from "./agy-connect-client.js";
import {
	buildAgyApprovalInteractionPayload,
	buildAgyQuestionInteractionPayload,
	classifyAgyWaitingStep,
	collectAgyWaitingCandidates,
	extractAgyWaitingApproval,
	extractAgyWaitingQuestions,
	readAgyRecord,
	resolveAgyWaitingStepKey,
	type AgyPendingInteractionMeta,
} from "./agy-interaction.js";
import { AgyCascadeProjection } from "./agy-state-mapper.js";
import type { AgyWakeupHost } from "./agy-wakeup-sync.js";

const RECONNECT_BACKOFF_MS = [500, 1000, 2000, 5000] as const;
const MAX_RECONNECT_ATTEMPTS = RECONNECT_BACKOFF_MS.length;

/** 正在被本端 AgyNativeDriver 主动消费流的 driverSessionId 引用计数表（防止外部桥接双写与多路提前释放） */
const driverOwnedSessions = new Map<string, number>();

/** 声明本端驱动正在接管指定 driverSessionId 的实时流（引用计数 +1） */
export function claimAgyDriverStream(driverSessionId: string): void {
	if (!driverSessionId) return;
	driverOwnedSessions.set(driverSessionId, (driverOwnedSessions.get(driverSessionId) ?? 0) + 1);
}

/** 释放本端驱动对指定 driverSessionId 实时流的独占接管（引用计数 -1，归零后移除） */
export function releaseAgyDriverStream(driverSessionId: string): void {
	if (!driverSessionId) return;
	const next = (driverOwnedSessions.get(driverSessionId) ?? 0) - 1;
	if (next > 0) driverOwnedSessions.set(driverSessionId, next);
	else driverOwnedSessions.delete(driverSessionId);
}

/** 判断指定 driverSessionId 当前是否正由本端驱动接管 */
export function isAgyDriverStreamClaimed(driverSessionId: string): boolean {
	return Boolean(driverSessionId && (driverOwnedSessions.get(driverSessionId) ?? 0) > 0);
}

export interface AgyLiveBridgeEntry {
	convId: string;
	driverSessionId: string;
	cwd: string;
	conv: UniversalConversation;
	projection: AgyCascadeProjection;
	abortController: AbortController;
	/** 正在探活或建连中（首帧到达前即视作占用，防与 transcript 2s 轮询双写） */
	connecting: boolean;
	active: boolean;
	stopped: boolean;
	flushTimer: NodeJS.Timeout | null;
	pendingForceFull: boolean;
	waitingKeys: Set<string>;
	pendingInteractions: Map<string, AgyPendingInteractionMeta>;
}

const liveBridgeStates = new WeakMap<object, Map<string, AgyLiveBridgeEntry>>();

function bridgesOf(host: object): Map<string, AgyLiveBridgeEntry> {
	let map = liveBridgeStates.get(host);
	if (!map) {
		map = new Map<string, AgyLiveBridgeEntry>();
		liveBridgeStates.set(host, map);
	}
	return map;
}

/** 从 agy 消息 ID 后缀提取原生 stepIndex（兼容 agy-live-a-N / agy-a-N / agy-wakeup-a-N） */
function extractAgyStepIndexFromMsgId(id: string | undefined): number | null {
	if (!id) return null;
	const match = /^agy-(?:live-|wakeup-)?[a-z]+-(\d+)$/.exec(id);
	if (!match) return null;
	const n = Number.parseInt(match[1], 10);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 提取消息主体文本指纹（用于校验回滚复用 stepIndex 时旧统计是否仍归属同一回复） */
function messageContentFingerprint(msg: UniversalConversation["messages"][number]): string {
	const parts: string[] = [];
	const content = Array.isArray(msg.content) ? msg.content : [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as unknown as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string") parts.push(`t:${rec.text.slice(0, 80)}`);
		else if (rec.type === "toolCall" && typeof rec.name === "string") parts.push(`c:${rec.name}`);
	}
	return parts.join("|");
}

const PRESERVED_METRIC_KEYS = ["durationMs", "ttftMs", "genDurationMs", "firstTokenAt", "tokensPerSec"] as const;

/** 保留既有消息上的 usage / stepUsages 与耗时指标，优先按精确 ID 或 stepIndex 匹配，避免顺序错位与回滚错贴统计 */
function preserveExistingMessageStats(
	prevMessages: UniversalConversation["messages"],
	nextMessages: UniversalConversation["messages"],
): UniversalConversation["messages"] {
	if (!Array.isArray(prevMessages) || prevMessages.length === 0) return nextMessages;
	const prevById = new Map<string, UniversalConversation["messages"][number]>();
	const prevByStep = new Map<number, UniversalConversation["messages"][number]>();
	for (const m of prevMessages) {
		if (m?.id) prevById.set(m.id, m);
		if (m?.role === "assistant") {
			const stepIdx = extractAgyStepIndexFromMsgId(m.id);
			if (stepIdx !== null) prevByStep.set(stepIdx, m);
		}
	}
	return nextMessages.map((msg) => {
		if (msg.role !== "assistant") return msg;
		const stepIdx = extractAgyStepIndexFromMsgId(msg.id);
		const matched = prevById.get(msg.id) ?? (stepIdx !== null ? prevByStep.get(stepIdx) : undefined);
		if (!matched) return msg;
		const prevRec = matched as unknown as Record<string, unknown>;
		const nextRec = msg as unknown as Record<string, unknown>;
		// 回滚复用同一 stepIndex 时若回复内容已完全变化，禁止把旧消息的统计/耗时贴到新回复上
		const prevFp = messageContentFingerprint(matched);
		const nextFp = messageContentFingerprint(msg);
		const contentCompatible = !prevFp || !nextFp || nextFp.startsWith(prevFp) || prevFp.startsWith(nextFp);
		if (!contentCompatible) return msg;
		const patch: Record<string, unknown> = {};
		let changed = false;
		if (prevRec.usage !== undefined && nextRec.usage === undefined) {
			patch.usage = prevRec.usage;
			changed = true;
		}
		if (prevRec.stepUsages !== undefined && nextRec.stepUsages === undefined) {
			patch.stepUsages = prevRec.stepUsages;
			changed = true;
		}
		for (const key of PRESERVED_METRIC_KEYS) {
			if (typeof prevRec[key] === "number" && nextRec[key] === undefined) {
				patch[key] = prevRec[key];
				changed = true;
			}
		}
		if (!changed) return msg;
		return {
			...msg,
			...patch,
		} as UniversalConversation["messages"][number];
	});
}

/** 判断指定会话当前是否已有活跃或建连中的 ConnectRPC 实时流（用于抑制 transcript 轮询争写） */
export function hasActiveAgyLiveBridge(host: object, convId: string): boolean {
	const entry = bridgesOf(host).get(convId);
	return Boolean(entry && !entry.stopped && (entry.active || entry.connecting));
}

/** 停止指定会话的 ConnectRPC 实时流订阅 */
export function stopAgyLiveBridge(host: object, convId: string): void {
	const map = bridgesOf(host);
	const entry = map.get(convId);
	if (!entry) return;
	entry.stopped = true;
	entry.connecting = false;
	entry.active = false;
	map.delete(convId);
	if (entry.flushTimer) {
		clearTimeout(entry.flushTimer);
		entry.flushTimer = null;
	}
	const wakeupHost = host as Partial<AgyWakeupHost>;
	for (const [reqId, meta] of entry.pendingInteractions) {
		wakeupHost.onAgyExternalInteractionResolved?.(entry.convId, reqId, meta.kind);
	}
	entry.pendingInteractions.clear();
	entry.waitingKeys.clear();
	try {
		entry.abortController.abort();
	} catch {}
}

/** 停止宿主下全部 ConnectRPC 实时流订阅 */
export function stopAllAgyLiveBridges(host: object): void {
	const map = bridgesOf(host);
	for (const convId of [...map.keys()]) {
		stopAgyLiveBridge(host, convId);
	}
}

export interface StartAgyLiveBridgeOptions {
	client?: AgyConnectClient;
	/** 实时流不可用或重连超限时回调，由上层无缝降级回 transcript.jsonl 轮询 */
	onFallback?: () => void;
	/** 帧合并节流间隔（ms，默认 50ms，避免高频 delta 触发过多全量序列化） */
	flushIntervalMs?: number;
}

/**
 * 为指定会话尝试建立 `StreamAgentStateUpdates` 外部实时流旁观。
 * - 若已在监听同一 driverSessionId，直接刷新引用并返回 true；
 * - 若当前本端未发现存活的 `agy server`，立即调用 `onFallback` 并返回 false；
 * - 建连成功后持续按节流节奏经 `host.flushSnapshot()` 推送最新投影给 `UniversalRoomHub`。
 */
/**
 * 判断指定会话是否允许启用 ConnectRPC 实时流旁观（唯一判定源）：
 * - 仅限外部原生 Antigravity 镜像会话（`agy-*`），禁止对 LenDeck 自建 `uconv-*` 会话全量覆写消息（会破坏 `u-*`/`a-*` ID 与 `turnDiffs` 锚点）；
 * - 禁止对独立 `agy acp` 子进程驱动的会话（`agy-quick` / `driver.id === "agy-acp"`）订阅共享 `cli-server`，避免跨进程状态滞后覆写历史。
 */
export function canUseAgyLiveBridge(
	host: Pick<AgyWakeupHost, "disposed" | "engine" | "driver">,
	conv: UniversalConversation | null | undefined,
): boolean {
	if (!conv?.driverSessionId || conv.isEphemeral || host.disposed) return false;
	if (!conv.id.startsWith("agy-")) return false;
	if (host.driver?.id === "agy-acp") return false;
	if (
		host.engine === "agy-quick" ||
		host.engine === "agy-q" ||
		conv.engine === "agy-quick" ||
		conv.engine === "agy-q" ||
		conv.engine === "agy-acp"
	)
		return false;
	return true;
}

export async function startAgyLiveBridge(
	host: AgyWakeupHost,
	conv: UniversalConversation,
	cwd: string,
	options: StartAgyLiveBridgeOptions = {},
): Promise<boolean> {
	if (!canUseAgyLiveBridge(host, conv)) {
		options.onFallback?.();
		return false;
	}
	const driverSessionId = conv.driverSessionId!;
	const map = bridgesOf(host);
	const existing = map.get(conv.id);
	if (existing && !existing.stopped && existing.driverSessionId === driverSessionId) {
		existing.conv = conv;
		existing.cwd = cwd;
		return true;
	}

	const client = options.client ?? getSharedAgyConnectClient();

	// 在 await hasLiveServer 之前同步占位登记，防止异步窗口被 stopAgyLiveBridge / 并发重入导致幽灵复活或双流并发
	stopAgyLiveBridge(host, conv.id);
	const entry: AgyLiveBridgeEntry = {
		convId: conv.id,
		driverSessionId,
		cwd,
		conv,
		projection: new AgyCascadeProjection(driverSessionId),
		abortController: new AbortController(),
		connecting: true,
		active: false,
		stopped: false,
		flushTimer: null,
		pendingForceFull: false,
		waitingKeys: new Set<string>(),
		pendingInteractions: new Map<string, AgyPendingInteractionMeta>(),
	};
	map.set(conv.id, entry);

	// 真实签名：{ allowIdeFallback }（允许回退 IDE 守护进程 ls_*.json）
	let hasServer = false;
	try {
		hasServer = await client.hasLiveServer({ allowIdeFallback: true });
	} catch {
		hasServer = false;
	}
	// 异步探活期间若已被停止或已被更新的会话替换，直接退出（不触发旧回调）
	if (entry.stopped || map.get(conv.id) !== entry) {
		return false;
	}
	if (!hasServer || host.disposed) {
		stopAgyLiveBridge(host, conv.id);
		options.onFallback?.();
		return false;
	}

	const flushIntervalMs = options.flushIntervalMs ?? 50;
	const scheduleFlush = (forceFull: boolean) => {
		if (entry.stopped || host.disposed) return;
		if (forceFull) entry.pendingForceFull = true;
		if (entry.flushTimer) return;
		entry.flushTimer = setTimeout(() => {
			entry.flushTimer = null;
			if (entry.stopped || host.disposed) return;
			const full = entry.pendingForceFull;
			entry.pendingForceFull = false;
			host.flushSnapshot(full);
		}, flushIntervalMs);
		entry.flushTimer.unref?.();
	};

	const applyProjectedState = () => {
		if (entry.stopped || host.disposed) return;
		// 本端正在流式执行或由 AgyNativeDriver 独占接管时，跳过旁观写回避免双写冲突
		if (host.isConvStreaming(entry.convId) || isAgyDriverStreamClaimed(entry.driverSessionId)) {
			return;
		}
		if (host.agyRollbackSyncSuppressed.has(entry.convId)) return;

		const liveConv = host.conversations.get(entry.convId) ?? entry.conv;
		if (!liveConv) return;
		// 若会话已换绑其他 driverSessionId，立即停止旧流防串写
		if (liveConv.driverSessionId !== entry.driverSessionId) {
			stopAgyLiveBridge(host, entry.convId);
			return;
		}
		entry.conv = liveConv;

		const projected = entry.projection.buildSnapshot({
			resolveModelId: (raw) => client.resolveModelDisplayId?.(raw) ?? raw,
		});
		const prevWorking = Boolean(liveConv.externalWorking);
		const nextWorking = projected.isWorking;
		const workingChanged = prevWorking !== nextWorking;

		// 仅当拥有完整基线（或当前会话原本为空）、未落后于已同步水位线且产出有效步骤时覆写消息，
		// 避免稀疏局部帧或跨进程滞后快照清空/回退历史消息
		let messagesChanged = false;
		const syncedStep = typeof liveConv.agySyncedStep === "number" ? liveConv.agySyncedStep : -1;
		const isStaleProjection = liveConv.messages.length > 0 && syncedStep >= 0 && projected.maxStepIndex < syncedStep;
		const canReplaceMessages =
			!isStaleProjection && (entry.projection.hasCompleteBaseline() || liveConv.messages.length === 0);
		if (canReplaceMessages && projected.messages.length > 0) {
			const mergedMessages = preserveExistingMessageStats(liveConv.messages, projected.messages);
			messagesChanged = host.hasAgyMessagesChanged(liveConv.messages, mergedMessages);
			if (messagesChanged) {
				liveConv.messages = mergedMessages;
			}
		}

		// UiMessage 快照不含 step 级标题字段：沿用现有会话标题，不从投影伪造标题

		if (workingChanged) {
			liveConv.externalWorking = nextWorking ? true : undefined;
		}
		// 外部原生 agy 开始执行或产生新消息时，清理上一轮本端发送遗留的 turnTiming，避免前端 Working 计时沿用旧 startedAt 跳动
		if (nextWorking || messagesChanged) {
			delete liveConv.turnTiming;
		}

		// 投影最大 stepIndex（无步骤为 -1）：仅在超过已同步水位线时推进，避免回写旧水位
		if (projected.maxStepIndex >= 0) {
			liveConv.agySyncedStep = Math.max(liveConv.agySyncedStep ?? -1, projected.maxStepIndex);
		}

		if (!messagesChanged && !workingChanged) return;

		liveConv.updatedAt = Date.now();
		host.reconcileAgyStatsFromMessages(liveConv);
		// 回合刚结束（RUNNING -> IDLE）或非运行态下收到新消息变化时均落盘并刷新侧栏列表
		if ((prevWorking && !nextWorking) || (messagesChanged && !nextWorking)) {
			host.store.queueWrite(entry.cwd, liveConv);
			void host.refreshSessions();
		}
		scheduleFlush(true);
	};

	// 后台消费 ConnectRPC 流，支持指数退避重连，失败超限或连续无进展闭合后自动降级
	void (async () => {
		// 预热模型配置缓存，避免实时投影首次展示暴露 MODEL_PLACEHOLDER_* 内部枚举
		void client.getModelConfigData?.({ autoStart: false }).catch(() => {});

		let attempt = 0;
		let idleCloseCount = 0;
		let lastProgressedStep = -1;
		let receivedAnyUpdate = false;
		let externalInteractionSeq = 0;
		const resolveBridgeTrajectoryId = async (meta: AgyPendingInteractionMeta): Promise<string> => {
			if (meta.trajectoryId) return meta.trajectoryId;
			if (entry.projection.trajectoryId) return entry.projection.trajectoryId;
			try {
				const resp = await client.unary<{ trajectory?: { trajectoryId?: string } }>(
					"GetCascadeTrajectory",
					{ cascadeId: meta.cascadeId },
					{ autoStart: false },
				);
				const tid = typeof resp?.trajectory?.trajectoryId === "string" ? resp.trajectory.trajectoryId : "";
				if (tid) return tid;
			} catch {}
			return meta.cascadeId;
		};
		const syncExternalWaitingSteps = (update: AgyStateUpdateEnvelope, liveConv: UniversalConversation) => {
			const candidates = collectAgyWaitingCandidates(
				update.update?.mainTrajectoryUpdate?.waitingSteps,
				entry.projection,
			);
			const nextKeys = new Set<string>();
			candidates.forEach(({ step, stepIndex: rawIndex }, idx) => {
				const stepKey = resolveAgyWaitingStepKey(step, rawIndex ?? idx);
				if (nextKeys.has(stepKey)) return;
				nextKeys.add(stepKey);
				if (entry.waitingKeys.has(stepKey)) return;

				const metaRec = readAgyRecord(step.metadata);
				const tc = readAgyRecord(metaRec?.toolCall);
				const tcId =
					typeof tc?.id === "string" ? tc.id : typeof metaRec?.toolCallId === "string" ? metaRec.toolCallId : "";
				const resolvedStepIndex = (tcId ? entry.projection.findStepIndexByToolCallId(tcId) : undefined) ?? rawIndex;
				const kind = classifyAgyWaitingStep(step);
				const requestId = `agy-ext-${kind}-${++externalInteractionSeq}`;
				if (kind === "question") {
					if (!host.onAgyExternalQuestionRequest) return;
					const extracted = extractAgyWaitingQuestions(step);
					const pendingMeta: AgyPendingInteractionMeta = {
						cascadeId: entry.driverSessionId,
						trajectoryId: entry.projection.trajectoryId,
						stepIndex: resolvedStepIndex,
						stepKey,
						kind,
						interactionType: extracted.interactionType,
						questionIds: extracted.questionIds,
						questionOptionIds: extracted.questionOptionIds,
					};
					entry.pendingInteractions.set(requestId, pendingMeta);
					host.onAgyExternalQuestionRequest(liveConv, requestId, extracted.questions, async (answers, cancelled) => {
						const activeMeta = entry.pendingInteractions.get(requestId);
						if (!activeMeta) return false;
						try {
							const trajectoryId = await resolveBridgeTrajectoryId(activeMeta);
							const payload = buildAgyQuestionInteractionPayload(activeMeta, trajectoryId, answers, cancelled);
							await client.handleUserInteraction(activeMeta.cascadeId, payload);
							entry.pendingInteractions.delete(requestId);
							return true;
						} catch {
							return false;
						}
					});
					return;
				}
				if (!host.onAgyExternalApprovalRequest) return;
				const approval = extractAgyWaitingApproval(step);
				const pendingMeta: AgyPendingInteractionMeta = {
					cascadeId: entry.driverSessionId,
					trajectoryId: entry.projection.trajectoryId,
					stepIndex: resolvedStepIndex,
					stepKey,
					kind,
					interactionType: approval.interactionType,
					proposedCommandLine: approval.proposedCommandLine,
					absolutePathUri: approval.absolutePathUri,
				};
				entry.pendingInteractions.set(requestId, pendingMeta);
				host.onAgyExternalApprovalRequest(
					liveConv,
					requestId,
					approval.toolName,
					approval.params,
					async (decision, editedParams) => {
						const activeMeta = entry.pendingInteractions.get(requestId);
						if (!activeMeta) return false;
						try {
							const trajectoryId = await resolveBridgeTrajectoryId(activeMeta);
							const payload = buildAgyApprovalInteractionPayload(activeMeta, trajectoryId, decision, editedParams);
							await client.handleUserInteraction(activeMeta.cascadeId, payload);
							entry.pendingInteractions.delete(requestId);
							return true;
						} catch {
							return false;
						}
					},
				);
			});

			for (const oldKey of entry.waitingKeys) {
				if (nextKeys.has(oldKey)) continue;
				for (const [reqId, meta] of entry.pendingInteractions) {
					if (meta.stepKey === oldKey) {
						entry.pendingInteractions.delete(reqId);
						host.onAgyExternalInteractionResolved?.(entry.convId, reqId, meta.kind);
					}
				}
			}
			entry.waitingKeys = nextKeys;
		};

		const onUpdate = (update: AgyStateUpdateEnvelope) => {
			if (entry.stopped || host.disposed) return;
			const wasActive = entry.active;
			receivedAnyUpdate = true;
			entry.connecting = false;
			entry.active = true;
			const deltas = entry.projection.applyEnvelope(update);
			if (!host.isConvStreaming(entry.convId) && !isAgyDriverStreamClaimed(entry.driverSessionId)) {
				let latestPlanSteps: unknown = null;
				for (const delta of deltas) {
					if (delta.type === "background_tasks") {
						host.syncAgyBackgroundTasks?.(entry.convId, delta.tasks);
					} else if (
						delta.type === "tool_start" &&
						delta.toolName === "update_steps" &&
						Array.isArray(delta.args?.steps)
					) {
						latestPlanSteps = delta.args.steps;
					}
				}
				if (latestPlanSteps && (wasActive || entry.projection.isRunning())) {
					host.syncAgyPlanSteps?.(entry.convId, latestPlanSteps);
				}
				const liveConv = host.conversations.get(entry.convId) ?? entry.conv;
				if (liveConv && liveConv.driverSessionId === entry.driverSessionId) {
					syncExternalWaitingSteps(update, liveConv);
				}
			}
			const currentMaxStep = entry.projection.getMaxStepIndex();
			// 仅当真正出现新步骤进展时重置退避与无进展计数，防止 RUNNING 态短流反复断连陷入死循环
			if (currentMaxStep > lastProgressedStep) {
				lastProgressedStep = currentMaxStep;
				attempt = 0;
				idleCloseCount = 0;
			}
			applyProjectedState();
		};
		while (!entry.stopped && !host.disposed) {
			const stepBeforeStream = entry.projection.getMaxStepIndex();
			try {
				await client.streamAgentState(entry.driverSessionId, onUpdate, {
					signal: entry.abortController.signal,
					autoStart: false,
					allowIdeFallback: true,
				});
				if (entry.stopped || host.disposed) return;
				// 流正常闭合后：若一直无数据，或连续多次无新步骤进展，直接降级防无限重连
				if (!receivedAnyUpdate) break;
				if (entry.projection.getMaxStepIndex() <= stepBeforeStream) {
					idleCloseCount += 1;
					if (idleCloseCount >= 2) break;
				}
			} catch {
				if (entry.stopped || host.disposed) return;
				entry.connecting = false;
				entry.active = false;
			}

			if (attempt >= MAX_RECONNECT_ATTEMPTS) break;
			const waitMs = RECONNECT_BACKOFF_MS[attempt] ?? 5000;
			attempt += 1;
			await new Promise<void>((resolve) => {
				if (entry.abortController.signal.aborted) {
					resolve();
					return;
				}
				const onAbort = () => {
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(() => {
					entry.abortController.signal.removeEventListener("abort", onAbort);
					resolve();
				}, waitMs);
				timer.unref?.();
				entry.abortController.signal.addEventListener("abort", onAbort, { once: true });
			});
		}

		if (!entry.stopped && !host.disposed) {
			stopAgyLiveBridge(host, entry.convId);
			options.onFallback?.();
		}
	})();

	return true;
}
