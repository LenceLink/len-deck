import type { EngineService } from "../engine-service.js";
import { INTERRUPTED_RESUME_TTL_MS, type ClientStateStore, type InterruptedRunEntry } from "../client-state.js";
import { createLogger } from "../logger.js";

const resumeLog = createLogger("restart-resume");

/** 默认中断续跑有效期：2 小时（超过则不自动续跑，避免重跑陈旧任务） */
export const DEFAULT_INTERRUPTED_RESUME_TTL_MS = INTERRUPTED_RESUME_TTL_MS;

/** 统一注入给模型的重启续跑提示文案 */
export const RESTART_RESUME_PROMPT =
	"The service restarted and interrupted this run. Continue the unfinished task from the saved conversation context.";

/**
 * 判断 Universal 会话消息列表的最后一轮是否已经正常完成：
 * - 用于重启续跑前兜底校验（例如 agy-acp 并发 steer 挂死导致停机被误记为中断，但重启后同步 transcript 发现底层早已完成）。
 * - 严格保守：仅当末尾为非异常/非中止的 assistant 消息、无 toolCall 且含非空 text 回复时返回 true。
 */
export function isUniversalMessagesLastTurnCompleted(
	messages: ReadonlyArray<{
		role?: string;
		stopReason?: string;
		content?: string | ReadonlyArray<{ type?: string; text?: string }>;
	}>,
): boolean {
	if (!Array.isArray(messages) || messages.length === 0) return false;
	const last = messages[messages.length - 1];
	if (!last || last.role !== "assistant") return false;
	const stopReason = typeof last.stopReason === "string" ? last.stopReason.trim().toLowerCase() : "";
	if (stopReason === "aborted" || stopReason === "error" || stopReason === "cancelled") {
		return false;
	}
	if (typeof last.content === "string") {
		return last.content.trim().length > 0;
	}
	if (!Array.isArray(last.content) || last.content.length === 0) {
		return false;
	}
	let hasNonEmptyText = false;
	for (const block of last.content) {
		if (!block) continue;
		if (block.type === "toolCall") return false;
		if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
			hasNonEmptyText = true;
		}
	}
	return hasNonEmptyText;
}

/** 归一化引擎 ID：历史数据缺少 engineId 时归属 pi */
export function normalizeInterruptedEngineId(engineId?: string): string {
	const trimmed = typeof engineId === "string" ? engineId.trim() : "";
	return trimmed || "pi";
}

/** 计算一条中断记录的去重与消账键（优先 sessionFile，其次 sessionId） */
export function interruptedEntryKey(entry: Pick<InterruptedRunEntry, "sessionFile" | "sessionId">): string {
	return entry.sessionFile || entry.sessionId || "";
}

export interface PartitionedInterruptedRuns {
	/** 超过 TTL 的陈旧记录（仅提示，不自动续跑） */
	stale: InterruptedRunEntry[];
	/** 在 TTL 内且具备可定位会话标识（sessionFile 或 sessionId）的记录 */
	resumable: InterruptedRunEntry[];
	/** 在 TTL 内但缺少落盘标识、无法自动续跑的记录 */
	orphaned: InterruptedRunEntry[];
}

/** 按 TTL 与可恢复性将中断记录分为三类 */
export function partitionInterruptedRuns(
	entries: InterruptedRunEntry[],
	now = Date.now(),
	ttlMs = DEFAULT_INTERRUPTED_RESUME_TTL_MS,
): PartitionedInterruptedRuns {
	const stale: InterruptedRunEntry[] = [];
	const resumable: InterruptedRunEntry[] = [];
	const orphaned: InterruptedRunEntry[] = [];
	for (const entry of entries) {
		const hasLocator = Boolean(interruptedEntryKey(entry));
		if (hasLocator && now - entry.at > ttlMs) {
			stale.push(entry);
		} else if (hasLocator) {
			resumable.push(entry);
		} else {
			orphaned.push(entry);
		}
	}
	return { stale, resumable, orphaned };
}

/** 判断指定客户端是否允许在服务重启后自动续跑（默认开启） */
export function isAutoResumeOnRestartEnabled(
	stateStore: Pick<ClientStateStore, "getSettingsSnapshot"> | undefined,
	clientId: string,
): boolean {
	if (!stateStore) return true;
	try {
		return stateStore.getSettingsSnapshot(clientId).autoResumeOnRestart !== false;
	} catch {
		return true;
	}
}

