/**
 * Antigravity (agy) 原生驱动会话历史操作与独立辅助能力子模块：
 * - 步级回滚定位与执行（revertToTurn）、原生分叉（forkSession）、手动压缩（compactSession）；
 * - 原生斜杠命令列表 / 本地 /usage 配额命令 / 无状态一次性问答（GetModelResponse）；
 * - 本模块只单向依赖模型配置与 transcript 重建模块，绝不反向 import `agy-native.ts`。
 */
import { pathToFileURL } from "node:url";
import { createLogger } from "../../logger.js";
import type { SlashCommandInfo } from "../../protocol.js";
import type { AgentEventSink } from "../driver-base.js";
import type { AgyConnectClient, AgyModelOrAlias } from "../agy/agy-connect-client.js";
import {
	extractAgyUsageData,
	formatQuotaFallbackText,
	resolveThinkingLevelInt as mapThinkingLevelToInt,
} from "./agy-native-models.js";
import { fetchAgyUsage, formatAgyUsageText, type AgyUsageData } from "./agy.js";
import { DEFAULT_MODEL_ID, type AgyNativeModelRegistry } from "./agy-native-config.js";
import { rebuildAgyConversationFromTranscript } from "../agy/agy-transcript-wakeup.js";

const agyNativeLog = createLogger("agy-native");

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** 识别共享 agy server 内存尚未加载该会话运行态的错误（常见于服务重启或空闲淘汰后的冷会话） */
function isRunStateNotFoundError(err: unknown): boolean {
	return /run state not found/i.test(messageOf(err));
}

/** 驱动层斜杠命令上下文（与 BaseAgentDriver 契约保持一致） */
export interface AgyNativeSlashCommandContext {
	emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	emitUsageCard?: (payload: { text: string; usageData?: unknown; fetchedAt?: number }) => void;
	sink?: AgentEventSink;
}

/** 原生斜杠命令缓存状态（由驱动持有并传给斜杠命令辅助函数） */
export interface AgyNativeSlashCommandState {
	cache: SlashCommandInfo[] | null;
	loaded: boolean;
	nativeNames: Set<string>;
}

/** pi-web-ui 自身管理的斜杠命令，不交给原生引擎透传（与 agy-acp 对齐） */
const PI_OWNED_SLASH = new Set([
	"new",
	"name",
	"model",
	"compact",
	"usage",
	"cwd",
	"plan",
	"thinking",
	"resume",
	"reload",
	"help",
	"copy",
	"subagent",
	"pi-web-ui:quit",
]);

/** GetSlashCommands 失败时的内置基础命令降级列表（与 agy-acp 预置清单对齐） */
const DEFAULT_NATIVE_SLASH_COMMANDS: ReadonlyArray<readonly [string, string, string]> = [
	["goal", "持续执行直到目标完成", "Run until the specified goal is completely finished."],
	["schedule", "创建定时任务或一次性定时器", "Run an instruction on a recurring schedule or as a one-time timer."],
	["browser", "调用浏览器子智能体执行网页任务", "Invoke a browser agent for web tasks."],
	["grill-me", "通过多轮访谈对齐方案细节", "Interview me to align on a plan."],
	["teamwork", "派发智能体团队协作处理复杂项目", "Invoke a team of agents to autonomously tackle large projects."],
	[
		"learn",
		"复盘并沉淀可复用技能或规则",
		"Reflect on recent successes or corrections to capture reusable skills or rules.",
	],
	["boost", "调用 Boost 多智能体编排器处理复杂任务", "Invoke the Boost multi-agent orchestrator for complex tasks."],
	["swarm", "并行启动多智能体协作群组", "Run a swarm of parallel agents collaborating on a shared board."],
	["run-workflow", "运行 Python 多智能体编排工作流", "Run a dynamic Python workflow orchestrating many agents."],
];

/** 回滚定位所需的用户消息轮次选项 */
export interface NativeRevertTurnOptions {
	messageId: string;
	userTurnIndex: number;
	messageTimestamp?: number;
	messageText?: string;
	inclusive?: boolean;
}

