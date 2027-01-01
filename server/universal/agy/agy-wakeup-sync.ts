import { createLogger } from "../../logger.js";
import { existsSync, watch, type FSWatcher } from "node:fs";
import {
	getAgyMagpieDualRoute,
	isMagpieGatewayModelId,
	resolveAgyGeminiRoute,
} from "../../domains/agy-magpie-route.js";
import type { UiMessage, UiTextBlock } from "../../protocol.js";
import { stripAgyEnginePrefix } from "../drivers/agy.js";
import {
	type AgySyncedConversation,
	type AgyUiMessage,
	applyAgyBackgroundTaskResults,
	buildAgyStatsFromMessages,
	collectAgyBackgroundTaskResults,
	collectAgyWakeupMessages,
	findAgyTurnWatermark,
	getAgyTranscriptFingerprint,
	getAgyTranscriptPath,
	isAgyConversationWorking,
	rebuildAgyConversationFromTranscript,
} from "./agy-session-sync.js";
import type { UniversalConversation } from "../universal-types.js";
import type { AgyProjectedSnapshot } from "./agy-state-mapper.js";

const wakeupLog = createLogger("agy-wakeup-sync");

/** agy transcript 监听器条目 */
export interface AgyWatcherEntry {
	conv: UniversalConversation;
	logPath: string;
	cwd: string;
	expiresAt: number;
	lastMtimeMs: number;
	lastSize: number;
	debounceTimer: NodeJS.Timeout | null;
	pollTimer: NodeJS.Timeout | null;
	watcher: FSWatcher | null;
}

