import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { normalizePathKey } from "../../client-state.js";
import { createLogger } from "../../logger.js";
import { getAgyCliDataDirs } from "../../domains/agy-magpie-route.js";
import type { UniversalConversation } from "../universal-types.js";
import {
	formatStepToolLabel,
	getBiliAdminBaseUrl,
	getCachedBiliSamples,
	hasCachedBiliSamples,
	mergeBiliInternalSteps,
	prefetchBiliCacheSamples,
	type BiliCacheSample,
} from "../../domains/bili-samples.js";
import { extractHookSystemMessage } from "../../domains/hook-observer.js";
import { cleanAgyToolOutput } from "../drivers/agy.js";
import {
	MAX_BG_TOOL_OUTPUT_CHARS,
	type AgyMessageUsage,
	normalizeToolArgs,
	readAgyTranscriptSteps,
} from "./agy-transcript-reader.js";
import { findAgyTurnLiveUsage } from "./agy-transcript-metrics.js";
import {
	type AgySessionSyncStore,
	type AgySyncedConversation,
	getAgyTranscriptFingerprint,
	getAgyTranscriptPath,
} from "./agy-transcript-reader.js";
import {
	applyBiliSamplesToAgyMessages,
	buildAgyStatsFromMessages,
	preserveAgyAttachmentCards,
	preserveAgyMessageMetrics,
	scheduleAgyBiliEnrich,
} from "./agy-transcript-metrics.js";
import { parseTranscriptWithWatermark } from "./agy-transcript-wakeup.js";
export {
	getBiliAdminBaseUrl,
	getCachedBiliSamples,
	mergeBiliInternalSteps,
	prefetchBiliCacheSamples,
	type BiliCacheSample,
};
export { extractHookSystemMessage };
export {
	type AgyMessageUsage,
	type AgyUiMessage,
	type AgyConversationStats,
	type AgySyncedConversation,
	type AgySessionSyncStore,
	type AgyTranscriptToolCall,
	type AgyTranscriptStep,
	type AgyTranscriptFingerprintInfo,
	extractAgyStepStopReason,
	extractSystemPrompt,
	extractAgyStepUsage,
	extractUserPrompt,
	normalizeToolArgs,
	isAgyTranscriptWorking,
	countPendingAgyToolCalls,
	isAgyConversationWorking,
	getAgyTranscriptPath,
	getAgyTranscriptFingerprint,
	readJsonlIncremental,
	applyTranscriptLines,
	readAgyTranscriptSteps,
} from "./agy-transcript-reader.js";
export {
	type AgyTurnStepUsage,
	buildAgyStatsFromMessages,
	preserveAgyMessageMetrics,
	preserveAgyAttachmentCards,
	applyBiliSamplesToAgyMessages,
	scheduleAgyBiliEnrich,
	prefetchAgyBiliSamples,
	findAgyTurnLiveUsage,
	findCodebuddyTurnUsage,
} from "./agy-transcript-metrics.js";
export {
	type FindAgyTurnWatermarkOptions,
	type CollectAgyWakeupMessagesResult,
	parseTranscriptWithWatermark,
	backfillAgyThinkingTimestamps,
	rebuildAgyConversationFromTranscript,
	findAgyTurnWatermark,
	collectAgyWakeupMessages,
	isAgyOneShotTimerText,
	extractAgyWakeupSenderIds,
	collectAgyBackgroundTaskResults,
	applyAgyBackgroundTaskResults,
	findLatestUnclosedGenericOutput,
} from "./agy-transcript-wakeup.js";
const SYNC_TTL_MS = 5000;
const agySyncLog = createLogger("agy-session-sync");
const SYNC_SCHEMA_VERSION = 12;
const lastSyncAt = new Map<string, number>();
/** 按 history.jsonl 文件指纹缓存 conversationId -> workspace 映射，避免重复全量扫描 */
const historyWorkspaceCache = new Map<string, { mtimeMs: number; size: number; map: Map<string, string> }>();