/** inclusive=true 保留目标用户轮次（截到该步）；否则回滚到该轮之前（stepIndex - 1） */
export function applyInclusiveStepOffset(stepIndex: number, inclusive?: boolean): number | null {
	if (inclusive) return stepIndex;
	if (stepIndex <= 0) return null;
	return stepIndex - 1;
}

/**
 * 通过本地 projection（或冷恢复时回退 transcript.jsonl）的用户消息快照解析目标 stepIndex。
 * 无法定位时返回 `null`（严格 fail-closed，遵守三态契约）。
 */
export function resolveNativeRevertStepIndex(params: {
	sessionId: string;
	options: NativeRevertTurnOptions;
	projection?: {
		buildSnapshot(): { messages: ReadonlyArray<{ id?: string; role?: string; content?: unknown; timestamp?: number }> };
	};
}): number | null {
	const { sessionId, options, projection } = params;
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
	if (projection) collectUserSteps(projection.buildSnapshot().messages);
	// 冷恢复/服务重启后内存投影为空时，回退读取 transcript.jsonl 定位原生 stepIndex
	if (userSteps.length === 0) {
		try {
			const rebuilt = rebuildAgyConversationFromTranscript(sessionId);
			if (rebuilt?.messages?.length) collectUserSteps(rebuilt.messages);
		} catch (error) {
			agyNativeLog.warn("agy_native.revert.transcript_rebuild_failed", { sessionId, error: messageOf(error) });
		}
	}

	let target: { stepIndex: number; text: string; timestamp?: number } | undefined;
	// 1. 优先匹配历史同步下来的 agy-u-<step_index> / agy-live-u-<step_index> ID
	const idMatch = /^(?:agy-u|agy-live-u)-(\d+)$/.exec(options.messageId || "");
	if (idMatch) {
		const targetStep = Number.parseInt(idMatch[1], 10);
		target = userSteps.find((entry) => entry.stepIndex === targetStep);
		if (!target) {
			// 本地无投影快照时仍允许直接按 ID 指定的步骤回滚；有投影但 ID 不存在时严格 fail-closed
			if (userSteps.length === 0) return applyInclusiveStepOffset(targetStep, options.inclusive);
			return null;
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
		if (textMatches.length === 1) target = textMatches[0];
		else if (textMatches.length > 1) {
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
	return applyInclusiveStepOffset(target.stepIndex, options.inclusive);
}

/** 执行原生步级回滚：解析 stepIndex 后调用 revertToStep，成功时回调重置本地状态 */
export async function executeNativeRevertToTurn(params: {
	client: AgyConnectClient;
	sessionId: string;
	options: NativeRevertTurnOptions;
	resolveStepIndex: (sessionId: string, options: NativeRevertTurnOptions) => number | null;
	onConnected: () => void;
	resetLocalState: () => void;
}): Promise<{ ok: boolean; reason?: string }> {
	const { sessionId, options } = params;
	const resolved = params.resolveStepIndex(sessionId, options);
	if (resolved === null) {
		return {
			ok: false,
			reason: `无法定位可回滚步骤（messageId=${options.messageId}, userTurnIndex=${options.userTurnIndex}）`,
		};
	}
	try {
		try {
			await params.client.revertToStep(sessionId, resolved);
		} catch (err) {
			if (!isRunStateNotFoundError(err)) throw err;
			// 服务重启或空闲淘汰后历史会话尚未常驻内存 run state，先 LoadTrajectory 加载再重试原地回滚
			agyNativeLog.info("agy_native.revert.load_trajectory_retry", { sessionId, stepIndex: resolved });
			await params.client.loadTrajectory(sessionId);
			await params.client.revertToStep(sessionId, resolved);
		}
		params.onConnected();
		params.resetLocalState();
		return { ok: true };
	} catch (err) {
		return { ok: false, reason: messageOf(err) };
	}
}

/** 分叉当前会话（ForkConversation），失败时脱敏记录并返回空串供上层降级 */
export async function executeNativeForkSession(params: {
	client: AgyConnectClient;
	cwd: string;
	sessionId: string;
	atEntryId?: number;
	onForked: (newCascadeId: string) => void;
}): Promise<string> {
	const sid = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
	if (!sid) return "";
	const forkReq = {
		sourceCascadeId: sid,
		...(typeof params.atEntryId === "number" && params.atEntryId >= 0 ? { forkAtStepIndex: params.atEntryId } : {}),
		sourceWorkspaceUris: [pathToFileURL(params.cwd).href],
	};
	try {
		let res: Awaited<ReturnType<AgyConnectClient["forkConversation"]>>;
		try {
			res = await params.client.forkConversation(forkReq);
		} catch (err) {
			if (!isRunStateNotFoundError(err)) throw err;
			agyNativeLog.info("agy_native.fork.load_trajectory_retry", { sessionId: sid });
			await params.client.loadTrajectory(sid);
			res = await params.client.forkConversation(forkReq);
		}
		const newCascadeId = typeof res?.newCascadeId === "string" ? res.newCascadeId.trim() : "";
		if (!newCascadeId) return "";
		params.onForked(newCascadeId);
		return newCascadeId;
	} catch (err) {
		console.warn(`[agy-native] forkSession 失败（sessionId=${sid}）：${messageOf(err)}`);
		return "";
	}
}

/** 从投影消息列表中提取最近一条 compactionSummary 检查点 */
export function extractLastCheckpointFromMessages(
	messages: ReadonlyArray<{ id?: string; role?: string; content?: unknown; summary?: string }>,
): { id: string; text: string } | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "compactionSummary") continue;
		const text = Array.isArray(message.content)
			? message.content
					.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
					.map((b) => b.text)
					.join("\n")
					.trim()
			: "";
		return { id: message.id || "", text: text || message.summary || "" };
	}
	return null;
}

