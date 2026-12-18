import { existsSync, watch, type FSWatcher } from "node:fs";
import type { UiMessage, UiTextBlock } from "../protocol.js";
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
import type { UniversalConversation } from "./universal-types.js";
import { getSharedAgyConnectClient } from "./agy-connect-client.js";
import {
	canUseAgyLiveBridge,
	hasActiveAgyLiveBridge,
	startAgyLiveBridge,
	stopAllAgyLiveBridges,
	stopAgyLiveBridge,
} from "./agy-live-bridge.js";
import { extractAgyStepTiming } from "./agy-state-mapper.js";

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
	/** 最近一次尝试升级 ConnectRPC 实时流的时间戳（冷却 15s 防高频探活） */
	lastBridgeAttemptAt?: number;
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
	driver?: { id?: string };
	store: {
		loadConversation(cwd: string, convId: string): UniversalConversation | null | undefined;
		queueWrite(cwd: string, conv: UniversalConversation): void;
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

const agyWakeupStates = new WeakMap<object, { watchers: Map<string, AgyWatcherEntry> }>();

/** 获取（惰性创建）指定会话的 agy transcript 监听器表 */
export function agyWakeupState(host: object): { watchers: Map<string, AgyWatcherEntry> } {
	let state = agyWakeupStates.get(host);
	if (!state) {
		state = { watchers: new Map<string, AgyWatcherEntry>() };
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
	conv.driverSessionId = sessionId;
	conv.agySyncedStep = -1;
	delete conv.agyTranscriptFingerprint;
	delete conv.externalWorking;
	delete conv.lastModel;
	stopAgyWatcher(host, conv.id);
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
 * 停止单个对话的 Antigravity transcript 文件监听与定时轮询（同时清理 ConnectRPC 实时流）
 */
export function stopAgyWatcher(host: AgyWakeupHost, convId: string): void {
	stopAgyLiveBridge(host, convId);
	const watchers = watchersOf(host);
	const entry = watchers.get(convId);
	if (!entry) return;
	watchers.delete(convId);
	if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
	if (entry.pollTimer) clearInterval(entry.pollTimer);
	try {
		entry.watcher?.close();
	} catch {}
}

/**
 * 停止当前会话内全部 Antigravity transcript 监听器与 ConnectRPC 实时流
 */
export function stopAllAgyWatchers(host: AgyWakeupHost): void {
	stopAllAgyLiveBridges(host);
	if (!watchersOf(host)) return;
	for (const id of [...watchersOf(host).keys()]) {
		stopAgyWatcher(host, id);
	}
}

/**
 * 比较两组 agy 重建消息是否存在实质变化（覆盖中间历史消息被改写的场景）
 */
export function hasAgyMessagesChanged(prevMsgs: UiMessage[], nextMsgs: UiMessage[]): boolean {
	if (prevMsgs.length !== nextMsgs.length) return true;
	for (let i = 0; i < prevMsgs.length; i++) {
		const a = prevMsgs[i];
		const b = nextMsgs[i];
		if (a.id !== b.id || a.role !== b.role) return true;
		const ac = a.content;
		const bc = b.content;
		if (ac.length !== bc.length) return true;
		for (let j = 0; j < ac.length; j++) {
			const ab = ac[j] as Record<string, unknown>;
			const bb = bc[j] as Record<string, unknown>;
			if (ab.type !== bb.type) return true;
			if (ab.text !== bb.text || ab.thinking !== bb.thinking) return true;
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
	// 若 agy-* 会话已被删除（磁盘已无对应文件），立即停止监听并清理内存态，防止残留 watcher/跨标签页将其写回复活
	if (liveConv.id.startsWith("agy-") && !host.store.loadConversation(cwd, liveConv.id)) {
		stopAgyWatcher(host, liveConv.id);
		host.conversations.delete(liveConv.id);
		return false;
	}
	// 任一标签页/连接正在流式执行该会话，或已有 ConnectRPC 实时流接管时，禁止 transcript 抢写
	if (host.isConvStreaming(liveConv.id)) return false;
	if (!force && hasActiveAgyLiveBridge(host, liveConv.id)) return false;
	const fp = getAgyTranscriptFingerprint(liveConv.driverSessionId);
	if (!fp) return false;
	const watcherEntry = watchersOf(host).get(liveConv.id);
	const isAgyMirror = liveConv.id.startsWith("agy-");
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
			const working = isAgyConversationWorking(liveConv.driverSessionId);
			if (Boolean(liveConv.externalWorking) !== working) {
				liveConv.externalWorking = working ? true : undefined;
				if (working) delete liveConv.turnTiming;
				if (host.activeConvId === liveConv.id) {
					host.flushSnapshot(true);
				} else {
					void host.refreshSessions();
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
		const workingChanged = Boolean(liveConv.externalWorking) !== rebuilt.isWorking;
		if (!stepChanged && !contentChanged && !workingChanged) {
			// 首次补写指纹时静默落盘，避免无实质变化也触发前端刷新
			if (prevFingerprint !== fp.fingerprint) {
				host.store.queueWrite(cwd, liveConv);
			}
			return false;
		}
		liveConv.externalWorking = rebuilt.isWorking ? true : undefined;
		// 外部原生 agy 同步出新状态/新步骤时清理残留的本端 turnTiming，避免前端 Working 计时沿用上一轮 startedAt
		if (rebuilt.isWorking || stepChanged || contentChanged) {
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
		host.flushSnapshot(true);
		void host.refreshSessions();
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
	const recentUsers = liveConv.messages
		.slice(-8)
		.filter((m) => m.role === "user")
		.map((m) => ({ text: extractUserText(m), ts: typeof m.timestamp === "number" ? m.timestamp : 0 }));
	const fresh = wakeupMsgs.filter((m) => {
		if (existingIds.has(m.id)) return false;
		if (m.role === "user" && m.id.startsWith("agy-wakeup-u-")) {
			const text = extractUserText(m);
			const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
			if (text && recentUsers.some((u) => u.text === text && Math.abs(u.ts - ts) <= 120_000)) {
				return false;
			}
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
	// 原生内核（engine === "agy"）与共享 cli-server 同源：异步补齐 agy-wakeup-* 消息在 transcript.jsonl 中缺失的毫秒耗时
	const convEngine = liveConv.engine || host.engine || host.driver?.id;
	if (convEngine === "agy" && fresh.length > 0 && liveConv.driverSessionId) {
		void enrichAgyWakeupTimings(host, liveConv.id, liveConv.driverSessionId, cwd, fresh);
	}
	return true;
}

/** 异步从共享 cli-server 拉取原生 step.metadata，为 agy-wakeup-* 补齐真实毫秒时间戳与耗时（失败静默降级） */
async function enrichAgyWakeupTimings(
	host: AgyWakeupHost,
	convId: string,
	cascadeId: string,
	cwd: string,
	fresh: UiMessage[],
): Promise<void> {
	const targets: Array<{ id: string; stepIndex: number }> = [];
	for (const msg of fresh) {
		const m = /^agy-wakeup-(?:u|a)-(\d+)$/.exec(msg.id);
		if (!m) continue;
		const stepIndex = Number.parseInt(m[1], 10);
		if (Number.isInteger(stepIndex) && stepIndex >= 0) {
			targets.push({ id: msg.id, stepIndex });
		}
	}
	if (targets.length === 0) return;
	let steps: Record<string, unknown>[];
	try {
		steps = await getSharedAgyConnectClient().getCascadeTrajectorySteps(cascadeId, {
			autoStart: false,
			timeoutMs: 4_000,
		});
	} catch {
		return;
	}
	if (!Array.isArray(steps) || steps.length === 0) return;
	const liveConv = host.conversations.get(convId);
	if (!liveConv || liveConv.driverSessionId !== cascadeId) return;
	const targetStepById = new Map(targets.map((t) => [t.id, t.stepIndex]));
	let changed = false;
	for (const msg of liveConv.messages) {
		const stepIdx = targetStepById.get(msg.id);
		if (stepIdx === undefined) continue;
		const step = steps[stepIdx];
		if (!step) continue;
		const timing = extractAgyStepTiming(step);
		if (timing.timestamp !== undefined && msg.timestamp !== timing.timestamp) {
			msg.timestamp = timing.timestamp;
			changed = true;
		}
		if (msg.role === "assistant") {
			const rec = msg as unknown as Record<string, unknown>;
			if (timing.durationMs !== undefined && typeof rec.durationMs !== "number") {
				rec.durationMs = timing.durationMs;
				changed = true;
			}
			if (timing.ttftMs !== undefined && typeof rec.ttftMs !== "number") {
				rec.ttftMs = timing.ttftMs;
				changed = true;
			}
			if (timing.genDurationMs !== undefined && typeof rec.genDurationMs !== "number") {
				rec.genDurationMs = timing.genDurationMs;
				changed = true;
			}
		}
	}
	if (!changed) return;
	host.store.queueWrite(cwd, liveConv);
	if (host.activeConvId === liveConv.id) {
		host.flushSnapshot(true);
	}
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
	const isAgy = convEngine === "agy" || convEngine === "agy-acp" || convEngine === "agy-quick";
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
): void {
	if (!conv?.driverSessionId || conv.isEphemeral || host.disposed) return;
	if (host.reconcileAgyStatsFromMessages(conv)) {
		host.store.queueWrite(cwd, conv);
	}
	const logPath = getAgyTranscriptPath(conv.driverSessionId);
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
		// 若此前 agy server 尚未启动导致未建立 live bridge，按 15s 冷却重试升级
		const now = Date.now();
		if (
			process.env.VITEST !== "true" &&
			canUseAgyLiveBridge(host, conv) &&
			!hasActiveAgyLiveBridge(host, conv.id) &&
			now - (existing.lastBridgeAttemptAt ?? 0) >= 15_000
		) {
			existing.lastBridgeAttemptAt = now;
			void startAgyLiveBridge(host, conv, cwd);
		}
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
			entry.watcher.on?.("error", () => {});
		} catch {}
	}
	entry.pollTimer = setInterval(() => {
		if (host.disposed || Date.now() > entry.expiresAt) {
			stopAgyWatcher(host, conv.id);
			return;
		}
		if (!entry.watcher && existsSync(logPath)) {
			try {
				entry.watcher = watch(logPath, { persistent: false }, () => scheduleSync());
				entry.watcher.on?.("error", () => {});
			} catch {}
		}
		syncAgyWakeupForConv(host, entry.conv, entry.cwd);
	}, 2000);
	entry.pollTimer.unref?.();
	watchers.set(conv.id, entry);
	// 尝试建立 ConnectRPC 实时流旁观：仅对外部原生 agy-* 镜像生效，命中时抑制 transcript 轮询争写，不可用时保持现有轮询兜底
	if (process.env.VITEST !== "true" && canUseAgyLiveBridge(host, conv)) {
		entry.lastBridgeAttemptAt = Date.now();
		void startAgyLiveBridge(host, conv, cwd);
	}
}