/** agy transcript 唤醒同步所需的会话宿主视图 */
export interface AgyWakeupHost {
	disposed: boolean;
	conversations: Map<string, UniversalConversation>;
	agyRollbackSyncSuppressed: Set<string>;
	agyWatchers?: Map<string, AgyWatcherEntry>;
	activeConvId: string;
	currentModel: string;
	engine?: string;
	driver?: {
		id?: string;
		attachExternalSession?: (sessionId: string, options?: { autoSubagent?: boolean }) => boolean | void;
		detachExternalSession?: (sessionId: string) => void;
		hasActiveSessionStream?: (sessionId: string) => boolean;
	};
	/** 同步原生后台任务列表（由原生驱动外部副作用监听推送 backgroundTasksUpdate 时调用） */
	syncAgyBackgroundTasks?: (
		convId: string,
		tasks: Array<{
			taskId: string;
			name: string;
			command?: string;
			logPath?: string;
			since?: number;
			isDaemon?: boolean;
		}>,
	) => void;
	/** 外部原生会话待交互已在终端侧处理完毕时同步消框 */
	onAgyExternalInteractionResolved?: (convId: string, requestId: string, kind: "approval" | "question") => void;
	/** 外部原生会话/后台唤醒流推送 update_steps 时同步任务面板 */
	syncAgyPlanSteps?: (convId: string, rawSteps: unknown) => void;
	/** 外部原生会话/transcript 同步导致活跃会话 lastModel 变化时，同步当前模型与思考强度 */
	onAgyExternalModelChanged?: (conv: UniversalConversation) => void;
	store: {
		loadConversation(cwd: string, convId: string): UniversalConversation | null | undefined;
		queueWrite(cwd: string, conv: UniversalConversation): void;
		getDeletedAgyIds?: (cwd: string) => Set<string>;
	};
	isConvStreaming(convId: string): boolean;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(): Promise<void>;
	extractLastAssistantText?: (conv: UniversalConversation | null | undefined) => string;
	extractLastStreamingAssistantStepUsage?: (
		conv: UniversalConversation | null | undefined,
	) => { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined;
	hasAgyMessagesChanged(prevMsgs: UiMessage[], nextMsgs: UiMessage[]): boolean;
	reconcileAgyStatsFromMessages(conv: UniversalConversation | null | undefined): boolean;
}

const agyWakeupStates = new WeakMap<
	object,
	{ watchers: Map<string, AgyWatcherEntry>; abortedFingerprints: Map<string, string> }
>();

/** 获取（惰性创建）指定会话的 agy transcript 监听器表 */
export function agyWakeupState(host: object): {
	watchers: Map<string, AgyWatcherEntry>;
	abortedFingerprints: Map<string, string>;
} {
	let state = agyWakeupStates.get(host);
	if (!state) {
		state = { watchers: new Map<string, AgyWatcherEntry>(), abortedFingerprints: new Map<string, string>() };
		agyWakeupStates.set(host, state);
	}
	return state;
}

/** 优先使用宿主显式提供的监听器表（测试假体），否则落到模块 WeakMap 状态 */
function watchersOf(host: AgyWakeupHost): Map<string, AgyWatcherEntry> {
	return host.agyWatchers ?? agyWakeupState(host).watchers;
}

/**
 * 更新会话绑定的底层 driverSessionId，并在变更时重置 transcript 同步水位线与监听器
 */
export function setDriverSessionId(
	host: AgyWakeupHost,
	conv: UniversalConversation | null | undefined,
	sessionId: string | undefined,
): void {
	if (!conv || conv.driverSessionId === sessionId) return;
	const prevSessionId = conv.driverSessionId;
	conv.driverSessionId = sessionId;
	conv.agySyncedStep = -1;
	delete conv.agyTranscriptFingerprint;
	delete conv.externalWorking;
	delete conv.lastModel;
	agyWakeupState(host).abortedFingerprints.delete(conv.id);
	stopAgyWatcher(host, conv.id);
	if (prevSessionId) {
		host.driver?.detachExternalSession?.(prevSessionId);
	}
}

export function extractLastAssistantText(conv: UniversalConversation | null | undefined): string {
	for (let i = (conv?.messages?.length ?? 0) - 1; i >= 0; i--) {
		const m = conv!.messages[i];
		if (m?.role === "assistant" && Array.isArray(m.content)) {
			const txt = m.content
				.filter((b): b is UiTextBlock => b?.type === "text" && typeof (b as UiTextBlock).text === "string")
				.map((b) => b.text)
				.join("\n")
				.trim();
			if (txt) return txt;
		}
	}
	return "";
}

/**
 * 提取最后一轮流式助手消息（排除 agy-wakeup-*）中最后一条原生 stepUsages 的 token 签名，
 * 用于流式跨越定时唤醒或被中断时精确对齐 transcript 的 step_index 水位线。
 */
export function extractLastStreamingAssistantStepUsage(
	conv: UniversalConversation | null | undefined,
): { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined {
	const msgs = conv?.messages;
	if (!Array.isArray(msgs) || msgs.length === 0) return undefined;
	for (let i = msgs.length - 1; i >= 0; i--) {
		const m = msgs[i];
		if (!m) continue;
		if (m.role === "user") break;
		if (m.role !== "assistant" || m.id.startsWith("agy-wakeup-")) continue;
		if (!Array.isArray(m.stepUsages) || m.stepUsages.length === 0) continue;
		for (let j = m.stepUsages.length - 1; j >= 0; j--) {
			const st = m.stepUsages[j];
			if (!st || st.source === "bili") continue;
			const uIn = st.inputTokens ?? 0;
			const uOut = st.outputTokens ?? 0;
			const uCache = st.cacheReadTokens ?? 0;
			const uCacheWrite = st.cacheWriteTokens ?? 0;
			if (uIn > 0 || uOut > 0 || uCache > 0 || uCacheWrite > 0) {
				return { inputTokens: uIn, outputTokens: uOut, cacheReadTokens: uCache, cacheWriteTokens: uCacheWrite };
			}
		}
	}
	return undefined;
}

/**
 * 标记外部/子代理会话已被用户手动中止：立即停止 transcript 监听与轮询，清除 externalWorking，
 * 并记录当前 transcript 指纹，避免在模型思考期被取消（未落盘 CANCELED 步骤）时被后续同步误判回运行中。
 */
export function markAgyExternalAborted(host: AgyWakeupHost, convId: string): void {
	stopAgyWatcher(host, convId);
	const conv = host.conversations.get(convId);
	if (!conv) return;
	conv.externalWorking = undefined;
	const fp = conv.driverSessionId ? (getAgyTranscriptFingerprint(conv.driverSessionId)?.fingerprint ?? "") : "";
	agyWakeupState(host).abortedFingerprints.set(convId, fp);
	if (fp) {
		conv.agyTranscriptFingerprint = fp;
	}
}

/**
 * 停止单个对话的 Antigravity transcript 文件监听与定时轮询
 */
export function stopAgyWatcher(host: AgyWakeupHost, convId: string): void {
	const conv = host.conversations.get(convId);
	if (conv?.driverSessionId) {
		host.driver?.detachExternalSession?.(conv.driverSessionId);
	}
	const watchers = watchersOf(host);
	const entry = watchers.get(convId);
	if (!entry) return;
	watchers.delete(convId);
	if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
	if (entry.pollTimer) clearInterval(entry.pollTimer);
	try {
		entry.watcher?.close();
	} catch (error) {
		wakeupLog.debug("agy_wakeup.watcher.close_failed", {
			convId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * 停止当前会话内全部 Antigravity transcript 监听器
 */
export function stopAllAgyWatchers(host: AgyWakeupHost): void {
	for (const conv of host.conversations.values()) {
		if (conv?.driverSessionId && (!conv.isSubagent || conv.id.startsWith("agy-"))) {
			host.driver?.detachExternalSession?.(conv.driverSessionId);
		}
	}
	for (const id of [...watchersOf(host).keys()]) {
		stopAgyWatcher(host, id);
	}
}

/**
 * 比较两组 agy 重建/投影消息是否存在实质变化（覆盖中间历史消息改写及终态补齐耗时/用量/模型等元数据）
 */
export function hasAgyMessagesChanged(prevMsgs: UiMessage[], nextMsgs: UiMessage[]): boolean {
	if (prevMsgs.length !== nextMsgs.length) return true;
	for (let i = 0; i < prevMsgs.length; i++) {
		const a = prevMsgs[i];
		const b = nextMsgs[i];
		if (
			a.id !== b.id ||
			a.role !== b.role ||
			a.durationMs !== b.durationMs ||
			a.ttftMs !== b.ttftMs ||
			a.genDurationMs !== b.genDurationMs ||
			a.tokensPerSec !== b.tokensPerSec ||
			a.model !== b.model ||
			a.stopReason !== b.stopReason ||
			a.errorMessage !== b.errorMessage
		) {
			return true;
		}
		const au = a.usage;
		const bu = b.usage;
		if (Boolean(au) !== Boolean(bu)) return true;
		if (
			au &&
			bu &&
			(au.inputTokens !== bu.inputTokens ||
				au.outputTokens !== bu.outputTokens ||
				au.cacheReadTokens !== bu.cacheReadTokens ||
				au.cacheWriteTokens !== bu.cacheWriteTokens)
		) {
			return true;
		}
		const ac = a.content;
		const bc = b.content;
		if (ac.length !== bc.length) return true;
		for (let j = 0; j < ac.length; j++) {
			const ab = ac[j] as Record<string, unknown>;
			const bb = bc[j] as Record<string, unknown>;
			if (ab.type !== bb.type) return true;
			if (ab.text !== bb.text || ab.thinking !== bb.thinking) return true;
			if (ab.type === "thinking" && ab.durationMs !== bb.durationMs) return true;
			if (ab.type === "toolCall" || bb.type === "toolCall") {
				if (ab.id !== bb.id || ab.name !== bb.name) return true;
				if (JSON.stringify(ab.arguments ?? null) !== JSON.stringify(bb.arguments ?? null)) return true;
			}
		}
	}
	return false;
}

/**
 * 增量同步 Antigravity 后台唤醒写入 transcript.jsonl 的后续助手消息；
 * 对外部原生 agy-* 会话在非流式状态下直接以 transcript.jsonl 为唯一真值全量对齐，避免跨轮跳步丢消息
 */
export function syncAgyWakeupForConv(
	host: AgyWakeupHost,
	conv: UniversalConversation | null | undefined,
	cwd: string,
	force = false,
): boolean {
	const liveConv = conv ? (host.conversations.get(conv.id) ?? conv) : null;
	if (!liveConv?.driverSessionId || liveConv.isEphemeral || host.disposed) return false;
	// 回滚后、新回合覆盖 transcript 前禁止同步：否则磁盘上的旧尾部会被重新拉回界面（一次性抑制，回合收尾时解除）
	if (!force && host.agyRollbackSyncSuppressed.has(liveConv.id)) return false;
	// 若 agy-* 会话已被删除（磁盘已无对应文件），立即停止监听并清理内存态，防止残留 watcher/跨标签页将其写回复活；
	// 刚建单仍在异步落盘窗口内（running 或新建 60s 内）的活跃子代理不误删（显式在 deletedAgyIds 中除外）。
	if (liveConv.id.startsWith("agy-")) {
		const isExplicitlyDeleted = host.store.getDeletedAgyIds?.(cwd).has(liveConv.id) === true;
		const existsOnDisk = isExplicitlyDeleted ? false : Boolean(host.store.loadConversation(cwd, liveConv.id));
		const inSubagentPersistGrace =
			Boolean(liveConv.isSubagent) &&
			(Boolean(liveConv.externalWorking) || Date.now() - (liveConv.createdAt || 0) < 60_000);
		if (isExplicitlyDeleted || (!existsOnDisk && !inSubagentPersistGrace)) {
			stopAgyWatcher(host, liveConv.id);
			host.conversations.delete(liveConv.id);
			return false;
		}
	}
	// 任一标签页/连接正在流式执行该会话，或已有原生单会话长驻流接管时，禁止 transcript 抢写
	if (host.isConvStreaming(liveConv.id)) return false;
	const syncConvEngine = liveConv.engine || host.engine || host.driver?.id;
	if (
		!force &&
		(syncConvEngine === "agy" || syncConvEngine === "agy-q") &&
		host.driver?.id === "agy" &&
		host.driver.hasActiveSessionStream?.(liveConv.driverSessionId)
	) {
		return false;
	}
	const fp = getAgyTranscriptFingerprint(liveConv.driverSessionId);
	if (!fp) return false;
	const watcherEntry = watchersOf(host).get(liveConv.id);
	const isAgyMirror = liveConv.id.startsWith("agy-");
	const abortedMap = agyWakeupState(host).abortedFingerprints;
	const abortedFp = abortedMap.get(liveConv.id);
	const suppressedByAbort = abortedFp !== undefined && abortedFp === fp.fingerprint;
	if (abortedFp !== undefined && abortedFp !== fp.fingerprint) {
		// transcript 出现新写入，说明该会话已恢复活动，解除中止抑制
		abortedMap.delete(liveConv.id);
	}
	const fingerprintMatched =
		!force &&
		typeof liveConv.agyTranscriptFingerprint === "string" &&
		liveConv.agyTranscriptFingerprint === fp.fingerprint;
	if (fingerprintMatched) {
		if (watcherEntry) {
			watcherEntry.conv = liveConv;
			watcherEntry.lastMtimeMs = fp.mtimeMs;
			watcherEntry.lastSize = fp.size;
		}
		// 外部原生 agy-* 会话：即使指纹未变（如刚由 syncAgyCliSessions 落盘最新指纹后首次打开，
		// 或模型思考期间 transcript 未追加新步骤），也必须按最新步骤重算工作中状态并刷新快照。
		if (isAgyMirror) {
			const working = suppressedByAbort ? false : isAgyConversationWorking(liveConv.driverSessionId);
			const prevWorking = Boolean(liveConv.externalWorking);
			if (prevWorking !== working) {
				liveConv.externalWorking = working ? true : undefined;
				if (working) delete liveConv.turnTiming;
				if (host.activeConvId === liveConv.id) {
					host.flushSnapshot(true);
				} else {
					void host.refreshSessions();
				}
				// 指纹未变但因空闲/活跃窗口超时翻为终态时同样停止 transcript 轮询
				if (prevWorking && !working && liveConv.isSubagent && !host.isConvStreaming(liveConv.id)) {
					stopAgyWatcher(host, liveConv.id);
				}
				return true;
			}
		}
		return false;
	}
	if (
		!force &&
		!isAgyMirror &&
		watcherEntry &&
		watcherEntry.conv === liveConv &&
		watcherEntry.lastMtimeMs === fp.mtimeMs &&
		watcherEntry.lastSize === fp.size
	) {
		return false;
	}
	if (watcherEntry) {
		watcherEntry.conv = liveConv;
	}
	// 外部原生 agy-* 会话：直接全量重建并保留已有指标，杜绝水位线缺失/跨多轮导致的中间消息丢失
	if (isAgyMirror) {
		const rebuilt = rebuildAgyConversationFromTranscript(
			liveConv.driverSessionId,
			liveConv as unknown as AgySyncedConversation,
		);
		if (watcherEntry) {
			watcherEntry.lastMtimeMs = fp.mtimeMs;
			watcherEntry.lastSize = fp.size;
		}
		if (!rebuilt) return false;
		const prevFingerprint = liveConv.agyTranscriptFingerprint;
		liveConv.agyTranscriptFingerprint = fp.fingerprint;
		const stepChanged = rebuilt.maxStepIndex !== (liveConv.agySyncedStep ?? -1);
		const contentChanged = host.hasAgyMessagesChanged(liveConv.messages, rebuilt.messages);
		const nextWorking = suppressedByAbort ? false : rebuilt.isWorking;
		const workingChanged = Boolean(liveConv.externalWorking) !== nextWorking;
		const modelChanged = Boolean(rebuilt.lastModel && rebuilt.lastModel !== liveConv.lastModel);
		if (!stepChanged && !contentChanged && !workingChanged && !modelChanged) {
			// 首次补写指纹时静默落盘，避免无实质变化也触发前端刷新
			if (prevFingerprint !== fp.fingerprint) {
				host.store.queueWrite(cwd, liveConv);
			}
			return false;
		}
		const prevWorking = Boolean(liveConv.externalWorking);
		liveConv.externalWorking = nextWorking ? true : undefined;
		// 外部原生 agy 同步出新状态/新步骤时清理残留的本端 turnTiming，避免前端 Working 计时沿用上一轮 startedAt
		if (nextWorking || stepChanged || contentChanged) {
			delete liveConv.turnTiming;
		}
		liveConv.messages = rebuilt.messages;
		if (rebuilt.maxStepIndex >= 0) {
			liveConv.agySyncedStep = rebuilt.maxStepIndex;
		}
		if (rebuilt.lastModel) {
			liveConv.lastModel = rebuilt.lastModel;
		}
		liveConv.stats = rebuilt.stats as UniversalConversation["stats"];
		liveConv.updatedAt = Math.max(liveConv.updatedAt || 0, Math.floor(fp.mtimeMs));
		host.store.queueWrite(cwd, liveConv);
		if (watcherEntry) {
			watcherEntry.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
		}
		if (host.activeConvId === liveConv.id) {
			host.flushSnapshot(true);
		}
		if (modelChanged && host.activeConvId === liveConv.id) {
			host.onAgyExternalModelChanged?.(liveConv);
		}
		void host.refreshSessions();
		// Magpie/ACP 降级监听的原生子代理进入终态时停止 transcript 2s 轮询，避免 24h 空轮询泄漏
		if (prevWorking && !nextWorking && liveConv.isSubagent && !host.isConvStreaming(liveConv.id)) {
			stopAgyWatcher(host, liveConv.id);
		}
		return true;
	}
	const hasUnansweredLastUser = (() => {
		for (let i = liveConv.messages.length - 1; i >= 0; i--) {
			const role = liveConv.messages[i]?.role;
			if (role === "assistant" || role === "toolResult") return false;
			if (role === "user") return true;
		}
		return false;
	})();
	const lastStreamingStepUsage = host.extractLastStreamingAssistantStepUsage?.(liveConv);
	const lastAssistantText = host.extractLastAssistantText?.(liveConv) ?? "";
	const existingMessageIds = liveConv.messages.map((m) => m.id);
	if (typeof liveConv.agySyncedStep !== "number" || liveConv.agySyncedStep < 0) {
		liveConv.agySyncedStep = findAgyTurnWatermark(liveConv.driverSessionId, {
			lastAssistantText,
			lastStepUsage: lastStreamingStepUsage,
			existingMessageIds,
			unansweredLastUser: hasUnansweredLastUser,
		});
	} else if (!hasUnansweredLastUser && lastStreamingStepUsage) {
		// 流式长轮次被服务重启/异常中断时，conv.messages 已落盘最新 stepUsages 但 agySyncedStep 可能滞留在旧轮次；
		// 按已落盘的最后一步原生 token 签名向上校准水位线，避免重复追加 agy-wakeup-* 消息。
		const calibrated = findAgyTurnWatermark(liveConv.driverSessionId, {
			minStepIndex: liveConv.agySyncedStep,
			lastAssistantText,
			lastStepUsage: lastStreamingStepUsage,
			existingMessageIds,
		});
		if (calibrated > liveConv.agySyncedStep) {
			liveConv.agySyncedStep = calibrated;
		}
	}
	let {
		maxStepIndex,
		transcriptMaxStep,
		messages: wakeupMsgs,
	} = collectAgyWakeupMessages(
		liveConv.driverSessionId,
		liveConv.agySyncedStep,
		liveConv.lastModel ?? host.currentModel,
	);
	if (transcriptMaxStep >= 0 && liveConv.agySyncedStep > transcriptMaxStep) {
		// 历史残留水位线高于当前 transcript 最大步数时自愈重校准，避免漏掉后续唤醒输出
		liveConv.agySyncedStep = findAgyTurnWatermark(liveConv.driverSessionId, {
			lastAssistantText,
			lastStepUsage: lastStreamingStepUsage,
			existingMessageIds,
			unansweredLastUser: hasUnansweredLastUser,
		});
		({ maxStepIndex, messages: wakeupMsgs } = collectAgyWakeupMessages(
			liveConv.driverSessionId,
			liveConv.agySyncedStep,
			liveConv.lastModel ?? host.currentModel,
		));
	}
	if (watcherEntry) {
		watcherEntry.lastMtimeMs = fp.mtimeMs;
		watcherEntry.lastSize = fp.size;
	}
	liveConv.agyTranscriptFingerprint = fp.fingerprint;
	const bgResults = collectAgyBackgroundTaskResults(liveConv.driverSessionId);
	const patchedBg = applyAgyBackgroundTaskResults(liveConv.messages, bgResults);
	if (wakeupMsgs.length === 0) {
		if (maxStepIndex > liveConv.agySyncedStep || patchedBg) {
			if (maxStepIndex > liveConv.agySyncedStep) {
				liveConv.agySyncedStep = maxStepIndex;
			}
			if (patchedBg) {
				liveConv.updatedAt = Date.now();
			}
			host.store.queueWrite(cwd, liveConv);
			if (patchedBg) {
				host.flushSnapshot(true);
			}
		}
		return patchedBg;
	}
	const existingIds = new Set(liveConv.messages.map((m) => m.id));
	const extractUserText = (m: UiMessage): string => {
		if (!Array.isArray(m.content)) return "";
		return m.content
			.filter((b): b is { type: "text"; text: string } =>
				Boolean(b && typeof b === "object" && b.type === "text" && typeof b.text === "string"),
			)
			.map((b) => b.text)
			.join("\n")
			.trim();
	};
	// 正常发送的用户消息 ID 为 u-*，wakeup 同步的为 agy-wakeup-u-*；补充尾部内容+时间窗去重，防重复插两条相同用户消息
	// 注意先按 role=user 过滤再取尾部窗口：一轮内工具结果很多，按全部消息 slice(-8) 会漏掉本轮本地用户消息
	const recentUsers = liveConv.messages
		.filter((m) => m.role === "user")
		.slice(-20)
		.map((m) => ({ text: extractUserText(m), ts: typeof m.timestamp === "number" ? m.timestamp : 0 }));
	const droppedWakeupUserIds = new Set<string>();
	const fresh = wakeupMsgs.filter((m) => {
		if (existingIds.has(m.id)) return false;
		if (m.role === "user" && m.id.startsWith("agy-wakeup-u-")) {
			const text = extractUserText(m);
			const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
			if (recentUsers.some((u) => u.text === text && Math.abs(u.ts - ts) <= 120_000)) {
				droppedWakeupUserIds.add(m.id);
				return false;
			}
		}
		// 附属于被去重用户消息的附件卡片一并丢弃，避免孤立引用卡片残留
		if (m.role === "custom" && m.id.startsWith("agy-wakeup-u-")) {
			const baseId = m.id.replace(/-att-\d+$/, "");
			if (droppedWakeupUserIds.has(baseId)) return false;
		}
		return true;
	});
	liveConv.agySyncedStep = Math.max(liveConv.agySyncedStep, maxStepIndex);
	if (fresh.length === 0 && !patchedBg) {
		host.store.queueWrite(cwd, liveConv);
		return false;
	}
	let rewroteExistingMessages = patchedBg;
	if (fresh.length > 0) {
		liveConv.messages.push(...fresh);
		if (applyAgyBackgroundTaskResults(liveConv.messages, bgResults)) {
			rewroteExistingMessages = true;
		}
	}
	host.reconcileAgyStatsFromMessages(liveConv);
	liveConv.updatedAt = Date.now();
	host.store.queueWrite(cwd, liveConv);
	if (watcherEntry) {
		// 收到唤醒产出后顺延监听窗口，避免多段后台接力被提前关闭
		watcherEntry.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
	}
	// 仅末尾追加新消息时走增量快照（命中 snapshot_delta 只下发新增消息）；
	// 若回填/改写了已有消息，仍需全量重发确保前端与内存一致。
	if (host.activeConvId === liveConv.id) {
		if (rewroteExistingMessages) host.flushSnapshot(true);
		else host.flushSnapshot();
	}
	void host.refreshSessions();
	return true;
}

/** 从 agy-live-* 消息 ID 提取原生 stepIndex（兼容 agy-live-a-N / agy-live-hook-a-N / agy-live-hook-tr-N / agy-live-u-N-att-K） */
function parseAgyLiveStepIndex(id: string | undefined): number {
	if (!id) return -1;
	const m = /^agy-live-(?:[a-z]+-)+(\d+)(?:-att-\d+)?$/.exec(id);
	if (!m) return -1;
	const n = Number.parseInt(m[1], 10);
	return Number.isInteger(n) && n >= 0 ? n : -1;
}

/**
 * 接收原生 AgyNativeDriver 单会话长驻流回推的外部快照（外部原生 TUI / 后台任务）：
 * - 与本端发送共享同一条流与同一份投影，彻底避免 transcript.jsonl 轮询争写与多端错位；
 * - 对外部镜像 agy-* 全量对齐（带防倒退守卫）；对 uconv-* 仅按 stepIndex 增量追加/更新外部新消息，保护既有 u-/a- 消息 ID。
 */
export function applyAgyNativeExternalSnapshot(
	host: AgyWakeupHost,
	cascadeId: string,
	snapshot: AgyProjectedSnapshot,
	sourceDriver?: { detachExternalSession?: (sessionId: string) => void },
): boolean {
	if (host.disposed || !cascadeId) return false;
	let liveConv: UniversalConversation | undefined;
	const active = host.activeConvId ? host.conversations.get(host.activeConvId) : undefined;
	const canMatchConv = (c: UniversalConversation) =>
		c.driverSessionId === cascadeId && (!c.isSubagent || c.id.startsWith("agy-"));
	if (active && canMatchConv(active)) {
		liveConv = active;
	} else {
		for (const conv of host.conversations.values()) {
			if (canMatchConv(conv)) {
				liveConv = conv;
				break;
			}
		}
	}
	if (!liveConv || liveConv.isEphemeral) return false;
	if (host.isConvStreaming(liveConv.id) || host.agyRollbackSyncSuppressed.has(liveConv.id)) return false;

	const prevWorking = Boolean(liveConv.externalWorking);
	const nextWorking = Boolean(snapshot.isWorking);
	const enteredWorking = !prevWorking && nextWorking;
	const exitedWorking = prevWorking && !nextWorking;
	let changed = false;
	let hasNewActivity = enteredWorking;

	if (prevWorking !== nextWorking) {
		liveConv.externalWorking = nextWorking;
		if (nextWorking) {
			delete liveConv.turnTiming;
		}
		changed = true;
	}

	const projectedMsgs = snapshot.messages as unknown as UiMessage[];
	const prevSynced = typeof liveConv.agySyncedStep === "number" ? liveConv.agySyncedStep : -1;
	const hasCompleteBaseline =
		snapshot.hasCompleteBaseline === true ||
		(snapshot.hasCompleteBaseline === undefined &&
			(projectedMsgs.length === 0 || parseAgyLiveStepIndex(projectedMsgs[0]?.id) === 0));

	if (liveConv.id.startsWith("agy-")) {
		// 外部镜像会话：仅在覆盖完整基线且不倒退时全量对齐
		const isStale = prevSynced >= 0 && snapshot.maxStepIndex >= 0 && snapshot.maxStepIndex < prevSynced;
		if (!isStale && hasCompleteBaseline && projectedMsgs.length > 0) {
			const prevLen = liveConv.messages.length;
			const prevLastId = liveConv.messages[prevLen - 1]?.id;
			const nextLastId = projectedMsgs[projectedMsgs.length - 1]?.id;
			if (host.hasAgyMessagesChanged(liveConv.messages, projectedMsgs)) {
				liveConv.messages = projectedMsgs;
				delete liveConv.turnTiming;
				changed = true;
				// 仅在新增消息、尾部消息变更或外部正在/刚结束流式生成时视为新对话活动；
				// 历史消息的 durationMs/ttftMs/usage 等投影字段差异不得刷新 updatedAt。
				if (projectedMsgs.length !== prevLen || nextLastId !== prevLastId || prevWorking || nextWorking) {
					hasNewActivity = true;
				}
			}
			if (snapshot.maxStepIndex > prevSynced) {
				liveConv.agySyncedStep = snapshot.maxStepIndex;
				changed = true;
			}
		}
	} else if (projectedMsgs.length > 0) {
		// uconv-* 原生会话：保护既有 u-*/a-* ID，严格按 stepIndex > prevSynced 增量追加/原地流式更新
		if (prevSynced < 0 && liveConv.messages.length > 0) {
			// 冷恢复旧会话尚未持久化 agySyncedStep：等待完整基线后直接对齐历史水位，绝不按 messages.length 猜步号导致重复追加
			if (hasCompleteBaseline && snapshot.maxStepIndex >= 0) {
				liveConv.agySyncedStep = snapshot.maxStepIndex;
				changed = true;
			}
		} else {
			const existingLiveIdxById = new Map<string, number>();
			for (let i = 0; i < liveConv.messages.length; i++) {
				const msg = liveConv.messages[i];
				if (parseAgyLiveStepIndex(msg?.id) >= 0) {
					existingLiveIdxById.set(msg.id, i);
				}
			}

			let msgsMutated = false;
			let addedNewMessage = false;
			let maxAppliedStep = prevSynced;
			for (const pMsg of projectedMsgs) {
				const stepIdx = parseAgyLiveStepIndex(pMsg.id);
				if (stepIdx < 0) continue;
				const existingPos = existingLiveIdxById.get(pMsg.id);
				if (existingPos !== undefined) {
					if (host.hasAgyMessagesChanged([liveConv.messages[existingPos]], [pMsg])) {
						liveConv.messages[existingPos] = pMsg;
						msgsMutated = true;
					}
					if (stepIdx > maxAppliedStep) maxAppliedStep = stepIdx;
					continue;
				}
				if (stepIdx <= prevSynced) continue;
				liveConv.messages.push(pMsg);
				existingLiveIdxById.set(pMsg.id, liveConv.messages.length - 1);
				msgsMutated = true;
				addedNewMessage = true;
				if (stepIdx > maxAppliedStep) maxAppliedStep = stepIdx;
			}
			// 仅在完整基线或已有合法前置水位时推进全局水位，避免稀疏帧跳过中间步骤
			if (maxAppliedStep > prevSynced && (hasCompleteBaseline || prevSynced >= 0)) {
				liveConv.agySyncedStep = maxAppliedStep;
				changed = true;
			}
			if (msgsMutated) {
				delete liveConv.turnTiming;
				changed = true;
				if (addedNewMessage || prevWorking || nextWorking) {
					hasNewActivity = true;
				}
			}
		}
	}

	// 若会话当前已归属 Magpie 双路网关模型，禁止原生 cli-server 外部流覆写 lastModel
	const liveIsMagpie = Boolean(
		liveConv.lastModel && resolveAgyGeminiRoute(stripAgyEnginePrefix(liveConv.lastModel)).geminiDir,
	);
	let modelChanged = false;
	if (snapshot.lastModel && !liveIsMagpie && liveConv.lastModel !== snapshot.lastModel) {
		liveConv.lastModel = snapshot.lastModel;
		modelChanged = true;
		changed = true;
	}
	if (!changed) return false;

	host.reconcileAgyStatsFromMessages(liveConv);
	if (hasNewActivity) {
		const latestMsgTs = latestValidMessageTimestamp(liveConv.messages);
		if (latestMsgTs > 0) {
			liveConv.updatedAt = Math.max(liveConv.updatedAt || 0, latestMsgTs);
		} else {
			const fp = getAgyTranscriptFingerprint(cascadeId);
			if (fp && fp.mtimeMs > 0) {
				liveConv.updatedAt = Math.max(liveConv.updatedAt || 0, Math.floor(fp.mtimeMs));
			} else if (enteredWorking) {
				liveConv.updatedAt = Math.max(liveConv.updatedAt || 0, Date.now());
			}
		}
	}
	const cwd = liveConv.cwd || "";
	if (cwd) {
		host.store.queueWrite(cwd, liveConv);
	}
	if (host.activeConvId === liveConv.id) {
		host.flushSnapshot(true);
		if (modelChanged) {
			host.onAgyExternalModelChanged?.(liveConv);
		}
	}
	if (hasNewActivity || exitedWorking || modelChanged) {
		void host.refreshSessions();
	}
	// 自动挂流的原生子代理进入终态且未被用户打开查看时，主动释放长驻流避免占用流池
	if (
		exitedWorking &&
		liveConv.isSubagent &&
		liveConv.id.startsWith("agy-") &&
		host.activeConvId !== liveConv.id &&
		!host.isConvStreaming(liveConv.id)
	) {
		(sourceDriver ?? host.driver)?.detachExternalSession?.(cascadeId);
	}
	return true;
}

/** 提取消息列表中最后一个有效的毫秒时间戳（无则返 0，不伪造当前时间） */
function latestValidMessageTimestamp(messages: UiMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const ts = messages[i]?.timestamp;
		if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
			return Math.floor(ts);
		}
	}
	return 0;
}

/**
 * 根据会话消息明细全量重算 agy 会话累计 token 统计，修复重启或唤醒同步导致的 stats.tokens 增量漏计
 */
export function reconcileAgyStatsFromMessages(
	host: AgyWakeupHost,
	conv: UniversalConversation | null | undefined,
): boolean {
	if (!conv || !Array.isArray(conv.messages) || conv.messages.length === 0) return false;
	const convEngine = conv.engine || host.engine || host.driver?.id;
	const isAgy =
		convEngine === "agy" || convEngine === "agy-acp" || convEngine === "agy-quick" || convEngine === "agy-q";
	if (!isAgy) return false;
	const { stats: rebuilt } = buildAgyStatsFromMessages(conv.messages as unknown as AgyUiMessage[], conv.stats);
	const nextTok = rebuilt.tokens;
	if (nextTok.total <= 0) return false;
	const curTok = conv.stats?.tokens;
	if (
		curTok &&
		curTok.input === nextTok.input &&
		curTok.output === nextTok.output &&
		curTok.cacheRead === nextTok.cacheRead &&
		curTok.cacheWrite === nextTok.cacheWrite &&
		curTok.total === nextTok.total
	) {
		return false;
	}
	if (!conv.stats) {
		conv.stats = {
			tokens: nextTok,
			cost: rebuilt.cost,
			contextUsage: {
				tokens: rebuilt.contextUsage.tokens,
				contextWindow: rebuilt.contextUsage.contextWindow ?? 0,
				percent: rebuilt.contextUsage.percent,
			},
		};
	} else {
		conv.stats.tokens = nextTok;
		conv.stats.cost = rebuilt.cost;
		if (rebuilt.contextUsage.tokens !== null) {
			const existingWindow = conv.stats.contextUsage?.contextWindow || 0;
			const nextWindow = existingWindow || rebuilt.contextUsage.contextWindow || 0;
			conv.stats.contextUsage = {
				tokens: rebuilt.contextUsage.tokens,
				contextWindow: nextWindow,
				percent:
					nextWindow > 0
						? Math.min(100, (rebuilt.contextUsage.tokens / nextWindow) * 100)
						: rebuilt.contextUsage.percent,
			};
		}
	}
	return true;
}

/**
 * 监听 Antigravity 对话对应的 transcript.jsonl，在后台唤醒产出新步骤时自动推入前端聊天区
 */
export function watchAgyTranscript(
	host: AgyWakeupHost,
	conv: UniversalConversation | null | undefined,
	cwd: string,
	options?: { forceTranscriptFallback?: boolean },
): void {
	if (!conv?.driverSessionId || conv.isEphemeral || host.disposed) return;
	if (host.reconcileAgyStatsFromMessages(conv)) {
		host.store.queueWrite(cwd, conv);
	}
	// 原生内核（engine === "agy" / "agy-q"）采用单会话长驻流架构：由 AgyNativeDriver 唯一连接同步外部原生 TUI 状态，
	// 进入前先清理同族引擎切换可能残留的旧 transcript watcher，彻底消除双路争写；
	// 当单流重连耗尽显式降级（forceTranscriptFallback）时，跳过单流直接建立 transcript.jsonl 兜底监听。
	const convEngine = conv.engine || host.engine || host.driver?.id;
	const convIsMagpie = Boolean(
		getAgyMagpieDualRoute() && conv.lastModel && isMagpieGatewayModelId(stripAgyEnginePrefix(conv.lastModel)),
	);
	if (
		!options?.forceTranscriptFallback &&
		!convIsMagpie &&
		(convEngine === "agy" || convEngine === "agy-q") &&
		host.driver?.id === "agy" &&
		typeof host.driver.attachExternalSession === "function"
	) {
		let attached = true;
		if (process.env.VITEST !== "true") {
			attached = host.driver.attachExternalSession(conv.driverSessionId) !== false;
		}
		if (attached) {
			const watchers = watchersOf(host);
			const staleWatcher = watchers.get(conv.id);
			if (staleWatcher) {
				watchers.delete(conv.id);
				if (staleWatcher.debounceTimer) clearTimeout(staleWatcher.debounceTimer);
				if (staleWatcher.pollTimer) clearInterval(staleWatcher.pollTimer);
				try {
					staleWatcher.watcher?.close();
				} catch (error) {
					wakeupLog.debug("agy_wakeup.watcher.close_stale_failed", {
						convId: conv.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return;
		}
		// Magpie 路由等无法挂原生 ConnectRPC 流的场景，继续降级建立 transcript.jsonl 监听
	}
	const driverSessionId = conv.driverSessionId;
	const logPath = getAgyTranscriptPath(driverSessionId);
	if (!logPath) return;
	const watchers = watchersOf(host);
	const existing = watchers.get(conv.id);
	const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
	if (existing && existing.logPath === logPath) {
		if (existing.conv !== conv) {
			existing.conv = conv;
			existing.lastMtimeMs = 0;
			existing.lastSize = 0;
		}
		existing.cwd = cwd;
		existing.expiresAt = expiresAt;
		return;
	}
	stopAgyWatcher(host, conv.id);
	const entry: AgyWatcherEntry = {
		conv,
		logPath,
		cwd,
		expiresAt,
		lastMtimeMs: 0,
		lastSize: 0,
		debounceTimer: null,
		pollTimer: null,
		watcher: null,
	};
	const scheduleSync = () => {
		if (host.disposed) {
			stopAgyWatcher(host, conv.id);
			return;
		}
		if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
		entry.debounceTimer = setTimeout(() => {
			entry.debounceTimer = null;
			syncAgyWakeupForConv(host, entry.conv, entry.cwd);
		}, 250);
		entry.debounceTimer.unref?.();
	};
	if (existsSync(logPath)) {
		try {
			entry.watcher = watch(logPath, { persistent: false }, () => scheduleSync());
			entry.watcher.on?.("error", (error: unknown) => {
				wakeupLog.warn("agy_wakeup.watcher.error", {
					convId: conv.id,
					file: logPath,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		} catch (error) {
			wakeupLog.warn("agy_wakeup.watcher.watch_failed", {
				convId: conv.id,
				file: logPath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	entry.pollTimer = setInterval(() => {
		if (host.disposed || Date.now() > entry.expiresAt) {
			stopAgyWatcher(host, conv.id);
			return;
		}
		if (!entry.watcher) {
			const resolvedPath = getAgyTranscriptPath(driverSessionId);
			if (resolvedPath && existsSync(resolvedPath)) {
				entry.logPath = resolvedPath;
				try {
					entry.watcher = watch(resolvedPath, { persistent: false }, () => scheduleSync());
					entry.watcher.on?.("error", (error: unknown) => {
						wakeupLog.warn("agy_wakeup.watcher.error", {
							convId: conv.id,
							file: resolvedPath,
							error: error instanceof Error ? error.message : String(error),
						});
					});
				} catch (error) {
					wakeupLog.debug("agy_wakeup.watcher.reattach_failed", {
						convId: conv.id,
						file: resolvedPath,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		syncAgyWakeupForConv(host, entry.conv, entry.cwd);
	}, 2000);
	entry.pollTimer.unref?.();
	watchers.set(conv.id, entry);
}