/** 手动压缩会话所需的驱动宿主接口 */
export interface AgyNativeCompactHost {
	getActiveSessionId(): string | null;
	hasActiveTurn(): boolean;
	isStopped(): boolean;
	getContextTokens(cascadeId: string): number | undefined;
	findLastCheckpoint(cascadeId: string): { id: string; text: string } | null;
	sendPrompt(prompt: string, attachments: undefined, sink: AgentEventSink): Promise<void>;
}

/**
 * 手动压缩当前会话：向活跃 cascadeId 发送原生 `/compact` 并监听状态流直至终态，
 * 从投影中提取 CHECKPOINT 的 compactionSummary；无 checkpoint 但成功完成时回退助手摘要。
 */
export async function executeNativeCompactSession(
	host: AgyNativeCompactHost,
	instructions?: string,
): Promise<{
	ok: boolean;
	summary?: string;
	checkpointSummary?: string;
	tokensBefore?: number;
	tokensAfter?: number;
	error?: string;
}> {
	const cascadeId = host.getActiveSessionId();
	if (!cascadeId) return { ok: false, error: "当前会话尚未初始化" };
	if (host.hasActiveTurn()) return { ok: false, error: "当前会话正在生成中，请稍后再压缩" };
	const tokensBefore = host.getContextTokens(cascadeId);
	const preCheckpoint = host.findLastCheckpoint(cascadeId);

	let replyText = "";
	let compactError: string | undefined;
	const compactSink: AgentEventSink = {
		onTextDelta: (delta) => {
			replyText += delta;
		},
		onThinkingDelta: () => {},
		onToolStart: () => {},
		onToolEnd: () => {},
		onTurnComplete: () => {},
		onError: (err) => {
			if (!compactError) compactError = typeof err === "string" ? err : err.message;
		},
	};
	const cmdText = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
	try {
		await host.sendPrompt(cmdText, undefined, compactSink);
	} catch (err) {
		return { ok: false, error: `执行 /compact 失败：${messageOf(err)}` };
	}
	if (compactError && !replyText.trim()) return { ok: false, error: compactError };
	if (host.isStopped()) return { ok: false, error: "压缩已中止" };
	const postCheckpoint = host.findLastCheckpoint(cascadeId);
	const hasNewCheckpoint = Boolean(postCheckpoint?.text) && postCheckpoint?.id !== preCheckpoint?.id;
	const checkpointSummary = hasNewCheckpoint ? postCheckpoint?.text : undefined;
	const trimmedReply = replyText.trim();
	const firstLine =
		trimmedReply
			.split(/\r?\n/)
			.find((line) => line.trim())
			?.trim() ?? "";
	if (!checkpointSummary && compactError) return { ok: false, error: compactError };
	const tokensAfter = host.getContextTokens(cascadeId);
	return {
		ok: true,
		...(firstLine ? { summary: firstLine } : {}),
		...(checkpointSummary ? { checkpointSummary } : {}),
		...(typeof tokensBefore === "number" ? { tokensBefore } : {}),
		...(typeof tokensAfter === "number" ? { tokensAfter } : {}),
	};
}