/** 防止同一 (engineId, clientId) 在启动后台续跑与客户端重连之间并发重入 */
const inFlightResumes = new Set<string>();

export interface RunEngineInterruptedResumeOptions {
	clientId?: string;
	engineId: string;
	stateStore: Pick<ClientStateStore, "listInterrupted" | "dropInterrupted" | "getSettingsSnapshot"> | undefined;
	/** 兜底中断列表（仅当 stateStore 不可用时使用） */
	fallbackList?: InterruptedRunEntry[];
	isQuiesced?: () => boolean;
	emitNotice: (msg: { level: "info" | "warning" | "error"; text: string; textEn: string }) => void;
	/** 恢复并继续单个中断会话；抛出异常表示恢复失败，不会消账 */
	restoreAndContinue: (entry: InterruptedRunEntry) => Promise<void>;
	/** 全部处理完后的收尾回调（例如恢复活动会话或清理标记） */
	onAfter?: (resumable: InterruptedRunEntry[]) => Promise<void> | void;
	/** 开始恢复一批 resumable 前的钩子（例如 Pi 记录 restartInterruptedFiles） */
	onBefore?: (resumable: InterruptedRunEntry[]) => void;
	logger?: Pick<Console, "warn">;
}

/**
 * 统一的引擎级中断恢复编排（Pi / Universal / DSH 共用）：
 * - 单引擎按 (engineId, clientId) 防重入；
 * - 遵守 autoResumeOnRestart 开关（关闭时仅提示并消账，绝不自动执行）；
 * - 遵守 2h TTL，超过只提示；
 * - 遵循「恢复成功才 dropInterrupted」原则。
 */
export async function runEngineInterruptedResume(options: RunEngineInterruptedResumeOptions): Promise<void> {
	const {
		clientId,
		engineId,
		stateStore,
		fallbackList,
		isQuiesced,
		emitNotice,
		restoreAndContinue,
		onBefore,
		onAfter,
		logger = console,
	} = options;
	if (isQuiesced?.()) return;
	const normEngine = normalizeInterruptedEngineId(engineId);
	const lockKey = clientId ? `${normEngine}:${clientId}` : "";
	if (lockKey && inFlightResumes.has(lockKey)) return;

	let persisted: InterruptedRunEntry[] = [];
	if (clientId && stateStore && typeof stateStore.listInterrupted === "function") {
		persisted = stateStore.listInterrupted(clientId, normEngine);
	}
	const source = persisted.length > 0 ? persisted : (fallbackList ?? []);
	if (source.length === 0) return;

	if (lockKey) inFlightResumes.add(lockKey);
	try {
		const { stale, resumable, orphaned } = partitionInterruptedRuns(source);
		if (stale.length > 0) {
			const names = stale.map((r) => `「${r.title}」`).join("、");
			const mins = Math.round(DEFAULT_INTERRUPTED_RESUME_TTL_MS / 60000);
			emitNotice({
				level: "info",
				text: `有 ${stale.length} 个中断较早（超过 ${mins} 分钟）的对话未自动续跑：${names}。可在历史对话里手动恢复，不会自动重跑。`,
				textEn: `${stale.length} interrupted conversation(s) are older than ${mins} minutes and were not resumed automatically: ${names}. Resume them manually from History; nothing is re-run behind your back.`,
			});
			if (clientId) {
				stateStore?.dropInterrupted(
					clientId,
					stale.map((r) => interruptedEntryKey(r)),
					normEngine,
				);
			}
		}
		if (orphaned.length > 0) {
			const names = orphaned.map((r) => `「${r.title}」（${r.cwd}）`).join("、");
			emitNotice({
				level: "warning",
				text: `上次服务重启时有 ${orphaned.length} 个进行中的对话被中断且无法自动恢复：${names}。可在历史对话中手动恢复继续。`,
				textEn: `${orphaned.length} running conversation(s) were interrupted by the last restart and could not be resumed automatically: ${names}. Resume them manually from History.`,
			});
			if (clientId) stateStore?.dropInterrupted(clientId, [""], normEngine);
		}
		if (resumable.length === 0) return;

		if (clientId && !isAutoResumeOnRestartEnabled(stateStore, clientId)) {
			const names = resumable.map((r) => `「${r.title}」`).join("、");
			emitNotice({
				level: "info",
				text: `上次服务重启中断了 ${resumable.length} 个进行中的对话：${names}。已关闭「重启后自动继续」，可在历史对话中手动恢复。`,
				textEn: `${resumable.length} running conversation(s) were interrupted by the last restart: ${names}. Auto-resume on restart is disabled; resume them manually from History.`,
			});
			stateStore?.dropInterrupted(
				clientId,
				resumable.map((r) => interruptedEntryKey(r)),
				normEngine,
			);
			return;
		}

		onBefore?.(resumable);
		try {
			for (const entry of resumable) {
				if (isQuiesced?.()) break;
				try {
					emitNotice({
						level: "info",
						text: `上次服务重启中断了「${entry.title}」，正在自动恢复并继续。`,
						textEn: `Restart interrupted "${entry.title}" — reopening it and continuing automatically.`,
					});
					await restoreAndContinue(entry);
				} catch (error) {
					logger.warn(`[resume:${normEngine}] 无法恢复被中断的「${entry.title}」`, error);
					resumeLog.warn("interrupted_run_resume_failed", {
						engine: normEngine,
						clientId: clientId ?? undefined,
						error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
					});
					continue;
				}
				if (clientId) stateStore?.dropInterrupted(clientId, [interruptedEntryKey(entry)], normEngine);
			}
		} finally {
			await onAfter?.(resumable);
		}
	} finally {
		if (lockKey) inFlightResumes.delete(lockKey);
	}
}