function loadHistoryWorkspaceMap(cliDir: string): Map<string, string> {
	const historyPath = join(cliDir, "history.jsonl");
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(historyPath);
	} catch {
		historyWorkspaceCache.delete(historyPath);
		return new Map();
	}
	const cached = historyWorkspaceCache.get(historyPath);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		return cached.map;
	}
	const map = new Map<string, string>();
	try {
		const raw = readFileSync(historyPath, "utf-8");
		for (const line of raw.split(/\r?\n/)) {
			if (!line || !line.includes("conversationId") || !line.includes("workspace")) continue;
			try {
				const item = JSON.parse(line) as { conversationId?: unknown; workspace?: unknown };
				const id = typeof item.conversationId === "string" ? item.conversationId.trim() : "";
				const ws = typeof item.workspace === "string" ? item.workspace.trim() : "";
				if (id && ws) map.set(id, ws);
			} catch {
				// 忽略单行截断或非 JSON 行
			}
		}
		historyWorkspaceCache.set(historyPath, { mtimeMs: st.mtimeMs, size: st.size, map });
	} catch (error) {
		agySyncLog.debug("agy_sync.history_workspace_read_failed", {
			historyPath,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return map;
}

/** 当 conversation_summaries.workspace_uris 为空时，从 history.jsonl 兜底反查会话工作区 */
function findHistoryWorkspace(convId: string, cliDirs: string[] = getAgyCliDataDirs()): string | null {
	for (const cliDir of cliDirs) {
		const ws = loadHistoryWorkspaceMap(cliDir).get(convId);
		if (ws) return ws;
	}
	return null;
}
interface ConversationSummaryRow {
	conversation_id?: string;
	title?: string;
	preview?: string;
	last_modified_time?: string;
	workspace_uris?: string;
	parent_conversation_id?: string | null;
	nesting_depth?: number | null;
	agent_name?: string | null;
}
export function isQuickAskWorkspace(workspace: string): boolean {
	return /(?:^|[\\/])pi-quick-ask(?:[\\/]|$)/i.test(workspace);
}
function parseWorkspacePath(workspaceUrisRaw: string | undefined): string[] {
	try {
		const arr: unknown = JSON.parse(workspaceUrisRaw || "[]");
		if (!Array.isArray(arr)) return [];
		return arr
			.filter((u): u is string => typeof u === "string")
			.map((u) => {
				if (u.startsWith("file://")) {
					try {
						return fileURLToPath(u);
					} catch (error) {
						agySyncLog.debug("agy_sync.workspace_uri_decode_fallback", {
							uri: u.slice(0, 200),
							error: error instanceof Error ? error.message : String(error),
						});
						try {
							return decodeURIComponent(u.slice("file://".length));
						} catch {
							return u.slice("file://".length);
						}
					}
				}
				return u;
			});
	} catch (error) {
		agySyncLog.debug("agy_sync.workspace_uri_parse_failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}
export function findAgyConversationWorkspaces(convId: string): string[] {
	if (typeof convId !== "string" || !convId) return [];
	for (const cliDir of getAgyCliDataDirs()) {
		const dbPath = join(cliDir, "conversation_summaries.db");
		if (!existsSync(dbPath)) continue;
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(dbPath, { readOnly: true });
			const row = db
				.prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
				.get(convId) as { workspace_uris?: string } | undefined;
			if (!row) continue;
			const rawWorkspaces = parseWorkspacePath(row.workspace_uris);
			const fallbackWs = rawWorkspaces.length === 0 ? findHistoryWorkspace(convId, [cliDir]) : null;
			const workspaces = fallbackWs ? [fallbackWs] : rawWorkspaces;
			// 仅当主工作区（首项）为 pi-quick-ask 时判定为随手问；预挂载场景下主会话的附加工作区需过滤掉
			if (workspaces.length > 0 && isQuickAskWorkspace(workspaces[0])) return [];
			return workspaces.filter((ws) => !isQuickAskWorkspace(ws));
		} catch (error) {
			// 单个索引库不可读时继续尝试其余目录
			agySyncLog.warn("agy_sync.workspace_lookup.db_failed", {
				dbPath,
				convId,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			try {
				db?.close();
			} catch (closeErr) {
				agySyncLog.debug("agy_sync.db.close_failed", {
					dbPath,
					error: closeErr instanceof Error ? closeErr.message : String(closeErr),
				});
			}
		}
	}
	return [];
}
/* 提取消息的文本特征，用于在 agy-* 重建时跨 ID 匹配保留精确计时与统计指标 */
export function syncAgyCliSessions(
	cwd: string,
	store: AgySessionSyncStore,
	existingConvs: ReadonlyArray<{
		id: string;
		driverSessionId?: string;
		isSubagent?: boolean;
		subagentParentId?: string;
	}> = [],
	engine = "agy",
): boolean {
	const normCwd = normalizePathKey(cwd);
	const cacheKey = `${engine}:${normCwd}`;
	const now = Date.now();
	const prev = lastSyncAt.get(cacheKey) ?? 0;
	if (now - prev < SYNC_TTL_MS) return false;
	lastSyncAt.delete(cacheKey);
	lastSyncAt.set(cacheKey, now);
	if (lastSyncAt.size > 512) {
		const oldest = lastSyncAt.keys().next().value;
		if (oldest) lastSyncAt.delete(oldest);
	}
	const dbPaths = getAgyCliDataDirs()
		.map((dir) => join(dir, "conversation_summaries.db"))
		.filter((p) => existsSync(p));
	if (dbPaths.length === 0) return false;
	const driverToConvId = new Map<string, string>();
	for (const c of existingConvs) {
		if (c.driverSessionId) driverToConvId.set(c.driverSessionId, c.id);
	}
	const existingDriverIds = new Set(
		existingConvs
			.filter((c) => !String(c.id).startsWith("agy-"))
			.map((c) => c.driverSessionId)
			.filter((id): id is string => typeof id === "string" && id.length > 0),
	);
	if (typeof store?.getGlobalDriverSessionIds === "function") {
		for (const id of store.getGlobalDriverSessionIds()) {
			if (id) existingDriverIds.add(id);
		}
	}
	const deletedIds = typeof store?.getDeletedAgyIds === "function" ? store.getDeletedAgyIds(cwd) : new Set<string>();
	const rows: ConversationSummaryRow[] = [];
	const seenConvIds = new Set<string>();
	const appendRows = (incoming: ConversationSummaryRow[]) => {
		for (const r of incoming) {
			if (!r.conversation_id || seenConvIds.has(r.conversation_id)) continue;
			rows.push(r);
			seenConvIds.add(r.conversation_id);
		}
	};
	for (const dbPath of dbPaths) {
		let db: DatabaseSync | undefined;
		try {
			db = new DatabaseSync(dbPath, { readOnly: true });
			const rootRows = db
				.prepare(
					"SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE nesting_depth = 0 ORDER BY last_modified_time DESC LIMIT 100",
				)
				.all() as ConversationSummaryRow[];
			const subRows = db
				.prepare(
					"SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE nesting_depth > 0 ORDER BY last_modified_time DESC LIMIT 150",
				)
				.all() as ConversationSummaryRow[];
			appendRows([...rootRows, ...subRows]);
			// 上面两条 SQL 都按时间做全库截断，老会话的父行很可能被 LIMIT 挤出结果集，
			// 导致子代理挂不回父行（左栏无折叠箭头）。这里定向补齐：收集已知子代理指向的父 id，
			// 剔除已同步/已删除的，再按主键批量回查，只补真正缺失的那几条。
			const missingParentIds = new Set<string>();
			const collectParentId = (raw: unknown) => {
				const id = typeof raw === "string" ? raw.trim().replace(/^agy-/, "") : "";
				if (!id || existingDriverIds.has(id) || deletedIds.has(`agy-${id}`)) return;
				missingParentIds.add(id);
			};
			for (const c of existingConvs) {
				if (c.isSubagent) collectParentId(c.subagentParentId);
			}
			for (const row of rows) {
				if (Number(row.nesting_depth ?? 0) > 0) collectParentId(row.parent_conversation_id);
			}
			if (missingParentIds.size > 0) {
				const parentIds = [...missingParentIds];
				const placeholders = parentIds.map(() => "?").join(",");
				const parentRows = db
					.prepare(
						`SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, agent_name FROM conversation_summaries WHERE conversation_id IN (${placeholders})`,
					)
					.all(...parentIds) as ConversationSummaryRow[];
				appendRows(parentRows);
			}
		} catch (error) {
			// 单个索引库不可读时跳过，避免阻塞另一目录同步
			agySyncLog.warn("agy_sync.db_query_failed", {
				dbPath,
				cwd,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			try {
				db?.close();
			} catch (closeErr) {
				agySyncLog.debug("agy_sync.db.close_failed", {
					dbPath,
					error: closeErr instanceof Error ? closeErr.message : String(closeErr),
				});
			}
		}
	}
	if (rows.length === 0) return false;
	let changed = false;
	for (const row of rows) {
		const convId = row.conversation_id;
		if (!convId || existingDriverIds.has(convId)) continue;
		const targetId = `agy-${convId}`;
		if (deletedIds.has(targetId)) continue;
		const parsedWorkspaces = parseWorkspacePath(row.workspace_uris);
		const fallbackWs = parsedWorkspaces.length === 0 ? findHistoryWorkspace(convId) : null;
		const workspaces = fallbackWs ? [fallbackWs] : parsedWorkspaces;
		// 仅当主工作区（首项）为 pi-quick-ask 时判定为随手问并跳过；预挂载后普通会话会将其作为附加工作区
		if (workspaces.length > 0 && isQuickAskWorkspace(workspaces[0])) continue;
		if (typeof row.preview === "string" && row.preview.startsWith("[System Instructions]\n你是准确的技术翻译器"))
			continue;
		// 仅匹配过滤 pi-quick-ask 后的主工作区（首项），避免附加工作区或父目录在另一目录重复同步出 agy-* 镜像
		const primaryWs = workspaces.find((ws) => !isQuickAskWorkspace(ws));
		const matched = !!primaryWs && normalizePathKey(primaryWs) === normCwd;
		if (!matched) continue;
		const isSubagent = Number(row.nesting_depth ?? 0) > 0;
		const rawParentId = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
		const mappedParentId = rawParentId ? (driverToConvId.get(rawParentId) ?? `agy-${rawParentId}`) : "";
		const agentName = typeof row.agent_name === "string" ? row.agent_name.trim() : "";
		// 外部 CLI 以 --agent quick-ask 启动的非子代理会话归属 agy-q 极简引擎，其余沿用外层 engine
		const resolvedEngine = !isSubagent && agentName === "quick-ask" ? "agy-q" : engine;
		const logPath = getAgyTranscriptPath(convId);
		let logMtime = 0;
		try {
			if (existsSync(logPath)) logMtime = Math.floor(statSync(logPath).mtimeMs);
		} catch (error) {
			agySyncLog.debug("agy_sync.transcript.stat_failed", {
				convId,
				file: logPath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		const updatedAt = Math.max(row.last_modified_time ? Date.parse(row.last_modified_time) || 0 : 0, logMtime) || now;
		const existing = store.loadConversation(cwd, targetId, { allowSiblingEngines: true });
		if (
			existing &&
			existing.syncVersion === SYNC_SCHEMA_VERSION &&
			existing.engine === resolvedEngine &&
			existing.updatedAt >= updatedAt
		) {
			// 对近 24 小时内活跃但尚未拉过 bili 样本的外部会话，在后台补一次样本融合（不阻塞同步）
			if (now - updatedAt < 24 * 3600_000 && !hasCachedBiliSamples(convId)) {
				scheduleAgyBiliEnrich(cwd, targetId, convId, store);
			}
			continue;
		}
		const { messages, maxStepIndex } = parseTranscriptWithWatermark(convId);
		if (existing) {
			preserveAgyMessageMetrics(messages, existing.messages);
			preserveAgyAttachmentCards(messages, existing.messages);
		}
		const cachedBiliSamples = getCachedBiliSamples(convId);
		if (cachedBiliSamples && cachedBiliSamples.length > 0) applyBiliSamplesToAgyMessages(messages, cachedBiliSamples);
		const createdAt = messages.length > 0 ? (messages[0].timestamp ?? updatedAt) : updatedAt;
		const { lastModel, stats } = buildAgyStatsFromMessages(messages, existing?.stats);
		const firstPromptText = (() => {
			const firstUser = messages.find((m) => m.role === "user");
			const blk = firstUser?.content?.find((b) => b.type === "text") as { text?: string } | undefined;
			const firstLine =
				(blk?.text ?? "")
					.split(/\r?\n/)
					.find((l) => l.trim())
					?.trim() ?? "";
			return firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
		})();
		const title =
			(existing?.titleManual && existing.title?.trim()) ||
			(typeof row.title === "string" && row.title.trim()) ||
			(typeof row.preview === "string" && row.preview.trim()) ||
			(isSubagent ? existing?.title?.trim() || firstPromptText || (agentName ? `subagent (${agentName})` : "") : "") ||
			convId.slice(0, 8);
		const resolvedSubagentType = agentName || existing?.subagentType;
		// 若同步出了比 existing.turnTiming 更晚的用户消息，说明旧 turnTiming 属于重启前的上一轮，不再保留以免错挂
		const latestUserMsg = [...messages].reverse().find((m) => m.role === "user");
		const keepTurnTiming =
			existing?.turnTiming &&
			!(
				typeof latestUserMsg?.timestamp === "number" &&
				typeof existing.turnTiming.startedAt === "number" &&
				existing.turnTiming.startedAt + 2000 < latestUserMsg.timestamp
			)
				? existing.turnTiming
				: undefined;
		const transcriptFp = getAgyTranscriptFingerprint(convId)?.fingerprint;
		const syncedConv: AgySyncedConversation = {
			id: targetId,
			title,
			createdAt,
			updatedAt,
			messages,
			isEphemeral: false,
			driverSessionId: convId,
			syncVersion: SYNC_SCHEMA_VERSION,
			...(maxStepIndex >= 0 ? { agySyncedStep: maxStepIndex } : {}),
			...(transcriptFp ? { agyTranscriptFingerprint: transcriptFp } : {}),
			engine: resolvedEngine,
			...(isSubagent
				? {
						isSubagent: true,
						...(mappedParentId ? { subagentParentId: mappedParentId } : {}),
						...(resolvedSubagentType ? { subagentType: resolvedSubagentType } : {}),
					}
				: {}),
			...(existing?.titleManual ? { titleManual: true } : {}),
			...(lastModel ? { lastModel } : existing?.lastModel ? { lastModel: existing.lastModel } : {}),
			...(existing?.lastPermissionMode ? { lastPermissionMode: existing.lastPermissionMode } : {}),
			...(keepTurnTiming ? { turnTiming: keepTurnTiming } : {}),
			...(existing?.turnDiffs?.length ? { turnDiffs: existing.turnDiffs } : {}),
			stats,
		};
		store.saveConversation(cwd, syncedConv as unknown as UniversalConversation);
		changed = true;
		scheduleAgyBiliEnrich(cwd, targetId, convId, store);
	}
	return changed;
}

/* 从当前回合 transcript 提取最近一条带 token 用量的 PLANNER_RESPONSE（用于实时展示单次请求缓存率） */
export function findLatestAgyStepUsage(convId: string): AgyMessageUsage | null {
	return findAgyTurnLiveUsage(convId)?.latest ?? null;
}
/** 工具输出回填结果：found 表示匹配到 GENERIC 输出步骤，output 为清洗截断后的文本 */
export interface AgyToolBackfillResult {
	/* 是否在当前回合 transcript 中匹配到了对应的 GENERIC 输出步骤 */
	found: boolean;
	/* 清洗并截断后的工具输出文本 */
	output: string;
}
/* 从当前回合 transcript 查找最近一条匹配指定工具名与参数的输出（用于补全 ACP 未下发内容的工具结果） */
/** 从当前回合 transcript 查找最近一条匹配指定工具名与参数的输出（用于补全 ACP 未下发内容的工具结果） */
export function findLatestToolOutput(
	convId: string,
	toolName: string,
	args: Record<string, unknown> = {},
	options?: { requireAllSettled?: boolean },
): AgyToolBackfillResult {
	const steps = readAgyTranscriptSteps(convId);
	if (steps.length === 0) return { found: false, output: "" };
	let turnStart = 0;
	for (let i = steps.length - 1; i >= 0; i--) {
		if (steps[i]?.type === "USER_INPUT") {
			turnStart = i + 1;
			break;
		}
	}
	const normPath = (v: unknown): string =>
		typeof v === "string" ? v.replace(/^"(.*)"$/, "$1").replace(/[\\/]+/g, "/") : "";
	const normNum = (v: unknown): number | null => {
		if (typeof v === "number" && Number.isFinite(v)) return v;
		return typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;
	};
	const targetName = toolName.trim();
	const isReadTool = targetName === "read_file";
	const targetPath = normPath(args?.Path ?? args?.path);
	const targetStart = normNum(args?.StartLine ?? args?.startLine);
	const targetEnd = normNum(args?.EndLine ?? args?.endLine);
	// 非 read_file 工具提取可精确比对的标量入参（如 query / CommandLine / TaskId 等），区分同回合并发调用
	const scalarEntries = isReadTool
		? []
		: Object.entries(args ?? {}).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v));
	const matchesTargetCall = (call: { name: string; args: Record<string, unknown> }): boolean => {
		if (targetName && targetName !== "tool" && call.name !== targetName) return false;
		if (isReadTool) {
			const tcPath = normPath(call.args?.Path ?? call.args?.path);
			if (targetPath && tcPath && tcPath !== targetPath) return false;
			const tcStart = normNum(call.args?.StartLine ?? call.args?.startLine);
			const tcEnd = normNum(call.args?.EndLine ?? call.args?.endLine);
			if (targetStart !== null && tcStart !== null && tcStart !== targetStart) return false;
			if (targetEnd !== null && tcEnd !== null && tcEnd !== targetEnd) return false;
		} else if (scalarEntries.length > 0) {
			if (scalarEntries.some(([k, v]) => call.args[k] !== undefined && call.args[k] !== v)) return false;
		}
		return true;
	};
	const pendingCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
	let matchedFound = false;
	let matchedOutput = "";
	for (let i = turnStart; i < steps.length; i++) {
		const st = steps[i];
		if (st?.type === "PLANNER_RESPONSE" && Array.isArray(st.tool_calls)) {
			for (const tc of st.tool_calls) {
				if (tc && tc.name) pendingCalls.push({ name: String(tc.name), args: normalizeToolArgs(tc.args) });
			}
		} else if (st?.type === "GENERIC" && pendingCalls.length > 0) {
			const paired = pendingCalls.shift();
			if (!paired || typeof st.content !== "string" || !matchesTargetCall(paired)) continue;
			matchedFound = true;
			const cleaned = cleanAgyToolOutput(st.content);
			matchedOutput =
				cleaned.length > MAX_BG_TOOL_OUTPUT_CHARS
					? `${cleaned.slice(0, MAX_BG_TOOL_OUTPUT_CHARS)}\n\n[内容过长，已截断]`
					: cleaned;
		}
	}
	// 流式对账模式下，若同回合仍有同名同参调用尚未收到 GENERIC 结果，避免误用前一次完成结果提前关闭
	if (options?.requireAllSettled && pendingCalls.some((call) => matchesTargetCall(call))) {
		return { found: false, output: "" };
	}
	return { found: matchedFound, output: matchedOutput };
}
/* 从当前回合 transcript 查找最近一条匹配的 read_file 工具输出（用于补全 ACP 未下发内容的 read_file 结果） */
/** 查找当前回合最近一条匹配的 read_file 工具输出 */
export function findLatestReadFileOutput(convId: string, args: Record<string, unknown> = {}): string {
	return findLatestToolOutput(convId, "read_file", args).output;
}