/** 返回原生命令（GetSlashCommands）与本地 /usage 命令列表；失败时静默降级为内置基础命令 */
export async function getNativeSlashCommands(params: {
	client: AgyConnectClient;
	cwd: string;
	state: AgyNativeSlashCommandState;
	resolveRequestedModel: () => Promise<AgyModelOrAlias | null>;
}): Promise<SlashCommandInfo[]> {
	const { client, cwd, state } = params;
	if (state.cache && state.loaded) return state.cache;
	const usageCommand: SlashCommandInfo = {
		name: "usage",
		description: "查看当前 Antigravity 模型配额与重置时间",
		descriptionEn: "Show current Antigravity model quota & reset times",
		source: "builtin",
	};
	const mergeCommands = (nativeCommands: SlashCommandInfo[]): SlashCommandInfo[] => {
		const out: SlashCommandInfo[] = [usageCommand];
		const seen = new Set<string>(["usage"]);
		for (const cmd of nativeCommands) {
			if (!cmd.name || seen.has(cmd.name) || PI_OWNED_SLASH.has(cmd.name)) continue;
			seen.add(cmd.name);
			out.push(cmd);
		}
		return out;
	};
	try {
		const requestedModel = await params.resolveRequestedModel();
		const fetched = await client.getSlashCommands({
			requestedModel: requestedModel ? (requestedModel as unknown as Record<string, unknown>) : {},
			workspaceUris: [pathToFileURL(cwd).href],
		});
		const nativeCommands: SlashCommandInfo[] = [];
		for (const item of fetched) {
			const name = typeof item?.name === "string" ? item.name.trim() : "";
			if (!name || PI_OWNED_SLASH.has(name)) continue;
			const zhDesc = item.title || item.displayName || item.description || "Antigravity 原生命令";
			const enDesc = item.description || item.displayName || item.title || "Antigravity command";
			nativeCommands.push({
				name,
				description: zhDesc,
				descriptionEn: enDesc,
				source: item.type && /skill/i.test(item.type) ? "skill" : "extension",
			});
		}
		state.nativeNames = new Set(nativeCommands.map((cmd) => cmd.name));
		state.cache = mergeCommands(nativeCommands);
		state.loaded = true;
		return state.cache;
	} catch {
		// 静默降级为内置基础命令列表，不抛出未捕获异常
		if (!state.cache) {
			const fallback: SlashCommandInfo[] = DEFAULT_NATIVE_SLASH_COMMANDS.map(([name, zh, en]) => ({
				name,
				description: zh,
				descriptionEn: en,
				source: "extension" as const,
			}));
			state.nativeNames = new Set(fallback.map((cmd) => cmd.name));
			state.cache = mergeCommands(fallback);
		}
		return state.cache;
	}
}