/** 通用按客户端 Map 记录 Pi 引擎停机前正在运行的会话 */
export function recordPiInterruptedRuns(
	clients: Iterable<[string, { streamingSummaries(): Array<{ title: string; cwd: string; sessionFile?: string }> }]>,
	stateStore: Pick<ClientStateStore, "saveInterrupted">,
): void {
	const now = Date.now();
	for (const [clientId, cs] of [...clients]) {
		try {
			const running = cs.streamingSummaries();
			if (running.length > 0) {
				stateStore.saveInterrupted(
					clientId,
					running.map((r) => ({ ...r, at: now, engineId: "pi" })),
					"pi",
				);
			}
		} catch {}
	}
}

export interface BackgroundRestartResumeOptions {
	stateStore: Pick<ClientStateStore, "listAllInterrupted" | "getSettingsSnapshot">;
	ensureEngine: (engineId: string) => EngineService | undefined;
	isQuiesced?: () => boolean;
	logger?: Pick<Console, "log" | "warn">;
}

/**
 * 服务启动完成后在后台拉起所有引擎的中断会话（不依赖浏览器先重连）：
 * - 按原 clientId + engineId 预创建会话，后续同一客户端重连会直接 attach 到该会话，不会产生无主会话；
 * - 若该客户端关闭了 `autoResumeOnRestart`，跳过后台续跑，保留记录供重连时提示或手动恢复；
 * - 单个引擎/客户端失败只告警，不阻塞其余会话恢复。
 */
export async function scheduleBackgroundRestartResume(options: BackgroundRestartResumeOptions): Promise<void> {
	const { stateStore, ensureEngine, isQuiesced, logger = console } = options;
	if (isQuiesced?.()) return;
	const pendingGroups = stateStore.listAllInterrupted();
	if (pendingGroups.length === 0) return;

	for (const group of pendingGroups) {
		if (isQuiesced?.()) return;
		if (group.entries.length === 0) continue;
		if (!isAutoResumeOnRestartEnabled(stateStore, group.clientId)) continue;
		const { resumable } = partitionInterruptedRuns(group.entries);
		if (resumable.length === 0) continue;

		const engineId = normalizeInterruptedEngineId(group.engineId);
		try {
			const engineSvc = ensureEngine(engineId);
			if (!engineSvc || typeof engineSvc.resumeInterruptedInBackground !== "function") continue;
			logger.log(`[restart-resume] 自动后台续跑 engine=${engineId} client=${group.clientId} count=${resumable.length}`);
			await engineSvc.resumeInterruptedInBackground(group.clientId);
		} catch (error) {
			logger.warn(
				`[restart-resume] 后台续跑失败 engine=${engineId} client=${group.clientId}:`,
				error instanceof Error ? error.message : String(error),
			);
			resumeLog.warn("background_resume_failed", {
				engine: engineId,
				clientId: group.clientId,
				error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
			});
		}
	}
}