/** 处理本地 /usage 配额查询命令，其余命令返回 false 交给上层/原生流处理 */
export async function execNativeSlashCommand(params: {
	name: string;
	args: string;
	context?: AgyNativeSlashCommandContext;
	client: AgyConnectClient;
	cwd: string;
}): Promise<boolean> {
	const { name, context, client, cwd } = params;
	if (name !== "usage") return false;
	context?.emitNotice?.("info", "正在查询模型配额，请稍候…", "Fetching model quota...");
	try {
		let usageData: AgyUsageData | null = null;
		let text = "";
		try {
			const resp = await client.requestAgentQuota();
			usageData = extractAgyUsageData(resp) ?? (resp && Object.keys(resp).length > 0 ? (resp as AgyUsageData) : null);
			text = formatAgyUsageText(usageData) || formatQuotaFallbackText(resp) || "";
		} catch (quotaErr) {
			if (!/unimplemented/i.test(messageOf(quotaErr))) throw quotaErr;
			// local 模式下 agy server 未实现 RequestAgentQuota，回退使用 agy -p /usage --output-format json
			const cliRes = await fetchAgyUsage(undefined, cwd);
			if (!cliRes.ok || !cliRes.data) throw new Error(cliRes.error || "暂无可用配额数据");
			usageData = cliRes.data;
			text = cliRes.text ?? formatAgyUsageText(cliRes.data) ?? "";
		}
		if (!text) text = "暂无可用配额数据";
		if (typeof context?.emitUsageCard === "function" && usageData) {
			context.emitUsageCard({ text, usageData, fetchedAt: Date.now() });
		} else {
			context?.emitNotice?.("info", text, text);
		}
	} catch (err) {
		const errMsg = `查询模型配额失败：${messageOf(err)}`;
		context?.emitNotice?.("warning", errMsg, errMsg);
	}
	return true;
}

/** 声明哪些斜杠命令交给原生流处理（pi 自有命令与 /usage 一律返回 false） */
export function handlesNativeSlashCommand(name: string, state: AgyNativeSlashCommandState): boolean {
	if (!name || PI_OWNED_SLASH.has(name)) return false;
	return state.nativeNames.has(name);
}

/** 无状态一次性问答（随手问 / commit message 生成）：走 GetModelResponse，不创建 Cascade 轨迹 */
export async function executeNativeEphemeralPrompt(params: {
	client: AgyConnectClient;
	registry: AgyNativeModelRegistry;
	defaultThinkingLevel: string;
	onConnected: () => void;
	messages: Array<{ role: "user" | "assistant"; content: string }>;
	model?: string;
	thinkingLevel?: string;
	systemPrompt?: string;
	signal?: AbortSignal;
}): Promise<{ text: string; model: string }> {
	params.signal?.throwIfAborted?.();
	const askedRaw = (params.model ?? "").trim();
	const modelForRequest = await params.registry.resolveEphemeralModel(askedRaw);
	const level = (params.thinkingLevel ?? params.defaultThinkingLevel ?? "").trim().toLowerCase();
	const thinkingLevel = mapThinkingLevelToInt(level);
	const messages = Array.isArray(params.messages) ? params.messages : [];
	let lastUserIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			lastUserIndex = i;
			break;
		}
	}
	const prompt = lastUserIndex >= 0 ? messages[lastUserIndex].content : "";
	const history = messages.filter((_, idx) => idx !== lastUserIndex);
	const res = await params.client.getModelResponse(
		{
			...(prompt ? { prompt } : {}),
			...(modelForRequest ? { model: modelForRequest } : {}),
			...(params.systemPrompt ? { systemPrompt: params.systemPrompt } : {}),
			...(history.length > 0 ? { messages: history } : {}),
			...(typeof thinkingLevel === "number" ? { thinkingLevel } : {}),
		},
		{ signal: params.signal },
	);
	params.onConnected();
	return {
		text: typeof res?.text === "string" ? res.text : "",
		model: res?.model || modelForRequest || DEFAULT_MODEL_ID,
	};
}
